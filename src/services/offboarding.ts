import { carrierGroup, forwardingOff } from "../calls/forwarding.js";
import { displayPhone, HOLD_AFTER_CLOSE_DAYS, holdNumber, purgeRecordings, releaseExpiredHolds } from "../calls/service.js";
import type { AppContext } from "../context.js";
import { DAY, HOUR } from "../lib/time.js";
import { enqueue, reopenDone } from "../queue/queue.js";
import { type Account, deleteUnfinishedSignups, firstName, getAccount, requireAccount } from "./accounts.js";
import { alertOnce } from "./alerting.js";
import { noteAskedWhy, purgeFeedback, whyLine } from "./feedback.js";
import { purgeInvites } from "./invites.js";
import { sendToOwner } from "./messaging.js";
import { forgetTrialUse, recordTrialUse, trialUsedBefore } from "./trials.js";

/**
 * Leaving and data retention.
 *
 * Google requires us to remove our access within 7 business days of a request; we do
 * it straight away in a job. API content (review text, reviewer names, metrics in
 * texts) is purged after 30 days for everyone.
 */

const offboardKey = (accountId: string) => `offboard:${accountId}`;

/** Cancel now (web, Stripe portal): status goes to cancelled and offboarding runs straight away. */
export async function requestCancellation(ctx: AppContext, accountId: string, reason: string): Promise<void> {
  const now = ctx.clock.now();
  await ctx.db.query(
    `UPDATE accounts SET status = 'cancelled', deletion_requested_at = COALESCE(deletion_requested_at, $2), offboard_at = $2 WHERE id = $1 AND status <> 'deleted'`,
    [accountId, now],
  );
  await enqueue(ctx, "account.offboard", { accountId, reason }, { dedupeKey: offboardKey(accountId), maxAttempts: 10 });
  // If a STOP had scheduled it for later, bring it forward.
  await ctx.db.query(`UPDATE jobs SET run_at = $2 WHERE dedupe_key = $1 AND status = 'queued' AND run_at > $2`, [offboardKey(accountId), now]);
}

/**
 * STOP: texting stops at once (the account is opted out, so nothing more is sent or posted),
 * and offboarding is scheduled after a short grace period in which START undoes it. Google's
 * policy allows 7 business days to remove access and data.
 */
export async function scheduleCancellation(ctx: AppContext, accountId: string, reason: string, at: Date): Promise<void> {
  await ctx.db.query(`UPDATE accounts SET deletion_requested_at = COALESCE(deletion_requested_at, $2), offboard_at = $3 WHERE id = $1 AND status <> 'deleted'`, [
    accountId,
    ctx.clock.now(),
    at,
  ]);
  await enqueue(ctx, "account.offboard", { accountId, reason }, { dedupeKey: offboardKey(accountId), maxAttempts: 10, runAt: at });
  // A lapsed subscription may have a later closing on the schedule already: STOP brings it forward.
  await ctx.db.query(`UPDATE jobs SET run_at = $2 WHERE dedupe_key = $1 AND status = 'queued' AND run_at > $2`, [offboardKey(accountId), at]);
}

/**
 * A subscription that lapsed: close the account at `at` unless it is restarted first. Nobody has asked to
 * leave yet, so the clock for Google's removal deadline starts at the closing. An earlier STOP keeps its date.
 */
export async function scheduleLapsedClosing(ctx: AppContext, accountId: string, at: Date): Promise<void> {
  await ctx.db.query(
    `UPDATE accounts SET deletion_requested_at = COALESCE(deletion_requested_at, $2), offboard_at = LEAST(COALESCE(offboard_at, $2), $2) WHERE id = $1 AND status IN ('pending', 'active')`,
    [accountId, at],
  );
  await enqueue(ctx, "account.offboard", { accountId, reason: "subscription lapsed" }, { dedupeKey: offboardKey(accountId), maxAttempts: 10, runAt: at });
}

/** Whether closing this account is queued or under way. */
export async function offboardScheduled(ctx: AppContext, accountId: string): Promise<boolean> {
  const r = await ctx.db.query(`SELECT 1 FROM jobs WHERE dedupe_key = $1 AND status IN ('queued', 'running')`, [offboardKey(accountId)]);
  return r.rowCount > 0;
}

