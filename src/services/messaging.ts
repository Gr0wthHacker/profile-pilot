import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { SendRejectedError } from "../adapters/types.js";
import { enqueue, PRIORITY } from "../queue/queue.js";
import { inQuietHours, isoDate, localParts, nextSendableTime } from "../lib/time.js";
import { formatUsPhone } from "../lib/phone.js";
import { toSmsText } from "../lib/text.js";
import { type Account, requireAccount } from "./accounts.js";
import { alertOnce } from "./alerting.js";
import { alertSender, emailIsDead, noteTextFailure, recordAddressEvent } from "./delivery.js";

/** Most texts one account may get in 24 hours. A loop that hits this is a bug; the cap stops it costing money or annoying the owner. */
export const DAILY_TEXT_CAP = 40;
/** Missed-call texts have their own budget, so a flood of calls can't hold back a review or a warning. Past it the alerts still go out, by email. */
export const DAILY_MISSED_CALL_CAP = 60;
/** Notices that still go to a closed account, and by email after STOP: how to turn call forwarding off. */
const AFTER_CLOSE = new Set(["stop_confirm", "calls_released"]);
const EMAIL_AFTER_STOP = new Set(["missed_call", "calls_released"]);
/** Kinds that always go out: the carrier-required confirmations. */
const UNCAPPED = new Set(["stop_confirm", "start_confirm", "help"]);

/**
 * Every text to an owner goes through here: it is logged, then delivered by a job
 * (so a provider outage retries instead of losing the text), and an email copy
 * follows. Texts only ever go to the account owner, never to their customers.
 */
export type OutboundKind =
  | "opt_in_prompt"
  | "welcome"
  | "review_prompt"
  | "reply_posted"
  | "reply_rejected"
  | "reply_failed"
  | "photo_posted"
  | "photo_problem"
  | "summary"
  | "trial_ending"
  | "billing_notice"
  | "help"
  | "stop_confirm"
  | "start_confirm"
  | "google_disconnected"
  | "payment_failed"
  | "billing_paused"
  | "billing_resumed"
  | "billing_ended"
  | "account_changed"
  | "nudge"
  | "checkin"
  | "feedback_ask"
  | "info"
  | "calls_setup"
  | "calls_verified"
  | "calls_test_failed"
  | "calls_released"
  | "calls_still_forwarding"
  | "calls_check"
  | "missed_call"
  | "email_problem"
  | "review_link"
  | "hours_question"
  | "hours_changed"
  | "hours_problem"
  | "profile_changed"
  | "profile_standing";

/**
 * What may go between 9 p.m. and 8 a.m. the owner's time.
 * any: they asked for it this minute (on the web or by a keyword), or it is the point of the product (a missed call).
 * answer: only if the owner texted us in the last hour, so a YES at 10 p.m. is confirmed but an auto-reply at 3 a.m. waits.
 * day: always waits for the morning. Stripe retries cards and Google drops connections at any hour.
 */
const AT_NIGHT: Record<OutboundKind, "any" | "answer" | "day"> = {
  opt_in_prompt: "any",
  help: "any",
  stop_confirm: "any",
  start_confirm: "any",
  account_changed: "any",
  missed_call: "any",
  calls_verified: "any",
  calls_test_failed: "any",
  welcome: "answer",
  info: "answer",
  reply_posted: "answer",
  reply_failed: "answer",
  photo_posted: "answer",
  photo_problem: "answer",
  calls_setup: "answer",
  review_prompt: "answer", // a new draft waits for the morning by itself (promptNext); this is for one they are changing right now
  reply_rejected: "day",
  summary: "day",
  trial_ending: "day",
  billing_notice: "day",
  google_disconnected: "day",
  payment_failed: "day",
  billing_paused: "day",
  billing_resumed: "day",
  billing_ended: "day",
  nudge: "day",
  checkin: "day",
  feedback_ask: "day",
  calls_released: "day",
  calls_still_forwarding: "day",
  calls_check: "day",
  email_problem: "day",
  review_link: "answer",
  hours_question: "answer",
  hours_changed: "answer",
  hours_problem: "answer",
  profile_changed: "day",
  profile_standing: "day",
};
/** How recently the owner must have texted for an "answer" to go at night. */
const TALKING_WINDOW_MS = 3600_000;
const CAP_REACHED = "daily text cap reached";
/** Stored on a text the carrier refused because that phone sent STOP to our line. */
const CARRIER_OPT_OUT = "blocked by the carrier: this number opted out";

