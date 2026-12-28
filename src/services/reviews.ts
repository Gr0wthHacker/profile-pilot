import { type DraftInput, type DraftOutput, type GoogleReview, LlmDeclinedError, type StarRating } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import type { Db } from "../db/db.js";
import { type DraftProblem, draftProblems, plainReply, PROBLEM_ADVICE, SERIOUS } from "../lib/draft-check.js";
import { looksLikeLateReply, soundsLikeAReply } from "../lib/owner-talk.js";
import { guessLanguage, languageName } from "../lib/language.js";
import { RetryAfterError } from "../lib/http.js";
import { catchUpWord, changeRequest, isBareChange, isLooseYes, isNo, isSkip, isSkipAll, isTapback, isYes, mentionsOptOut, ownWording, saysPost } from "../lib/replies.js";
import { clip, clipSentence, fitsSms, hasContact, publicText, reviewerFirstName, reviewerShortName, splitTranslation, stripContactsAndLinks, toSmsText, truncateBytes } from "../lib/text.js";
import { DAY, HOUR, inQuietHours, nextSendableTime } from "../lib/time.js";
import { enqueue, type Job } from "../queue/queue.js";
import { alertOnce } from "./alerting.js";
import { type Account, businessName, firstName, getAccount, GoogleDisconnectedError, googleAccessToken, isServiceable, requireAccount, waitingOnGoogle } from "./accounts.js";
import { newestText, type OutboundKind, sendToOwner } from "./messaging.js";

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
  catch_up: boolean;
  onboarding_sample: boolean;
  bumped_at: Date | null;
  pending_edit_at: Date | null;
};

export const MAX_REPLY_BYTES = 4096;
/** Drafts are texted, so keep them near two SMS segments. */
const MAX_DRAFT_CHARS = 320;
/** Longer own-wording replies are refused: carriers won't deliver a read-back of more than 10 segments. */
const MAX_READBACK_CHARS = 1300;
/** A phone splits a long text in two. A second part this soon after a long first part belongs to it. */
const SPLIT_TEXT_WINDOW_MS = 45_000;
const SPLIT_TEXT_MIN_CHARS = 140;
/** A review of 1 or 2 stars doesn't wait behind a happy one that has gone unanswered this long. */
const BUMP_AFTER_MS = 2 * HOUR;
/** This many 1-star reviews in a day looks like an attack rather than a bad week. */
const BURST_ONE_STARS = 4;
/** A YES this soon after a new draft was texted may have been meant for the previous one. */
const LATE_YES_WINDOW_MS = 90_000;
/** A review older than this isn't called new when its draft goes out. */
const NOT_NEW_AFTER_MS = 14 * DAY;
/** How far back the daily check looks for reviews Pub/Sub never told us about. */
const RECONCILE_LOOKBACK_DAYS = 14;

type StoredReview = {
  reviewerName: string;
  comment: string;
  starRating: StarRating;
  createTime: string;
  /** For a review that isn't in English: its language, and what it and our draft say. */
  language?: string;
  english?: string;
  draftEnglish?: string;
};

async function storeReview(ctx: AppContext, accountId: string, review: GoogleReview, draft?: DraftOutput): Promise<void> {
  const { original, english } = splitTranslation(review.comment);
  const language = draft?.language ?? guessLanguage(original) ?? undefined;
  const foreign = Boolean(language && language !== "en" && original);
  const data: StoredReview = {
    reviewerName: review.reviewerName,
    comment: original,
    starRating: review.starRating,
    createTime: review.createTime.toISOString(),
    ...(foreign ? { language, english: draft?.reviewEnglish ?? english, draftEnglish: draft?.replyEnglish } : {}),
  };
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

/** Did the reviewer change the words or the stars since we last read it? */
function reviewChanged(stored: StoredReview, now: GoogleReview): boolean {
  const same = (s: string) => splitTranslation(s).original.replace(/\s+/g, " ").trim();
  return stored.starRating !== now.starRating || same(stored.comment) !== same(now.comment);
}

/**
 * The review with Google's verdict on its reply. Google's docs: reviews.get "doesn't currently return the
 * reviewReplyState or policyViolation fields", only the list does, so look it up there.
 */
async function withReplyState(ctx: AppContext, account: Account, token: string, review: GoogleReview): Promise<GoogleReview> {
  if (!review.reply || review.reply.state) return review;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_REVIEW_PAGES; page++) {
    const r = await ctx.adapters.google.listReviews(token, account.google_account_name!, account.google_location_id!, 50, pageToken);
    const hit = r.reviews.find((x) => x.name === review.name);
    if (hit) return hit;
    if (!r.nextPageToken) break;
    pageToken = r.nextPageToken;
  }
  return review;
}

/** Google's reason codes in words that follow "Google didn't accept the reply". Newer codes fall back to plain English. */
const POLICY_WORDS: Record<string, string> = {
  PERSONAL_INFO: "it has personal information in it",
  PRIVACY: "it has personal information in it",
  ADVERTISING_AND_SOLICITATION: "it reads like advertising",
  OBSCENITY_AND_PROFANITY: "it has swearing in it",
  OFFENSIVE: "Google found it offensive",
  HARASSMENT: "Google read it as harassment",
  OFF_TOPIC: "it isn't about the review",
  GIBBERISH_AND_REPETITIVE: "it's too much like other replies",
  REPETITIVE: "it's too much like other replies",
  UNCLEAR: "Google couldn't make sense of it",
};

