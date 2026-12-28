import { type AppContext, inTx, signedByUs } from "../context.js";
import { hmac } from "../lib/crypto.js";
import { mentionsHours, parseHours } from "../lib/hours-parse.js";
import { asideOf } from "../lib/owner-talk.js";
import { catchUpWord, changeRequest, isNo, isSkip, isTapback, isYes } from "../lib/replies.js";
import { DAY, HOUR, localParts } from "../lib/time.js";
import { enqueueForAccounts, PRIORITY } from "../queue/queue.js";
import { type Account, getAccount, isServiceable } from "./accounts.js";
import { alertOnce } from "./alerting.js";
import { localToday } from "./hours.js";
import { sendToOwner } from "./messaging.js";
import { attachCaptionToRecentPhoto } from "./photos.js";
import { isLinkText } from "./review-link.js";
import { handleOwnerDecision, hasAwaitingDraft } from "./reviews.js";

/**
 * What owners think of the service: one question by text about a week after their first reply went up, and one
 * optional question to someone who leaves. A person reads both.
 */

// ---------- The check-in question ----------

export const CHECKIN_TEXT = "How is Profile Pilot working for you? Text us one line, good or bad. A person reads it.";
export const CHECKIN_THANKS = "Thanks. That goes straight to the person who runs Profile Pilot.";
/** A review went out after the question, and what they wrote next could be meant for either. */
export const WHICH_ONE = "Quick check: is that your reply to the review that's waiting, or your answer about Profile Pilot? Text REVIEW or ANSWER.";

const ASK_AFTER_DAYS = 7;
/** Later than this (they were on hold for weeks, say) the question would come out of nowhere. */
const ASK_BEFORE_DAYS = 30;
/** The owner's time. Well inside the day, and not on Sundays or on Mondays, when the report comes. */
const ASK_FROM_HOUR = 10;
const ASK_UNTIL_HOUR = 17;
/** An answer counts for this long. */
const ANSWER_WINDOW_MS = 3 * DAY;
/** With a newer review waiting, only this long: later their words are plainly about the review. */
const DOUBT_WINDOW_MS = DAY;
/** People send one thought in several texts. */
const MORE_WINDOW_MS = HOUR;
/** Typed before they could have read the draft that arrived this moment. */
const CROSSED_MS = 90_000;
const MAX_ANSWER = 1000;

const goodHour = (now: Date, tz: string): boolean => {
  const l = localParts(now, tz);
  return l.hour >= ASK_FROM_HOUR && l.hour < ASK_UNTIL_HOUR && l.weekday > 1;
};

/** Everything that has to be true besides isServiceable. Nothing may be waiting for an answer or about to be sent, and they must have had a quiet couple of hours. */
const DUE = `a.status = 'active' AND a.billing_status IN ('trialing', 'active') AND a.offboard_at IS NULL AND a.subscription_ends_at IS NULL AND a.pending_mobile IS NULL
  AND NOT EXISTS (SELECT 1 FROM owner_feedback f WHERE f.account_id = a.id AND f.kind = 'checkin')
  AND (SELECT min(posted_at) FROM review_drafts d WHERE d.account_id = a.id AND d.status = 'posted') BETWEEN $2 AND $3
  AND NOT EXISTS (SELECT 1 FROM review_drafts d WHERE d.account_id = a.id AND d.status IN ('queued', 'awaiting', 'approved', 'posting'))
  AND NOT EXISTS (SELECT 1 FROM hours_requests h WHERE h.account_id = a.id AND h.status IN ('checking', 'awaiting', 'approved', 'posting'))
  AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.account_id = a.id AND p.status = 'received')
  AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.account_id = a.id AND (m.created_at > $4 OR (m.direction = 'out' AND m.status = 'queued')))`;
const dueParams = (now: Date) => [new Date(now.getTime() - ASK_BEFORE_DAYS * DAY), new Date(now.getTime() - ASK_AFTER_DAYS * DAY), new Date(now.getTime() - 2 * HOUR)];

/** One scheduler step. The ticks come every five minutes, and one look an hour is plenty: the one at half past. */
export async function queueCheckinsHourly(ctx: AppContext): Promise<void> {
  const minute = ctx.clock.now().getUTCMinutes();
  if (minute >= 30 && minute < 35) await queueCheckins(ctx);
}