const SUBJECTS: Record<OutboundKind, string> = {
  opt_in_prompt: "Confirm your texting line",
  welcome: "You're set up",
  review_prompt: "New review: draft reply",
  reply_posted: "Reply posted",
  reply_rejected: "Google rejected a reply",
  reply_failed: "A reply didn't post",
  photo_posted: "Photo posted",
  photo_problem: "Photo not posted",
  summary: "Your Monday Google summary",
  trial_ending: "Your trial ends soon",
  billing_notice: "Your plan",
  help: "Help",
  stop_confirm: "You're unsubscribed",
  start_confirm: "You're back on",
  google_disconnected: "Reconnect Google",
  payment_failed: "Payment didn't go through",
  billing_paused: "Profile Pilot is paused",
  billing_resumed: "Profile Pilot is back on",
  billing_ended: "Your subscription ended",
  account_changed: "Your account details",
  nudge: "Time for a new photo?",
  checkin: "Your first few days",
  feedback_ask: "How is it going?",
  info: "A copy of our text to you",
  calls_setup: "Your call line is ready",
  calls_verified: "Call forwarding works",
  calls_test_failed: "Call forwarding isn't on yet",
  calls_released: "Turn off call forwarding",
  calls_still_forwarding: "Call forwarding is still on",
  calls_check: "Is call forwarding still on?",
  missed_call: "Missed call",
  email_problem: "Our emails aren't reaching you",
  review_link: "Your Google review link",
  hours_question: "Check your hours",
  hours_changed: "Your Google hours",
  hours_problem: "Your hours weren't changed",
  profile_changed: "Your Google profile changed",
  profile_standing: "Your profile on Google",
};

/**
 * Queue a text to the owner. Pass `db` to make it part of a transaction: a notice about a change
 * should commit with the change, so a crash can neither lose it nor (on a retry) send it twice.
 * `once` is for notices that don't ride on a state change (a day-3 check-in, a trial reminder):
 * a second send with the same key, ever, is dropped. Returns the message id, or null if dropped.
 */
export async function sendToOwner(
  ctx: AppContext,
  account: Account,
  input: { kind: OutboundKind; body: string; containsApiContent?: boolean; emailText?: string; db?: Db; once?: string; /** Another number than the account's: a new one being confirmed, or the old one being told. */ to?: string },
): Promise<string | null> {
  const db = input.db ?? ctx.db;
  const body = toSmsText(input.body);
  const r = await db.query<{ id: string }>(
    `INSERT INTO messages (account_id, direction, kind, body, email_text, contains_api_content, status, email_copy_status, created_at, dedupe_key, to_mobile)
     VALUES ($1, 'out', $2, $3, $4, $5, 'queued', 'queued', $6, $7, $8)
     ON CONFLICT (account_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id`,
    [account.id, input.kind, body, input.emailText ?? null, input.containsApiContent ?? false, ctx.clock.now(), input.once ?? null, input.to ?? null],
  );
  const id = r.rows[0]?.id;
  if (!id) return null;
  await enqueue(ctx, "message.deliver", { messageId: id }, { db, maxAttempts: 6, priority: jobPriority(input.kind), lane: account.id });
  // A missed-call alert's email goes out alongside the text, not after it, so a slow or failing text can't hold it back.
  if (input.kind === "missed_call") await enqueue(ctx, "message.email_copy", { messageId: id }, { db, dedupeKey: `email:${id}`, maxAttempts: 5, priority: jobPriority(input.kind) });
  return id;
}