function policyReasonText(code: string | undefined): string | null {
  if (!code) return null;
  if (POLICY_WORDS[code]) return POLICY_WORDS[code];
  if (!/^[A-Z][A-Z_]+$/.test(code)) return code;
  if (/SUSPENDED|RESTRICTED|DISABLED|VERIFICATION|INELIGIBLE|OWNERSHIP|EDITING/.test(code)) return "there's a problem with your Google profile itself, so check it in the Google Maps app";
  return code.toLowerCase().replace(/_/g, " ");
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

/**
 * One draft that passes the checks in draft-check.ts, asking again once if the first doesn't.
 * If the model keeps breaking a serious rule, the owner gets a plain reply that promises nothing.
 */
async function writeDraft(ctx: AppContext, account: Account, review: GoogleReview, token: string): Promise<DraftOutput> {
  const { original } = splitTranslation(review.comment);
  const past = await pastReplies(ctx, account, token, review.name);
  const input: DraftInput = {
    businessName: businessName(account),
    ownerFirstName: firstName(account.owner_name),
    starRating: review.starRating,
    reviewerFirstName: reviewerFirstName(review.reviewerName),
    reviewText: original,
    pastReplies: past,
  };
  let usable: DraftOutput | null = null;
  let problems: DraftProblem[] = [];
  for (let i = 0; i < 2; i++) {
    let out: DraftOutput;
    try {
      out = await ctx.adapters.llm.draftReviewReply(input);
    } catch (e) {
      if (!(e instanceof LlmDeclinedError) || input.textWithheld) throw e;
      // Asking the same thing again gets the same answer. Without the review's text it can still write something neutral.
      input.reviewText = "";
      input.textWithheld = true;
      continue;
    }
    const reply = out.reply.trim().replace(/^["“](.*)["”]$/s, "$1").trim();
    problems = draftProblems({ reply, reviewText: input.textWithheld ? "" : original, starRating: review.starRating, pastReplies: past, maxChars: MAX_DRAFT_CHARS, businessName: businessName(account) });
    if (!problems.some((p) => SERIOUS.has(p))) usable = { ...out, reply: truncateBytes(clipSentence(reply, MAX_DRAFT_CHARS), MAX_REPLY_BYTES) };
    if (!problems.length) return usable!;
    input.fix = problems.map((p) => PROBLEM_ADVICE[p]);
  }
  if (usable) return usable;
  ctx.log.warn("review drafts kept failing checks; used the plain reply", { accountId: account.id, problems });
  const plain = plainReply({ starRating: review.starRating, firstName: input.reviewerFirstName, ownerFirstName: input.ownerFirstName, language: guessLanguage(original) });
  if (!plain) throw new Error(`Drafts failed checks: ${problems.join(", ")}`);
  return { reply: plain.reply, replyEnglish: plain.english, language: plain.english ? "es" : "en" };
}

/**
 * The AI draft, or an empty one when the model keeps failing. An empty draft still reaches the owner
 * ("text your own reply"), so a refusal or an outage never hides a review from them.
 */
async function draftOutput(ctx: AppContext, account: Account, review: GoogleReview, token: string): Promise<DraftOutput> {
  let last: unknown;
  for (let i = 0; i < 2; i++) {
    try {
      return await writeDraft(ctx, account, review, token);
    } catch (e) {
      last = e;
    }
  }
  ctx.log.warn("review draft failed", { accountId: account.id, error: (last as Error).message });
  // Once an hour, however many reviews an outage hits. And never by a call that can throw: with email down as well, the owner still has to hear about the review.
  await alertOnce(ctx, "draft_failed", HOUR, { title: "review draft failed; sent without a draft", detail: { accountId: account.id, error: (last as Error).message } });
  return { reply: "" };
}

export async function draftOrEmpty(ctx: AppContext, account: Account, review: GoogleReview, token: string): Promise<string> {
  return (await draftOutput(ctx, account, review, token)).reply;
}

export async function draftForReview(ctx: AppContext, account: Account, review: GoogleReview, token: string, opts: { sample?: boolean; catchUp?: boolean } = {}): Promise<ReviewDraft | null> {
  if (review.reply) return null; // already answered (maybe by the owner in Google's own app)
  const existing = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND review_name = $2`, [account.id, review.name]);
  if (existing.rowCount) return null;

  const draft = await draftOutput(ctx, account, review, token);
  await storeReview(ctx, account.id, review, draft);
  const r = await ctx.db.query<ReviewDraft>(
    `INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at, onboarding_sample, catch_up)
     VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7)
     ON CONFLICT (account_id, review_name) DO NOTHING RETURNING *`,
    [account.id, review.name, review.starRating, draft.reply, ctx.clock.now(), Boolean(opts.sample), Boolean(opts.catchUp)],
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
  if (review.starRating === 1 && !draft.catch_up) await warnOfBurst(ctx, account);
}

/** Several 1-star reviews in a day: say once that fake ones can be reported, before the owner answers them one by one. */
async function warnOfBurst(ctx: AppContext, account: Account): Promise<void> {
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM review_drafts WHERE account_id = $1 AND star_rating = 1 AND NOT catch_up AND created_at > $2`, [
    account.id,
    new Date(now.getTime() - DAY),
  ]);
  const n = Number(r.rows[0]?.n ?? 0);
  if (n < BURST_ONE_STARS || inQuietHours(now, account.timezone)) return;
  const recent = await ctx.db.query(`SELECT 1 FROM messages WHERE account_id = $1 AND dedupe_key LIKE 'burst:%' AND created_at > $2`, [account.id, new Date(now.getTime() - 7 * DAY)]);
  if (recent.rowCount) return;
  await sendToOwner(ctx, account, {
    kind: "info",
    once: `burst:${now.toISOString().slice(0, 10)}`,
    containsApiContent: true,
    body: `Heads up: ${n} one-star reviews came in within a day. If they aren't from real customers, don't reply to them. Open each one in the Google Maps app, tap the three dots and report it. I'll still send you drafts one at a time. Reply SKIP ALL to drop them.`,
  });
}

/**
 * The reviewer edited their review (often changing the stars) before the owner answered.
 * Redraft for the new text; if it was already texted, text the new version. A reply the
 * owner already approved or posted is left alone.
 */
async function refreshDraft(ctx: AppContext, account: Account, draft: ReviewDraft, review: GoogleReview, token: string): Promise<void> {
  if (!["queued", "awaiting"].includes(draft.status)) return;
  review = await withReplyState(ctx, account, token, review);
  // A reply Google rejected is still shown on the review; that isn't "answered elsewhere".
  if (review.reply && (review.reply.state ? review.reply.state !== "REJECTED" : draft.reply_state !== "REJECTED")) {
    // Answered in Google's own app meanwhile.
    await inTx(ctx, async (tc) => {
      await tc.db.query(`UPDATE review_drafts SET status = 'skipped', decision = 'replied_elsewhere' WHERE id = $1 AND status IN ('queued', 'awaiting')`, [draft.id]);
      await enqueue(tc, "review.prompt_next", { accountId: account.id });
    });
    return;
  }
  // Google also reports an update when nothing the owner would care about changed. Don't text them the same thing twice.
  const stored = await loadStoredReview(ctx, account.id, draft.review_name);
  if (stored && !reviewChanged(stored, review)) return;
  const fresh = await draftOutput(ctx, account, review, token);
  const text = fresh.reply;
  await storeReview(ctx, account.id, review, fresh);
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
    const stored = await loadStoredReview(ctx, account.id, review.name, t);
    const excerpt = excerptOf(stored);
    await sendToOwner(ctx, account, {
      kind: "review_prompt",
      body: `${capitalize(who)} updated their review, now ${starsText(review.starRating)}${excerpt}\n\nYour reply hasn't been posted yet: "${draft.pending_edit}"\n\nReply YES to post it as is, or text a different reply.`,
      containsApiContent: true,
      db: t,
    });
    await enqueue(ctx, "review.expire", { draftId: draft.id }, { runAt: expiresAt, db: t });
  });
}

