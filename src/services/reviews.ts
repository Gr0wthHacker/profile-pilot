import type { GoogleReview, StarRating } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import type { Db } from "../db/db.js";
import { isNo, isSkip, isTapback, isYes, mentionsOptOut } from "../lib/replies.js";
import { clip, reviewerFirstName, reviewerShortName, stripContactsAndLinks, truncateBytes } from "../lib/text.js";
import { DAY, HOUR, inQuietHours, nextSendableTime } from "../lib/time.js";
import { enqueue, type Job } from "../queue/queue.js";
import { type Account, businessName, firstName, getAccount, GoogleDisconnectedError, googleAccessToken, isServiceable, requireAccount, waitingOnGoogle } from "./accounts.js";
import { type OutboundKind, sendToOwner } from "./messaging.js";

/**
 * New review → LLM draft → texted to the owner → YES posts it, SKIP drops it, no answer
 * in 48 hours drops it. Any other text is taken as the owner's own wording: we text it
 * back and post it, exactly as written, once they reply YES. (The spec says an edit is
 * "posted as written"; the read-back stops an unrelated text such as "call you later"
 * from going up on Google as a public reply.)
 *
 * Only one draft per account waits on the owner at a time, so a one-word answer is
 * never ambiguous. Others queue behind it in order.
 */
export type ReviewDraft = {
  id: string;
  account_id: string;
  review_name: string;
  star_rating: StarRating | null;
  draft_text: string;
  final_text: string | null;
  pending_edit: string | null;
  status: "queued" | "awaiting" | "approved" | "posting" | "posted" | "skipped" | "expired" | "failed" | "rejected";
  decision: string | null;
  reply_state: string | null;
  reply_state_reason: string | null;
  created_at: Date;
  prompted_at: Date | null;
  expires_at: Date | null;
  yes_confirm_asked_at: Date | null;
  posted_at: Date | null;
};

export const MAX_REPLY_BYTES = 4096;
/** Drafts are texted, so keep them near two SMS segments. */
const MAX_DRAFT_CHARS = 320;
/** Longer own-wording replies are refused: the read-back would run to a dozen texts. */
const MAX_READBACK_CHARS = 1500;
/** A YES this soon after a new draft was texted may have been meant for the previous one. */
const LATE_YES_WINDOW_MS = 90_000;
/** How far back the daily check looks for reviews Pub/Sub never told us about. */
const RECONCILE_LOOKBACK_DAYS = 14;

type StoredReview = { reviewerName: string; comment: string; starRating: StarRating; createTime: string };

async function storeReview(ctx: AppContext, accountId: string, review: GoogleReview): Promise<void> {
  const data: StoredReview = { reviewerName: review.reviewerName, comment: review.comment, starRating: review.starRating, createTime: review.createTime.toISOString() };
  await ctx.db.query(
    `INSERT INTO api_content (account_id, kind, ref, data, fetched_at) VALUES ($1, 'review', $2, $3::jsonb, $4)
     ON CONFLICT (account_id, kind, ref) DO UPDATE SET data = EXCLUDED.data, fetched_at = EXCLUDED.fetched_at`,
    [accountId, review.name, JSON.stringify(data), ctx.clock.now()],
  );
}

async function loadStoredReview(ctx: AppContext, accountId: string, reviewName: string, db: Db = ctx.db): Promise<StoredReview | null> {
  const r = await db.query<{ data: StoredReview }>(`SELECT data FROM api_content WHERE account_id = $1 AND kind = 'review' AND ref = $2`, [accountId, reviewName]);
  return r.rows[0]?.data ?? null;
}

/** Most pages we'll read in one go (50 reviews a page). Enough for any trade business's two weeks. */
const MAX_REVIEW_PAGES = 10;

/**
 * Every review changed since `since`, across pages. Google lists by update time, newest first,
 * so we stop at the first page that reaches back past `since`.
 */
export async function reviewsChangedSince(ctx: AppContext, account: Account, token: string, since: Date): Promise<{ reviews: GoogleReview[]; averageRating?: number; totalReviewCount?: number }> {
  const out: GoogleReview[] = [];
  let pageToken: string | undefined;
  let averageRating: number | undefined;
  let totalReviewCount: number | undefined;
  for (let page = 0; page < MAX_REVIEW_PAGES; page++) {
    const r = await ctx.adapters.google.listReviews(token, account.google_account_name!, account.google_location_id!, 50, pageToken);
    if (page === 0) ({ averageRating, totalReviewCount } = r);
    out.push(...r.reviews);
    const last = r.reviews[r.reviews.length - 1];
    if (!r.nextPageToken || !last || (last.updateTime ?? last.createTime).getTime() < since.getTime()) break;
    pageToken = r.nextPageToken;
  }
  return { reviews: out, averageRating, totalReviewCount };
}

