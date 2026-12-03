import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { enqueue } from "../queue/queue.js";
import type { Account } from "./accounts.js";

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
  | "info";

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
  info: "Message",
};

export async function sendToOwner(
  ctx: AppContext,
  account: Account,
  input: { kind: OutboundKind; body: string; containsApiContent?: boolean; emailText?: string; db?: Db },
): Promise<string> {
  const db = input.db ?? ctx.db;
  const r = await db.query<{ id: string }>(
    `INSERT INTO messages (account_id, direction, kind, body, email_text, contains_api_content, status, email_copy_status, created_at)
     VALUES ($1, 'out', $2, $3, $4, $5, 'queued', 'queued', $6) RETURNING id`,
    [account.id, input.kind, input.body, input.emailText ?? null, input.containsApiContent ?? false, ctx.clock.now()],
  );
  const id = r.rows[0]!.id;
  await enqueue(ctx, "message.deliver", { messageId: id }, { db, maxAttempts: 6 });
  return id;
}

export async function deliverMessage(ctx: AppContext, messageId: string): Promise<void> {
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
  }>(
    `SELECT m.id, m.kind, m.body, m.email_text, m.status, m.email_copy_status, a.mobile, a.email, a.texting_line, a.sms_opted_out_at, a.status AS account_status
     FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = $1`,
    [messageId],
  );
  const m = r.rows[0];
  if (!m) return;
  if (m.account_status === "deleted") return;

  if (m.status === "queued") {
    // After STOP the only text allowed is the one confirmation.
    if (m.sms_opted_out_at && m.kind !== "stop_confirm") {
      await ctx.db.query(`UPDATE messages SET status = 'failed', error = 'owner opted out', email_copy_status = 'skipped' WHERE id = $1`, [m.id]);
      return;
    }
    const sent = await ctx.adapters.sms.send({ from: m.texting_line, to: m.mobile, text: m.body });
    await ctx.db.query(`UPDATE messages SET status = 'sent', provider_id = $2, sent_at = $3 WHERE id = $1`, [m.id, sent.providerId, ctx.clock.now()]);
  }

  if (m.email_copy_status === "queued") {
    const text = m.email_text ?? `${m.body}\n\n--\nThis is a copy of a text Profile Pilot sent to ${maskPhone(m.mobile)}. To answer, reply to the text, not this email.`;
    try {
      await ctx.adapters.email.send({ to: m.email, subject: `Profile Pilot: ${SUBJECTS[m.kind]}`, text });
      await ctx.db.query(`UPDATE messages SET email_copy_status = 'sent' WHERE id = $1`, [m.id]);
    } catch (e) {
      // The text already went out; don't fail the job (that would not resend the text, but would spam retries).
      ctx.log.warn("email copy failed", { messageId: m.id, error: (e as Error).message });
      await ctx.db.query(`UPDATE messages SET email_copy_status = 'failed' WHERE id = $1`, [m.id]);
    }
  }
}

export async function logInbound(
  ctx: AppContext,
  accountId: string,
  input: { providerId: string; body: string; mediaCount: number; kind: string },
): Promise<string | null> {
  const r = await ctx.db.query<{ id: string }>(
    `INSERT INTO messages (account_id, direction, kind, body, media_count, provider_id, created_at)
     VALUES ($1, 'in', $2, $3, $4, $5, $6)
     ON CONFLICT (provider_id) WHERE direction = 'in' AND provider_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [accountId, input.kind, input.body, input.mediaCount, input.providerId || null, ctx.clock.now()],
  );
  return r.rows[0]?.id ?? null;
}

export function maskPhone(e164: string): string {
  return `(***) ***-${e164.slice(-4)}`;
}