/** If nothing is waiting on the owner, text them the oldest queued draft. The pick, the text and its expiry commit together. */
export async function promptNext(ctx: AppContext, accountId: string, opts: { updated?: boolean; again?: boolean } = {}): Promise<void> {
  const account = await requireAccount(ctx, accountId);
  if (!isServiceable(account)) return;
  const now = ctx.clock.now();
  if (!opts.again && inQuietHours(now, account.timezone)) {
    // Nobody wants a review draft at 3 a.m. Ask in the morning; the 48 hours start then.
    const at = nextSendableTime(now, account.timezone);
    await enqueue(ctx, "review.prompt_next", { accountId, updated: opts.updated, again: opts.again }, { runAt: at, dedupeKey: `prompt_morning:${accountId}:${at.toISOString()}` });
    return;
  }
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);

  await ctx.db.tx(async (t) => {
    // Lock the account row so two prompt jobs can't both pick a draft.
    await t.query(`SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [accountId]);
    const waiting = await t.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE account_id = $1 AND status = 'awaiting'`, [accountId]);
    if (waiting.rows[0] && !(await makeWayForBadReview(ctx, t, waiting.rows[0], now))) return;
    const next = await t.query<ReviewDraft>(
      `UPDATE review_drafts SET status = 'awaiting', prompted_at = $2, expires_at = $3, pending_edit = NULL, pending_edit_at = NULL, yes_confirm_asked_at = NULL
       WHERE id = (SELECT id FROM review_drafts WHERE account_id = $1 AND status = 'queued'
           -- Years-old reviews can wait while a question about the owner's hours is open. Answering it brings us back here.
           AND NOT (catch_up AND EXISTS (SELECT 1 FROM hours_requests h WHERE h.account_id = $1 AND ((h.status = 'awaiting' AND h.expires_at > $2) OR (h.status = 'checking' AND h.created_at > $2::timestamptz - interval '10 minutes'))))
         ORDER BY catch_up, (COALESCE(star_rating, 3) <= 2) DESC, created_at LIMIT 1)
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
      body = rejectedBody(draft, who);
    } else {
      const behind = await t.query<{ n: number }>(`SELECT count(*)::int AS n FROM review_drafts WHERE account_id = $1 AND status = 'queued' AND NOT catch_up`, [accountId]);
      body = promptBody(draft, stored, who, { updated: opts.updated, again: opts.again, windowHours: ctx.config.APPROVAL_WINDOW_HOURS, behind: Number(behind.rows[0]?.n ?? 0), now });
    }
    await sendToOwner(ctx, account, { kind: "review_prompt", body, containsApiContent: true, db: t });
    await enqueue(ctx, "review.expire", { draftId: draft.id }, { runAt: expiresAt, db: t });
  });
}

const rejectedBody = (draft: ReviewDraft, who: string): string =>
  `Google didn't accept the reply to ${who}'s review${draft.reply_state_reason ? ` (${draft.reply_state_reason})` : ""}.\n\nText a new reply and I'll read it back before posting, or reply SKIP.`;

const starsText = (n: number | null) => `${n} ${n === 1 ? "star" : "stars"}`;

/** The review in a few words: in English when it wasn't, since that's what the owner needs to judge the reply. */
function excerptOf(stored: StoredReview | null): string {
  if (!stored?.comment) return " (no comment, stars only)";
  if (stored.language) return ` in ${languageName(stored.language)}: "${clip(stripContactsAndLinks(stored.english ?? stored.comment), 160)}"`;
  return `: "${clip(stripContactsAndLinks(stored.comment), 160)}"`;
}

const LEGAL = /\b(?:lawyers?|attorneys?|lawsuit|legal action|small claims|(?:take|see) you (?:to|in) court|police report|licensing board|sue (?:you|them|him|her|this|the)|suing|injur(?:y|ed|ies)|abogad[oa]s?|demandar\w*)\b/i;
const THREAT = /\b(?:kill|hurt|shoot|beat|burn|come after|coming for) (?:you|him|her|them|your|his|their)\b|\bwatch your back\b|\bi know where (?:you|he|she|they) (?:live|work)/i;

/** A complaint that a public reply could make worse. The draft still comes, with a word of warning before the owner says YES. */
function cautionFor(stored: StoredReview | null, stars: number | null): string {
  if (!stored || (stars ?? 5) > 3) return "";
  const words = `${stored.comment} ${stored.english ?? ""}`;
  if (THREAT.test(words)) return "\n\nThis one reads like a threat. You can report it: open it in the Google Maps app, tap the three dots, then Report review.";
  return LEGAL.test(words) ? "\n\nThis one mentions legal trouble or an injury. Think about asking your insurer or a lawyer before you reply." : "";
}

function promptBody(draft: ReviewDraft, stored: StoredReview | null, who: string, o: { updated?: boolean; again?: boolean; windowHours: number; behind: number; now: Date }): string {
  // The sample at setup is for the newest unanswered review, which can be months old.
  const old = stored && o.now.getTime() - Date.parse(stored.createTime) > NOT_NEW_AFTER_MS;
  const age = (draft.catch_up && stored) || old ? "Older" : "New";
  const lead = o.updated ? `${capitalize(who)} updated their review, ${starsText(draft.star_rating)}` : `${o.again ? `That draft expired after ${o.windowHours} hours, so nothing was posted. Here it is again. ` : ""}${age} ${draft.star_rating}-star review from ${who}`;
  const head = `${lead}${excerptOf(stored)}`;
  const behind = o.behind ? ` ${o.behind} more ${o.behind === 1 ? "review is" : "reviews are"} waiting after this one.` : "";
  if (!draft.draft_text) return `${head}\n\nI couldn't write a draft this time. Text the reply you'd like posted and I'll read it back first, or reply SKIP.${behind}`;
  const inLang = stored?.language ? ` in ${languageName(stored.language)}` : "";
  const gist = stored?.language && stored.draftEnglish ? `\n\nIn English: "${clip(stripContactsAndLinks(stored.draftEnglish), MAX_DRAFT_CHARS)}"` : "";
  const care = cautionFor(stored, draft.star_rating);
  const build = (g: string) => `${head}${care}\n\nDraft reply${inLang}: "${draft.draft_text}"${g}\n\nReply YES to post it, SKIP to skip, or text your own reply.${behind}`;
  // In alphabets that take a text down to 67 characters a segment, all three quotes may not fit in one text.
  return fitsSms(build(gist)) ? build(gist) : build("");
}

/**
 * Something is already waiting on the owner. If it's a happy review they haven't answered for a couple of
 * hours and a 1 or 2 star review is in line, put the happy one back and let the bad one go first: a new
 * complaint shouldn't sit unseen for up to 48 hours. Returns true when the way is clear.
 */
async function makeWayForBadReview(ctx: AppContext, t: Db, waiting: ReviewDraft, now: Date): Promise<boolean> {
  if ((waiting.star_rating ?? 1) <= 2 || waiting.pending_edit || waiting.reply_state === "REJECTED" || !waiting.prompted_at) return false;
  if (waiting.expires_at && waiting.expires_at.getTime() <= now.getTime()) return false; // about to expire; that moves the line on
  const bad = await t.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'queued' AND star_rating <= 2 AND NOT catch_up LIMIT 1`, [waiting.account_id]);
  if (!bad.rowCount) return false;
  const due = new Date(waiting.prompted_at.getTime() + BUMP_AFTER_MS);
  if (due.getTime() > now.getTime()) {
    await enqueue(ctx, "review.prompt_next", { accountId: waiting.account_id }, { db: t, runAt: due, dedupeKey: `bump:${waiting.id}:${waiting.prompted_at.getTime()}` });
    return false;
  }
  const upd = await t.query(`UPDATE review_drafts SET status = 'queued', bumped_at = $2 WHERE id = $1 AND status = 'awaiting' AND pending_edit IS NULL`, [waiting.id, now]);
  return upd.rowCount > 0;
}

/**
 * Apply an owner's text to the draft waiting on them. Returns false when no draft is
 * waiting, so the caller can treat the text as something else.
 */
export async function hasAwaitingDraft(ctx: AppContext, accountId: string): Promise<boolean> {
  return (await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' LIMIT 1`, [accountId])).rowCount > 0;
}

/** `unsure`: their yes or no came straight after a text that wasn't a question, so it may not be about the draft. */
export async function handleOwnerDecision(ctx: AppContext, account: Account, text: string, unsure = false): Promise<boolean> {
  if (await handleCatchUpWord(ctx, account, text)) return true;
  if (isSkipAll(text)) return skipAll(ctx, account);
  const r = await ctx.db.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' LIMIT 1`, [account.id]);
  const draft = r.rows[0];
  if (!draft) return false;
  const now = ctx.clock.now();
  const t = text.trim();
  const stored = await loadStoredReview(ctx, account.id, draft.review_name);
  const who = stored ? reviewerShortName(stored.reviewerName) : "the customer";
  const first = stored ? reviewerFirstName(stored.reviewerName) : "";

  // "Yes for Ann", "skip Bob's": an answer with a name on it counts only for the review that is waiting.
  const named = namedAnswer(t);
  if (named && first && named.name.toLowerCase() === first.toLowerCase()) return handleOwnerDecision(ctx, account, named.answer);
  if (named && (await otherReviewers(ctx, account.id, draft.review_name)).some((n) => n.toLowerCase() === named.name.toLowerCase())) {
    await sendToOwner(ctx, account, { kind: "info", body: `The one waiting right now is ${who}'s review, not ${named.name}'s. YES posts the reply to ${who}, SKIP skips it.`, containsApiContent: true });
    return true;
  }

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
        await tc.db.query(`UPDATE review_drafts SET pending_edit = NULL, pending_edit_at = NULL WHERE id = $1`, [draft.id]);
        await sendToOwner(tc, account, { kind: "info", body, containsApiContent: Boolean(draft.draft_text) });
      });
      return true;
    }
    if (unsure) {
      await sendToOwner(ctx, account, { kind: "info", body: `Just checking: skip ${who}'s review? Reply SKIP to skip it, or YES to post the draft reply.`, containsApiContent: true });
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
    // "Ok" to a read-back of "on my way" or "she never paid me" would put that under a customer's review for good.
    // A plain YES does, as long as those words are the last thing they read.
    const odd = draft.pending_edit !== null && !soundsLikeAReply(draft.pending_edit, first) && (isLooseYes(t) || !(await newestText(ctx, account.id))?.body.includes(toSmsText(draft.pending_edit)));
    if (unsure || odd) {
      await sendToOwner(ctx, account, { kind: "info", body: odd ? `Just checking: put "${draft.pending_edit}" on Google, for everyone to read, as your reply to ${who}'s review? Reply YES to post it, or NO.` : `Just checking: post ${draft.pending_edit ? "your" : "the draft"} reply to ${who}'s review? Reply YES to post it.`, containsApiContent: true });
      return true;
    }
    // A YES that lands seconds after this draft went out was probably meant for the one before it. So was one that
    // follows the sample at setup: the YES that turned the texts on, sent twice, or an "ok great" to the welcome.
    const justSent = draft.prompted_at && now.getTime() - draft.prompted_at.getTime() < LATE_YES_WINDOW_MS;
    if (justSent && !draft.pending_edit && !draft.yes_confirm_asked_at && ((await decidedRecently(ctx, account.id, now)) || draft.onboarding_sample)) {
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

  if (isBareChange(t)) {
    await sendToOwner(ctx, account, { kind: "info", body: draft.pending_edit ?? draft.draft_text ? "What should I change? Text something like: make it shorter, or: take out my name. Or text the whole reply you'd like posted." : "Text the reply you'd like posted and I'll read it back first, or reply SKIP." });
    return true;
  }
  // "Yes but take out the price": have the draft changed, never post those words.
  const change = changeRequest(t);
  if (change) {
    if (!(draft.pending_edit ?? draft.draft_text)) {
      await sendToOwner(ctx, account, { kind: "info", body: "There's no draft to change yet. Text the whole reply you'd like posted, or reply SKIP." });
      return true;
    }
    await enqueue(ctx, "review.revise", { draftId: draft.id, request: change }, { maxAttempts: 2 });
    return true;
  }

  if (t.length < 3 || !/[\p{L}\p{N}]{2}/u.test(t)) {
    await sendToOwner(ctx, account, { kind: "info", body: "Reply YES to post the draft, SKIP to skip, or text the reply you'd like posted." });
    return true;
  }
  // Their own wording: read it back and wait for YES. It is posted exactly as written.
  let words = ownWording(t);
  const rest = draft.pending_edit && draft.pending_edit_at && now.getTime() - draft.pending_edit_at.getTime() < SPLIT_TEXT_WINDOW_MS && draft.pending_edit.length >= SPLIT_TEXT_MIN_CHARS;
  if (rest) words = `${draft.pending_edit} ${words}`; // the second half of a long text the phone split
  const warn = [
    hasContact(words) ? "\n\nGoogle may turn it down because it has a phone number, email or link in it." : "",
    await wrongName(ctx, account.id, draft, words, first, stored) ? `\n\nCheck the name first: this is ${who}'s review.` : "",
    saysPost(t) || rest || soundsLikeAReply(words, first) ? "" : `\n\nIf you were texting me and not ${who}, reply NO: everyone can read what goes on Google.`,
  ].join("");
  const readBack = `I'll post this as your reply to ${who}: "${words}"${warn}\n\nReply YES to post it, NO to keep the original draft, or text a different reply.${mentionsOptOut(words) ? " If you meant you want these texts to stop, reply STOP and I'll cancel your account." : ""}`;
  if (words.length > MAX_READBACK_CHARS || Buffer.byteLength(words, "utf8") > MAX_REPLY_BYTES || !fitsSms(readBack)) {
    await sendToOwner(ctx, account, { kind: "info", body: `That reply is too long to read back by text. Text one under ${(words.length > MAX_READBACK_CHARS ? MAX_READBACK_CHARS : 500).toLocaleString("en-US")} characters, or reply YES for the draft.` });
    return true;
  }
  // Reading their words back is a new question to them, so it gets its own 48 hours.
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);
  await inTx(ctx, async (tc) => {
    const set = await tc.db.query(`UPDATE review_drafts SET pending_edit = $2, pending_edit_at = $4, expires_at = GREATEST(expires_at, $3) WHERE id = $1 AND status = 'awaiting'`, [draft.id, words, expiresAt, now]);
    if (!set.rowCount) {
      // A YES got there first: never promise to post words that won't be posted.
      await sendToOwner(tc, account, { kind: "info", body: `Your YES came in first, so I'm posting the draft reply to ${who}'s review. You can change it later in the Google Maps app.`, containsApiContent: true });
      return;
    }
    // Now the last question they were asked, so a YES is for this one and not for a question about their hours further up.
    await tc.db.query(`UPDATE hours_requests SET yielded_at = $2 WHERE account_id = $1 AND status = 'awaiting' AND yielded_at IS NULL`, [account.id, now]);
    await sendToOwner(tc, account, { kind: "info", body: readBack, containsApiContent: who !== "the customer" && who !== "a customer" });
    if (!draft.expires_at || draft.expires_at.getTime() < expiresAt.getTime()) await enqueue(tc, "review.expire", { draftId: draft.id }, { runAt: expiresAt });
  });
  return true;
}