/** How many of the owner's own replies set the voice (the spec's tone check). */
export const VOICE_REPLIES = 10;
/** Pages of reviews (50 each) read looking for those replies. */
const VOICE_PAGES = 4;

/**
 * The owner's last 10 replies on the profile, newest first, fetched live each time and never stored.
 * Reviews are listed by update time, so we read on until we have 10 replies (or run out), then order
 * them by when the reply was written. `exclude` leaves out one review's reply (when drafting a sample
 * for a review that's already answered, its real reply mustn't be copied).
 */
export async function pastReplies(ctx: AppContext, account: Account, token: string, exclude?: string): Promise<string[]> {
  const found: Array<{ text: string; at: number }> = [];
  let pageToken: string | undefined;
  for (let page = 0; page < VOICE_PAGES && found.length < VOICE_REPLIES; page++) {
    const r = await ctx.adapters.google.listReviews(token, account.google_account_name!, account.google_location_id!, 50, pageToken);
    for (const review of r.reviews) {
      const text = review.reply?.comment?.trim();
      if (!text || review.name === exclude || review.reply?.state === "REJECTED") continue;
      found.push({ text, at: (review.reply?.updateTime ?? review.updateTime ?? review.createTime).getTime() });
    }
    if (!r.nextPageToken) break;
    pageToken = r.nextPageToken;
  }
  return found
    .sort((a, b) => b.at - a.at)
    .slice(0, VOICE_REPLIES)
    .map((x) => x.text);
}

async function writeDraft(ctx: AppContext, account: Account, review: GoogleReview, token: string): Promise<string> {
  const raw = await ctx.adapters.llm.draftReviewReply({
    businessName: businessName(account),
    ownerFirstName: firstName(account.owner_name),
    starRating: review.starRating,
    reviewerFirstName: reviewerFirstName(review.reviewerName),
    reviewText: review.comment,
    pastReplies: await pastReplies(ctx, account, token, review.name),
  });
  // The prompt forbids links and numbers; strip them anyway in case a review talked the model into one.
  let text = stripContactsAndLinks(raw.trim().replace(/^"|"$/g, ""));
  if (text.length > MAX_DRAFT_CHARS) text = clip(text, MAX_DRAFT_CHARS);
  return truncateBytes(text, MAX_REPLY_BYTES);
}

/**
 * The AI draft, or "" when the model keeps failing. An empty draft still reaches the owner
 * ("text your own reply"), so a refusal or an outage never hides a review from them.
 */
export async function draftOrEmpty(ctx: AppContext, account: Account, review: GoogleReview, token: string): Promise<string> {
  let last: unknown;
  for (let i = 0; i < 2; i++) {
    try {
      return await writeDraft(ctx, account, review, token);
    } catch (e) {
      last = e;
    }
  }
  ctx.log.warn("review draft failed", { accountId: account.id, error: (last as Error).message });
  await ctx.adapters.alerts.send({ title: "review draft failed; sent without a draft", detail: { accountId: account.id, error: (last as Error).message } });
  return "";
}