export async function queueCheckins(ctx: AppContext): Promise<void> {
  const now = ctx.clock.now();
  const r = await ctx.db.query<Account>(`SELECT a.* FROM accounts a WHERE $1::uuid IS NULL AND ${DUE} ORDER BY a.id LIMIT 500`, [null, ...dueParams(now)]);
  const due = r.rows.filter((a) => isServiceable(a) && goodHour(now, a.timezone));
  await enqueueForAccounts(ctx, "feedback.ask", due.map((a) => ({ payload: { accountId: a.id }, dedupeKey: `checkin:${a.id}:${now.toISOString().slice(0, 13)}` })), { priority: PRIORITY.bulk, reviveFailed: false });
}

/** Ask, if it is still a good moment. Runs in the account's own lane, so no draft can go out between the look and the text. */
export async function askHowItsGoing(ctx: AppContext, accountId: string): Promise<void> {
  const now = ctx.clock.now();
  await inTx(ctx, async (tc) => {
    const a = (await tc.db.query<Account>(`SELECT * FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [accountId])).rows[0];
    if (!a || !isServiceable(a) || !goodHour(now, a.timezone)) return;
    if (!(await tc.db.query(`SELECT 1 FROM accounts a WHERE a.id = $1 AND ${DUE}`, [accountId, ...dueParams(now)])).rowCount) return;
    const messageId = await sendToOwner(tc, a, { kind: "feedback_ask", body: CHECKIN_TEXT, once: `checkin:${a.id}` });
    if (messageId) await tc.db.query(`INSERT INTO owner_feedback (account_id, kind, asked_at, message_id) VALUES ($1, 'checkin', $2, $3) ON CONFLICT DO NOTHING`, [a.id, now, messageId]);
  });
}

type Checkin = { id: string; asked: Date | null; answered_at: Date | null; answer: string | null; held_text: string | null; held_draft_id: string | null; held_at: Date | null; newest: boolean; after_thanks: boolean; newest_at: Date | null; newest_body: string };

/** The question, if it reached their phone, and whether it (or our thanks) is the last thing they read from us. */
async function checkin(ctx: AppContext, accountId: string): Promise<Checkin | null> {
  const r = await ctx.db.query<Checkin>(
    `SELECT f.id, m.sent_at AS asked, f.answered_at, f.answer, f.held_text, f.held_draft_id, f.held_at, last.id = f.message_id AS newest,
       COALESCE(last.dedupe_key = 'checkin_thanks:' || f.account_id, false) AS after_thanks, last.sent_at AS newest_at, last.body AS newest_body
     FROM owner_feedback f JOIN messages m ON m.id = f.message_id AND m.status = 'sent'
     CROSS JOIN LATERAL (SELECT id, dedupe_key, sent_at, body FROM messages WHERE account_id = f.account_id AND direction = 'out' AND to_mobile IS NULL AND status = 'sent' ORDER BY sent_at DESC, created_at DESC LIMIT 1) last
     WHERE f.account_id = $1 AND f.kind = 'checkin'`,
    [accountId],
  );
  return r.rows[0] ?? null;
}

/** Texts that mean something of their own whatever we asked. Half of an hours change counts: thanking them for it would leave them thinking it was made. */
function isCommand(ctx: AppContext, account: Account, text: string): boolean {
  const words = text.toLowerCase().replace(/[^a-z\s]/g, "").replace(/\s+/g, " ").trim();
  return isLinkText(text) || catchUpWord(text) !== null || parseHours(text, localToday(ctx, account)) !== null || mentionsHours(text) || /^(?:(?:my |holiday )?hours|auto ?(?:on|off)|(?:stop |no more )?holidays?(?: (?:texts?|questions?|reminders?))?(?: on| off)?|(?:change|set|update) (?:my |our )?hours|post anyway|skip (?:all|them all|everything|the rest)|start|unstop)$/.test(words);
}

const isShortAnswer = (text: string): boolean => isYes(text) || isNo(text) || isSkip(text);

/**
 * An owner's text while the question is open. "taken": it was their answer (or is being sorted out) and nothing else
 * may read it. "unsure": a yes or no that may be meant for the question although a review came in just now, so ask before
 * acting on it. null: not ours.
 *
 * Runs after STOP, HELP, START and refunds, which mean what they mean whatever we asked, and before anything that could take a
 * "yes" or a line of praise for an approval, a caption or a reply to a customer.
 */
export async function takeFeedback(ctx: AppContext, account: Account, text: string, messageId: string | null): Promise<"taken" | "photo" | "decision" | "unsure" | null> {
  const f = await checkin(ctx, account.id);
  if (!f?.asked || !text.trim()) return null;
  const now = ctx.clock.now().getTime();

  if (f.held_text !== null && f.held_at && now - f.held_at.getTime() < DAY) {
    const word = text.toUpperCase().replace(/[^A-Z]/g, "");
    if (word === "ANSWER" || word === "ANSWERS") {
      await saveAnswer(ctx, account, f, f.held_text, messageId);
      return "taken";
    }
    if (word === "REVIEW" || word === "REPLY") {
      await ctx.db.query(`UPDATE owner_feedback SET held_text = NULL, held_draft_id = NULL WHERE id = $1`, [f.id]);
      const same = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE id = $1 AND status = 'awaiting'`, [f.held_draft_id]);
      if (same.rowCount && isServiceable(account) && (await handleOwnerDecision(ctx, account, f.held_text))) return "decision";
      await sendToOwner(ctx, account, { kind: "info", body: "That review isn't waiting for a reply any more, so I haven't posted anything." });
      return "taken";
    }
  }

  if (f.answered_at) {
    // A second thought, or a "thanks" back. Only straight after our own thanks.
    if (!f.after_thanks || now - f.answered_at.getTime() > MORE_WINDOW_MS || isCommand(ctx, account, text)) return null;
    if (!isShortAnswer(text) && !isTapback(text) && !/^(?:many |ok |okay )?(?:thanks|thank you|thx|cheers|np|no problem|you're welcome)[.! ]*$/i.test(text.trim())) {
      if (await attachCaptionToRecentPhoto(ctx, account, text)) return "photo";
      await addToAnswer(ctx, account, f, text, messageId);
    }
    return "taken";
  }
  if (now - f.asked.getTime() > ANSWER_WINDOW_MS || isCommand(ctx, account, text)) return null;

  const short = isShortAnswer(text);
  if (f.newest) {
    if (isTapback(text) && !/How is Profile Pilot working/i.test(text)) return null; // a reaction to an older text
    if (!short && !isTapback(text) && (await attachCaptionToRecentPhoto(ctx, account, text))) return "photo";
    await saveAnswer(ctx, account, f, isTapback(text) ? `${text.trim().split(/\s+[“"']/)[0]} (a reaction to the question)` : text, messageId);
    return "taken";
  }

  // Something else has gone out since, and "wait" or "who is this" is about that.
  if (isTapback(text) || asideOf(text)) return null;
  // Asked once already ("Just checking: ..."): an answer to that is an answer, however fast it comes.
  if (short && /^(?:Just checking|Back to your hours):/.test(f.newest_body)) return null;
  if (short) return f.newest_at && now - f.newest_at.getTime() < CROSSED_MS && now - f.asked.getTime() < DOUBT_WINDOW_MS ? "unsure" : null;
  if (await hasAwaitingDraft(ctx, account.id)) {
    const plainlyForReview = changeRequest(text) !== null || /^(?:reply|respond|say|post|send|write)\b.{0,12}:/i.test(text.trim());
    if (plainlyForReview || f.held_at || now - f.asked.getTime() > DOUBT_WINDOW_MS) return null;
    // Asked once. Whatever they say to it, their words are never posted without being read back first.
    const held = await inTx(ctx, async (tc) => {
      const r = await tc.db.query(
        `UPDATE owner_feedback SET held_text = $2, held_at = $3, held_draft_id = d.id FROM review_drafts d
         WHERE owner_feedback.id = $1 AND held_at IS NULL AND d.account_id = $4 AND d.status = 'awaiting' AND d.pending_edit IS NULL AND d.reply_state IS DISTINCT FROM 'REJECTED'`,
        [f.id, text.trim().slice(0, 1600), ctx.clock.now(), account.id],
      );
      if (r.rowCount) await sendToOwner(tc, account, { kind: "info", body: WHICH_ONE });
      return r.rowCount > 0;
    });
    return held ? "taken" : null;
  }
  // An hours question is waiting: "we're closed that day" is for that.
  const hours = await ctx.db.query(`SELECT 1 FROM hours_requests WHERE account_id = $1 AND status IN ('checking', 'awaiting') LIMIT 1`, [account.id]);
  if (hours.rowCount && (/\b(?:open|closed?|closing|working|off|that day)\b/i.test(text) || text.trim().split(/\s+/).length < 3)) return null;
  if (await attachCaptionToRecentPhoto(ctx, account, text)) return "photo";
  await saveAnswer(ctx, account, f, text, messageId);
  return "taken";
}

/**
 * They answered with something that also had to be dealt with as what it is: "please stop sending so many", "I want my
 * money back". Kept as the answer too, so the person who asked reads it. Nothing is sent.
 */
export async function noteFeedback(ctx: AppContext, account: Account, text: string): Promise<void> {
  const f = await checkin(ctx, account.id);
  if (!f?.asked || f.answered_at || !f.newest || ctx.clock.now().getTime() - f.asked.getTime() > ANSWER_WINDOW_MS || text.trim().split(/\s+/).length < 2 || isTapback(text)) return;
  if (await writeAnswer(ctx, f.id, text)) await tell(ctx, account);
}

async function writeAnswer(ctx: AppContext, id: string, text: string): Promise<boolean> {
  const r = await ctx.db.query(`UPDATE owner_feedback SET answered_at = $2, answer = $3, held_text = NULL, held_draft_id = NULL WHERE id = $1 AND answered_at IS NULL`, [id, ctx.clock.now(), text.trim().slice(0, MAX_ANSWER)]);
  return r.rowCount > 0;
}

async function saveAnswer(ctx: AppContext, account: Account, f: Checkin, text: string, messageId: string | null): Promise<void> {
  const first = await inTx(ctx, async (tc) => {
    if (!(await writeAnswer(tc, f.id, text))) return false;
    if (messageId) await tc.db.query(`UPDATE messages SET kind = 'feedback_in' WHERE id = $1`, [messageId]);
    await sendToOwner(tc, account, { kind: "info", body: CHECKIN_THANKS, once: `checkin_thanks:${account.id}` });
    return true;
  });
  if (first) await tell(ctx, account);
}

async function addToAnswer(ctx: AppContext, account: Account, f: Checkin, text: string, messageId: string | null): Promise<void> {
  await ctx.db.query(`UPDATE owner_feedback SET answer = left(concat_ws(E'\\n', answer, $2::text), ${MAX_ANSWER}) WHERE id = $1`, [f.id, text.trim()]);
  if (messageId) await ctx.db.query(`UPDATE messages SET kind = 'feedback_in' WHERE id = $1`, [messageId]);
  await tell(ctx, account);
}

/** The words themselves stay in the console: an alert goes to a chat, where they would be kept for ever. */
async function tell(ctx: AppContext, account: Account): Promise<void> {
  await alertOnce(ctx, `checkin:${account.id}`, 10 * 60_000, { title: "an owner told us how it's going", detail: { accountId: account.id, read: `${ctx.config.PUBLIC_BASE_URL}/ops/customers/${account.id}` } });
}

// ---------- Why they left ----------

export const LEAVING_REASONS = {
  price: "It costs too much",
  few_reviews: "I don't get enough reviews",
  bother: "Too much bother to set up or use",
  not_right: "It didn't do what I needed",
  business: "I'm selling or closing the business",
} as const;
export type LeavingReason = keyof typeof LEAVING_REASONS;
export const isLeavingReason = (s: string | undefined): s is LeavingReason => s !== undefined && Object.hasOwn(LEAVING_REASONS, s);
export const MAX_LEAVING_WORDS = 500;

const LEAVING_LINK_DAYS = 30;

/** A signed address for the question, because someone who has left can't sign in. It opens nothing but the form. */
export function leavingToken(ctx: AppContext, accountId: string): string {
  const value = `${accountId}.${Math.floor(ctx.clock.now().getTime() / 1000) + LEAVING_LINK_DAYS * 86_400}`;
  return `${value}.${hmac(ctx.sessionSecret, `leaving:${value}`)}`;
}

export async function leavingAccount(ctx: AppContext, token: string | undefined): Promise<Account | null> {
  const [id, exp, sig, extra] = (token ?? "").split(".");
  if (!id || !exp || !sig || extra !== undefined || !/^[0-9a-f-]{36}$/.test(id) || !/^\d{1,12}$/.test(exp)) return null;
  if (!signedByUs(ctx, `leaving:${id}.${exp}`, sig) || Number(exp) * 1000 < ctx.clock.now().getTime()) return null;
  const a = await getAccount(ctx, id);
  return a && (a.status === "cancelled" || a.status === "deleted") ? a : null;
}

export async function noteAskedWhy(ctx: AppContext, accountId: string): Promise<void> {
  await ctx.db.query(`INSERT INTO owner_feedback (account_id, kind, asked_at) VALUES ($1, 'leaving', $2) ON CONFLICT DO NOTHING`, [accountId, ctx.clock.now()]);
}

/** Their reason, their words, or both. An empty form changes nothing. */
export async function saveLeaving(ctx: AppContext, accountId: string, reason: string | undefined, words: string | undefined): Promise<boolean> {
  const why = isLeavingReason(reason) ? reason : null;
  const said = words?.replace(/\s+/g, " ").trim().slice(0, MAX_LEAVING_WORDS) || null;
  if (!why && !said) return false;
  await ctx.db.query(
    `INSERT INTO owner_feedback (account_id, kind, asked_at, answered_at, reason, answer) VALUES ($1, 'leaving', $2, $2, $3, $4)
     ON CONFLICT (account_id, kind) DO UPDATE SET answered_at = $2, reason = COALESCE($3, owner_feedback.reason), answer = COALESCE($4, owner_feedback.answer)`,
    [accountId, ctx.clock.now(), why, said],
  );
  return true;
}

/** Stripe's portal asks its own question when someone cancels there. Its choices, in our words. */
const FROM_STRIPE: Record<string, LeavingReason> = { too_expensive: "price", unused: "few_reviews", too_complex: "bother", customer_service: "not_right", low_quality: "not_right", missing_features: "not_right" };
export async function saveStripeReason(ctx: AppContext, accountId: string, feedback: string | undefined, comment: string | undefined): Promise<void> {
  await saveLeaving(ctx, accountId, feedback ? FROM_STRIPE[feedback] : undefined, comment || (feedback === "switched_service" ? "Moved to another service (picked in Stripe)" : undefined));
}

/**
 * The line in the "your account is closed" email for someone who left without passing our cancel page (which asks it itself). There is no such
 * question by text: STOP, CANCEL and every phrase we take as leaving are opt-outs, and the one text allowed after an opt-out may only confirm it.
 */
export async function whyLine(ctx: AppContext, a: Account): Promise<string> {
  const known = await ctx.db.query(`SELECT 1 FROM owner_feedback WHERE account_id = $1 AND kind = 'leaving'`, [a.id]);
  const byUs = await ctx.db.query(`SELECT 1 FROM operator_audit WHERE account_id = $1 AND action = 'close' LIMIT 1`, [a.id]);
  if (known.rowCount || byUs.rowCount) return "";
  return `If you have ten seconds, tell us why you left. It's one question, and a person reads it: ${ctx.config.PUBLIC_BASE_URL}/leaving?t=${leavingToken(ctx, a.id)}\n\n`;
}

// ---------- For the operator ----------

export type Said = { account_id: string; name: string; at: Date; reason: LeavingReason | null; answer: string | null };

export async function recentFeedback(ctx: AppContext, kind: "checkin" | "leaving", since: Date, accountId?: string): Promise<Said[]> {
  const r = await ctx.db.query<Said>(
    `SELECT f.account_id, COALESCE(a.google_location_title, a.business_name, a.owner_name) AS name, f.answered_at AS at, f.reason, f.answer
     FROM owner_feedback f JOIN accounts a ON a.id = f.account_id WHERE f.kind = $1 AND f.answered_at >= $2 AND ($3::uuid IS NULL OR f.account_id = $3::uuid) ORDER BY f.answered_at DESC LIMIT 100`,
    [kind, since, accountId ?? null],
  );
  return r.rows;
}

export const reasonLabel = (r: string | null): string => (isLeavingReason(r ?? undefined) ? LEAVING_REASONS[r as LeavingReason] : "No reason picked");

/** "It costs too much: 3", most common first. */
export function reasonCounts(said: Said[]): Array<{ label: string; n: number }> {
  const by = new Map<string, number>();
  for (const s of said) by.set(reasonLabel(s.reason), (by.get(reasonLabel(s.reason)) ?? 0) + 1);
  return [...by].map(([label, n]) => ({ label, n })).sort((x, y) => y.n - x.n);
}

/** Daily. What they told us goes after a year, the reason they picked included: the privacy page says so. */
export async function purgeFeedback(ctx: AppContext): Promise<void> {
  const now = ctx.clock.now().getTime();
  await ctx.db.query(`UPDATE owner_feedback SET answer = NULL, reason = NULL WHERE (answer IS NOT NULL OR reason IS NOT NULL) AND answered_at < $1`, [new Date(now - 365 * DAY)]);
  await ctx.db.query(`UPDATE owner_feedback SET held_text = NULL, held_draft_id = NULL WHERE held_text IS NOT NULL AND held_at < $1`, [new Date(now - DAY)]);
}