/** "Yes for Ann", "post Ann's", "skip Bob". The name decides nothing by itself: the caller compares it with real reviewers. */
function namedAnswer(text: string): { answer: "YES" | "SKIP"; name: string } | null {
  const m = /^(yes|yep|yeah|post|send|skip|no)(?: (?:it|that|the one|the (?:reply|draft|review)))?(?: (?:to|for|on|from))? ([\p{L}][\p{L}'\u2019-]+?)(?:['\u2019]?s)?(?: \p{L}\.?)?(?: (?:one|review|reply))?[.!]*$/iu.exec(text.trim());
  return m ? { answer: /^(?:skip|no)$/i.test(m[1]!) ? "SKIP" : "YES", name: m[2]! } : null;
}

/** First names on the owner's other recent reviews. */
async function otherReviewers(ctx: AppContext, accountId: string, except: string): Promise<string[]> {
  const r = await ctx.db.query<{ name: string }>(
    `SELECT data->>'reviewerName' AS name FROM api_content c JOIN review_drafts d ON d.account_id = c.account_id AND d.review_name = c.ref
     WHERE c.account_id = $1 AND c.kind = 'review' AND c.ref <> $2 AND d.created_at > $3 ORDER BY d.created_at DESC LIMIT 20`,
    [accountId, except, new Date(ctx.clock.now().getTime() - 14 * DAY)],
  );
  return r.rows.map((x) => reviewerFirstName(x.name ?? "")).filter(Boolean);
}

