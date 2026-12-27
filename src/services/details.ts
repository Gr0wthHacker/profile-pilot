import { type AppContext, inTx } from "../context.js";
import { hmac, safeEqual } from "../lib/crypto.js";
import { formatUsPhone, normalizeUsMobile } from "../lib/phone.js";
import { clip, stripContactsAndLinks } from "../lib/text.js";
import { DAY } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, businessName, cleanEmail, cleanName, findByMobile, firstName, getAccount, isValidTimeZone, needsCheckout, recordConsent, releaseMobile, saidStop, unfinishedSignup, ValidationError } from "./accounts.js";
import { catchUpTrialReminder } from "./billing.js";
import { sendToOwner } from "./messaging.js";
import { undoScheduledCancellation } from "./offboarding.js";
import { hitRateLimit } from "./ratelimit.js";

/**
 * Changing who and where the owner is, after setup: name, time zone, email and mobile number.
 *
 * The mobile number is the key to the account (whoever holds it can post to Google and close the account),
 * and the email is the way back in. So a new one of either is proven before it takes over, and the old one is
 * told. This is also the way back for someone whose old number is gone: sign in by email, move to the new one.
 */

/** Time zones offered on the account page: every US state and the territories. */
export const TIME_ZONES: ReadonlyArray<[zone: string, label: string]> = [
  ["America/New_York", "Eastern"],
  ["America/Chicago", "Central"],
  ["America/Denver", "Mountain"],
  ["America/Phoenix", "Arizona"],
  ["America/Los_Angeles", "Pacific"],
  ["America/Anchorage", "Alaska"],
  ["Pacific/Honolulu", "Hawaii"],
  ["America/Puerto_Rico", "Puerto Rico and US Virgin Islands"],
  ["Pacific/Guam", "Guam"],
  ["Pacific/Pago_Pago", "American Samoa"],
];

export async function updateDetails(ctx: AppContext, a: Account, input: { ownerName: string; timezone: string }): Promise<void> {
  const ownerName = cleanName(input.ownerName, "your name");
  if (!ownerName) throw new ValidationError("Please enter your name.");
  if (!input.timezone || !isValidTimeZone(input.timezone)) throw new ValidationError("Please pick a time zone.");
  await ctx.db.query(`UPDATE accounts SET owner_name = $2, timezone = $3 WHERE id = $1`, [a.id, ownerName, input.timezone]);
  if (ownerName !== a.owner_name) await enqueue(ctx, "billing.sync_customer", { accountId: a.id });
}

// ---------- Email ----------

const EMAIL_LINK_TTL_S = 3600;

/** Ask to move the account to a new email address: nothing changes until the link sent there is used. */
export async function requestEmailChange(ctx: AppContext, a: Account, typed: string): Promise<void> {
  const email = cleanEmail(typed);
  if (email === a.email) throw new ValidationError("That's already the email on your account.");
  if (await hitRateLimit(ctx, `email_change:${a.id}`, 3, DAY)) throw new ValidationError("You've asked to change your email a few times today. Please try again tomorrow.");
  await inTx(ctx, async (tc) => {
    await tc.db.query(`UPDATE accounts SET pending_email = $2 WHERE id = $1`, [a.id, email]);
    await enqueue(tc, "account.confirm_new_email", { accountId: a.id });
  });
}

function emailToken(ctx: AppContext, accountId: string, email: string, exp: number): string {
  return `${accountId}.${exp}.${hmac(ctx.sessionSecret, `email-change:${accountId}:${email}:${exp}`)}`;
}