export async function deliverMessage(ctx: AppContext, messageId: string, attempt = 1): Promise<void> {
  const r = await ctx.db.query<{
    id: string;
    kind: OutboundKind;
    body: string;
    email_text: string | null;
    status: string;
    email_copy_status: string | null;
    mobile: string;
    other_number: boolean;
    account_id: string;
    timezone: string;
    email: string;
    texting_line: string;
    sms_opted_out_at: Date | null;
    account_status: string;
  }>(
    `SELECT m.id, m.kind, m.body, m.email_text, m.status, m.email_copy_status, m.account_id, a.timezone, COALESCE(m.to_mobile, a.mobile) AS mobile,
       (m.to_mobile IS NOT NULL AND m.to_mobile <> a.mobile) AS other_number, a.email, a.texting_line, a.sms_opted_out_at, a.status AS account_status
     FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = $1`,
    [messageId],
  );
  const m = r.rows[0];
  if (!m) return;
  // A closed account gets nothing more, except the STOP confirmation the carrier rules require.
  if (m.account_status === "deleted" && !AFTER_CLOSE.has(m.kind)) return;

  if (m.status === "queued") {
    // After STOP the only text allowed is the one confirmation (and HELP, which carriers require us to answer).
    if (m.sms_opted_out_at && EMAIL_AFTER_STOP.has(m.kind)) {
      await ctx.db.query(`UPDATE messages SET status = 'failed', error = 'owner opted out of texts; emailed' WHERE id = $1`, [m.id]);
      if (m.email_copy_status === "queued") await enqueue(ctx, "message.email_copy", { messageId: m.id }, { dedupeKey: `email:${m.id}`, maxAttempts: 5 });
      return;
    }
    // An opt-out belongs to the number that sent it: confirming a new number is still allowed.
    if (m.sms_opted_out_at && !m.other_number && !["stop_confirm", "help"].includes(m.kind)) {
      await ctx.db.query(`UPDATE messages SET status = 'failed', error = 'owner opted out', email_copy_status = 'skipped' WHERE id = $1`, [m.id]);
      return;
    }
    const waitUntil = await heldUntil(ctx, m);
    if (waitUntil) {
      await enqueue(ctx, "message.deliver", { messageId: m.id }, { runAt: waitUntil, maxAttempts: 6, priority: jobPriority(m.kind), lane: m.account_id });
      return;
    }
    if (!UNCAPPED.has(m.kind)) {
      const missed = m.kind === "missed_call";
      const recent = await ctx.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM messages WHERE account_id = (SELECT account_id FROM messages WHERE id = $1) AND direction = 'out' AND status = 'sent' AND sent_at > $2
           AND (kind = 'missed_call') = $3`,
        [m.id, new Date(ctx.clock.now().getTime() - 24 * 3600_000), missed],
      );
      if (Number(recent.rows[0]?.n ?? 0) >= (missed ? DAILY_MISSED_CALL_CAP : DAILY_TEXT_CAP)) {
        if (missed) return emailInsteadOfText(ctx, m.id, m.email_copy_status);
        await ctx.db.query(`UPDATE messages SET status = 'failed', error = $2, email_copy_status = 'skipped' WHERE id = $1`, [m.id, CAP_REACHED]);
        await alertOnce(ctx, `text_cap:${m.account_id}:${missed}`, 12 * 3600_000, { title: "daily text cap reached", detail: { messageId: m.id, kind: m.kind } });
        return;
      }
    }
    let sent: { providerId: string } | null = null;
    try {
      sent = await ctx.adapters.sms.send({ from: m.texting_line, to: m.mobile, text: m.body });
    } catch (e) {
      if (!(e instanceof SendRejectedError)) throw e;
      // Our side is refused (campaign, balance): someone has to fix it, so say so now and keep trying meanwhile.
      if (e.reason === "sender") {
        await alertSender(ctx, e.code, e.message);
        throw e;
      }
      // START lifts the carrier's block, but our confirmation can get there first.
      if (e.reason === "blocked" && m.kind === "start_confirm" && attempt < 3) throw new Error(e.message);
      // Otherwise the answer won't change. After STOP it is expected: Telnyx has already sent its own confirmation.
      await ctx.db.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1`, [m.id, e.reason === "blocked" ? CARRIER_OPT_OUT : e.message]);
      // A number other than the account's own (a new one being confirmed) says nothing about the owner's phone; the email copy says this text didn't go.
      if (!m.sms_opted_out_at && !m.other_number) await noteTextFailure(ctx, m.account_id, e.reason === "bad_address" ? "bad_number" : e.reason);
    }
    if (sent) await ctx.db.query(`UPDATE messages SET status = 'sent', provider_id = $2, sent_at = $3 WHERE id = $1`, [m.id, sent.providerId, ctx.clock.now()]);
  }

  // The email copy is its own job, so an email outage retries the email and never resends the text.
  if (m.email_copy_status === "queued") await enqueue(ctx, "message.email_copy", { messageId: m.id }, { dedupeKey: `email:${m.id}`, maxAttempts: 5, priority: jobPriority(m.kind) });
}