/**
 * START during the grace period: drop the scheduled offboarding. Returns false if it was too late: the closing has
 * begun, and the first thing it does is end the subscription, so "your account stays open" would be untrue.
 * Someone who has just paid again (`paid`) is kept even then, as long as it isn't running this second.
 */
export async function undoScheduledCancellation(ctx: AppContext, accountId: string, opts: { paid?: boolean } = {}): Promise<boolean> {
  return ctx.db.tx(async (t) => {
    // The account first, as everywhere else: a START and a Stripe event landing together would otherwise each hold what the other needs.
    const a = (await t.query<{ offboard_at: Date | null; status: string }>(`SELECT offboard_at, status FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [accountId])).rows[0];
    const del = await t.query(`DELETE FROM jobs WHERE dedupe_key = $1 AND ((status = 'queued' AND attempts = 0) OR ($2::boolean AND status IN ('queued', 'failed')))`, [offboardKey(accountId), Boolean(opts.paid)]);
    if (!del.rowCount) {
      // No job at all: a payment that landed first undid it, or the database came back from a copy, which leaves them out.
      const begun = await t.query(`SELECT 1 FROM jobs WHERE dedupe_key = $1 AND status <> 'done'`, [offboardKey(accountId)]);
      if (begun.rowCount || !a || !["pending", "active"].includes(a.status) || (!opts.paid && a.offboard_at && a.offboard_at <= ctx.clock.now())) return false;
    }
    await t.query(`UPDATE accounts SET offboard_at = NULL, deletion_requested_at = NULL WHERE id = $1 AND status IN ('pending', 'active')`, [accountId]);
    return true;
  });
}

export async function offboard(ctx: AppContext, accountId: string): Promise<void> {
  const a = await getAccount(ctx, accountId);
  // Gone altogether: an unfinished sign-up that had texted STOP, removed when its number moved to a real account.
  if (!a || a.status === "deleted") return;
  if (!a.offboard_at && a.status !== "cancelled") return; // undone by START

  // The money first: an outage at Google must not leave someone who cancelled with a live subscription.
  // And the other way round, so each is tried on every attempt and the first error is raised at the end.
  let stripeError: unknown;
  const running = !["canceled", "incomplete_expired"].includes(a.billing_status);
  // Stripe's own event may have marked it cancelled between two tries: a late charge still has to be looked for.
  if (a.stripe_subscription_id && (running || (a.setup_cancelled_at && a.setup_charged_cents === null))) {
    try {
      if (running) await ctx.adapters.billing.cancelSubscription(a.stripe_subscription_id);
      const charged = a.setup_cancelled_at ? await lateCharge(ctx, a) : null;
      await ctx.db.query(`UPDATE accounts SET billing_status = 'canceled', setup_charged_cents = COALESCE($3, setup_charged_cents) WHERE id = $1 AND stripe_subscription_id = $2`, [a.id, a.stripe_subscription_id, charged]);
    } catch (e) {
      stripeError = e;
    }
  }

  if (a.google_refresh_token_enc) {
    const refresh = ctx.cipher.decrypt(a.google_refresh_token_enc, `${a.id}:refresh`);
    // Google's notification setting covers the whole business account; another of our customers may share it.
    const shared = a.google_account_name
      ? await ctx.db.query(`SELECT 1 FROM accounts WHERE google_account_name = $1 AND id <> $2 AND status IN ('pending', 'active') LIMIT 1`, [a.google_account_name, a.id])
      : null;
    if (a.google_account_name && !shared?.rowCount) {
      try {
        const token = (await ctx.adapters.google.refresh(refresh)).accessToken;
        await ctx.adapters.google.disableNotifications(token, a.google_account_name);
      } catch (e) {
        // Best effort: once the token is revoked Google stops delivering anyway, and our webhook ignores closed accounts.
        ctx.log.warn("could not clear notification setting", { accountId, error: (e as Error).message });
      }
    }
    await ctx.adapters.google.revoke(refresh);
    await ctx.db.query(`UPDATE accounts SET google_refresh_token_enc = NULL, google_access_token_enc = NULL, google_token_expires_at = NULL WHERE id = $1`, [a.id]);
  }
  if (stripeError) throw stripeError;

  // Calls tier: their phone may still forward missed calls to our number. Hold it for a while (callers hear
  // a short notice, and nobody else can be given it), tell the owner how to turn forwarding off, and let the
  // daily purge release it once the hold ends. Recordings and transcripts go now.
  if (a.voice_number) {
    const number = a.voice_number;
    await ctx.db.tx(async (t) => {
      const r = await t.query(`UPDATE accounts SET voice_number = NULL, forwarding_verified_at = NULL WHERE id = $1 AND voice_number = $2`, [a.id, number]);
      if (!r.rowCount) return;
      await holdNumber(ctx, a.id, number, HOLD_AFTER_CLOSE_DAYS, t);
      await sendToOwner(ctx, a, {
        kind: "calls_released",
        body: `Your Profile Pilot account is closed, so your call line ${displayPhone(number)} no longer takes messages. So missed calls go back to your own voicemail, ${forwardingOff(carrierGroup(a.carrier))} on your phone.`,
        db: t,
      });
    });
  }
  await purgeRecordings(ctx, true, accountId);
  // Callers' numbers, names and addresses go with the account.
  await ctx.db.query(`UPDATE calls SET caller = '', caller_name = NULL, job = NULL, summary = NULL WHERE account_id = $1`, [accountId]);

  const photos = await ctx.db.query<{ id: string; storage_key: string }>(
    `SELECT id, storage_key FROM photos WHERE account_id = $1 AND storage_key IS NOT NULL AND storage_deleted_at IS NULL`,
    [accountId],
  );
  for (const p of photos.rows) await ctx.adapters.storage.delete(p.storage_key);

  const now = ctx.clock.now();
  // Someone who never finished setup got no service, so a trial they come back for is their first. Unless they had one before this account.
  const trialStillTheirs = a.sms_opt_in_at === null && !(await trialUsedBefore(ctx, a));
  const closed = await ctx.db.tx(async (t) => {
    // They paid again in the seconds this took. The next try sees the new subscription and ends that one too.
    const paying = await t.query<{ stripe_subscription_id: string | null }>(`SELECT stripe_subscription_id FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [a.id]);
    if (paying.rows[0]?.stripe_subscription_id !== a.stripe_subscription_id) return false;
    // Remember (as keyed hashes) that this person and profile had their trial, before the values are cleared.
    if (trialStillTheirs) await forgetTrialUse(a.id, t);
    else if (a.stripe_subscription_id || a.billing_status !== "none") await recordTrialUse(ctx, a, t);
    await t.query(`DELETE FROM api_content WHERE account_id = $1`, [accountId]);
    await t.query(`DELETE FROM hours_requests WHERE account_id = $1`, [accountId]);
    await t.query(`UPDATE photos SET storage_deleted_at = $2, storage_key = NULL, source_url = NULL, owner_text = NULL, caption = NULL WHERE account_id = $1`, [accountId, now]);
    // Drafts quote reviewer names: remove their text with the account.
    await t.query(
      `UPDATE review_drafts SET status = CASE WHEN status IN ('queued', 'awaiting', 'approved', 'posting') THEN 'skipped' ELSE status END,
         decision = COALESCE(decision, 'cancelled'), draft_text = '[removed: account closed]', final_text = NULL, pending_edit = NULL, star_rating = NULL, reply_state_reason = NULL
       WHERE account_id = $1`,
      [accountId],
    );
    await t.query(`UPDATE announcement_sends SET status = 'left' WHERE account_id = $1 AND status IN ('queued', 'sending')`, [accountId]);
    await t.query(`DELETE FROM jobs WHERE status = 'queued' AND payload->>'accountId' = $1 AND type <> 'message.deliver'`, [accountId]);
    // Kept: the STOP confirmation, and the turn-off-forwarding notice (only our number and a dial code), which still has to go out.
    await t.query(`UPDATE messages SET body = '[removed: account closed]', email_text = NULL, redacted_at = $2 WHERE account_id = $1 AND redacted_at IS NULL AND kind NOT IN ('stop_confirm', 'calls_released')`, [
      accountId,
      now,
    ]);
    await t.query(
      `UPDATE accounts SET status = 'deleted', deleted_at = $2, billing_status = CASE WHEN stripe_subscription_id IS NULL THEN billing_status ELSE 'canceled' END,
         google_refresh_token_enc = NULL, google_access_token_enc = NULL, google_token_expires_at = NULL,
         google_account_name = NULL, google_location_id = NULL, google_location_title = NULL, google_sub = NULL, google_email = NULL,
         pending_mobile = NULL, pending_mobile_at = NULL, pending_email = NULL, email_failed_address = NULL, payment_action_url = NULL
       WHERE id = $1`,
      [accountId, now],
    );
    // In writing, however they left: it is done, and nothing more will be charged.
    await enqueue({ ...ctx, db: t }, "account.closed_email", { accountId }, { dedupeKey: `closed_email:${accountId}` });
    return true;
  });
  if (!closed) {
    await alertOnce(ctx, `paid_while_closing:${a.id}`, DAY, { title: "someone paid again while their account was closing: refund them", detail: { accountId: a.id, customerId: a.stripe_customer_id } });
    throw new Error("a new subscription started while the account was closing");
  }
  // Kept for CONSENT_RETENTION_YEARS: the account row (owner's own name, mobile, email) and consent records, which prove opt-in/opt-out history.
}

/**
 * We cancelled an unfinished setup: did Stripe take the money first? Only when we were late by more than an hour.
 * A person refunds it, and the owner is told so in the email that says the account is closed.
 */
async function lateCharge(ctx: AppContext, a: Account): Promise<number | null> {
  const paid = (await ctx.adapters.billing.subscriptionNow(a.stripe_subscription_id!))?.lastPayment;
  // An earlier payment is one they agreed to: a plan started without a trial, charged that day.
  if (!paid || !a.setup_charge_at || paid.at.getTime() < a.setup_charge_at.getTime() - HOUR) return null;
  await alertOnce(ctx, `setup_charged:${a.id}`, DAY, {
    title: "someone who never finished setup was charged: refund them",
    detail: { accountId: a.id, customerId: a.stripe_customer_id, subscriptionId: a.stripe_subscription_id, amount: `$${(paid.cents / 100).toFixed(2)}`, chargedAt: paid.at.toISOString() },
  });
  return paid.cents;
}

/** We closed it because setup was never finished: what happened to their money, and how to start again. */
async function sendSetupCancelledEmail(ctx: AppContext, a: Account): Promise<void> {
  const c = ctx.config;
  // Cancelled for the first charge, or for a later one? A subscription keeps the date of its trial for ever.
  const trial = a.trial_ends_at !== null && (!a.setup_charge_at || a.setup_charge_at.getTime() <= a.trial_ends_at.getTime() + HOUR);
  const again = trial && c.TRIAL_DAYS >= 1 && !(await trialUsedBefore(ctx, a));
  // A personal invite works once, so while sign-up is closed its owner has no code to come back with.
  const back = a.trial_days !== null && c.SIGNUP_INVITE_CODE
    ? `Write to ${c.SUPPORT_EMAIL} and we'll send you a new invite.`
    : `Sign up at ${c.PUBLIC_BASE_URL}/start any time with the same mobile number.${again ? ` You still get your ${c.TRIAL_DAYS} free days.` : ""}${c.SIGNUP_INVITE_CODE ? " You'll need your invite code." : ""}`;
  const money = a.setup_charged_cents
    ? `Your card was charged $${(a.setup_charged_cents / 100).toFixed(2)} before we got to it. We're sorry. We're refunding all of it, and your bank can take 5 to 10 business days to show it. You won't be charged again.`
    : trial
      ? "You haven't been charged."
      : "You won't be charged again.";
  await ctx.adapters.email.send({
    to: a.email,
    subject: `Profile Pilot: your ${trial ? "free trial" : "subscription"} is cancelled`,
    text:
      `Hi ${firstName(a.owner_name)},\n\nSetup wasn't finished, so we've cancelled your ${trial ? "free trial" : "subscription"} and closed your account. ${money}\n\n` +
      `Want to start again? ${back}\n\n` +
      `We've removed our access to your Google profile and deleted anything we stored from it. We keep ${KEPT_AFTER_CLOSING} for ${c.CONSENT_RETENTION_YEARS} years.\n\nQuestions? Write to ${c.SUPPORT_EMAIL}.\n\nProfile Pilot`,
  });
}

/** What stays of a closed account, in the words the cancel page, both closing emails and the privacy page share. */
export const KEPT_AFTER_CLOSING = "your name, business name, mobile number, email, customer number with Stripe and the record of what you agreed to";

/** Written confirmation that the account is closed. */
export async function sendClosedEmail(ctx: AppContext, accountId: string): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  if (a.status !== "deleted" || !a.email) return;
  if (a.setup_cancelled_at) return sendSetupCancelledEmail(ctx, a);
  const paid = a.billing_status !== "none";
  const why = await whyLine(ctx, a);
  await ctx.adapters.email.send({
    to: a.email,
    subject: "Profile Pilot: your account is closed",
    text:
      `Hi ${firstName(a.owner_name)},\n\nYour Profile Pilot account is closed. ${paid ? "Your subscription is cancelled, so you won't be charged again. " : ""}` +
      `We've removed our access to your Google profile and deleted the photos, review text and drafts we stored. Replies and photos already on Google stay there.\n\n` +
      `We keep ${KEPT_AFTER_CLOSING} for ${ctx.config.CONSENT_RETENTION_YEARS} years, as proof that we had your permission to text you and of what was paid. Then we delete those too.\n\n${why}` +
      `If you change your mind, you can sign up again any time at ${ctx.config.PUBLIC_BASE_URL}. Questions: ${ctx.config.SUPPORT_EMAIL}\n\nProfile Pilot`,
  });
  if (why) await noteAskedWhy(ctx, a.id);
}