export async function draftForReview(ctx: AppContext, account: Account, review: GoogleReview, token: string, opts: { sample?: boolean } = {}): Promise<ReviewDraft | null> {
  if (review.reply) return null; // already answered (maybe by the owner in Google's own app)
  const existing = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND review_name = $2`, [account.id, review.name]);
  if (existing.rowCount) return null;

  await storeReview(ctx, account.id, review);
  const text = await draftOrEmpty(ctx, account, review, token);
  const r = await ctx.db.query<ReviewDraft>(
    `INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at, onboarding_sample)
     VALUES ($1, $2, $3, $4, 'queued', $5, $6)
     ON CONFLICT (account_id, review_name) DO NOTHING RETURNING *`,
    [account.id, review.name, review.starRating, text, ctx.clock.now(), Boolean(opts.sample)],
  );
  return r.rows[0] ?? null;
}

export async function handleReviewNotification(ctx: AppContext, p: { accountId: string; reviewName: string; notificationType: string }): Promise<void> {
  const account = await getAccount(ctx, p.accountId);
  if (!account || !isServiceable(account)) return;
  const token = await googleAccessToken(ctx, account);
  let review: GoogleReview;
  try {
    review = await ctx.adapters.google.getReview(token, p.reviewName);
  } catch (e) {
    if ((e as { status?: number }).status === 404) return; // review was removed
    throw e;
  }

  const existing = await ctx.db.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE account_id = $1 AND review_name = $2`, [account.id, review.name]);
  const draft = existing.rows[0];
  if (draft && p.notificationType === "UPDATED_REVIEW") return refreshDraft(ctx, account, draft, review, token);
  // A retry of this job after the draft was saved but before it was routed: route it now (routing is idempotent).
  if (draft?.status === "queued") return routeNewDraft(ctx, account, draft, review);

  const created = await draftForReview(ctx, account, review, token);
  if (created) await routeNewDraft(ctx, account, created, review);
}

/** Only 4 and 5 star reviews with no written comment, and only for owners who ticked the auto-reply box. */
export function autoReplyEligible(account: Account, review: GoogleReview): boolean {
  return Boolean(account.auto_reply_at) && review.starRating >= 4 && !review.comment.trim();
}

/** A new draft either goes in line for the owner or, when they opted in and the review qualifies, is posted straight away. */
async function routeNewDraft(ctx: AppContext, account: Account, draft: ReviewDraft, review: GoogleReview): Promise<void> {
  if (autoReplyEligible(account, review) && draft.draft_text) {
    // The auto-approval and the job that posts it commit together.
    const approved = await inTx(ctx, async (tc) => {
      const upd = await tc.db.query(
        `UPDATE review_drafts SET status = 'approved', decision = 'auto', final_text = draft_text, decided_at = $2 WHERE id = $1 AND status = 'queued'`,
        [draft.id, ctx.clock.now()],
      );
      if (upd.rowCount) await enqueue(tc, "review.post_reply", { draftId: draft.id });
      return upd.rowCount > 0;
    });
    if (approved) return;
  }
  await enqueue(ctx, "review.prompt_next", { accountId: account.id });
}

/**
 * The reviewer edited their review (often changing the stars) before the owner answered.
 * Redraft for the new text; if it was already texted, text the new version. A reply the
 * owner already approved or posted is left alone.
 */
async function refreshDraft(ctx: AppContext, account: Account, draft: ReviewDraft, review: GoogleReview, token: string): Promise<void> {
  if (!["queued", "awaiting"].includes(draft.status)) return;
  // A reply Google rejected is still shown on the review; that isn't "answered elsewhere".
  if (review.reply && review.reply.state !== "REJECTED" && draft.reply_state !== "REJECTED") {
    // Answered in Google's own app meanwhile.
    await inTx(ctx, async (tc) => {
      await tc.db.query(`UPDATE review_drafts SET status = 'skipped', decision = 'replied_elsewhere' WHERE id = $1 AND status IN ('queued', 'awaiting')`, [draft.id]);
      await enqueue(tc, "review.prompt_next", { accountId: account.id });
    });
    return;
  }
  await storeReview(ctx, account.id, review);
  const text = await draftOrEmpty(ctx, account, review, token);
  if (draft.status === "awaiting" && draft.pending_edit) {
    // The owner already texted their own wording and we read it back. Keep it: they may still want it,
    // but the review changed under them, so ask again with the new review in front of them.
    await keepOwnerWordingAfterUpdate(ctx, account, draft, review, text);
    return;
  }
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query<ReviewDraft>(
      `UPDATE review_drafts SET draft_text = $2, star_rating = $3, pending_edit = NULL, yes_confirm_asked_at = NULL,
         status = CASE WHEN status = 'awaiting' THEN 'queued' ELSE status END
       WHERE id = $1 AND status IN ('queued', 'awaiting') RETURNING *`,
      [draft.id, text, review.starRating],
    );
    // Putting an awaiting draft back in line means it is texted again with the new wording.
    if (upd.rows[0]) await enqueue(tc, "review.prompt_next", { accountId: account.id, updated: true });
  });
}

