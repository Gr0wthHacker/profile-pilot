import type { AppContext } from "../context.js";
import { photoProblem, sniffImage } from "../lib/image.js";
import { clip, stripContactsAndLinks } from "../lib/text.js";
import { enqueue, type Job } from "../queue/queue.js";
import { type Account, businessName, googleAccessToken, isServiceable, requireAccount } from "./accounts.js";
import { sendToOwner } from "./messaging.js";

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
  status: string;
};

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
  await enqueue(ctx, "photo.process", { photoId: r.rows[0]!.id }, { maxAttempts: 4 });
  if (images.length > 1) {
    await sendToOwner(ctx, account, { kind: "info", body: "Got it. I'll post the first photo. Send the others one at a time if you'd like them posted too." });
  }
}

export async function processPhoto(ctx: AppContext, photoId: string, job: Job): Promise<void> {
  const r = await ctx.db.query<PhotoRow>(`SELECT * FROM photos WHERE id = $1`, [photoId]);
  const photo = r.rows[0];
  if (!photo || photo.status !== "received") return;
  const account = await requireAccount(ctx, photo.account_id);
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
        await ctx.db.query(`UPDATE photos SET status = 'rejected', error = $2 WHERE id = $1`, [photoId, problem]);
        await sendToOwner(ctx, account, { kind: "photo_problem", body: `${problem} Nothing was posted.` });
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
      const media = await ctx.adapters.google.createMedia(token, account.google_account_name!, account.google_location_id!, url);
      await ctx.db.query(`UPDATE photos SET media_name = $2 WHERE id = $1`, [photoId, media.name]);
    }
    let postUrl = photo.post_url;
    if (!photo.post_name) {
      mediaAdded = true;
      const post = await ctx.adapters.google.createLocalPost(token, account.google_account_name!, account.google_location_id!, { summary: caption, photoUrl: url });
      postUrl = post.searchUrl ?? null;
      await ctx.db.query(`UPDATE photos SET post_name = $2, post_url = $3 WHERE id = $1`, [photoId, post.name, postUrl]);
    }
    await ctx.db.query(`UPDATE photos SET status = 'posted', posted_at = $2, error = NULL WHERE id = $1`, [photoId, ctx.clock.now()]);
    const link = postUrl ? `\n\nSee it: ${postUrl}` : "";
    await sendToOwner(ctx, account, { kind: "photo_posted", body: `Posted your photo to Google with this caption: "${caption}"${link}` });
  } catch (e) {
    if (job.attempts < job.max_attempts) throw e;
    await ctx.db.query(`UPDATE photos SET status = 'failed', error = $2 WHERE id = $1`, [photoId, (e as Error).message.slice(0, 500)]);
    // Google policy: tell the owner about every change we made, including a half-done one.
    const body = mediaAdded
      ? "Your photo was added to the photos on your Google profile, but the post with it didn't go up because Google kept returning an error. Try sending it again later."
      : "I couldn't post that photo because Google kept returning an error. Try sending it again later.";
    await sendToOwner(ctx, account, { kind: "photo_problem", body });
  }
}
