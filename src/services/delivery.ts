import { createHash } from "node:crypto";
import type { AddressEvent } from "../adapters/postmark.js";
import type { DeliveryReceipt, TextFailure } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { formatUsPhone } from "../lib/phone.js";
import { DAY, HOUR } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, getAccount } from "./accounts.js";
import { alertOnce } from "./alerting.js";
import { noteBounce } from "./announcements.js";
import { maskPhone, sendToOwner } from "./messaging.js";

/**
 * What happens after a text or an email leaves us. The carrier can drop a text minutes after Telnyx
 * accepted it, and an address can bounce: without this, both look sent and nobody finds out.
 */

/** Below this many failures in an hour, one bad phone is likelier than a carrier filtering us. */
const FILTER_MIN_FAILED = 5;
const FILTER_SHARE = 0.2;

/**
 * Record a receipt. Returns false when no text has that id yet: the receipt can beat our own
 * "sent" update, so the caller queues it for another look.
 */
export async function recordReceipt(ctx: AppContext, r: DeliveryReceipt): Promise<boolean> {
  const failed = r.status === "failed";
  const m = await ctx.db.query<{ id: string; account_id: string; changed: boolean; other_number: boolean }>(
    `WITH found AS (SELECT id, account_id, delivery_status, to_mobile FROM messages WHERE direction = 'out' AND provider_id = $1 FOR UPDATE),
          upd AS (UPDATE messages m SET delivery_status = $2, delivery_code = $3, delivered_at = CASE WHEN $2 = 'delivered' THEN $4::timestamptz END,
                    status = CASE WHEN $2 = 'failed' THEN 'failed' ELSE m.status END, error = CASE WHEN $2 = 'failed' THEN $5 ELSE m.error END
                  FROM found f WHERE m.id = f.id AND f.delivery_status IS NULL RETURNING m.id)
     SELECT f.id, f.account_id, EXISTS (SELECT 1 FROM upd) AS changed, (f.to_mobile IS NOT NULL AND f.to_mobile <> a.mobile) AS other_number FROM found f JOIN accounts a ON a.id = f.account_id`,
    [r.providerId, r.status, r.code ?? null, ctx.clock.now(), failed ? `not delivered: ${r.code ?? ""} ${r.detail ?? ""}`.trim() : null],
  );
  const row = m.rows[0];
  if (!row) return false;
  if (!row.changed || !failed) return true; // the same receipt again, or good news
  const reason = r.reason ?? "carrier";
  ctx.log.warn("text not delivered", { messageId: row.id, accountId: row.account_id, code: r.code, reason });
  if (reason === "sender") await alertSender(ctx, r.code, r.detail);
  else {
    await alertIfFiltered(ctx);
    // Only a text to the owner's own number says anything about their phone.
    if (!row.other_number) await noteTextFailure(ctx, row.account_id, reason);
  }
  return true;
}

/** Our number, campaign or balance is the problem: every owner's texts are failing, so a person hears at once. */
export async function alertSender(ctx: AppContext, code: string | undefined, detail?: string): Promise<void> {
  await alertOnce(ctx, `sms_sender:${code ?? "unknown"}`, 6 * HOUR, { title: "texts are being refused because of our number, campaign or account at Telnyx", detail: { code: code ?? "none", detail: detail ?? "" } });
}

async function alertIfFiltered(ctx: AppContext): Promise<void> {
  const r = await ctx.db.query<{ failed: number; total: number; accounts: number; codes: string | null }>(
    `SELECT count(*) FILTER (WHERE delivery_status = 'failed')::int AS failed, count(*)::int AS total,
            count(DISTINCT account_id) FILTER (WHERE delivery_status = 'failed')::int AS accounts,
            string_agg(DISTINCT delivery_code, ', ') FILTER (WHERE delivery_status = 'failed') AS codes
     FROM messages WHERE delivery_status IS NOT NULL AND sent_at > $1`,
    [new Date(ctx.clock.now().getTime() - HOUR)],
  );
  const { failed, total, accounts, codes } = r.rows[0]!;
  // Several owners, not one phone that is switched off.
  if (Number(failed) < FILTER_MIN_FAILED || Number(accounts) < 3 || Number(failed) / Number(total) < FILTER_SHARE) return;
  await alertOnce(ctx, "sms_filtered", 6 * HOUR, { title: "many texts aren't being delivered: a carrier may be filtering us", detail: { failedLastHour: failed, ofTexts: total, owners: accounts, codes: codes ?? "none" } });
}

/**
 * One owner's phone isn't getting our texts. The email copies still arrive, but they say "reply to the
 * text": tell the owner by email what is wrong and what fixes it, at most once a week.
 */