async function keepOwnerWordingAfterUpdate(ctx: AppContext, account: Account, draft: ReviewDraft, review: GoogleReview, newDraft: string): Promise<void> {
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);
  await ctx.db.tx(async (t) => {
    const upd = await t.query(
      `UPDATE review_drafts SET draft_text = $2, star_rating = $3, yes_confirm_asked_at = NULL, prompted_at = $4, expires_at = $5
       WHERE id = $1 AND status = 'awaiting' AND pending_edit IS NOT NULL RETURNING id`,
      [draft.id, newDraft, review.starRating, now, expiresAt],
    );
    if (!upd.rowCount) return;
    const who = reviewerShortName(review.reviewerName);
    const excerpt = review.comment ? `: "${clip(stripContactsAndLinks(review.comment), 160)}"` : " (no comment, stars only)";
    await sendToOwner(ctx, account, {
      kind: "review_prompt",
      body: `${capitalize(who)} updated their review, now ${review.starRating} stars${excerpt}\n\nYour reply hasn't been posted yet: "${draft.pending_edit}"\n\nReply YES to post it as is, or text a different reply.`,
      containsApiContent: true,
      db: t,
    });
    await enqueue(ctx, "review.expire", { draftId: draft.id }, { runAt: expiresAt, db: t });
  });
}

/** If nothing is waiting on the owner, text them the oldest queued draft. The pick, the text and its expiry commit together. */
export async function promptNext(ctx: AppContext, accountId: string, opts: { updated?: boolean } = {}): Promise<void> {
  const account = await requireAccount(ctx, accountId);
  if (!isServiceable(account)) return;
  const now = ctx.clock.now();
  if (inQuietHours(now, account.timezone)) {
    // Nobody wants a review draft at 3 a.m. Ask in the morning; the 48 hours start then.
    const at = nextSendableTime(now, account.timezone);
    await enqueue(ctx, "review.prompt_next", { accountId, updated: opts.updated }, { runAt: at, dedupeKey: `prompt_morning:${accountId}:${at.toISOString()}` });
    return;
  }
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);

  await ctx.db.tx(async (t) => {
    // Lock the account row so two prompt jobs can't both pick a draft.
    await t.query(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [accountId]);
    const waiting = await t.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'awaiting'`, [accountId]);
    if (waiting.rowCount) return;
    const next = await t.query<ReviewDraft>(
      `UPDATE review_drafts SET status = 'awaiting', prompted_at = $2, expires_at = $3, pending_edit = NULL, yes_confirm_asked_at = NULL
       WHERE id = (SELECT id FROM review_drafts WHERE account_id = $1 AND status = 'queued' ORDER BY created_at LIMIT 1)
       RETURNING *`,
      [accountId, now, expiresAt],
    );
    const draft = next.rows[0];
    if (!draft) return;

    const stored = await loadStoredReview(ctx, accountId, draft.review_name, t);
    if (!stored && draft.reply_state !== "REJECTED") {
      // The review's stored copy is gone (kept 30 days): it's too old to ask about now.
      await t.query(`UPDATE review_drafts SET status = 'expired', decision = 'stale', draft_text = '' WHERE id = $1`, [draft.id]);
      await enqueue(ctx, "review.prompt_next", { accountId }, { db: t });
      return;
    }
    const who = stored ? reviewerShortName(stored.reviewerName) : "a customer";
    let body: string;
    if (draft.reply_state === "REJECTED") {
      const reason = draft.reply_state_reason ? ` (${draft.reply_state_reason})` : "";
      body = `Google didn't accept the reply to ${who}'s review${reason}.\n\nText a new reply and I'll read it back before posting, or reply SKIP.`;
    } else {
      const excerpt = stored?.comment ? `: "${clip(stripContactsAndLinks(stored.comment), 160)}"` : " (no comment, stars only)";
      const lead = opts.updated ? `${capitalize(who)} updated their review, ${draft.star_rating} stars` : `New ${draft.star_rating}-star review from ${who}`;
      body = draft.draft_text
        ? `${lead}${excerpt}\n\nDraft reply: "${draft.draft_text}"\n\nReply YES to post it, SKIP to skip, or text your own reply.`
        : `${lead}${excerpt}\n\nI couldn't write a draft this time. Text the reply you'd like posted and I'll read it back first, or reply SKIP.`;
    }
    await sendToOwner(ctx, account, { kind: "review_prompt", body, containsApiContent: true, db: t });
    await enqueue(ctx, "review.expire", { draftId: draft.id }, { runAt: expiresAt, db: t });
  });
}