/** Texts whose YES does something: drafts, hours questions, and the read-backs and reminders that end on "Reply YES". */
const A_QUESTION = `(kind IN ('review_prompt', 'hours_question') OR (kind IN ('info', 'hours_changed', 'hours_problem') AND body ~* '\\mreply yes\\M'))`;

/**
 * A question to the owner that hasn't reached their phone yet: held for the morning, or stuck behind an outage.
 * What they answer now can't be about it, and must never approve words they haven't seen. They are plainly
 * awake, so it goes out at once. Returns whether there was one.
 */
export async function sendHeldQuestion(ctx: AppContext, accountId: string): Promise<boolean> {
  const held = await ctx.db.query<{ id: string }>(`SELECT id FROM messages WHERE account_id = $1 AND direction = 'out' AND status = 'queued' AND ${A_QUESTION}`, [accountId]);
  if (!held.rowCount) {
    // The newest question was dropped at the daily cap: try it again rather than take a YES for it.
    const newest = await ctx.db.query<{ id: string; status: string; error: string | null }>(
      `SELECT id, status, error FROM messages WHERE account_id = $1 AND direction = 'out' AND ${A_QUESTION} ORDER BY created_at DESC LIMIT 1`,
      [accountId],
    );
    const q = newest.rows[0];
    if (q?.status !== "failed" || q.error !== CAP_REACHED) return false;
    await ctx.db.query(`UPDATE messages SET status = 'queued', error = NULL WHERE id = $1 AND status = 'failed'`, [q.id]);
    await enqueue(ctx, "message.deliver", { messageId: q.id }, { maxAttempts: 6, lane: accountId });
    return true;
  }
  await ctx.db.query(`UPDATE jobs SET run_at = $2 WHERE type = 'message.deliver' AND status = 'queued' AND run_at > $2 AND payload->>'messageId' = ANY($1::text[])`, [held.rows.map((m) => m.id), ctx.clock.now()]);
  return true;
}

export const OPT_OUT_CHECK = "Profile Pilot: did you want these texts to stop? Reply STOP and I'll cancel your account. If not, you don't need to do anything.";

/** Texts that end on something a person answers with a yes or a no, though we never wait for an answer to them. */
const INVITES_AN_ANSWER = /If that was you, all good\.|If that's wrong, open your profile|If you answered them all, great\.|If you didn't answer it, forwarding|Do you mean |^Is that 5 in the morning|If you mean next year|Text LINK for your review link|Reply CATCHUP and I'll|How is Profile Pilot working for you|Text REVIEW or ANSWER|^Which one\? To |do you want to cancel your account\?|: to cancel, reply CANCEL\./;

/** "Yes" straight after one of these is far more likely about the caller, the card or the phone than about a review further up. */
const ABOUT_SOMETHING_ELSE = new Set<OutboundKind>(["missed_call", "trial_ending", "billing_notice", "payment_failed", "billing_paused", "google_disconnected", "calls_check", "calls_still_forwarding", "email_problem"]);

/**
 * What our newest text was, when it wasn't a question we act on: a notice that invites an answer of its own
 * ("If that was you, all good"), or only news ("Posted your photo"). Null when it did ask for a YES. A "yes" or
 * a thumbs-up straight after one of these is as likely about that text as about the draft waiting further up.
 * "out_of_order": two questions arrived the wrong way round, so we can't tell which one they are answering.
 */