/** Whether their words greet the customer from another review: an answer typed for the one before this. */
async function wrongName(ctx: AppContext, accountId: string, draft: ReviewDraft, words: string, first: string, stored: StoredReview | null): Promise<boolean> {
  // Capitals count: "we will" isn't a customer called Will.
  const has = (text: string, name: string) => new RegExp(`(?<!\\p{L})${name.replace(/[^\p{L}\p{M}-]/gu, ".")}(?!\\p{L})`, "u").test(text);
  if (first && words.toLowerCase().includes(first.toLowerCase())) return false;
  // A name the review itself mentions ("Mike was great") is somebody else.
  return (await otherReviewers(ctx, accountId, draft.review_name)).some((n) => has(words, n) && !has(stored?.comment ?? "", n));
}

/** SKIP ALL: drop the draft waiting on them and everything in line behind it. */
async function skipAll(ctx: AppContext, account: Account): Promise<boolean> {
  return inTx(ctx, async (tc) => {
    const r = await tc.db.query(`UPDATE review_drafts SET status = 'skipped', decision = 'skip', decided_at = $2, pending_edit = NULL WHERE account_id = $1 AND status IN ('queued', 'awaiting')`, [account.id, ctx.clock.now()]);
    if (!r.rowCount) return false;
    await tc.db.query(`UPDATE accounts SET catchup_on_at = NULL WHERE id = $1`, [account.id]);
    await sendToOwner(tc, account, { kind: "info", body: `OK, skipped ${r.rowCount === 1 ? "that review" : `all ${r.rowCount} reviews`}. New ones will still come to you.` });
    return true;
  });
}

/** Rewrite the waiting draft the way the owner asked, and show it to them. A job, because the model takes seconds and the carrier won't wait. */
export async function reviseDraft(ctx: AppContext, draftId: string, request: string, job: Job): Promise<void> {
  const draft = await loadDraft(ctx, draftId);
  const was = draft?.pending_edit ?? draft?.draft_text;
  if (!draft || draft.status !== "awaiting" || !was) return;
  const account = await requireAccount(ctx, draft.account_id);
  if (!isServiceable(account)) return;
  const stored = await loadStoredReview(ctx, account.id, draft.review_name);
  // "Make it shorter" after "on my way" was read back is about the draft, not about those words.
  const from = draft.pending_edit && draft.draft_text && draft.reply_state !== "REJECTED" && !soundsLikeAReply(draft.pending_edit, reviewerFirstName(stored?.reviewerName ?? "")) ? draft.draft_text : was;
  let out: DraftOutput;
  try {
    out = await ctx.adapters.llm.draftReviewReply({
      businessName: businessName(account),
      ownerFirstName: firstName(account.owner_name),
      starRating: draft.star_rating ?? 3,
      reviewerFirstName: reviewerFirstName(stored?.reviewerName ?? ""),
      reviewText: stored?.comment ?? "",
      pastReplies: [],
      revise: { draft: from, request },
    });
    // They asked for the change, so an offer or a number they gave is theirs to make. Notes and "[Name]" gaps aren't words to post.
    if (draftProblems({ reply: out.reply, reviewText: "", starRating: 3, maxChars: 10_000 }).some((p) => p === "not_a_reply" || p === "empty")) throw new Error("the changed draft isn't a reply");
  } catch (e) {
    if (job.attempts < job.max_attempts && !(e instanceof LlmDeclinedError)) throw e;
    await sendToOwner(ctx, account, { kind: "info", body: "I couldn't make that change just now. Text the whole reply you'd like posted, reply YES for the draft as it was, or SKIP." });
    return;
  }
  const text = truncateBytes(clipSentence(out.reply, 2 * MAX_DRAFT_CHARS), MAX_REPLY_BYTES);
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);
  const gist = stored?.language && out.replyEnglish ? `\n\nIn English: "${clip(out.replyEnglish, MAX_DRAFT_CHARS)}"` : "";
  await inTx(ctx, async (tc) => {
    // Only if nothing changed while the model was writing: a YES or a new wording that came in meanwhile wins.
    const upd = await tc.db.query(
      // After a rejection a plain YES can't mean "the draft" (Google turned that one down), so it's kept as their wording.
      `UPDATE review_drafts SET draft_text = CASE WHEN reply_state = 'REJECTED' THEN draft_text ELSE $2 END, pending_edit = CASE WHEN reply_state = 'REJECTED' THEN $2 END,
         pending_edit_at = NULL, expires_at = GREATEST(expires_at, $3), yes_confirm_asked_at = $5 -- they are plainly talking about this one: no "just checking" on the YES
       WHERE id = $1 AND status = 'awaiting' AND COALESCE(pending_edit, draft_text) = $4`,
      [draftId, text, expiresAt, was, now],
    );
    if (!upd.rowCount) return;
    // This is now the last question they were asked, so a YES is for it and not for a question about their hours sent meanwhile.
    await tc.db.query(`UPDATE hours_requests SET yielded_at = $2 WHERE account_id = $1 AND status = 'awaiting' AND yielded_at IS NULL`, [account.id, now]);
    await sendToOwner(tc, account, { kind: "review_prompt", body: `Here's the new version: "${text}"${gist}${hasContact(text) ? "\n\nGoogle may turn it down because it has a phone number, email or link in it." : ""}\n\nReply YES to post it, SKIP to skip, or tell me what else to change.`, containsApiContent: true });
    await enqueue(tc, "review.expire", { draftId }, { runAt: expiresAt });
  });
}

/** Someone who comes back from a few days off can still answer a draft that ran out this recently. */
const LATE_ANSWER_MS = 7 * DAY;