/**
 * Apply an owner's text to the draft waiting on them. Returns false when no draft is
 * waiting, so the caller can treat the text as something else.
 */
export async function hasAwaitingDraft(ctx: AppContext, accountId: string): Promise<boolean> {
  return (await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' LIMIT 1`, [accountId])).rowCount > 0;
}

export async function handleOwnerDecision(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  const r = await ctx.db.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' LIMIT 1`, [account.id]);
  const draft = r.rows[0];
  if (!draft) return false;
  const now = ctx.clock.now();
  const t = text.trim();
  const stored = await loadStoredReview(ctx, account.id, draft.review_name);
  const who = stored ? reviewerShortName(stored.reviewerName) : "the customer";

  // A tapback quotes our own text back. Never read it back as their reply or post it.
  if (isTapback(t)) {
    await sendToOwner(ctx, account, { kind: "info", body: "Reactions don't come through as a reply. Text YES to post the draft, SKIP to skip, or text your own reply." });
    return true;
  }

  const skip = isSkip(t);
  if (skip || isNo(t)) {
    if (draft.pending_edit && !skip) {
      // "No" to the read-back means "not that wording", not "skip the review".
      // Spell the draft out: it may have been rewritten since they saw it (the reviewer edited their review).
      const body = draft.draft_text
        ? `OK, I won't post that. Reply YES to post this draft instead: "${draft.draft_text}"\n\nOr reply SKIP to skip the review, or text a different reply.`
        : "OK, I won't post that. Text a different reply, or reply SKIP to skip the review.";
      await inTx(ctx, async (tc) => {
        await tc.db.query(`UPDATE review_drafts SET pending_edit = NULL WHERE id = $1`, [draft.id]);
        await sendToOwner(tc, account, { kind: "info", body, containsApiContent: Boolean(draft.draft_text) });
      });
      return true;
    }
    await inTx(ctx, async (tc) => {
      const upd = await tc.db.query(`UPDATE review_drafts SET status = 'skipped', decision = 'skip', decided_at = $2 WHERE id = $1 AND status = 'awaiting'`, [draft.id, now]);
      if (!upd.rowCount) return;
      await sendToOwner(tc, account, { kind: "info", body: "OK, skipped. That review won't get a reply from us." });
      await enqueue(tc, "review.prompt_next", { accountId: account.id });
    });
    return true;
  }

  if (isYes(t)) {
    if (!draft.pending_edit && !draft.draft_text) {
      await sendToOwner(ctx, account, { kind: "info", body: "There's no draft for this one. Text the reply you'd like posted, or reply SKIP." });
      return true;
    }
    if (draft.reply_state === "REJECTED" && !draft.pending_edit) {
      await sendToOwner(ctx, account, { kind: "info", body: "Google turned that reply down, so text the new wording you'd like posted, or reply SKIP." });
      return true;
    }
    // A YES that lands seconds after this draft went out was probably meant for the one before it.
    const justSent = draft.prompted_at && now.getTime() - draft.prompted_at.getTime() < LATE_YES_WINDOW_MS;
    if (justSent && !draft.pending_edit && !draft.yes_confirm_asked_at && (await decidedRecently(ctx, account.id, now))) {
      await ctx.db.query(`UPDATE review_drafts SET yes_confirm_asked_at = $2 WHERE id = $1`, [draft.id, now]);
      await sendToOwner(ctx, account, { kind: "info", body: `Just checking: post the new draft reply to ${who}'s review? Reply YES again to post it.`, containsApiContent: true });
      return true;
    }
    // Read the wording from the row as it is now, not as it was when this text arrived: their own
    // reply may have been read back a moment ago, and that is what YES then means.
    // The approval and the job that posts it commit together: an approved reply is never left unposted.
    await inTx(ctx, async (tc) => {
      const upd = await tc.db.query(
        `UPDATE review_drafts SET status = 'approved', decision = CASE WHEN pending_edit IS NOT NULL THEN 'edit' ELSE 'yes' END,
           final_text = COALESCE(pending_edit, draft_text), decided_at = $2, pending_edit = NULL
         WHERE id = $1 AND status = 'awaiting' AND COALESCE(pending_edit, draft_text) IS NOT NULL`,
        [draft.id, now],
      );
      if (upd.rowCount) await enqueue(tc, "review.post_reply", { draftId: draft.id });
    });
    return true;
  }

  if (t.length < 3) {
    await sendToOwner(ctx, account, { kind: "info", body: "Reply YES to post the draft, SKIP to skip, or text the reply you'd like posted." });
    return true;
  }
  if (t.length > MAX_READBACK_CHARS || Buffer.byteLength(t, "utf8") > MAX_REPLY_BYTES) {
    await sendToOwner(ctx, account, { kind: "info", body: `That reply is too long to read back by text. Text one under ${MAX_READBACK_CHARS.toLocaleString("en-US")} characters, or reply YES for the draft.` });
    return true;
  }
  // Their own wording: read it back and wait for YES. It is posted exactly as written.
  // Reading their words back is a new question to them, so it gets its own 48 hours.
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);
  await inTx(ctx, async (tc) => {
    const set = await tc.db.query(`UPDATE review_drafts SET pending_edit = $2, expires_at = GREATEST(expires_at, $3) WHERE id = $1 AND status = 'awaiting'`, [draft.id, t, expiresAt]);
    if (!set.rowCount) {
      // A YES got there first: never promise to post words that won't be posted.
      await sendToOwner(tc, account, { kind: "info", body: `Your YES came in first, so I'm posting the draft reply to ${who}'s review. You can change it later in the Google Maps app.`, containsApiContent: true });
      return;
    }
    await sendToOwner(tc, account, {
      kind: "info",
      body: `I'll post this as your reply to ${who}: "${t}"\n\nReply YES to post it, NO to keep the original draft, or text a different reply.${mentionsOptOut(t) ? " If you meant you want these texts to stop, reply STOP and I'll cancel your account." : ""}`,
      containsApiContent: who !== "the customer" && who !== "a customer",
    });
    if (!draft.expires_at || draft.expires_at.getTime() < expiresAt.getTime()) await enqueue(tc, "review.expire", { draftId: draft.id }, { runAt: expiresAt });
  });
  return true;
}

