import type { GoogleReview, StarRating } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { HOUR } from "../lib/time.js";
import { enqueue, type Job } from "../queue/queue.js";
import { type Account, businessName, firstName, getAccount, googleAccessToken, isServiceable, requireAccount } from "./accounts.js";
import { sendToOwner } from "./messaging.js";

/**
 * New review → LLM draft → texted to the owner → YES posts it, any other text is
 * posted as written, SKIP drops it, no answer in 48 hours drops it.
 *
 * Only one draft per account waits on the owner at a time, so a one-word answer is
 * never ambiguous. Others queue behind it in order.
 */
export type ReviewDraft = {
  id: string;
  account_id: string;
  review_name: string;
  star_rating: StarRating;
  draft_text: string;
  final_text: string | null;
  status: "queued" | "awaiting" | "approved" | "posted" | "skipped" | "expired" | "failed" | "rejected";
  decision: string | null;
  reply_state: string | null;
  reply_state_reason: string | null;
  created_at: Date;
  prompted_at: Date | null;
  expires_at: Date | null;
};

const MAX_REPLY_BYTES = 4096;

type StoredReview = { reviewerName: string; comment: string; starRating: StarRating; createTime: string };

async function storeReview(ctx: AppContext, accountId: string, review: GoogleReview): Promise<void> {
  const data: StoredReview = { reviewerName: review.reviewerName, comment: review.comment, starRating: review.starRating, createTime: review.createTime.toISOString() };
  await ctx.db.query(
    `INSERT INTO api_content (account_id, kind, ref, data, fetched_at) VALUES ($1, 'review', $2, $3::jsonb, $4)
     ON CONFLICT (account_id, kind, ref) DO UPDATE SET data = EXCLUDED.data, fetched_at = EXCLUDED.fetched_at`,
    [accountId, review.name, JSON.stringify(data), ctx.clock.now()],
  );
}

async function loadStoredReview(ctx: AppContext, accountId: string, reviewName: string): Promise<StoredReview | null> {
  const r = await ctx.db.query<{ data: StoredReview }>(`SELECT data FROM api_content WHERE account_id = $1 AND kind = 'review' AND ref = $2`, [accountId, reviewName]);
  return r.rows[0]?.data ?? null;
}

/** The owner's own recent replies, fetched live each time and never stored, to set the voice. */
async function pastReplies(ctx: AppContext, account: Account, token: string): Promise<string[]> {
  const { reviews } = await ctx.adapters.google.listReviews(token, account.google_account_name!, account.google_location_id!, 50);
  return reviews
    .map((r) => r.reply?.comment)
    .filter((c): c is string => Boolean(c))
    .slice(0, 10);
}

export async function draftForReview(ctx: AppContext, account: Account, review: GoogleReview, token: string): Promise<ReviewDraft | null> {
  if (review.reply) return null; // already answered (maybe by the owner in Google's own app)
  const existing = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND review_name = $2`, [account.id, review.name]);
  if (existing.rowCount) return null;

  await storeReview(ctx, account.id, review);
  let text = await ctx.adapters.llm.draftReviewReply({
    businessName: businessName(account),
    ownerFirstName: firstName(account.owner_name),
    starRating: review.starRating,
    reviewerFirstName: firstName(review.reviewerName),
    reviewText: review.comment,
    pastReplies: await pastReplies(ctx, account, token),
  });
  text = truncateBytes(text.trim(), MAX_REPLY_BYTES);

  const r = await ctx.db.query<ReviewDraft>(
    `INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at)
     VALUES ($1, $2, $3, $4, 'queued', $5)
     ON CONFLICT (account_id, review_name) DO NOTHING RETURNING *`,
    [account.id, review.name, review.starRating, text, ctx.clock.now()],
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
  const draft = await draftForReview(ctx, account, review, token);
  if (draft) await enqueue(ctx, "review.prompt_next", { accountId: account.id });
}

/** If nothing is waiting on the owner, text them the oldest queued draft. */
export async function promptNext(ctx: AppContext, accountId: string): Promise<void> {
  const account = await requireAccount(ctx, accountId);
  if (!isServiceable(account)) return;
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);

  const draft = await ctx.db.tx(async (t) => {
    // Lock the account row so two prompt jobs can't both pick a draft.
    await t.query(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [accountId]);
    const waiting = await t.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'awaiting'`, [accountId]);
    if (waiting.rowCount) return null;
    const next = await t.query<ReviewDraft>(
      `UPDATE review_drafts SET status = 'awaiting', prompted_at = $2, expires_at = $3
       WHERE id = (SELECT id FROM review_drafts WHERE account_id = $1 AND status = 'queued' ORDER BY created_at LIMIT 1)
       RETURNING *`,
      [accountId, now, expiresAt],
    );
    return next.rows[0] ?? null;
  });
  if (!draft) return;

  const stored = await loadStoredReview(ctx, accountId, draft.review_name);
  const who = stored ? shortName(stored.reviewerName) : "a customer";
  let body: string;
  if (draft.reply_state === "REJECTED") {
    const reason = draft.reply_state_reason ? ` (${draft.reply_state_reason})` : "";
    body = `Google didn't accept the reply to ${who}'s review${reason}.\n\nText a new reply and I'll post it, or reply SKIP.`;
  } else {
    const excerpt = stored?.comment ? `: "${clip(stored.comment, 160)}"` : " (no comment, stars only)";
    body = `New ${draft.star_rating}★ review from ${who}${excerpt}\n\nDraft reply: "${draft.draft_text}"\n\nReply YES to post it, SKIP to skip, or text your own reply.`;
  }
  await sendToOwner(ctx, account, { kind: "review_prompt", body, containsApiContent: true });
  await enqueue(ctx, "review.expire", { draftId: draft.id }, { runAt: expiresAt });
}