export async function newestTextIfNotAQuestion(ctx: AppContext, accountId: string): Promise<"opt_out_check" | "invites_answer" | "out_of_order" | "news" | null> {
  const r = await ctx.db.query<{ body: string; kind: OutboundKind; at: Date }>(
    `SELECT body, kind, COALESCE(sent_at, created_at) AS at FROM messages WHERE account_id = $1 AND direction = 'out' AND to_mobile IS NULL AND status IN ('sent', 'queued') ORDER BY 3 DESC LIMIT 5`,
    [accountId],
  );
  // A text that had to be tried again can arrive after a newer question: the last one they read isn't the last one we asked.
  const late = await ctx.db.query(
    `SELECT 1 FROM (SELECT created_at, sent_at FROM messages WHERE account_id = $1 AND direction = 'out' AND status = 'sent' AND ${A_QUESTION} ORDER BY created_at DESC LIMIT 1) asked,
                   (SELECT created_at, sent_at FROM messages WHERE account_id = $1 AND direction = 'out' AND status = 'sent' AND ${A_QUESTION} ORDER BY sent_at DESC, created_at DESC LIMIT 1) arrived
     WHERE arrived.created_at < asked.created_at AND arrived.sent_at > asked.sent_at`,
    [accountId],
  );
  if (late.rowCount) return "out_of_order";
  const last = r.rows.filter((m) => m.at.getTime() === r.rows[0]!.at.getTime());
  const newest = last.map((m) => m.body);
  if (!newest.length || newest.some((b) => /\b(?:reply|text) yes\b/i.test(b))) return null;
  if (newest.includes(OPT_OUT_CHECK)) return "opt_out_check";
  return last.some((m) => ABOUT_SOMETHING_ELSE.has(m.kind) || INVITES_AN_ANSWER.test(m.body)) ? "invites_answer" : "news";
}

/** The last text that reached them, and when: what they're most likely answering. */
export async function newestText(ctx: AppContext, accountId: string): Promise<{ kind: OutboundKind; body: string; at: Date } | null> {
  const r = await ctx.db.query<{ kind: OutboundKind; body: string; at: Date }>(
    `SELECT kind, body, sent_at AS at FROM messages WHERE account_id = $1 AND direction = 'out' AND to_mobile IS NULL AND status = 'sent' ORDER BY sent_at DESC, created_at DESC LIMIT 1`,
    [accountId],
  );
  return r.rows[0] ?? null;
}

/**
 * Whether one of the last few texts they got was the one that says their Google profile changed, and they haven't answered
 * it yet. "That was my wife" is about nothing else, even with a "Just checking" in between.
 */
export async function toldOfProfileChange(ctx: AppContext, accountId: string): Promise<boolean> {
  const r = await ctx.db.query<{ kind: string; body: string }>(
    `SELECT kind, body FROM messages WHERE account_id = $1 AND direction = 'out' AND to_mobile IS NULL AND status = 'sent' AND sent_at > $2 ORDER BY sent_at DESC, created_at DESC LIMIT 4`,
    [accountId, new Date(ctx.clock.now().getTime() - 24 * 3600_000)],
  );
  const newer = r.rows.findIndex((m) => m.kind === "profile_changed");
  return newer >= 0 && !r.rows.slice(0, newer).some((m) => m.body.startsWith("Good, then there's") || m.body.startsWith("Then open your profile"));
}

/** When a text must wait for the morning, the time it may go. Null: send it now. */
async function heldUntil(ctx: AppContext, m: { kind: OutboundKind; account_id: string; timezone: string }): Promise<Date | null> {
  const now = ctx.clock.now();
  const rule = AT_NIGHT[m.kind];
  if (rule === "any" || !inQuietHours(now, m.timezone)) return null;
  if (rule === "answer") {
    const talking = await ctx.db.query(`SELECT 1 FROM messages WHERE account_id = $1 AND direction = 'in' AND created_at > $2 LIMIT 1`, [m.account_id, new Date(now.getTime() - TALKING_WINDOW_MS)]);
    if (talking.rowCount) return null;
  }
  return nextSendableTime(now, m.timezone);
}

/**
 * Past the daily cap a missed call is still somebody's job, so its alert isn't dropped: the email goes out as
 * usual, and one text a day tells the owner to look there.
 */
async function emailInsteadOfText(ctx: AppContext, messageId: string, emailCopy: string | null): Promise<void> {
  const r = await ctx.db.query<{ account_id: string }>(`UPDATE messages SET status = 'failed', error = 'daily text cap reached; emailed' WHERE id = $1 RETURNING account_id`, [messageId]);
  if (emailCopy === "queued") await enqueue(ctx, "message.email_copy", { messageId }, { dedupeKey: `email:${messageId}`, maxAttempts: 5, priority: jobPriority("missed_call") });
  const a = await requireAccount(ctx, r.rows[0]!.account_id);
  const day = isoDate(localParts(ctx.clock.now(), a.timezone));
  await sendToOwner(ctx, a, {
    kind: "info",
    body: `You've had ${DAILY_MISSED_CALL_CAP} missed-call texts in the last day, so the next ones are going to your email instead: ${a.email}. Check there for callers who left a message.`,
    once: `missed_call_cap:${a.id}:${day}`,
  });
  await alertOnce(ctx, `missed_cap:${a.id}`, 12 * 3600_000, { title: "missed-call text cap reached: alerts going by email", detail: { messageId, accountId: a.id } });
}