/** A YES with nothing waiting, sent soon after a draft expired: say so, rather than "got it". */
export async function yesAfterExpiry(ctx: AppContext, account: Account): Promise<boolean> {
  const r = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'expired' AND decision = 'timeout' AND decided_at > $2 LIMIT 1`, [
    account.id,
    new Date(ctx.clock.now().getTime() - DAY),
  ]);
  if (!r.rowCount) return false;
  await sendToOwner(ctx, account, { kind: "info", body: "That draft reply expired after 48 hours, so nothing was posted. You can still reply to the review in the Google Maps app." });
  return true;
}

// Includes an expiry: a YES meant for a draft that just timed out must not approve the next one unread.
async function decidedRecently(ctx: AppContext, accountId: string, now: Date): Promise<boolean> {
  const r = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND decided_at > $2 AND decision IN ('yes', 'edit', 'timeout') LIMIT 1`, [
    accountId,
    new Date(now.getTime() - 10 * 60_000),
  ]);
  return r.rowCount > 0;
}

async function loadDraft(ctx: AppContext, id: string): Promise<ReviewDraft | null> {
  const r = await ctx.db.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

export async function postReply(ctx: AppContext, draftId: string, job: Job): Promise<void> {
  const draft = await loadDraft(ctx, draftId);
  // 'posting' means an earlier attempt may have reached Google before the worker died.
  if (!draft || !["approved", "posting"].includes(draft.status) || !draft.final_text) return;
  const account = await requireAccount(ctx, draft.account_id);
  // Lost Google access after the owner approved: keep the approval and post once they reconnect.
  if (waitingOnGoogle(account)) throw new GoogleDisconnectedError();
  if (!isServiceable(account)) {
    await ctx.db.query(`UPDATE review_drafts SET status = 'failed', error = 'account not active' WHERE id = $1`, [draftId]);
    return;
  }
  const stored = await loadStoredReview(ctx, account.id, draft.review_name);
  const who = stored ? reviewerShortName(stored.reviewerName) : "the customer";
  try {
    const token = await googleAccessToken(ctx, account);
    let current: GoogleReview;
    try {
      current = await ctx.adapters.google.getReview(token, draft.review_name);
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e;
      await settleDraft(ctx, account, draftId, `status = 'skipped', error = 'review removed'`, { kind: "info", body: `${capitalize(who)}'s review was removed from Google, so there's nothing to reply to.` });
      return;
    }
    const ours = current.reply?.comment?.trim() === draft.final_text.trim();
    // Google's live state decides: if the owner replaced a rejected reply in Google's app, theirs stands.
    if (current.reply && !ours && current.reply.state !== "REJECTED") {
      // Someone replied in Google's own app meanwhile; never overwrite it.
      await settleDraft(ctx, account, draftId, `status = 'skipped', error = 'already replied on Google'`, { kind: "info", body: `${capitalize(who)}'s review already has a reply on Google, so I left it as it is.` });
      return;
    }
    let state = current.reply?.state;
    if (!ours) {
      // Only from approved or posting: a second run of this job that finished meanwhile must not be undone and announced again.
      const mark = await ctx.db.query(`UPDATE review_drafts SET status = 'posting' WHERE id = $1 AND status IN ('approved', 'posting')`, [draftId]);
      if (!mark.rowCount) return;
      state = (await ctx.adapters.google.updateReply(token, draft.review_name, draft.final_text)).state;
    }
    // Google policy: tell the owner about every change we make, in its own notice. The notice commits
    // with the status change, so a crash right after posting can't lose it or send it twice.
    const body =
      draft.decision === "auto"
        ? `Auto-reply: posted "${draft.final_text}" on ${who}'s ${draft.star_rating ?? 5}-star review (stars only, no comment). Text AUTO OFF to stop auto-replies.`
        : `Posted your reply to ${who}'s review on Google.`;
    const now = ctx.clock.now();
    await inTx(ctx, async (tc) => {
      const upd = await tc.db.query(
        `UPDATE review_drafts SET status = 'posted', posted_at = $2, reply_state = $3, reply_state_reason = NULL, error = NULL WHERE id = $1 AND status IN ('approved', 'posting')`,
        [draftId, now, state ?? "PENDING"],
      );
      if (!upd.rowCount) return; // another attempt already finished it
      await sendToOwner(tc, account, { kind: "reply_posted", body, containsApiContent: true });
      await enqueue(tc, "review.check_state", { draftId, attempt: 1 }, { runAt: new Date(now.getTime() + 15 * 60_000) });
      await enqueue(tc, "review.prompt_next", { accountId: account.id });
    });
  } catch (e) {
    if (job.attempts < job.max_attempts || e instanceof GoogleDisconnectedError) throw e; // retry, or wait for a reconnect
    await settleDraft(ctx, account, draftId, `status = 'failed', error = $2`, {
      kind: "reply_failed",
      body: `I couldn't post your reply to ${who}'s review because Google kept returning an error. You can reply to it in the Google Maps app instead.`,
    }, [(e as Error).message.slice(0, 500)]);
  }
}

/** End a draft that was on its way to Google, tell the owner why, and move on to the next: all in one transaction. */
async function settleDraft(ctx: AppContext, account: Account, draftId: string, set: string, notice: { kind: OutboundKind; body: string }, params: unknown[] = []): Promise<void> {
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query(`UPDATE review_drafts SET ${set} WHERE id = $1 AND status IN ('approved', 'posting')`, [draftId, ...params]);
    if (!upd.rowCount) return;
    await sendToOwner(tc, account, { ...notice, containsApiContent: true });
    await enqueue(tc, "review.prompt_next", { accountId: account.id });
  });
}