export async function sendNewEmailLink(ctx: AppContext, accountId: string): Promise<void> {
  const a = await getAccount(ctx, accountId);
  if (!a?.pending_email || a.status === "deleted") return;
  const exp = Math.floor(ctx.clock.now().getTime() / 1000) + EMAIL_LINK_TTL_S;
  await ctx.adapters.email.send({
    to: a.pending_email,
    subject: "Profile Pilot: confirm your new email",
    text: `Hi ${firstName(a.owner_name)},\n\nTap this link to use this address for your Profile Pilot account. It works for one hour.\n\n${ctx.config.PUBLIC_BASE_URL}/account/email?t=${encodeURIComponent(emailToken(ctx, a.id, a.pending_email, exp))}\n\nIf you didn't ask for this, you can ignore this email.\n\nProfile Pilot`,
  });
}

/** The account and new address a link is for, or null once it is used, replaced or an hour old. */
export async function checkEmailToken(ctx: AppContext, token: string): Promise<Account | null> {
  const [id, exp, sig] = token.split(".");
  if (!id || !exp || !sig || !/^[0-9a-f-]{36}$/i.test(id) || !(Number(exp) * 1000 > ctx.clock.now().getTime())) return null;
  const a = await getAccount(ctx, id);
  if (!a?.pending_email || a.status === "deleted") return null;
  return safeEqual(token, emailToken(ctx, a.id, a.pending_email, Number(exp))) ? a : null;
}

export async function confirmEmailChange(ctx: AppContext, token: string): Promise<boolean> {
  const a = await checkEmailToken(ctx, token);
  if (!a) return false;
  const changed = await inTx(ctx, async (tc) => {
    // Sign-in links already sent to the old address stop working with it.
    const r = await tc.db.query(
      `UPDATE accounts SET email = pending_email, pending_email = NULL, email_confirmed_at = $3, resume_nonce = NULL WHERE id = $1 AND pending_email = $2 AND status <> 'deleted' RETURNING id`,
      [a.id, a.pending_email, tc.clock.now()],
    );
    if (!r.rowCount) return false;
    await enqueue(tc, "billing.sync_customer", { accountId: a.id });
    if (a.status === "active" && a.sms_opt_in_at && !a.sms_opted_out_at) {
      await sendToOwner(tc, { ...a, email: a.pending_email! }, { kind: "account_changed", body: `Profile Pilot: the email on your account was changed. If that wasn't you, contact ${tc.config.SUPPORT_EMAIL} right away.` });
    }
    return true;
  });
  if (!changed) return false;
  try {
    // The old address is told too: it's the one place a real owner would see a takeover.
    await ctx.adapters.email.send({
      to: a.email,
      subject: "Profile Pilot: your email was changed",
      text: `Hi ${firstName(a.owner_name)},\n\nYour Profile Pilot account no longer uses this email address. If you made this change, there's nothing to do.\n\nIf you didn't, contact ${ctx.config.SUPPORT_EMAIL} right away.\n\nProfile Pilot`,
    });
  } catch (e) {
    ctx.log.warn("could not tell the old address about an email change", { accountId: a.id, error: (e as Error).message });
  }
  return true;
}

// ---------- Mobile number ----------

/** How long a new number has to answer. */
export const MOBILE_CHANGE_TTL_MS = DAY;

/** The text to the new number. It is that number's opt-in, so it says what will be sent, and it is stored word for word. */
export function mobileChangeText(a: Account): string {
  const name = stripContactsAndLinks(clip(businessName(a), 40));
  return (
    `Profile Pilot: Reply YES to get the texts for ${name} at this number: review drafts, photo confirmations, account alerts and your Monday report. ` +
    `Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to decline.`
  );
}

const ending = (e164: string) => `the number ending ${e164.slice(-4)}`;

/**
 * Ask to move the account to a new mobile number: nothing changes until a YES arrives from it. A number that has
 * told this account to stop is never texted first again; "start" means its owner has to text START to us instead.
 */