/** A YES with nothing waiting, sent after a draft expired: text that draft again, so a second YES posts it. */
export async function yesAfterExpiry(ctx: AppContext, account: Account): Promise<boolean> {
  const since = new Date(ctx.clock.now().getTime() - LATE_ANSWER_MS);
  return inTx(ctx, async (tc) => {
    const back = await tc.db.query(
      `UPDATE review_drafts SET status = 'queued', decision = NULL, decided_at = NULL
       WHERE id = (SELECT id FROM review_drafts WHERE account_id = $1 AND status = 'expired' AND decision = 'timeout' AND decided_at > $2 ORDER BY decided_at DESC LIMIT 1) RETURNING id`,
      [account.id, since],
    );
    if (back.rowCount) await enqueue(tc, "review.prompt_next", { accountId: account.id, again: true });
    return back.rowCount > 0;
  });
}

/**
 * Their own reply, with nothing waiting: the draft ran out over the weekend, or they said NO and then wrote what they'd
 * rather say. That review goes back to waiting and their words are read back, so nothing they typed is lost or posted unseen.
 */
export async function lateReply(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  const now = ctx.clock.now();
  const last = await ctx.db.query<ReviewDraft>(
    `SELECT * FROM review_drafts WHERE account_id = $1 AND reply_state IS DISTINCT FROM 'REJECTED'
       AND ((status = 'expired' AND decision = 'timeout' AND decided_at > $2) OR (status = 'skipped' AND decision = 'skip' AND decided_at > $3)) ORDER BY decided_at DESC LIMIT 1`,
    [account.id, new Date(now.getTime() - LATE_ANSWER_MS), new Date(now.getTime() - DAY)],
  );
  const draft = last.rows[0];
  const stored = draft && (await loadStoredReview(ctx, account.id, draft.review_name));
  const first = reviewerFirstName(stored?.reviewerName ?? "");
  if (!draft || !stored || !looksLikeLateReply(text, first)) return false;
  // A review they skipped only comes back for words that name its customer: "thanks, that's all for today" isn't one.
  if (draft.status === "skipped" && first && !text.toLowerCase().includes(first.toLowerCase())) return false;
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);
  const back = await ctx.db.query(
    `UPDATE review_drafts SET status = 'awaiting', decision = NULL, decided_at = NULL, prompted_at = $2, expires_at = $3 WHERE id = $1 AND status IN ('expired', 'skipped')
       AND NOT EXISTS (SELECT 1 FROM review_drafts WHERE account_id = $4 AND status = 'awaiting')`,
    [draft.id, now, expiresAt, account.id],
  );
  if (!back.rowCount) return false;
  await enqueue(ctx, "review.expire", { draftId: draft.id }, { runAt: expiresAt });
  return handleOwnerDecision(ctx, account, text);
}

/** Whether a reply they approved is still not up. */
export async function replyOnItsWay(ctx: AppContext, account: Account): Promise<boolean> {
  return (await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status IN ('approved', 'posting') LIMIT 1`, [account.id])).rowCount > 0;
}

/**
 * "Don't post that" about a reply they approved that isn't up yet, because Google isn't answering. postReply takes the same row
 * before it writes to Google, so either this wins or it is up. The review goes back in line, so they are asked about it again.
 */
export async function stopReply(ctx: AppContext, draftId: string): Promise<boolean> {
  return inTx(ctx, async (tc) => {
    const r = await tc.db.query<{ account_id: string }>(
      `UPDATE review_drafts SET status = 'queued', decision = NULL, decided_at = NULL, final_text = NULL, pending_edit = NULL
       WHERE id = $1 AND (status = 'approved' OR (status = 'posting' AND EXISTS (SELECT 1 FROM jobs WHERE type = 'review.post_reply' AND status = 'queued' AND payload->>'draftId' = $1::text))) RETURNING account_id`,
      [draftId],
    );
    if (r.rowCount) await enqueue(tc, "review.prompt_next", { accountId: r.rows[0]!.account_id });
    return r.rowCount > 0;
  });
}

/** The review their next YES or SKIP is about, in words for "still waiting". */
export async function reviewWaiting(ctx: AppContext, accountId: string): Promise<{ who: string; what: string; until: Date | null } | null> {
  const r = await ctx.db.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' LIMIT 1`, [accountId]);
  const draft = r.rows[0];
  if (!draft) return null;
  const stored = await loadStoredReview(ctx, accountId, draft.review_name);
  const who = stored ? reviewerShortName(stored.reviewerName) : "a customer";
  const what = draft.pending_edit
    ? `your own reply to ${who}'s review. YES posts it, NO drops it.`
    : draft.draft_text && draft.reply_state !== "REJECTED"
      ? `the draft reply to ${who}'s review. YES posts it, SKIP skips it.`
      : `${who}'s review. Text the reply you'd like posted, or SKIP.`;
  return { who, what, until: draft.expires_at };
}

/** "What did they say?", "send it again": the review and the reply that is waiting, once more. */
export async function showWaitingReview(ctx: AppContext, account: Account): Promise<boolean> {
  const now = ctx.clock.now();
  const expiresAt = new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR);
  return inTx(ctx, async (tc) => {
    const r = await tc.db.query<ReviewDraft>(
      `UPDATE review_drafts SET prompted_at = $2, expires_at = $3, yes_confirm_asked_at = $2 WHERE account_id = $1 AND status = 'awaiting' RETURNING *`,
      [account.id, now, expiresAt],
    );
    const draft = r.rows[0];
    if (!draft) return false;
    const stored = await loadStoredReview(tc, account.id, draft.review_name);
    const who = stored ? reviewerShortName(stored.reviewerName) : "a customer";
    const body = draft.pending_edit
      ? `${draft.star_rating ?? ""}-star review from ${who}${excerptOf(stored)}\n\nYour reply, not posted yet: "${draft.pending_edit}"\n\nReply YES to post it, NO to keep the original draft, or text a different reply.`
      : draft.reply_state === "REJECTED"
        ? rejectedBody(draft, who)
        : promptBody(draft, stored, who, { windowHours: ctx.config.APPROVAL_WINDOW_HOURS, behind: 0, now });
    await sendToOwner(tc, account, { kind: "review_prompt", body, containsApiContent: true });
    await enqueue(tc, "review.expire", { draftId: draft.id }, { runAt: expiresAt });
    return true;
  });
}