/** Google moderates replies (usually within 10 minutes). Watch for a rejection and tell the owner. */
export async function checkReplyState(ctx: AppContext, draftId: string, attempt: number): Promise<void> {
  const draft = await loadDraft(ctx, draftId);
  if (!draft || draft.status !== "posted") return;
  const account = await requireAccount(ctx, draft.account_id);
  if (!isServiceable(account)) return;
  const token = await googleAccessToken(ctx, account);
  let review: GoogleReview;
  try {
    review = await ctx.adapters.google.getReview(token, draft.review_name);
  } catch (e) {
    if ((e as { status?: number }).status === 404) return;
    throw e;
  }
  const state = review.reply?.state;
  if (state === "APPROVED") {
    await ctx.db.query(`UPDATE review_drafts SET reply_state = 'APPROVED' WHERE id = $1`, [draftId]);
    return;
  }
  if (state === "REJECTED") {
    const now = ctx.clock.now();
    await inTx(ctx, async (tc) => {
      // Put it back in line so the owner can text new wording (or SKIP). If nothing else is waiting on them,
      // the next prompt is the rejection text. If another draft is, they hear about the rejection now.
      const upd = await tc.db.query(
        `UPDATE review_drafts SET status = 'queued', reply_state = 'REJECTED', reply_state_reason = $2, decision = NULL, final_text = NULL WHERE id = $1 AND status = 'posted'`,
        [draftId, review.reply?.policyReason ?? null],
      );
      if (!upd.rowCount) return;
      await enqueue(tc, "review.rejected_notice", { draftId }, { runAt: inQuietHours(now, account.timezone) ? nextSendableTime(now, account.timezone) : now });
      await enqueue(tc, "review.prompt_next", { accountId: account.id });
    });
    return;
  }
  // Still pending (or Google didn't say): check again with growing gaps, for about a day.
  if (attempt < 7) {
    const delay = 15 * 60_000 * 2 ** attempt;
    await enqueue(ctx, "review.check_state", { draftId, attempt: attempt + 1 }, { runAt: new Date(ctx.clock.now().getTime() + delay) });
  }
}