export async function requestMobileChange(ctx: AppContext, a: Account, typed: string): Promise<"texted" | "start"> {
  const mobile = normalizeUsMobile(typed);
  if (!mobile) throw new ValidationError("Please enter a US mobile number.");
  if (mobile === a.mobile) throw new ValidationError("That's already the mobile number on your account.");
  // The same rule as at sign-up: without a card on file, nobody can make us text a number.
  if (a.status !== "active" || !a.sms_opt_in_at || needsCheckout(a)) throw new ValidationError("Start your subscription again first, then change your number.");
  if (await hitRateLimit(ctx, `mobile_change:${a.id}`, 3, DAY)) throw new ValidationError("You've changed your number a few times today. Please try again tomorrow.");
  if (await hitRateLimit(ctx, `mobile_change_to:${mobile}`, 3, DAY)) throw new ValidationError("That number has been sent a few confirmation texts today. Please try again tomorrow.");
  const now = ctx.clock.now();
  const holder = await findByMobile(ctx, mobile);
  if (holder && !unfinishedSignup(holder)) throw new ValidationError("That number already has its own Profile Pilot account.");
  const claimed = await ctx.db.query(`SELECT 1 FROM accounts WHERE pending_mobile = $1 AND id <> $2 AND pending_mobile_at > $3 AND status = 'active'`, [mobile, a.id, new Date(now.getTime() - MOBILE_CHANGE_TTL_MS)]);
  if (claimed.rowCount) throw new ValidationError("That number is being confirmed for another account. Please try again tomorrow.");
  const refused = await saidStop(ctx, a.id, mobile);
  await inTx(ctx, async (tc) => {
    await tc.db.query(`UPDATE accounts SET pending_mobile = $2, pending_mobile_at = $3 WHERE id = $1`, [a.id, mobile, now]);
    if (!refused) await sendToOwner(tc, a, { kind: "opt_in_prompt", body: mobileChangeText(a), to: mobile });
    // The old number hears about it first, while there is still time to stop it. (After a STOP it gets nothing.)
    if (!a.sms_opted_out_at) {
      await sendToOwner(tc, a, {
        kind: "account_changed",
        body: `Someone signed in to your Profile Pilot account asked to move your texts to ${ending(mobile)}. If that was you, reply YES from that phone. If not, stop it at ${tc.config.PUBLIC_BASE_URL}/account`,
      });
    }
  });
  return refused ? "start" : "texted";
}

export async function cancelMobileChange(ctx: AppContext, accountId: string): Promise<void> {
  await ctx.db.query(`UPDATE accounts SET pending_mobile = NULL, pending_mobile_at = NULL WHERE id = $1`, [accountId]);
}

/** The account waiting for a YES from this number, if any. */
export async function pendingMobileChange(ctx: AppContext, mobile: string): Promise<Account | null> {
  const r = await ctx.db.query<Account>(`SELECT * FROM accounts WHERE pending_mobile = $1 AND pending_mobile_at > $2 AND status = 'active' ORDER BY pending_mobile_at DESC LIMIT 1`, [
    mobile,
    new Date(ctx.clock.now().getTime() - MOBILE_CHANGE_TTL_MS),
  ]);
  return r.rows[0] ?? null;
}

/** The new number said no (or STOP): forget it, and never text it again for this request. */
export async function declineMobileChange(ctx: AppContext, a: Account, mobile: string, messageId: string | null): Promise<void> {
  await inTx(ctx, async (tc) => {
    const r = await tc.db.query(`UPDATE accounts SET pending_mobile = NULL, pending_mobile_at = NULL WHERE id = $1 AND pending_mobile = $2 RETURNING id`, [a.id, mobile]);
    if (!r.rowCount) return;
    await recordConsent(tc, a.id, "sms_opt_out", false, mobileChangeText(a), messageId ? `message:${messageId}` : "sms", tc.db, mobile);
    await sendToOwner(tc, a, { kind: "stop_confirm", body: "Profile Pilot: OK, you won't get any texts from us at this number.", to: mobile });
  });
}