/**
 * A missed-call alert (text and email) is promised within a minute, so it goes ahead of routine work in the
 * queue. A Monday's worth of summaries goes behind it: an owner waiting for an answer shouldn't wait for those.
 */
function jobPriority(kind: OutboundKind): number {
  return kind === "missed_call" ? PRIORITY.urgent : kind === "summary" ? PRIORITY.bulk : PRIORITY.normal;
}

export async function sendEmailCopy(ctx: AppContext, messageId: string): Promise<void> {
  const r = await ctx.db.query<{ id: string; kind: OutboundKind; body: string; email_text: string | null; email_copy_status: string | null; status: string; mobile: string; error: string | null; texting_line: string; opted_out: boolean; email: string; email_failed_address: string | null; account_status: string }>(
    `SELECT m.id, m.kind, m.body, m.email_text, m.email_copy_status, m.status, COALESCE(m.to_mobile, a.mobile) AS mobile, m.error, a.texting_line, a.sms_opted_out_at IS NOT NULL AS opted_out, a.email, a.email_failed_address, a.status AS account_status
     FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = $1`,
    [messageId],
  );
  const m = r.rows[0];
  if (!m || m.email_copy_status !== "queued") return;
  if (m.account_status === "deleted" && !AFTER_CLOSE.has(m.kind)) return;
  if (emailIsDead(m)) {
    await ctx.db.query(`UPDATE messages SET email_copy_status = 'skipped' WHERE id = $1`, [m.id]);
    return;
  }
  const footer = m.error === CARRIER_OPT_OUT
    ? m.opted_out
      ? `We're emailing this because ${maskPhone(m.mobile)} no longer takes texts from us.`
      : `We couldn't text this to ${maskPhone(m.mobile)}, because that phone is blocking our texts. To turn them back on, text START to ${formatUsPhone(m.texting_line)}.`
    : m.status === "failed"
      ? `We couldn't get this to ${maskPhone(m.mobile)} as a text, so here it is by email. Questions: ${ctx.config.SUPPORT_EMAIL}`
      : `This is a copy of a text Profile Pilot sent to ${maskPhone(m.mobile)}. To answer, reply to the text, not this email.`;
  const text = m.email_text ?? `${m.body}\n\n--\n${footer}`;
  try {
    await ctx.adapters.email.send({ to: m.email, subject: `Profile Pilot: ${SUBJECTS[m.kind]}`, text });
  } catch (e) {
    if (!(e instanceof SendRejectedError)) throw e;
    // Bounced or suppressed: stop writing to it, and tell the owner by text.
    await ctx.db.query(`UPDATE messages SET email_copy_status = 'failed' WHERE id = $1`, [m.id]);
    await recordAddressEvent(ctx, { address: m.email, dead: true, reason: "bounce" });
    return;
  }
  await ctx.db.query(`UPDATE messages SET email_copy_status = 'sent' WHERE id = $1`, [m.id]);
}

export async function logInbound(
  ctx: AppContext,
  accountId: string,
  input: { providerId: string; body: string; mediaCount: number; kind: string; containsApiContent?: boolean },
): Promise<string | null> {
  const r = await ctx.db.query<{ id: string }>(
    `INSERT INTO messages (account_id, direction, kind, body, media_count, provider_id, created_at, contains_api_content)
     VALUES ($1, 'in', $2, $3, $4, $5, $6, $7)
     ON CONFLICT (provider_id) WHERE direction = 'in' AND provider_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [accountId, input.kind, input.body, input.mediaCount, input.providerId || null, ctx.clock.now(), input.containsApiContent ?? false],
  );
  return r.rows[0]?.id ?? null;
}

export function maskPhone(e164: string): string {
  return `(***) ***-${e164.slice(-4)}`;
}