/**
 * Daily safety net: Pub/Sub can drop or delay a notification. Draft any recent unanswered
 * review we have no draft for. Only reviews newer than the owner's consent, so turning the
 * service on never floods them with old reviews (setup sends one sample draft on purpose).
 */
export async function reconcileReviews(ctx: AppContext, accountId: string): Promise<number> {
  const account = await getAccount(ctx, accountId);
  if (!account || !isServiceable(account) || !account.consent_at) return 0;
  const now = ctx.clock.now();
  const since = Math.max(account.consent_at.getTime(), now.getTime() - RECONCILE_LOOKBACK_DAYS * DAY);
  const token = await googleAccessToken(ctx, account);
  const { reviews } = await reviewsChangedSince(ctx, account, token, new Date(since));
  let created = 0;
  for (const review of reviews) {
    if (review.reply || review.createTime.getTime() < since) continue;
    const draft = await draftForReview(ctx, account, review, token);
    if (!draft) continue;
    created++;
    await routeNewDraft(ctx, account, draft, review);
  }
  return created;
}

export async function expireDraft(ctx: AppContext, draftId: string): Promise<void> {
  const now = ctx.clock.now();
  await inTx(ctx, async (tc) => {
    const r = await tc.db.query<{ account_id: string }>(
      `UPDATE review_drafts SET status = 'expired', decision = 'timeout', decided_at = $2, pending_edit = NULL
       WHERE id = $1 AND status = 'awaiting' AND expires_at <= $2 RETURNING account_id`,
      [draftId, now],
    );
    // No nagging: an unanswered draft is dropped quietly, and the next one (if any) goes out.
    if (r.rows[0]) await enqueue(tc, "review.prompt_next", { accountId: r.rows[0].account_id });
  });
}

/**
 * Google rejected a posted reply while another draft was waiting on the owner. Tell them now, so the
 * rejection doesn't sit unseen behind that draft for up to two days. If nothing else is waiting by now,
 * the re-ask itself carries the news, and this sends nothing.
 */
export async function sendRejectedNotice(ctx: AppContext, draftId: string): Promise<void> {
  const draft = await loadDraft(ctx, draftId);
  if (!draft || draft.status !== "queued" || draft.reply_state !== "REJECTED") return;
  const account = await requireAccount(ctx, draft.account_id);
  if (!isServiceable(account)) return;
  const stored = await loadStoredReview(ctx, account.id, draft.review_name);
  const who = stored ? reviewerShortName(stored.reviewerName) : "a customer";
  const reason = draft.reply_state_reason ? ` (${draft.reply_state_reason})` : "";
  await inTx(ctx, async (tc) => {
    const waiting = await tc.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' AND id <> $2`, [account.id, draftId]);
    if (!waiting.rowCount) return;
    await sendToOwner(tc, account, {
      kind: "reply_rejected",
      body: `Google didn't accept your reply to ${who}'s review${reason}, so it isn't showing. I'll ask you for new wording after you answer the draft I sent before.`,
      containsApiContent: true,
      once: `rejected:${draftId}:${draft.posted_at?.getTime() ?? 0}`,
    });
  });
}

/** Safety net for the scheduler: expire anything past its window even if its job was lost. */
export async function expireOverdue(ctx: AppContext): Promise<void> {
  const r = await ctx.db.query<{ id: string }>(`SELECT id FROM review_drafts WHERE status = 'awaiting' AND expires_at <= $1`, [ctx.clock.now()]);
  for (const row of r.rows) await expireDraft(ctx, row.id);
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