/** Google's limit for removing our access and the stored data after the owner asks to leave. */
export const REMOVAL_DEADLINE_BUSINESS_DAYS = 7;
/** Past this many business days a closing that hasn't finished pages a person, with time left to finish by hand. */
export const REMOVAL_ALERT_BUSINESS_DAYS = 4;

/** Whole weekdays (Monday to Friday, UTC) after `from`, up to and including `to`. Holidays aren't counted out, so it errs early. */
export function businessDaysBetween(from: Date, to: Date): number {
  let n = 0;
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  for (d.setUTCDate(d.getUTCDate() + 1); d.getTime() <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

/** Someone who is leaving must not be charged meanwhile: this close to a charge, a closing that failed is tried at every look. */
const PRESS_BEFORE_CHARGE_MS = 3 * HOUR;

/**
 * Every scheduler tick: closings that are due while Stripe still has the subscription. One whose job gave up or is
 * missing is queued again now, not by tomorrow's sweep, and one waiting out its hourly retry goes at once when a charge is near.
 */
export async function queueDueClosings(ctx: AppContext): Promise<void> {
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ id: string; waiting: boolean; near: boolean }>(
    `SELECT a.id, EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'offboard:' || a.id AND j.status IN ('queued', 'running')) AS waiting,
       COALESCE(a.setup_charge_at, CASE WHEN a.billing_status = 'trialing' THEN a.trial_ends_at ELSE a.current_period_ends_at END) BETWEEN $2 AND $3 AS near
     FROM accounts a WHERE a.status <> 'deleted' AND a.offboard_at <= $1 AND a.stripe_subscription_id IS NOT NULL AND a.billing_status NOT IN ('canceled', 'incomplete_expired')`,
    [now, new Date(now.getTime() - HOUR), new Date(now.getTime() + PRESS_BEFORE_CHARGE_MS)],
  );
  for (const a of r.rows) {
    if (!a.waiting) await requeueClosing(ctx, a.id, "closing retried: the subscription is still running");
    else if (a.near) await ctx.db.query(`UPDATE jobs SET run_at = $2 WHERE dedupe_key = $1 AND status = 'queued' AND attempts > 0 AND run_at > $2`, [offboardKey(a.id), now]);
  }
}

async function requeueClosing(ctx: AppContext, accountId: string, reason: string): Promise<void> {
  await reopenDone(ctx, [offboardKey(accountId)]);
  await enqueue(ctx, "account.offboard", { accountId, reason }, { dedupeKey: offboardKey(accountId), maxAttempts: 10 });
}

/**
 * Daily: every account whose closing is due must have it queued or running. A closing that gave up
 * (Google or Stripe down for hours) is queued again, and one still unfinished after
 * REMOVAL_ALERT_BUSINESS_DAYS business days alerts a person, inside Google's 7-business-day limit.
 */
export async function sweepOffboarding(ctx: AppContext): Promise<{ requeued: number; overdue: number }> {
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ id: string; deletion_requested_at: Date }>(
    `SELECT id, deletion_requested_at FROM accounts WHERE status <> 'deleted' AND deletion_requested_at IS NOT NULL AND offboard_at IS NOT NULL AND offboard_at <= $1`,
    [now],
  );
  let requeued = 0;
  let overdue = 0;
  for (const a of r.rows) {
    if (!(await offboardScheduled(ctx, a.id))) {
      await requeueClosing(ctx, a.id, "closing retried by the daily check");
      requeued++;
    }
    const days = businessDaysBetween(a.deletion_requested_at, now);
    if (days >= REMOVAL_ALERT_BUSINESS_DAYS) {
      overdue++;
      await alertOnce(ctx, `closing_late:${a.id}`, 0, {
        title: `account closing unfinished after ${days} business days: Google requires removal within ${REMOVAL_DEADLINE_BUSINESS_DAYS}`,
        detail: { accountId: a.id, requestedAt: a.deletion_requested_at.toISOString() },
      });
    }
  }
  return { requeued, overdue };
}