// Includes an expiry: a YES meant for a draft that just timed out must not approve the next one unread.
// The same goes for a draft that was put back in line so a bad review could go first.
async function decidedRecently(ctx: AppContext, accountId: string, now: Date): Promise<boolean> {
  const r = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND ((decided_at > $2 AND decision IN ('yes', 'edit', 'timeout')) OR bumped_at > $2) LIMIT 1`, [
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
    current = await withReplyState(ctx, account, token, current);
    const ours = current.reply?.comment?.trim() === draft.final_text.trim();
    // Google's live state decides: if the owner replaced a rejected reply in Google's app, theirs stands.
    if (current.reply && !ours && current.reply.state !== "REJECTED") {
      // Someone replied in Google's own app meanwhile; never overwrite it.
      await settleDraft(ctx, account, draftId, `status = 'skipped', error = 'already replied on Google'`, { kind: "info", body: `${capitalize(who)}'s review already has a reply on Google, so I left it as it is.` });
      return;
    }
    // The reviewer changed their review after the owner saw it and we weren't told. "Thanks so much!" must not
    // land under what is now a complaint: show the owner the new review and ask again.
    if (!ours && draft.reply_state !== "REJECTED" && stored && reviewChanged(stored, current)) {
      await askAgainAboutChangedReview(ctx, account, draft, current, token);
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
        : state === "APPROVED"
          ? `Posted your reply to ${who}'s review on Google.`
          : `Posted your reply to ${who}'s review on Google. It usually shows within 10 minutes.`; // Google moderates it first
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

async function askAgainAboutChangedReview(ctx: AppContext, account: Account, draft: ReviewDraft, review: GoogleReview, token: string): Promise<void> {
  const fresh = await draftOutput(ctx, account, review, token);
  // Words the owner wrote themselves are offered back as they were.
  const text = draft.decision === "edit" ? draft.final_text! : fresh.reply;
  await storeReview(ctx, account.id, review, draft.decision === "edit" ? { ...fresh, replyEnglish: undefined } : fresh);
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query(
      `UPDATE review_drafts SET status = 'queued', decision = NULL, decided_at = NULL, final_text = NULL, pending_edit = NULL, draft_text = $2, star_rating = $3
       WHERE id = $1 AND status IN ('approved', 'posting')`,
      [draft.id, text, review.starRating],
    );
    if (upd.rowCount) await enqueue(tc, "review.prompt_next", { accountId: account.id, updated: true });
  });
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

/** Checks of a pending reply end after this many, about 30 days in. */
const LAST_STATE_CHECK = 36;

/** Google moderates replies. Watch for a rejection and tell the owner. */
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
  review = await withReplyState(ctx, account, token, review);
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
        [draftId, policyReasonText(review.reply?.policyReason)],
      );
      if (!upd.rowCount) return;
      await enqueue(tc, "review.rejected_notice", { draftId }, { runAt: inQuietHours(now, account.timezone) ? nextSendableTime(now, account.timezone) : now });
      await enqueue(tc, "review.prompt_next", { accountId: account.id });
    });
    return;
  }
  // We said "usually within 10 minutes". A day later that needs a word, or the owner looks, sees nothing and thinks we made it up.
  if (state === "PENDING" && draft.decision !== "auto" && draft.posted_at && ctx.clock.now().getTime() - draft.posted_at.getTime() >= DAY) {
    const stored = await loadStoredReview(ctx, account.id, draft.review_name);
    await sendToOwner(ctx, account, {
      kind: "info",
      body: `Google is still checking your reply to ${stored ? reviewerShortName(stored.reviewerName) : "a customer"}'s review, so it may not show yet. That can take up to 30 days. There's nothing for you to do: I'll text you if they turn it down.`,
      containsApiContent: true,
      once: `reply_pending:${draftId}:${draft.posted_at.getTime()}`,
    });
  }
  // Still pending: check again with growing gaps, then daily. Google: "usually up to 10 minutes ... but
  // sometimes a review can take up to 30 days". If it doesn't give a state at all, stop after about a day.
  if (attempt < (state === "PENDING" ? LAST_STATE_CHECK : 7)) {
    const delay = Math.min(15 * 60_000 * 2 ** attempt, DAY);
    await enqueue(ctx, "review.check_state", { draftId, attempt: attempt + 1 }, { runAt: new Date(ctx.clock.now().getTime() + delay) });
  }
}

/**
 * Safety net, every few hours: Pub/Sub can drop or delay a notification. Draft any recent unanswered
 * review we have no draft for, and catch up with reviews that were edited or answered on Google while
 * our draft waited. Only reviews newer than the owner's consent, so turning the service on never floods
 * them with old reviews (setup sends one sample draft on purpose, and CATCHUP asks first).
 */
export async function reconcileReviews(ctx: AppContext, accountId: string): Promise<number> {
  const account = await getAccount(ctx, accountId);
  if (!account || !isServiceable(account) || !account.consent_at) return 0;
  const now = ctx.clock.now();
  const since = Math.max(account.consent_at.getTime(), now.getTime() - RECONCILE_LOOKBACK_DAYS * DAY);
  const token = await googleAccessToken(ctx, account);
  let reviews: GoogleReview[];
  try {
    ({ reviews } = await reviewsChangedSince(ctx, account, token, new Date(since)));
  } catch (e) {
    await noteIfDenied(ctx, account, e);
    throw e;
  }
  await ctx.db.query(`UPDATE accounts SET google_denied_since = NULL WHERE id = $1 AND google_denied_since IS NOT NULL`, [account.id]);
  await noteLateRejections(ctx, account.id, reviews);
  const open = await ctx.db.query<ReviewDraft>(`SELECT * FROM review_drafts WHERE account_id = $1 AND status IN ('queued', 'awaiting')`, [account.id]);
  const byName = new Map(open.rows.map((d) => [d.review_name, d]));
  let created = 0;
  for (const review of reviews) {
    const waiting = byName.get(review.name);
    if (waiting) {
      await refreshDraft(ctx, account, waiting, review, token); // does nothing when nothing changed
      continue;
    }
    if (review.reply || review.createTime.getTime() < since) continue;
    const draft = await draftForReview(ctx, account, review, token);
    if (!draft) continue;
    created++;
    await routeNewDraft(ctx, account, draft, review);
  }
  if (!created && !open.rowCount) await catchUp(ctx, account, token);
  // Drafts in line with nothing waiting on the owner: whatever held them back is over.
  else if (!open.rows.some((d) => d.status === "awaiting")) await enqueue(ctx, "review.prompt_next", { accountId });
  return created;
}

/**
 * Google can take up to 30 days to turn a reply down, and the checks after posting may have ended by then (no state
 * given, or the account was on hold). The list just read shows it, so this costs nothing until one is rejected.
 */
async function noteLateRejections(ctx: AppContext, accountId: string, reviews: GoogleReview[]): Promise<void> {
  const names = reviews.filter((r) => r.reply?.state === "REJECTED").map((r) => r.name);
  if (!names.length) return;
  const r = await ctx.db.query<{ id: string }>(`SELECT id FROM review_drafts WHERE account_id = $1 AND status = 'posted' AND review_name = ANY($2::text[])`, [accountId, names]);
  const day = ctx.clock.now().toISOString().slice(0, 10);
  // An attempt past the last one: the state is read once more and acted on, and no new series of checks starts.
  for (const { id } of r.rows) await enqueue(ctx, "review.check_state", { draftId: id, attempt: LAST_STATE_CHECK }, { dedupeKey: `late_rejection:${id}:${day}`, reviveFailed: false });
}

/**
 * Google refuses to show us the profile although the sign-in still works: the owner stopped being a
 * manager, or the profile was suspended or lost its verification. Nothing would ever arrive again and
 * nobody would say so. Alert us at once; tell the owner once it has lasted a day.
 */