const YES = /^(y|yes|yep|yeah|yup|ok|okay|post|post it|send|send it|sure|approve|👍)[.!]*$/i;
const SKIP = /^(skip|no|n|nope|nah|pass|don'?t post)[.!]*$/i;

/**
 * Apply an owner's text to the draft waiting on them. Returns false when no draft is
 * waiting, so the caller can treat the text as something else.
 */
export async function handleOwnerDecision(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  const r = await ctx.db.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' LIMIT 1`, [account.id]);
  const draft = r.rows[0];
  if (!draft) return false;
  const now = ctx.clock.now();
  const t = text.trim();

  if (SKIP.test(t)) {
    await ctx.db.query(`UPDATE review_drafts SET status = 'skipped', decision = 'skip', decided_at = $2 WHERE id = $1`, [draft.id, now]);
    await sendToOwner(ctx, account, { kind: "info", body: "OK, skipped. That review won't get a reply from us." });
    await enqueue(ctx, "review.prompt_next", { accountId: account.id });
    return true;
  }

  let finalText: string;
  let decision: "yes" | "edit";
  if (YES.test(t)) {
    if (draft.reply_state === "REJECTED") {
      await sendToOwner(ctx, account, { kind: "info", body: "Google turned that reply down, so text the new wording you'd like posted, or reply SKIP." });
      return true;
    }
    finalText = draft.draft_text;
    decision = "yes";
  } else {
    if (t.length < 3) {
      await sendToOwner(ctx, account, { kind: "info", body: "Reply YES to post the draft, SKIP to skip, or text the reply you'd like posted." });
      return true;
    }
    if (Buffer.byteLength(t, "utf8") > MAX_REPLY_BYTES) {
      await sendToOwner(ctx, account, { kind: "info", body: "That reply is longer than Google allows. Text a shorter one, or reply YES for the draft." });
      return true;
    }
    finalText = t; // edits are posted exactly as written
    decision = "edit";
  }

  const upd = await ctx.db.query(
    `UPDATE review_drafts SET status = 'approved', decision = $2, final_text = $3, decided_at = $4 WHERE id = $1 AND status = 'awaiting'`,
    [draft.id, decision, finalText, now],
  );
  if (upd.rowCount) await enqueue(ctx, "review.post_reply", { draftId: draft.id });
  return true;
}

async function loadDraft(ctx: AppContext, id: string): Promise<ReviewDraft | null> {
  const r = await ctx.db.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

export async function postReply(ctx: AppContext, draftId: string, job: Job): Promise<void> {
  const draft = await loadDraft(ctx, draftId);
  if (!draft || draft.status !== "approved" || !draft.final_text) return;
  const account = await requireAccount(ctx, draft.account_id);
  if (!isServiceable(account)) {
    await ctx.db.query(`UPDATE review_drafts SET status = 'failed', error = 'account not active' WHERE id = $1`, [draftId]);
    return;
  }
  const stored = await loadStoredReview(ctx, account.id, draft.review_name);
  const who = stored ? shortName(stored.reviewerName) : "the customer";
  try {
    const token = await googleAccessToken(ctx, account);
    const current = await ctx.adapters.google.getReview(token, draft.review_name);
    if (current.reply && draft.reply_state !== "REJECTED") {
      // Someone replied in Google's own app meanwhile; never overwrite it.
      await ctx.db.query(`UPDATE review_drafts SET status = 'skipped', error = 'already replied on Google' WHERE id = $1`, [draftId]);
      await sendToOwner(ctx, account, { kind: "info", body: `${who}'s review already has a reply on Google, so I left it as it is.` });
      await enqueue(ctx, "review.prompt_next", { accountId: account.id });
      return;
    }
    const res = await ctx.adapters.google.updateReply(token, draft.review_name, draft.final_text);
    const now = ctx.clock.now();
    await ctx.db.query(`UPDATE review_drafts SET status = 'posted', posted_at = $2, reply_state = $3, reply_state_reason = NULL, error = NULL WHERE id = $1`, [
      draftId,
      now,
      res.state ?? "PENDING",
    ]);
  } catch (e) {
    if (job.attempts < job.max_attempts) throw e; // let the queue retry
    await ctx.db.query(`UPDATE review_drafts SET status = 'failed', error = $2 WHERE id = $1`, [draftId, (e as Error).message]);
    await sendToOwner(ctx, account, { kind: "reply_failed", body: `I couldn't post your reply to ${who}'s review because Google kept returning an error. You can reply to it in the Google Maps app instead.` });
    await enqueue(ctx, "review.prompt_next", { accountId: account.id });
    return;
  }
  // Google policy: tell the owner about every change we make, in its own notice.
  await sendToOwner(ctx, account, { kind: "reply_posted", body: `Posted your reply to ${who}'s review on Google.` });
  await enqueue(ctx, "review.check_state", { draftId, attempt: 1 }, { runAt: new Date(ctx.clock.now().getTime() + 15 * 60_000) });
  await enqueue(ctx, "review.prompt_next", { accountId: account.id });
}

/** Google moderates replies (usually within 10 minutes). Watch for a rejection and tell the owner. */
export async function checkReplyState(ctx: AppContext, draftId: string, attempt: number): Promise<void> {
  const draft = await loadDraft(ctx, draftId);
  if (!draft || draft.status !== "posted") return;
  const account = await requireAccount(ctx, draft.account_id);
  if (account.status === "deleted" || !account.google_refresh_token_enc) return;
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
    // Put it back in line so the owner can text new wording (or SKIP).
    await ctx.db.query(
      `UPDATE review_drafts SET status = 'queued', reply_state = 'REJECTED', reply_state_reason = $2, decision = NULL, final_text = NULL WHERE id = $1`,
      [draftId, review.reply?.policyReason ?? null],
    );
    await enqueue(ctx, "review.prompt_next", { accountId: account.id });
    return;
  }
  // Still pending (or Google didn't say): check again with growing gaps, for about a day.
  if (attempt < 7) {
    const delay = 15 * 60_000 * 2 ** attempt;
    await enqueue(ctx, "review.check_state", { draftId, attempt: attempt + 1 }, { runAt: new Date(ctx.clock.now().getTime() + delay) });
  }
}

export async function expireDraft(ctx: AppContext, draftId: string): Promise<void> {
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ account_id: string }>(
    `UPDATE review_drafts SET status = 'expired', decision = 'timeout', decided_at = $2
     WHERE id = $1 AND status = 'awaiting' AND expires_at <= $2 RETURNING account_id`,
    [draftId, now],
  );
  // No nagging: an unanswered draft is dropped quietly, and the next one (if any) goes out.
  if (r.rows[0]) await enqueue(ctx, "review.prompt_next", { accountId: r.rows[0].account_id });
}

/** Safety net for the scheduler: expire anything past its window even if its job was lost. */
export async function expireOverdue(ctx: AppContext): Promise<void> {
  const r = await ctx.db.query<{ id: string }>(`SELECT id FROM review_drafts WHERE status = 'awaiting' AND expires_at <= $1`, [ctx.clock.now()]);
  for (const row of r.rows) await expireDraft(ctx, row.id);
}

function shortName(full: string): string {
  const parts = full.trim().split(/\s+/);
  if (parts.length < 2) return parts[0] || "a customer";
  return `${parts[0]} ${parts[parts.length - 1]![0]}.`;
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= n ? one : `${one.slice(0, n - 1).trimEnd()}…`;
}

function truncateBytes(s: string, max: number): string {
  if (Buffer.byteLength(s, "utf8") <= max) return s;
  let out = s;
  while (Buffer.byteLength(out, "utf8") > max) out = out.slice(0, -1);
  return out;
}