/** YES from the new number: it becomes the account's number, with its own opt-in on record. */
export async function completeMobileChange(ctx: AppContext, account: Account, mobile: string, messageId: string | null): Promise<void> {
  const free = await releaseMobile(ctx, mobile, account.id);
  await inTx(ctx, async (tc) => {
    const now = tc.clock.now();
    const a = (await tc.db.query<Account>(`SELECT * FROM accounts WHERE id = $1 AND pending_mobile = $2 AND status = 'active' FOR NO KEY UPDATE`, [account.id, mobile])).rows[0];
    if (!a) return; // answered twice, or cancelled a moment ago
    if (!free) {
      await cancelMobileChange(tc, a.id);
      await sendToOwner(tc, a, { kind: "account_changed", body: "Profile Pilot: this number already has its own account, so nothing was changed.", to: mobile });
      return;
    }
    // Whoever had the old number may have texted STOP from it (numbers get reassigned). The owner is here and
    // wants to go on, so the closing that STOP scheduled is off, unless it has already begun.
    if (a.sms_opted_out_at && a.offboard_at && !a.billing_ended_at && !(await undoScheduledCancellation(tc, a.id))) {
      await cancelMobileChange(tc, a.id);
      return;
    }
    await recordConsent(tc, a.id, "sms_opt_in", true, mobileChangeText(a), messageId ? `message:${messageId}` : "sms", tc.db, mobile);
    // Forwarding was set on the old phone, by the old phone's carrier.
    await tc.db.query(
      `UPDATE accounts SET mobile = $2, pending_mobile = NULL, pending_mobile_at = NULL, sms_opted_out_at = NULL, forwarding_verified_at = NULL WHERE id = $1`,
      [a.id, mobile],
    );
    await catchUpTrialReminder(tc, a);
    // Looks up the new carrier and texts the new phone its forwarding code.
    if (a.plan === "calls") await enqueue(tc, "calls.mobile_changed", { accountId: a.id });
    await sendToOwner(tc, { ...a, mobile, sms_opted_out_at: null }, { kind: "account_changed", body: `Profile Pilot: done. Your review drafts and Monday report come to this number now. Reply HELP for help, STOP to cancel.` });
    if (!a.sms_opted_out_at) {
      await sendToOwner(tc, a, {
        kind: "account_changed",
        body: `Your Profile Pilot texts now go to ${ending(mobile)}, not this phone. If you didn't ask for that, contact ${tc.config.SUPPORT_EMAIL} right away.`,
        to: a.mobile,
      });
    }
    // A draft waiting for an answer was texted to the old phone: ask again on the new one.
    await tc.db.query(`UPDATE review_drafts SET status = 'queued', pending_edit = NULL WHERE account_id = $1 AND status = 'awaiting'`, [a.id]);
    // One still held for the morning would arrive here beside the new one.
    await tc.db.query(`UPDATE messages SET status = 'failed', error = 'asked again on the new number', email_copy_status = 'skipped' WHERE account_id = $1 AND kind IN ('review_prompt', 'hours_question') AND status = 'queued'`, [a.id]);
    await enqueue(tc, "review.prompt_next", { accountId: a.id });
    // The same for a question about their hours: a YES from this phone counts only once it has been asked here.
    const hours = await tc.db.query(`UPDATE hours_requests SET yielded_at = $2 WHERE account_id = $1 AND status = 'awaiting' RETURNING id`, [a.id, now]);
    if (hours.rowCount) await enqueue(tc, "hours.remind", { accountId: a.id, attempt: 1 }, { runAt: new Date(now.getTime() + 60_000) });
  });
}

/** For the account page: the number waiting for its YES, formatted, or null. */
export function pendingMobileLabel(ctx: AppContext, a: Account): string | null {
  if (!a.pending_mobile || !a.pending_mobile_at || ctx.clock.now().getTime() - a.pending_mobile_at.getTime() > MOBILE_CHANGE_TTL_MS) return null;
  return formatUsPhone(a.pending_mobile);
}
