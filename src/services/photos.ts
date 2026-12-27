import { type AppContext, inTx } from "../context.js";
import { photoProblem, sniffImage } from "../lib/image.js";
import { clip, stripContactsAndLinks } from "../lib/text.js";
import { enqueue, type Job } from "../queue/queue.js";
import { type Account, businessName, GoogleDisconnectedError, googleAccessToken, isServiceable, requireAccount, waitingOnGoogle } from "./accounts.js";
import { sendToOwner } from "./messaging.js";
import { linkMention } from "./review-link.js";

/**
 * Texted job photo → stored privately → captioned by the LLM from the photo and the
 * owner's words → added to the gallery (AT_WORK) and published as a STANDARD local
 * post with a CALL button → link texted back.
 */
type PhotoRow = {
  id: string;
  account_id: string;
  source_url: string | null;
  storage_key: string | null;
  content_type: string | null;
  owner_text: string | null;
  caption: string | null;
  media_name: string | null;
  post_name: string | null;
  post_url: string | null;
  post_started_at: Date | null;
  media_started_at: Date | null;
  status: string;
};

/** Most gallery pages we read looking for our own photo (100 a page). */
const MAX_MEDIA_PAGES = 5;

/**
 * Our photo in the profile's gallery: the one added from this photo's stored copy (the link's path is
 * the same on every attempt; only the signature in its query changes), around the time we tried.
 */
async function findOurMedia(ctx: AppContext, account: Account, token: string, url: string, startedAt: Date): Promise<{ name: string } | null> {
  const path = (u: string) => u.split("?")[0];
  const from = startedAt.getTime() - 10 * 60_000;
  let pageToken: string | undefined;
  for (let i = 0; i < MAX_MEDIA_PAGES; i++) {
    const page = await ctx.adapters.google.listMedia(token, account.google_account_name!, account.google_location_id!, pageToken);
    const hit = page.items.find((m) => m.sourceUrl && path(m.sourceUrl) === path(url) && (!m.createTime || m.createTime.getTime() >= from));
    if (hit) return { name: hit.name };
    if (!page.nextPageToken) break;
    pageToken = page.nextPageToken;
  }
  return null;
}

/** A post on the profile with exactly our caption, made around the time we tried. */
async function findOurPost(ctx: AppContext, account: Account, token: string, caption: string, startedAt: Date): Promise<{ name: string; searchUrl?: string } | null> {
  const posts = await ctx.adapters.google.listLocalPosts(token, account.google_account_name!, account.google_location_id!, 20);
  const from = startedAt.getTime() - 10 * 60_000;
  const same = (s: string) => s.replace(/\s+/g, " ").trim(); // Google may tidy line breaks and spaces
  return posts.find((p) => same(p.summary) === same(caption) && p.createTime.getTime() >= from) ?? null;
}

export async function receivePhoto(
  ctx: AppContext,
  account: Account,
  input: { media: Array<{ url: string; contentType?: string }>; text: string; inboundMessageId: string | null },
): Promise<void> {
  const images = input.media.filter((m) => !m.contentType || m.contentType.startsWith("image/"));
  const first = images[0];
  if (!first) {
    await sendToOwner(ctx, account, { kind: "photo_problem", body: "I can only post photos. Text a JPG or PNG of the job and I'll put it on Google." });
    return;
  }
  const r = await ctx.db.query<{ id: string }>(
    `INSERT INTO photos (account_id, inbound_message_id, source_url, content_type, owner_text, status, created_at)
     VALUES ($1, $2, $3, $4, $5, 'received', $6) RETURNING id`,
    [account.id, input.inboundMessageId, first.url, first.contentType ?? null, input.text.trim() || null, ctx.clock.now()],
  );
  // No words with it: give a caption sent as its own text a minute to arrive (phones often split them).
  const runAt = input.text.trim() ? undefined : new Date(ctx.clock.now().getTime() + CAPTION_WAIT_MS);
  await enqueue(ctx, "photo.process", { photoId: r.rows[0]!.id }, { maxAttempts: 4, runAt, dedupeKey: photoJobKey(r.rows[0]!.id) });
  if (images.length > 1) {
    await sendToOwner(ctx, account, { kind: "info", body: "Got it. I'll post the first photo. Send the others one at a time if you'd like them posted too." });
  }
}

/** Google's link to the post, kept only if it really is an https link on a google.com host (it goes in texts and on the history page). */
export function safeGoogleUrl(u: string | undefined): string | null {
  if (!u) return null;
  try {
    const url = new URL(u);
    return url.protocol === "https:" && (url.hostname === "google.com" || url.hostname.endsWith(".google.com")) ? url.toString() : null;
  } catch {
    return null;
  }
}

/** One processing job per photo: two at once would each post it to Google. A failed one is revived by the same key. */
export const photoJobKey = (photoId: string) => `photo:${photoId}`;

const CAPTION_WAIT_MS = 60_000;
const CAPTION_WINDOW_MS = 3 * 60_000;

/** Words texted on their own just after an uncaptioned photo: they go with that photo. Returns false if there is no such photo. */
export async function attachCaptionToRecentPhoto(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  const t = text.trim();
  if (!t) return false;
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ id: string }>(
    `UPDATE photos SET owner_text = $2 WHERE id = (
       SELECT id FROM photos WHERE account_id = $1 AND status = 'received' AND owner_text IS NULL AND caption IS NULL AND created_at > $3
       ORDER BY created_at DESC LIMIT 1) AND owner_text IS NULL
     RETURNING id`,
    [account.id, t.slice(0, 1000), new Date(now.getTime() - CAPTION_WINDOW_MS)],
  );
  const id = r.rows[0]?.id;
  if (!id) return false;
  await ctx.db.query(`UPDATE jobs SET run_at = $2 WHERE type = 'photo.process' AND status = 'queued' AND payload->>'photoId' = $1`, [id, now]);
  return true;
}