/** Daily purge of Google API content older than the retention window, plus housekeeping. */
export async function purgeExpired(ctx: AppContext): Promise<{ apiContent: number; messages: number; photos: number }> {
  const now = ctx.clock.now();
  const cutoff = new Date(now.getTime() - ctx.config.API_CONTENT_RETENTION_DAYS * DAY);

  const api = await ctx.db.query(`DELETE FROM api_content WHERE fetched_at < $1`, [cutoff]);
  const msgs = await ctx.db.query(
    `UPDATE messages SET body = '[removed after ${ctx.config.API_CONTENT_RETENTION_DAYS} days: contained Google data]', email_text = NULL, redacted_at = $2
     WHERE contains_api_content AND redacted_at IS NULL AND created_at < $1`,
    [cutoff, now],
  );
  const old = await ctx.db.query<{ id: string; storage_key: string }>(
    `SELECT id, storage_key FROM photos WHERE storage_key IS NOT NULL AND storage_deleted_at IS NULL AND created_at < $1`,
    [cutoff],
  );
  // Database purges first; then stored photos, each on its own, so one storage error can't stop the rest.
  // A draft still queued after 30 days is too old to ask about, and its text names the reviewer.
  await ctx.db.query(`UPDATE review_drafts SET status = 'expired', decision = 'stale', draft_text = '' WHERE status = 'queued' AND created_at < $1`, [cutoff]);
  // Star ratings and Google's moderation reasons on our drafts are Google data too.
  await ctx.db.query(`UPDATE review_drafts SET star_rating = NULL, reply_state_reason = NULL WHERE created_at < $1 AND (star_rating IS NOT NULL OR reply_state_reason IS NOT NULL)`, [cutoff]);
  await ctx.db.query(`DELETE FROM oauth_states WHERE created_at < $1`, [new Date(now.getTime() - 3600_000)]);
  await ctx.db.query(`DELETE FROM rate_events WHERE at < $1`, [new Date(now.getTime() - 7 * DAY)]);
  await ctx.db.query(`DELETE FROM hours_requests WHERE created_at < $1`, [new Date(now.getTime() - 90 * DAY)]);
  await purgeRecordings(ctx);
  await releaseExpiredHolds(ctx);
  await ctx.db.query(`DELETE FROM voice_events WHERE received_at < $1`, [new Date(now.getTime() - 7 * DAY)]);
  await ctx.db.query(`DELETE FROM stripe_events WHERE received_at < $1`, [new Date(now.getTime() - 90 * DAY)]);
  // Job payloads hold only our ids, but last_error can quote a provider's response: keep failures 90 days for debugging.
  await ctx.db.query(`DELETE FROM jobs WHERE status = 'done' AND finished_at < $1`, [cutoff]);
  // Who opened whose page in the console, and why: two years is long enough to look into a complaint.
  await ctx.db.query(`DELETE FROM operator_audit WHERE at < $1`, [new Date(now.getTime() - 730 * DAY)]);
  // Eight a day for every customer, and nobody looks back at one: these would soon be most of the table.
  await ctx.db.query(`DELETE FROM jobs WHERE status = 'done' AND type IN ('review.reconcile', 'profile.watch') AND finished_at < $1`, [new Date(now.getTime() - 2 * DAY)]);
  await ctx.db.query(`DELETE FROM jobs WHERE status = 'failed' AND finished_at < $1`, [new Date(now.getTime() - 90 * DAY)]);
  await purgeUnfinishedSignups(ctx, new Date(now.getTime() - 7 * DAY));
  await purgeInvites(ctx);
  await purgeFeedback(ctx);
  await purgeOldIdentities(ctx);
  let photos = 0;
  for (const p of old.rows) {
    try {
      await ctx.adapters.storage.delete(p.storage_key);
      await ctx.db.query(`UPDATE photos SET storage_deleted_at = $2, storage_key = NULL WHERE id = $1`, [p.id, now]);
      photos++;
    } catch (e) {
      ctx.log.warn("photo delete failed; retried on the next purge", { error: String(e), photoId: p.id });
    }
  }
  return { apiContent: api.rowCount, messages: msgs.rowCount, photos };
}

