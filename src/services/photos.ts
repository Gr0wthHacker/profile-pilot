import { LlmDeclinedError } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import { photoProblem, sniffImage, stripMetadata } from "../lib/image.js";
import { publicCaption } from "../lib/draft-check.js";
import { clip, clipSentence, stripContactsAndLinks } from "../lib/text.js";
import { asideOf, pausesPhoto, takesPhotoBack } from "../lib/owner-talk.js";
import { isMaybeYes } from "../lib/replies.js";
import { enqueue, type Job } from "../queue/queue.js";
import { type Account, businessName, GoogleDisconnectedError, googleAccessToken, isServiceable, requireAccount, waitingOnGoogle } from "./accounts.js";
import { sendToOwner } from "./messaging.js";
import { linkMention } from "./review-link.js";

/**
 * Texted job photo → location and other hidden data removed → stored privately → captioned by the LLM from the photo and the
 * owner's words → added to the gallery (AT_WORK) and published as a STANDARD local
 * post with a CALL button → link texted back. More photos in the same text go to the gallery only.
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
  gallery_only: boolean;
  status: string;
};

/** Photos we take from one text. The first gets the post, the rest go to the gallery. */
const MAX_PHOTOS_PER_TEXT = 10;
/** Google allows 10 edits a minute on a profile. */
const GALLERY_GAP_MS = 10_000;
/** Google's posts hold 1,500 characters, but the caption is also texted back, where 10 segments is the limit. */
const MAX_CAPTION_CHARS = 700;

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
  input: { media: Array<{ url: string; contentType?: string }>; text: string; inboundMessageId: string | null; /** Words came with it, though none that belong in a caption. */ wordsCame?: boolean },
): Promise<void> {
  const images = input.media.filter((m) => !m.contentType || m.contentType.startsWith("image/"));
  const first = images[0];
  if (!first) {
    await sendToOwner(ctx, account, { kind: "photo_problem", body: "I can only post photos. Text a JPG or PNG of the job and I'll put it on Google." });
    return;
  }
  const words = input.text.trim();
  const now = ctx.clock.now().getTime();
  const taken = images.slice(0, MAX_PHOTOS_PER_TEXT);
  await inTx(ctx, async (tc) => {
    for (const [i, m] of taken.entries()) {
      const r = await tc.db.query<{ id: string }>(
        `INSERT INTO photos (account_id, inbound_message_id, source_url, content_type, owner_text, status, created_at, gallery_only)
         VALUES ($1, $2, $3, $4, $5, 'received', $6, $7) RETURNING id`,
        [account.id, input.inboundMessageId, m.url, m.contentType ?? null, words || null, new Date(now), i > 0],
      );
      const id = r.rows[0]!.id;
      // No words with it: give a caption sent as its own text a minute to arrive (phones often split them).
      const runAt = i > 0 ? new Date(now + i * GALLERY_GAP_MS) : words || input.wordsCame ? undefined : new Date(now + CAPTION_WAIT_MS);
      await enqueue(tc, "photo.process", { photoId: id }, { maxAttempts: 4, runAt, dedupeKey: photoJobKey(id) });
    }
    if (taken.length > 1) {
      const rest = taken.length - 1;
      const over = images.length > taken.length ? ` I can take ${MAX_PHOTOS_PER_TEXT} at a time, so send the rest in another text.` : "";
      await sendToOwner(tc, account, { kind: "info", body: `Got ${taken.length} photos. I'll post the first one and add the other${rest === 1 ? "" : ` ${rest}`} to the photos on your profile.${over}` });
    }
  });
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

const JUST_SENT_MS = 10 * 60_000;
/** An older one that still isn't up is waiting for Google to answer again, and can be stopped too. */
const TAKE_BACK_MS = 3 * 3600_000;

/**
 * "Wrong photo", "don't post that" just after sending one: stop it if it isn't on Google yet. processPhoto takes
 * the same row before each call that adds the photo, so either this wins or the owner is told the photo is up. While
 * Google is away the photo waits between tries: it can be stopped then, though an earlier try may have got through ("maybe_up").
 * "some_up": it came with others, and one of those is on Google already. `named`: their words name the photo. If not, a reply
 * they approved after sending it, and that waits as well, is what they mean.
 */
export async function takeBackPhoto(ctx: AppContext, account: Account, named: boolean): Promise<"stopped" | "maybe_up" | "some_up" | null> {
  const now = ctx.clock.now().getTime();
  const stoppable = `status = 'received' AND media_name IS NULL AND created_at > $2
       AND (media_started_at IS NULL OR EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'photo:' || photos.id AND j.status = 'queued'))
       AND ($3::boolean OR created_at > $4 OR NOT EXISTS (SELECT 1 FROM review_drafts d WHERE d.account_id = $1 AND d.status IN ('approved', 'posting') AND d.decided_at > photos.created_at))`;
  const r = await ctx.db.query<{ inbound_message_id: string | null; tried: boolean }>(
    `UPDATE photos SET status = 'rejected', error = 'the owner took it back' WHERE account_id = $1 AND ${stoppable}
       AND inbound_message_id IS NOT DISTINCT FROM (SELECT inbound_message_id FROM photos WHERE account_id = $1 AND ${stoppable} ORDER BY created_at DESC LIMIT 1)
     RETURNING inbound_message_id, media_started_at IS NOT NULL AS tried`,
    [account.id, new Date(now - TAKE_BACK_MS), named, new Date(now - JUST_SENT_MS)],
  );
  if (!r.rowCount) return null;
  const up = await ctx.db.query(`SELECT 1 FROM photos WHERE account_id = $1 AND inbound_message_id = $2 AND status IN ('received', 'posted') AND media_started_at IS NOT NULL LIMIT 1`, [account.id, r.rows[0]!.inbound_message_id]);
  return up.rowCount ? "some_up" : r.rows.some((p) => p.tried) ? "maybe_up" : "stopped";
}

/** One processing job per photo: two at once would each post it to Google. A failed one is revived by the same key. */
export const photoJobKey = (photoId: string) => `photo:${photoId}`;

const CAPTION_WAIT_MS = 60_000;
const CAPTION_WINDOW_MS = 3 * 60_000;

/** Words texted on their own just after an uncaptioned photo: they go with that photo. Returns false if there is no such photo. */
export async function attachCaptionToRecentPhoto(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  const t = text.trim();
  // "Who is this", "thanks", "wrong photo": said to us, and a caption is public.
  if (!t || asideOf(t) || isMaybeYes(t) || takesPhotoBack(t) || pausesPhoto(t)) return false;
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ id: string }>(
    `UPDATE photos SET owner_text = $2 WHERE id = (
       SELECT id FROM photos WHERE account_id = $1 AND status = 'received' AND NOT gallery_only AND owner_text IS NULL AND caption IS NULL AND created_at > $3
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
      let raw: Buffer;
      try {
        raw = (await ctx.adapters.sms.downloadMedia(photo.source_url!)).data;
      } catch (e) {
        if (!/too large/i.test((e as Error).message)) throw e;
        return refusePhoto(ctx, account, photo, "That photo is over Google's 5 MB limit. Try a smaller one.");
      }
      const seen = sniffImage(raw);
      // A job photo is taken at a customer's home and phones write the GPS position into it. Take that out
      // before anything is stored, sent to the model or published.
      if (seen) data = stripMetadata(raw, seen.type);
      const info = data ? sniffImage(data) : null;
      const problem = photoProblem(info, raw);
      if (problem || !info || !data) return refusePhoto(ctx, account, photo, problem ?? "Google only takes JPG or PNG photos.");
      contentType = info.type;
      storageKey = `photos/${account.id}/${photoId}.${info.type === "image/png" ? "png" : "jpg"}`;
      await ctx.adapters.storage.put(storageKey, data, info.type);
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
      const anyway = POST_ANYWAY.test(photo.owner_text ?? "");
      const ownerText = (photo.owner_text ?? "").replace(POST_ANYWAY, "").trim();
      let out;
      try {
        out = await ctx.adapters.llm.writeCaption({ businessName: businessName(account), ownerText, image: { data, mediaType: contentType ?? "image/jpeg" } });
      } catch (e) {
        // The model won't look at this picture. Asking again won't change that, and it shouldn't go up unseen.
        if (e instanceof LlmDeclinedError) return refusePhoto(ctx, account, photo, "I can't use that photo. Try a different one.");
        throw e;
      }
      // Photos are published without a second look from the owner, so an invoice or an ID texted by mistake stops here.
      if (out.holdBack && !anyway) {
        return refusePhoto(ctx, account, photo, `I held that photo back because it looks like it shows ${clip(stripContactsAndLinks(out.holdBack), 80).replace(/[.\s]+$/, "")}. If it's fine for everyone to see, send it again with the words POST ANYWAY.`);
      }
      caption = clipSentence(publicCaption(out.caption, businessName(account)), MAX_CAPTION_CHARS) || `A recent job by ${businessName(account)}.`;
      await ctx.db.query(`UPDATE photos SET caption = $2 WHERE id = $1`, [photoId, caption]);
    }

    const token = await googleAccessToken(ctx, account);
    const url = await ctx.adapters.storage.signedUrl(storageKey, ctx.config.PHOTO_LINK_TTL_SECONDS);

    if (!photo.media_name) {
      // Like posts, the gallery has no idempotency key: if an earlier attempt asked Google to add
      // this photo, look for it before adding it again.
      let media = photo.media_started_at ? await findOurMedia(ctx, account, token, url, photo.media_started_at) : null;
      if (!media) {
        // From here on it can't be taken back by text. If it already was, stop.
        const mine = await ctx.db.query(`UPDATE photos SET media_started_at = $2 WHERE id = $1 AND status = 'received'`, [photoId, ctx.clock.now()]);
        if (!mine.rowCount) return;
        media = await ctx.adapters.google.createMedia(token, account.google_account_name!, account.google_location_id!, url);
      }
      await ctx.db.query(`UPDATE photos SET media_name = $2 WHERE id = $1`, [photoId, media.name]);
    }
    if (photo.gallery_only) {
      // The owner was told it was going up when it arrived, so there's no second text. A failure does get one.
      await ctx.db.query(`UPDATE photos SET status = 'posted', posted_at = $2, error = NULL WHERE id = $1 AND status = 'received'`, [photoId, ctx.clock.now()]);
      return;
    }
    let postUrl = photo.post_url;
    if (!photo.post_name) {
      mediaAdded = true;
      // Google has no idempotency key for posts. If an earlier attempt got as far as asking Google,
      // the post may exist even though we never heard back: look for it before making another.
      const earlier = photo.post_started_at ? await findOurPost(ctx, account, token, caption, photo.post_started_at) : null;
      let post = earlier;
      if (!post) {
        const mine = await ctx.db.query(`UPDATE photos SET post_started_at = $2 WHERE id = $1 AND status = 'received'`, [photoId, ctx.clock.now()]);
        if (!mine.rowCount) return;
        post = await ctx.adapters.google.createLocalPost(token, account.google_account_name!, account.google_location_id!, { summary: caption, photoUrl: url });
      }
      postUrl = safeGoogleUrl(post.searchUrl);
      await ctx.db.query(`UPDATE photos SET post_name = $2, post_url = $3 WHERE id = $1`, [photoId, post.name, postUrl]);
    }
    // The status change and the owner's notice (Google policy: every change gets one) commit together.
    const link = postUrl ? `\n\nSee it: ${postUrl}` : "";
    await inTx(ctx, async (tc) => {
      const upd = await tc.db.query(`UPDATE photos SET status = 'posted', posted_at = $2, error = NULL WHERE id = $1 AND status = 'received'`, [photoId, ctx.clock.now()]);
      if (!upd.rowCount) return;
      await sendToOwner(tc, account, { kind: "photo_posted", body: `Posted your photo to Google with this caption: "${caption}"${link}${await linkMention(tc, account)}` });
      await enqueue(tc, "photo.check_post", { photoId, attempt: 1 }, { runAt: new Date(ctx.clock.now().getTime() + POST_CHECK_MS[0]!) });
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

const POST_ANYWAY = /\bpost (?:it )?anyway\b[.!]*/i;

/** POST ANYWAY on its own: the words for a photo sent just before, or a photo we held back and no longer have. Never wording for a review. */
export async function postAnywayWithoutPhoto(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  if (text.replace(POST_ANYWAY, "").trim() || !text.trim()) return false;
  if (await attachCaptionToRecentPhoto(ctx, account, text)) return true;
  await sendToOwner(ctx, account, { kind: "photo_problem", body: "Send the photo again with the words POST ANYWAY in the same text, and I'll put it up." });
  return true;
}

/** Tell the owner why a photo can't go up. "Nothing was posted" is only true of the photo they mean when it came on its own. */
async function refusePhoto(ctx: AppContext, account: Account, photo: PhotoRow, problem: string): Promise<void> {
  const body = photo.gallery_only ? `One of the extra photos didn't go up. ${problem}` : `${problem} Nothing was posted.`;
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query(`UPDATE photos SET status = 'rejected', error = $2 WHERE id = $1 AND status = 'received'`, [photo.id, problem.slice(0, 500)]);
    if (upd.rowCount) await sendToOwner(tc, account, { kind: "photo_problem", body });
  });
}