export async function processPhoto(ctx: AppContext, photoId: string, job: Job): Promise<void> {
  const r = await ctx.db.query<PhotoRow>(`SELECT * FROM photos WHERE id = $1`, [photoId]);
  const photo = r.rows[0];
  if (!photo || photo.status !== "received") return;
  const account = await requireAccount(ctx, photo.account_id);
  if (waitingOnGoogle(account)) throw new GoogleDisconnectedError(); // picked up again on reconnect
  if (!isServiceable(account)) {
    await ctx.db.query(`UPDATE photos SET status = 'failed', error = 'account not active' WHERE id = $1`, [photoId]);
    return;
  }

  let mediaAdded = Boolean(photo.media_name);
  try {
    let storageKey = photo.storage_key;
    let contentType = photo.content_type as "image/jpeg" | "image/png" | null;
    let data: Buffer | undefined;

    if (!storageKey) {
      const dl = await ctx.adapters.sms.downloadMedia(photo.source_url!);
      const info = sniffImage(dl.data);
      const problem = photoProblem(info);
      if (problem || !info) {
        await inTx(ctx, async (tc) => {
          const upd = await tc.db.query(`UPDATE photos SET status = 'rejected', error = $2 WHERE id = $1 AND status = 'received'`, [photoId, problem]);
          if (upd.rowCount) await sendToOwner(tc, account, { kind: "photo_problem", body: `${problem} Nothing was posted.` });
        });
        return;
      }
      contentType = info.type;
      data = dl.data;
      storageKey = `photos/${account.id}/${photoId}.${info.type === "image/png" ? "png" : "jpg"}`;
      await ctx.adapters.storage.put(storageKey, dl.data, info.type);
      await ctx.db.query(`UPDATE photos SET storage_key = $2, content_type = $3, bytes = $4, width = $5, height = $6 WHERE id = $1`, [
        photoId,
        storageKey,
        info.type,
        info.bytes,
        info.width,
        info.height,
      ]);
    }

    let caption = photo.caption;
    if (!caption) {
      // On a retry, read our own copy: Telnyx's media links expire.
      if (!data) data = await ctx.adapters.storage.get(storageKey);
      const raw = await ctx.adapters.llm.writeCaption({ businessName: businessName(account), ownerText: photo.owner_text ?? "", image: { data, mediaType: contentType ?? "image/jpeg" } });
      caption = clip(stripContactsAndLinks(raw), 1400);
      await ctx.db.query(`UPDATE photos SET caption = $2 WHERE id = $1`, [photoId, caption]);
    }

    const token = await googleAccessToken(ctx, account);
    const url = await ctx.adapters.storage.signedUrl(storageKey, ctx.config.PHOTO_LINK_TTL_SECONDS);

    if (!photo.media_name) {
      // Like posts, the gallery has no idempotency key: if an earlier attempt asked Google to add
      // this photo, look for it before adding it again.
      let media = photo.media_started_at ? await findOurMedia(ctx, account, token, url, photo.media_started_at) : null;
      if (!media) {
        await ctx.db.query(`UPDATE photos SET media_started_at = $2 WHERE id = $1`, [photoId, ctx.clock.now()]);
        media = await ctx.adapters.google.createMedia(token, account.google_account_name!, account.google_location_id!, url);
      }
      await ctx.db.query(`UPDATE photos SET media_name = $2 WHERE id = $1`, [photoId, media.name]);
    }
    let postUrl = photo.post_url;
    if (!photo.post_name) {
      mediaAdded = true;
      // Google has no idempotency key for posts. If an earlier attempt got as far as asking Google,
      // the post may exist even though we never heard back: look for it before making another.
      const earlier = photo.post_started_at ? await findOurPost(ctx, account, token, caption, photo.post_started_at) : null;
      let post = earlier;
      if (!post) {
        await ctx.db.query(`UPDATE photos SET post_started_at = $2 WHERE id = $1`, [photoId, ctx.clock.now()]);
        post = await ctx.adapters.google.createLocalPost(token, account.google_account_name!, account.google_location_id!, { summary: caption, photoUrl: url });
      }
      postUrl = safeGoogleUrl(post.searchUrl);
      await ctx.db.query(`UPDATE photos SET post_name = $2, post_url = $3 WHERE id = $1`, [photoId, post.name, postUrl]);
    }
    // The status change and the owner's notice (Google policy: every change gets one) commit together.
    const link = postUrl ? `\n\nSee it: ${postUrl}` : "";
    await inTx(ctx, async (tc) => {
      const upd = await tc.db.query(`UPDATE photos SET status = 'posted', posted_at = $2, error = NULL WHERE id = $1 AND status = 'received'`, [photoId, ctx.clock.now()]);
      if (upd.rowCount) await sendToOwner(tc, account, { kind: "photo_posted", body: `Posted your photo to Google with this caption: "${caption}"${link}${await linkMention(tc, account)}` });
    });
  } catch (e) {
    if (job.attempts < job.max_attempts || e instanceof GoogleDisconnectedError) throw e;
    // Google policy: tell the owner about every change we made, including a half-done one.
    const body = mediaAdded
      ? "Your photo was added to the photos on your Google profile, but the post with it didn't go up. Try sending it again later."
      : "I couldn't post that photo just now. Try sending it again later.";
    await inTx(ctx, async (tc) => {
      const upd = await tc.db.query(`UPDATE photos SET status = 'failed', error = $2 WHERE id = $1 AND status = 'received'`, [photoId, (e as Error).message.slice(0, 500)]);
      if (upd.rowCount) await sendToOwner(tc, account, { kind: "photo_problem", body });
    });
  }
}
