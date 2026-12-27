import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { SendRejectedError } from "../adapters/types.js";
import { enqueue, PRIORITY } from "../queue/queue.js";
import { toSmsText } from "../lib/text.js";
import { isoDate, localParts } from "../lib/time.js";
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
  | "help"
  | "stop_confirm"
  | "start_confirm"
  | "google_disconnected"
  | "payment_failed"
  | "billing_paused"
  | "billing_resumed"
  | "nudge"
  | "checkin"
  | "info"
  | "calls_setup"
  | "calls_verified"
  | "calls_test_failed"
  | "calls_released"
  | "calls_still_forwarding"
  | "calls_check"
  | "missed_call"
  | "email_problem";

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
  help: "Help",
  stop_confirm: "You're unsubscribed",
  start_confirm: "You're back on",
  google_disconnected: "Reconnect Google",
  payment_failed: "Payment didn't go through",
  billing_paused: "Profile Pilot is paused",
  billing_resumed: "Profile Pilot is back on",
  nudge: "Time for a new photo?",
  checkin: "Your first few days",
  info: "Message",
  calls_setup: "Your call line is ready",
  calls_verified: "Call forwarding works",
  calls_test_failed: "Call forwarding isn't on yet",
  calls_released: "Turn off call forwarding",
  calls_still_forwarding: "Call forwarding is still on",
  calls_check: "Is call forwarding still on?",
  missed_call: "Missed call",
  email_problem: "Our emails aren't reaching you",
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
  input: { kind: OutboundKind; body: string; containsApiContent?: boolean; emailText?: string; db?: Db; once?: string },
): Promise<string | null> {
  const db = input.db ?? ctx.db;
  const body = toSmsText(input.body);
  const r = await db.query<{ id: string }>(
    `INSERT INTO messages (account_id, direction, kind, body, email_text, contains_api_content, status, email_copy_status, created_at, dedupe_key)
     VALUES ($1, 'out', $2, $3, $4, $5, 'queued', 'queued', $6, $7)
     ON CONFLICT (account_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING id`,
    [account.id, input.kind, body, input.emailText ?? null, input.containsApiContent ?? false, ctx.clock.now(), input.once ?? null],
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
    email: string;
    texting_line: string;
    sms_opted_out_at: Date | null;
    account_status: string;
    account_id: string;
  }>(
    `SELECT m.id, m.account_id, m.kind, m.body, m.email_text, m.status, m.email_copy_status, a.mobile, a.email, a.texting_line, a.sms_opted_out_at, a.status AS account_status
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
    if (m.sms_opted_out_at && !["stop_confirm", "help"].includes(m.kind)) {
      await ctx.db.query(`UPDATE messages SET status = 'failed', error = 'owner opted out', email_copy_status = 'skipped' WHERE id = $1`, [m.id]);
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
        await ctx.db.query(`UPDATE messages SET status = 'failed', error = 'daily text cap reached', email_copy_status = 'skipped' WHERE id = $1`, [m.id]);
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
      await ctx.db.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1`, [m.id, e.message]);
      if (!m.sms_opted_out_at) await noteTextFailure(ctx, m.account_id, e.reason === "bad_address" ? "bad_number" : e.reason);
    }
    if (sent) await ctx.db.query(`UPDATE messages SET status = 'sent', provider_id = $2, sent_at = $3 WHERE id = $1`, [m.id, sent.providerId, ctx.clock.now()]);
  }

  // The email copy is its own job, so an email outage retries the email and never resends the text.
  if (m.email_copy_status === "queued") await enqueue(ctx, "message.email_copy", { messageId: m.id }, { dedupeKey: `email:${m.id}`, maxAttempts: 5, priority: jobPriority(m.kind) });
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
  const r = await ctx.db.query<{ id: string; kind: OutboundKind; body: string; email_text: string | null; email_copy_status: string | null; status: string; mobile: string; email: string; email_failed_address: string | null; account_status: string }>(
    `SELECT m.id, m.kind, m.body, m.email_text, m.email_copy_status, m.status, a.mobile, a.email, a.email_failed_address, a.status AS account_status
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
  const footer =
    m.status === "failed"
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