async function noteIfDenied(ctx: AppContext, account: Account, e: unknown): Promise<void> {
  const err = e as { status?: number; body?: string };
  if (e instanceof RetryAfterError || (err.status !== 403 && err.status !== 404)) return;
  // Our own project switched off or without quota fails for everyone and isn't theirs to fix.
  if (/SERVICE_DISABLED|accessNotConfigured|has not been used in project|API_KEY|CONSUMER/i.test(err.body ?? "")) return;
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ google_denied_since: Date }>(`UPDATE accounts SET google_denied_since = COALESCE(google_denied_since, $2) WHERE id = $1 RETURNING google_denied_since`, [account.id, now]);
  const from = r.rows[0]!.google_denied_since;
  if (from.getTime() === now.getTime()) await alertOnce(ctx, `denied:${account.id}`, 0, { title: "Google refuses to show a profile", detail: { accountId: account.id, status: err.status } });
  if (now.getTime() - from.getTime() < DAY || inQuietHours(now, account.timezone)) return;
  await sendToOwner(ctx, account, {
    kind: "google_disconnected",
    once: `denied:${from.getTime()}`,
    body: `Google won't let me see your business profile any more, so I can't bring you new reviews or post. Check in the Google Maps app that the profile is still up and that ${account.google_email ?? "the account you signed in with"} still manages it. To use a different account: ${ctx.config.PUBLIC_BASE_URL}/onboarding`,
  });
}

// ---------- Older reviews ----------

/** Fewer than this aren't worth a text about. */
const CATCHUP_MIN = 3;
const CATCHUP_PER_DAY = 3;
/** Replying to a review older than this looks odd. */
const CATCHUP_MAX_AGE_DAYS = 365;

/** Unanswered reviews from before setup that we have never drafted for, newest first. */
async function olderUnanswered(ctx: AppContext, account: Account, token: string): Promise<GoogleReview[]> {
  const from = new Date(ctx.clock.now().getTime() - CATCHUP_MAX_AGE_DAYS * DAY);
  const { reviews } = await reviewsChangedSince(ctx, account, token, from);
  const had = await ctx.db.query<{ review_name: string }>(`SELECT review_name FROM review_drafts WHERE account_id = $1`, [account.id]);
  const seen = new Set(had.rows.map((r) => r.review_name));
  return reviews
    .filter((r) => !r.reply && !seen.has(r.name) && r.createTime >= from && r.createTime < account.consent_at!)
    .sort((a, b) => b.createTime.getTime() - a.createTime.getTime());
}

/** With nothing else going on: offer to go through old unanswered reviews (once), or send the next few if they said yes. */
async function catchUp(ctx: AppContext, account: Account, token: string): Promise<void> {
  const now = ctx.clock.now();
  if (inQuietHours(now, account.timezone)) return;
  const r = await ctx.db.query<{ catchup_offered_at: Date | null; catchup_on_at: Date | null }>(`SELECT catchup_offered_at, catchup_on_at FROM accounts WHERE id = $1`, [account.id]);
  const { catchup_offered_at: offered, catchup_on_at: on } = r.rows[0]!;
  if (!on) {
    // A day after setup, when the welcome and the sample draft are out of the way.
    if (offered || !account.sms_opt_in_at || now.getTime() - account.sms_opt_in_at.getTime() < DAY) return;
    const old = await olderUnanswered(ctx, account, token);
    await inTx(ctx, async (tc) => {
      await tc.db.query(`UPDATE accounts SET catchup_offered_at = $2 WHERE id = $1`, [account.id, now]);
      if (old.length < CATCHUP_MIN) return;
      await sendToOwner(tc, account, {
        kind: "info",
        once: "catchup_offer",
        containsApiContent: true,
        body: `You have ${old.length} reviews from the past year with no reply. Reply CATCHUP and I'll send you drafts for them, newest first, up to ${CATCHUP_PER_DAY} a day. If you'd rather leave them, there's nothing to do.`,
      });
    });
    return;
  }
  const recent = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND catch_up AND created_at > $2 LIMIT ${CATCHUP_PER_DAY}`, [account.id, new Date(now.getTime() - DAY + HOUR)]);
  if (recent.rowCount >= CATCHUP_PER_DAY) return;
  const old = await olderUnanswered(ctx, account, token);
  if (!old.length) {
    await inTx(ctx, async (tc) => {
      await tc.db.query(`UPDATE accounts SET catchup_on_at = NULL WHERE id = $1`, [account.id]);
      await sendToOwner(tc, account, { kind: "info", body: "That's all of your older reviews. New ones will come to you as they arrive." });
    });
    return;
  }
  for (const review of old.slice(0, CATCHUP_PER_DAY)) {
    const draft = await draftForReview(ctx, account, review, token, { catchUp: true });
    if (draft) await routeNewDraft(ctx, account, draft, review);
  }
}

/** Two older reviews in a row went unanswered: stop sending them. No nagging. CATCHUP starts again. */
async function stopIgnoredCatchUp(tc: AppContext, accountId: string): Promise<void> {
  const last = await tc.db.query<{ decision: string | null }>(`SELECT decision FROM review_drafts WHERE account_id = $1 AND catch_up AND decided_at IS NOT NULL ORDER BY decided_at DESC LIMIT 2`, [accountId]);
  if (last.rows.length < 2 || last.rows.some((d) => d.decision !== "timeout")) return;
  await tc.db.query(`UPDATE accounts SET catchup_on_at = NULL WHERE id = $1`, [accountId]);
  await tc.db.query(`UPDATE review_drafts SET status = 'skipped', decision = 'stale' WHERE account_id = $1 AND catch_up AND status = 'queued'`, [accountId]);
}

/** CATCHUP starts on the older reviews; CATCHUP OFF stops. */
async function handleCatchUpWord(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  const word = catchUpWord(text);
  if (!word) return false;
  const off = word === "off";
  await inTx(ctx, async (tc) => {
    await tc.db.query(`UPDATE accounts SET catchup_on_at = $2, catchup_offered_at = COALESCE(catchup_offered_at, $3) WHERE id = $1`, [account.id, off ? null : ctx.clock.now(), ctx.clock.now()]);
    if (off) await tc.db.query(`UPDATE review_drafts SET status = 'skipped', decision = 'skip', decided_at = $2 WHERE account_id = $1 AND catch_up AND status = 'queued'`, [account.id, ctx.clock.now()]);
    await sendToOwner(tc, account, { kind: "info", body: off ? "OK, no more older reviews. New ones will still come to you." : "Great, I'll start on your older reviews. Text CATCHUP OFF any time to stop." });
    if (!off) await enqueue(tc, "review.reconcile", { accountId: account.id });
  });
  return true;
}

export async function expireDraft(ctx: AppContext, draftId: string): Promise<void> {
  const now = ctx.clock.now();
  await inTx(ctx, async (tc) => {
    const r = await tc.db.query<{ account_id: string; catch_up: boolean }>(
      `UPDATE review_drafts SET status = 'expired', decision = 'timeout', decided_at = $2, pending_edit = NULL
       WHERE id = $1 AND status = 'awaiting' AND expires_at <= $2 RETURNING account_id, catch_up`,
      [draftId, now],
    );
    if (r.rows[0]?.catch_up) await stopIgnoredCatchUp(tc, r.rows[0].account_id);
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