/** When to look at how Google's moderation judged a post, counted from the last look. */
const POST_CHECK_MS = [30 * 60_000, 4 * 3600_000, 24 * 3600_000];

/** Google takes a post, then moderates it. We said "Posted", so if it's turned down the owner has to hear that too. */
export async function checkPostState(ctx: AppContext, photoId: string, attempt: number): Promise<void> {
  const r = await ctx.db.query<PhotoRow>(`SELECT * FROM photos WHERE id = $1`, [photoId]);
  const photo = r.rows[0];
  if (!photo || photo.status !== "posted" || !photo.post_name) return;
  const account = await requireAccount(ctx, photo.account_id);
  if (!isServiceable(account)) return;
  const posts = await ctx.adapters.google.listLocalPosts(await googleAccessToken(ctx, account), account.google_account_name!, account.google_location_id!, 50);
  const state = posts.find((p) => p.name === photo.post_name)?.state;
  if (state === "REJECTED") {
    await inTx(ctx, async (tc) => {
      const upd = await tc.db.query(`UPDATE photos SET status = 'rejected', error = 'Google rejected the post' WHERE id = $1 AND status = 'posted'`, [photoId]);
      if (!upd.rowCount) return;
      await sendToOwner(tc, account, {
        kind: "photo_problem",
        body: "Google turned down the post I made with your photo, so the post isn't showing. The photo itself is still in the photos on your profile. You can send it again with different words, or try another photo.",
      });
    });
    return;
  }
  const next = POST_CHECK_MS[attempt];
  if (state === "PROCESSING" && next) await enqueue(ctx, "photo.check_post", { photoId, attempt: attempt + 1 }, { runAt: new Date(ctx.clock.now().getTime() + next) });
}