export async function noteTextFailure(ctx: AppContext, accountId: string, reason: TextFailure): Promise<void> {
  if (reason === "sender" || reason === "content") return; // nothing the owner can do
  if (reason === "carrier") {
    // One lost text is noise (a phone switched off for a day). Two in a row with nothing delivered since isn't.
    const r = await ctx.db.query<{ delivery_status: string }>(
      `SELECT m.delivery_status FROM messages m JOIN accounts a ON a.id = m.account_id
       WHERE m.account_id = $1 AND m.direction = 'out' AND m.delivery_status IN ('delivered', 'failed') AND m.created_at > $2 AND COALESCE(m.to_mobile, a.mobile) = a.mobile ORDER BY m.created_at DESC LIMIT 2`,
      [accountId, new Date(ctx.clock.now().getTime() - 7 * DAY)],
    );
    if (r.rows.length < 2 || r.rows.some((x) => x.delivery_status !== "failed")) return;
  }
  const week = Math.floor(ctx.clock.now().getTime() / (7 * DAY));
  await enqueue(ctx, "account.texts_failing", { accountId, reason }, { dedupeKey: `texts_failing:${accountId}:${week}`, reviveFailed: false });
}

export async function sendTextsFailingEmail(ctx: AppContext, accountId: string, reason: TextFailure): Promise<void> {
  const a = await getAccount(ctx, accountId);
  if (!a || (a.status !== "active" && a.status !== "pending") || emailIsDead(a)) return;
  // They texted STOP and we know: silence is what they asked for.
  if (a.sms_opted_out_at) return;
  const line = formatUsPhone(a.texting_line);
  const settingUp = !a.sms_opt_in_at;
  const what =
    reason === "blocked"
      ? `Your phone is still blocked from our texts because STOP was sent to ${line} at some point. To get texts again, text the word START to ${line} from ${maskPhone(a.mobile)}.\n\nIf you meant to cancel, you can do that at ${ctx.config.PUBLIC_BASE_URL}/account/cancel.`
      : reason === "bad_number"
        ? `The phone company says ${maskPhone(a.mobile)} can't get texts. It may be a landline or a number that has been switched off. ${settingUp ? `Enter the right mobile number at ${ctx.config.PUBLIC_BASE_URL}/onboarding.` : `Change it to the right mobile number at ${ctx.config.PUBLIC_BASE_URL}/account.`}`
        : `Our last few texts to ${maskPhone(a.mobile)} didn't arrive. Check that ${line} isn't blocked on your phone, then text HELP to it. If nothing comes back, email us at ${ctx.config.SUPPORT_EMAIL}.`;
  await ctx.adapters.email.send({ to: a.email, subject: "Profile Pilot: our texts aren't reaching you", text: `${what}\n\n${settingUp ? (reason === "blocked" ? "That START finishes your setup." : "Your setup finishes when you answer YES to our first text.") : "Until then you'll get everything by email, but review replies need your YES by text before they go up."}\n\nProfile Pilot` });
}

type EmailState = Pick<Account, "email"> & { email_failed_address?: string | null };

/** True while the address on the account is the one that bounced. A new address starts clean. */
export function emailIsDead(a: EmailState): boolean {
  return !!a.email_failed_address && a.email_failed_address === a.email.toLowerCase();
}

/** An address bounced for good, complained, or works again. */
export async function recordAddressEvent(ctx: AppContext, e: AddressEvent): Promise<void> {
  const address = e.address.trim().toLowerCase();
  if (!e.dead) {
    await ctx.db.query(`UPDATE accounts SET email_failed_address = NULL, email_failed_at = NULL, email_failed_reason = NULL WHERE lower(email) = $1 AND email_failed_address IS NOT NULL`, [address]);
    return;
  }
  if (e.reason === "bounce") await noteBounce(ctx, address);
  const hit = await ctx.db.query<Account>(
    `UPDATE accounts SET email_failed_address = $1, email_failed_at = $2, email_failed_reason = $3
     WHERE lower(email) = $1 AND status IN ('pending', 'active') AND email_failed_address IS DISTINCT FROM $1 RETURNING *`,
    [address, ctx.clock.now(), e.reason],
  );
  for (const a of hit.rows) {
    ctx.log.warn("an owner's email address stopped working", { accountId: a.id, reason: e.reason });
    // Someone who marked our mail as spam doesn't want a text about it. They keep the texts they signed up for.
    if (e.reason === "complaint" || a.status !== "active" || !a.sms_opt_in_at || a.sms_opted_out_at) continue;
    await sendToOwner(ctx, a, {
      kind: "email_problem",
      body: `Profile Pilot: our emails to ${a.email} are bouncing, so you won't get copies or sign-in links there. Texts still work. Change the address at ${ctx.config.PUBLIC_BASE_URL}/account (sign in with Google), or write to ${ctx.config.SUPPORT_EMAIL}.`,
      once: `email_dead:${createHash("sha256").update(address).digest("hex").slice(0, 16)}`,
    });
  }
}