/**
 * Sign-ups that never started a trial: nothing was connected, so remove them after a week (frees the mobile
 * number). A first payment that never went through (incomplete_expired) counts as never started.
 */
async function purgeUnfinishedSignups(ctx: AppContext, before: Date): Promise<void> {
  await ctx.db.tx(async (t) => {
    const r = await t.query<{ id: string }>(
      `SELECT id FROM accounts WHERE status = 'pending' AND billing_status IN ('none', 'incomplete_expired') AND google_refresh_token_enc IS NULL AND offboard_at IS NULL AND created_at < $1 FOR UPDATE`,
      [before],
    );
    await deleteUnfinishedSignups(t, r.rows.map((x) => x.id));
  });
}

/**
 * The name, number and email of a closed account, and the numbers on its consent records, are kept only as
 * proof of consent. Once CONSENT_RETENTION_YEARS have passed since the closing no claim can need them.
 */
async function purgeOldIdentities(ctx: AppContext): Promise<void> {
  const now = ctx.clock.now();
  const before = new Date(now);
  before.setUTCMonth(before.getUTCMonth() - Math.round(ctx.config.CONSENT_RETENTION_YEARS * 12));
  await ctx.db.tx(async (t) => {
    const r = await t.query<{ id: string }>(
      `UPDATE accounts SET owner_name = '[removed]', business_name = NULL, mobile = '', email = '', stripe_customer_id = NULL, stripe_subscription_id = NULL, carrier = NULL, resume_nonce = NULL, pending_email = NULL, email_failed_address = NULL, identity_purged_at = $2
       WHERE status = 'deleted' AND identity_purged_at IS NULL AND deleted_at < $1 RETURNING id`,
      [before, now],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length) {
      await t.query(`UPDATE announcement_sends SET email = NULL WHERE account_id = ANY($1::uuid[])`, [ids]);
      await t.query(`UPDATE consent_records SET phone = NULL, source = NULL WHERE account_id = ANY($1::uuid[])`, [ids]);
      await t.query(`UPDATE messages SET to_mobile = NULL WHERE account_id = ANY($1::uuid[]) AND to_mobile IS NOT NULL`, [ids]);
    }
    // The one-trial-each hashes are made from the same details: they go after the same time.
    await t.query(`DELETE FROM trials_used u WHERE u.used_at < $1 AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = u.account_id AND a.status <> 'deleted')`, [before]);
  });
}
