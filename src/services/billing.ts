import type { BillingEvent, BillingInterval, Plan } from "../adapters/types.js";
import { callsCaughtSoFar } from "../calls/service.js";
import { type AppContext, inTx } from "../context.js";
import type { Db } from "../db/db.js";
import { DAY, HOUR, isoDate, localParts, nextSendableTime, shortDate } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, getAccount, isServiceable, requireAccount } from "./accounts.js";
import { saveStripeReason } from "./feedback.js";
import { sendToOwner } from "./messaging.js";
import { requestCancellation, scheduleLapsedClosing, undoScheduledCancellation } from "./offboarding.js";
import { hitRateLimit } from "./ratelimit.js";
import { recordTrialUse, trialUsedBefore } from "./trials.js";
import { cancelsUnfinished, endsUnfinished } from "./unfinished.js";

/** Subscription states in which the account still has a live Stripe subscription. */
const LIVE = new Set(["trialing", "active", "past_due", "unpaid", "paused"]);

/** Stripe: 14-day trial with a card on file. Pilot is $39/mo; Pilot + Calls is $59/mo behind CALLS_TIER_ENABLED. */
export const PLAN_PRICE: Record<Plan, number> = { pilot: 39, calls: 59 };

/** The plan an owner may pick: Calls only while the tier is switched on. */
export function allowedPlan(ctx: AppContext, requested: unknown): Plan {
  return requested === "calls" && ctx.config.CALLS_TIER_ENABLED ? "calls" : "pilot";
}

/** Yearly is ten times monthly (two months free): Pilot $390, Pilot + Calls $590. */
export const PLAN_YEARLY_PRICE: Record<Plan, number> = { pilot: 390, calls: 590 };

/** The price in words, for texts and pages. */
export function priceLabel(interval: string, plan: string = "pilot"): string {
  const p: Plan = plan === "calls" ? "calls" : "pilot";
  return interval === "year" ? `$${PLAN_YEARLY_PRICE[p]} a year` : `$${PLAN_PRICE[p]} a month`;
}

/** Yearly billing needs its own Stripe price for each plan; mock billing always offers it. */
export function annualOffered(ctx: AppContext, plan: Plan = "pilot"): boolean {
  if (ctx.config.modes.billing === "mock") return true;
  return Boolean(plan === "calls" ? ctx.config.STRIPE_PRICE_CALLS_ANNUAL : ctx.config.STRIPE_PRICE_PILOT_ANNUAL);
}

/** Free days this account's next checkout gets: what their invite promised, or TRIAL_DAYS. None after a first subscription, on this account or an earlier one. */
export async function trialDaysFor(ctx: AppContext, account: Account): Promise<number> {
  return account.stripe_subscription_id || (await trialUsedBefore(ctx, account)) ? 0 : (account.trial_days ?? ctx.config.TRIAL_DAYS);
}

export async function startCheckout(ctx: AppContext, account: Account, plan: Plan = "pilot", interval: BillingInterval = "month"): Promise<string> {
  const chosen = allowedPlan(ctx, plan);
  const base = ctx.config.PUBLIC_BASE_URL;
  const trialDays = await trialDaysFor(ctx, account);
  const { url } = await ctx.adapters.billing.createCheckout({
    accountId: account.id,
    email: account.email,
    customerId: account.stripe_customer_id ?? undefined,
    plan: chosen,
    interval: interval === "year" && annualOffered(ctx, chosen) ? "year" : "month",
    successUrl: `${base}/onboarding?checkout=done&session_id={CHECKOUT_SESSION_ID}`, // Stripe fills in the id
    cancelUrl: `${base}/onboarding?checkout=cancelled`,
    trialDays,
  });
  return url;
}

/**
 * The owner is back from Stripe, possibly before its webhook. Read the finished checkout from Stripe and
 * apply it, so they carry on with setup instead of seeing "start your trial" again and paying twice.
 */
export async function applyCheckoutReturn(ctx: AppContext, account: Account, sessionId: string): Promise<boolean> {
  if (!/^cs_[A-Za-z0-9_]{8,250}$/.test(sessionId)) return false;
  const events = await ctx.adapters.billing.completedCheckout(sessionId);
  // Someone else's session id in the address bar changes nothing.
  if (!events?.length || !events.every((e) => "accountId" in e && e.accountId === account.id)) return false;
  for (const e of events) await handleBillingEvent(ctx, e);
  return true;
}

/** Run at startup: a price id that doesn't match our pages would charge people something we never told them. */
export async function verifyPrices(ctx: AppContext): Promise<void> {
  const expected = { pilot: { month: PLAN_PRICE.pilot, year: PLAN_YEARLY_PRICE.pilot }, calls: { month: PLAN_PRICE.calls, year: PLAN_YEARLY_PRICE.calls } };
  const problems = await ctx.adapters.billing.checkPrices(expected);
  if (problems.length) await ctx.adapters.alerts.send({ title: "Stripe prices don't match what our pages say", detail: Object.fromEntries(problems.map((p, i) => [`price ${i + 1}`, p])) });
}

async function findAccount(ctx: AppContext, ids: { accountId?: string; customerId?: string; subscriptionId?: string }): Promise<Account | null> {
  if (ids.accountId) {
    const a = await getAccount(ctx, ids.accountId);
    if (a) return a;
  }
  const r = await ctx.db.query<Account>(
    `SELECT * FROM accounts WHERE (stripe_customer_id = $1 AND $1 <> '') OR (stripe_subscription_id = $2 AND $2 <> '') ORDER BY created_at DESC LIMIT 1`,
    [ids.customerId ?? "", ids.subscriptionId ?? ""],
  );
  return r.rows[0] ?? null;
}

/**
 * Apply a Stripe event. Redeliveries are dropped by event id, and an event older than the last
 * one applied to the account doesn't overwrite newer state (Stripe doesn't guarantee order).
 */
export async function handleBillingEvent(ctx: AppContext, ev: BillingEvent): Promise<void> {
  if (ev.eventId) {
    const seen = await ctx.db.query(`SELECT 1 FROM stripe_events WHERE id = $1`, [ev.eventId]);
    if (seen.rowCount) return;
  }
  await applyBillingEvent(ctx, ev);
  if (ev.eventId) {
    await ctx.db.query(`INSERT INTO stripe_events (id, type, received_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [ev.eventId, ev.type, ctx.clock.now()]);
  }
}

async function applyBillingEvent(ctx: AppContext, ev: BillingEvent): Promise<void> {
  switch (ev.type) {
    case "checkout_completed": {
      const a = await findAccount(ctx, ev);
      if (!a) return ctx.log.warn("checkout for unknown account", { accountId: ev.accountId });
      // A Checkout tab left open and finished after the account was closed: nothing would ever stop the charges.
      if (a.status === "deleted" || a.status === "cancelled") return cancelOrphan(ctx, a, ev.subscriptionId);
      // A second checkout finished (two tabs, back button): keep the first subscription, cancel the new one.
      if (a.stripe_subscription_id && a.stripe_subscription_id !== ev.subscriptionId && LIVE.has(a.billing_status)) return cancelDuplicate(ctx, a.id, ev.subscriptionId);
      // The same check again inside the update: two checkouts finishing at the same moment both pass the one above.
      const upd = await ctx.db.query(
        // Dates of an earlier subscription say nothing about this one: its own arrive with its next event.
        `UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3,
           trial_ends_at = CASE WHEN stripe_subscription_id = $3 THEN trial_ends_at END,
           current_period_ends_at = CASE WHEN stripe_subscription_id = $3 THEN current_period_ends_at END,
           setup_charge_at = CASE WHEN stripe_subscription_id = $3 THEN setup_charge_at END,
           billing_status = CASE WHEN billing_status IN ('none', 'incomplete', 'incomplete_expired') THEN 'trialing'
             WHEN billing_status = 'canceled' AND stripe_subscription_id IS DISTINCT FROM $3 THEN 'active' ELSE billing_status END
         WHERE id = $1 AND (stripe_subscription_id IS NULL OR stripe_subscription_id = $3 OR NOT (billing_status = ANY($4::text[])))`,
        [a.id, ev.customerId, ev.subscriptionId, [...LIVE]],
      );
      if (!upd.rowCount) {
        return cancelDuplicate(ctx, a.id, ev.subscriptionId);
      }
      if (ev.plan) await applyPlan(ctx, a, ev.plan);
      await recordTrialUse(ctx, a);
      return;
    }
    case "subscription_updated": {
      const a = await findAccount(ctx, ev);
      if (!a) return ctx.log.warn("subscription for unknown account", { customerId: ev.customerId });
      if ((a.status === "deleted" || a.status === "cancelled") && LIVE.has(ev.status) && a.stripe_subscription_id !== ev.subscriptionId) return cancelOrphan(ctx, a, ev.subscriptionId);
      // Events about a duplicate subscription must not replace the real one. If the duplicate is running (an old
      // Checkout tab finished late) it is charging the owner twice: end it. Only one we made, which names the account.
      if (a.stripe_subscription_id && a.stripe_subscription_id !== ev.subscriptionId && LIVE.has(a.billing_status)) {
        if (ev.accountId === a.id && LIVE.has(ev.status)) await cancelDuplicate(ctx, a.id, ev.subscriptionId);
        return;
      }
      if (ev.created && a.billing_event_at && ev.created.getTime() < a.billing_event_at.getTime()) return; // stale
      const now = ctx.clock.now();
      const applied = await ctx.db.tx(async (t) => {
        // The state change and the texts it calls for commit together, so a crash can't lose or double a text.
        const before = (await t.query<Account>(`SELECT * FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [a.id])).rows[0]!;
        // The checks above again, under the row lock, for events that arrive at the same moment as another.
        if (before.stripe_subscription_id && before.stripe_subscription_id !== ev.subscriptionId && LIVE.has(before.billing_status)) return false;
        if (ev.created && before.billing_event_at && ev.created.getTime() < before.billing_event_at.getTime()) return false;
        const goodStanding = ev.status === "active" || ev.status === "trialing";
        const pausedAt = ev.collectionPaused === undefined ? before.billing_paused_at : ev.collectionPaused ? (before.billing_paused_at ?? now) : null;
        await t.query(
          `UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3, billing_status = $4, trial_ends_at = $5, billing_event_at = COALESCE($6, billing_event_at),
             billing_interval = COALESCE($7, billing_interval), setup_charge_at = CASE WHEN stripe_subscription_id = $3 THEN setup_charge_at END, billing_paused_at = $8, subscription_ends_at = $9,
             current_period_ends_at = COALESCE($11, current_period_ends_at),
             subscription_started_at = COALESCE($12, CASE WHEN stripe_subscription_id = $3 THEN subscription_started_at END, $13),
             payment_action_url = CASE WHEN $4::text = 'past_due' THEN payment_action_url END,
             billing_ended_at = CASE WHEN $10::boolean THEN NULL ELSE billing_ended_at END WHERE id = $1`,
          [
            a.id,
            ev.customerId,
            ev.subscriptionId,
            ev.status,
            ev.trialEnd,
            ev.created ?? null,
            ev.interval ?? null,
            pausedAt,
            ev.endsAt === undefined ? before.subscription_ends_at : ev.endsAt,
            goodStanding,
            ev.periodEnd ?? null,
            ev.startedAt ?? null,
            now,
          ],
        );
        // A charge date went by with setup unfinished: our cancelling was late, or its worker was down. Stripe takes the
        // money about an hour after this, so the scheduler still has time (services/unfinished.ts).
        const charge = before.billing_status === "trialing" ? before.trial_ends_at : before.current_period_ends_at;
        const passed = charge && charge <= now && (before.billing_status === "trialing" || (ev.periodEnd && ev.periodEnd > charge));
        if (before.status === "pending" && passed && ["active", "past_due", "unpaid"].includes(ev.status) && cancelsUnfinished(ctx)) {
          await t.query(`UPDATE accounts SET setup_charge_at = COALESCE(setup_charge_at, $2) WHERE id = $1`, [a.id, charge]);
        }
        const after: Account = { ...before, billing_status: ev.status, billing_paused_at: pausedAt };
        // A lapsed subscription restarted: paying again is a decision to stay, so the scheduled closing is off.
        const restarted = goodStanding && before.billing_ended_at !== null;
        // Failing here has Stripe send the event again: by then the closing that was running is over, one way or the other.
        if (restarted && before.offboard_at && !(await undoScheduledCancellation({ ...ctx, db: t }, a.id, { paid: true }))) throw new Error("the account is closing this very moment");
        const texting = before.status === "active" && before.sms_opt_in_at !== null && before.sms_opted_out_at === null;
        const paused = !before.billing_paused_at && pausedAt;
        const unpaused = before.billing_paused_at && !pausedAt;
        if (paused && texting) {
          await sendToOwner(ctx, after, {
            kind: "billing_paused",
            body: `Profile Pilot is paused because your subscription is paused, so new review drafts and photo posts are on hold. To start again, resume it under Manage billing at ${ctx.config.PUBLIC_BASE_URL}/history`,
            db: t,
          });
        }
        if (unpaused && texting && isServiceable(after)) {
          await sendToOwner(ctx, after, { kind: "billing_resumed", body: "Profile Pilot is back on. Reviews that came in while you were paused will come here one at a time.", db: t });
        }
        if (restarted && !unpaused && texting && isServiceable(after)) {
          await sendToOwner(ctx, after, { kind: "billing_resumed", body: "Your Profile Pilot subscription is running again, so your account stays open. Reviews that came in meanwhile will come here one at a time.", db: t });
        }
        // Back in good standing (a failed payment fixed, a pause ended, a lapsed subscription restarted): drafts that queued meanwhile go out.
        const wasHeld = ["past_due", "unpaid", "incomplete"].includes(before.billing_status) || unpaused || restarted;
        if (wasHeld && goodStanding && before.sms_opt_in_at) await resumeAfterHold(ctx, a.id, t);
        return true;
      });
      if (applied && ev.plan) await applyPlan(ctx, (await getAccount(ctx, a.id)) ?? a, ev.plan);
      return;
    }
    case "subscription_deleted": {
      const a = await findAccount(ctx, ev);
      if (!a) return;
      if (a.stripe_subscription_id && a.stripe_subscription_id !== ev.subscriptionId) return; // a duplicate we cancelled
      const closing = a.status === "deleted" || a.status === "cancelled";
      // Failed payments (or a trial that ended with no card) aren't a request to leave: keep the account a while.
      if (!closing && ev.reason !== "cancellation_requested") return subscriptionLapsed(ctx, a, ev);
      await ctx.db.query(`UPDATE accounts SET billing_status = 'canceled', billing_event_at = COALESCE($2, billing_event_at) WHERE id = $1`, [a.id, ev.created ?? null]);
      // Ending the subscription on purpose (in Stripe's portal) is leaving: revoke Google access and delete data.
      if (!closing) await requestCancellation(ctx, a.id, "subscription ended");
      if (!closing) await saveStripeReason(ctx, a.id, ev.feedback, ev.comment);
      return;
    }
    case "trial_will_end": {
      const a = await findAccount(ctx, ev);
      // Pending counts too: the card is on file, so the trial ends in a charge whether or not they finished setting up.
      // Someone inside the STOP grace period counts as well: Stripe says this once, and they may still text START. The job looks again.
      if (!a || !["pending", "active"].includes(a.status)) return;
      const day = ev.trialEnd ? isoDate(localParts(ev.trialEnd, a.timezone)) : "unknown";
      // Stripe sends this three days before the trial ends (day 11 of 14). The spec's text goes on day 12,
      // two days before, and never at night.
      const now = ctx.clock.now();
      const due = ev.trialEnd ? new Date(Math.max(now.getTime(), ev.trialEnd.getTime() - TRIAL_TEXT_DAYS_BEFORE * DAY)) : now;
      await enqueue(ctx, "billing.trial_ending", { accountId: a.id, trialEnd: ev.trialEnd?.toISOString() ?? null }, { dedupeKey: `trial_ending:${a.id}:${day}`, runAt: nextSendableTime(due, a.timezone) });
      return;
    }
    case "payment_failed": {
      const a = await findAccount(ctx, ev);
      if (!a || a.status !== "active" || a.sms_opted_out_at || otherSubscription(a, ev.subscriptionId)) return;
      // The bank asked for a confirmation: the owner has been sent there, and a new card isn't what's needed.
      if (a.payment_action_url) return;
      // Stripe retries a failed payment several times; one text every few days is enough. The limit and the text commit together.
      await inTx(ctx, async (tc) => {
        if (await hitRateLimit(tc, `payment_failed:${a.id}`, 1, 3 * 24 * 3600_000)) return;
        await sendToOwner(tc, a, {
          kind: "payment_failed",
          body: `Profile Pilot: your card payment didn't go through. To keep your review replies and posts going, update your card under Manage billing at ${ctx.config.PUBLIC_BASE_URL}/history`,
        });
      });
      return;
    }
    case "payment_action_required": {
      // The card works, but the bank wants the owner to approve the payment (3D Secure). Stripe hosts the page for it.
      const a = await findAccount(ctx, ev);
      if (!a || a.status !== "active" || a.sms_opted_out_at || otherSubscription(a, ev.subscriptionId)) return;
      if (!ev.url || !/^https:\/\/([a-z0-9-]+\.)*stripe\.com\//.test(ev.url)) return;
      await inTx(ctx, async (tc) => {
        await tc.db.query(`UPDATE accounts SET payment_action_url = $2 WHERE id = $1`, [a.id, ev.url]);
        if (await hitRateLimit(tc, `payment_action:${a.id}`, 1, 3 * DAY)) return;
        await sendToOwner(tc, a, {
          kind: "payment_failed",
          body: `Profile Pilot: your bank wants you to confirm your payment before it goes through. Open ${ctx.config.PUBLIC_BASE_URL}/history and tap Confirm payment.`,
        });
      });
      return;
    }
    case "checkout_expired": {
      // Stripe closes an unfinished Checkout after 24 hours. If the owner never came back, email once.
      const a = await findAccount(ctx, { accountId: ev.accountId });
      if (!a || a.status !== "pending" || a.billing_status !== "none" || a.checkout_reminder_at) return;
      await enqueue(ctx, "billing.checkout_reminder", { accountId: a.id }, { dedupeKey: `checkout_reminder:${a.id}` });
      return;
    }
    case "dispute_opened":
      return disputeOpened(ctx, ev);
    case "dispute_closed":
      return disputeClosed(ctx, ev);
    case "ignored":
      return;
  }
}

/** An event about a subscription other than the one this account runs on (a duplicate we cancelled). */
function otherSubscription(a: Account, subscriptionId: string | undefined): boolean {
  return Boolean(subscriptionId && a.stripe_subscription_id && a.stripe_subscription_id !== subscriptionId);
}

/** The reminder goes this many days before a lapsed account closes. */
const CLOSING_REMINDER_DAYS = 3;

/**
 * The subscription ended without anyone asking: the card kept failing, or a dispute ended it. Work stops
 * at once, but the account, its Google connection and its history wait BILLING_GRACE_DAYS for a restart.
 * The owner is told now and again shortly before the account closes.
 */
async function subscriptionLapsed(ctx: AppContext, a: Account, ev: Extract<BillingEvent, { type: "subscription_deleted" }>): Promise<void> {
  const now = ctx.clock.now();
  const closesAt = new Date(now.getTime() + ctx.config.BILLING_GRACE_DAYS * DAY);
  await inTx(ctx, async (tc) => {
    const first = await tc.db.query(
      `UPDATE accounts SET billing_status = 'canceled', billing_event_at = COALESCE($2, billing_event_at), billing_ended_at = $3, billing_paused_at = NULL,
         subscription_ends_at = NULL, payment_action_url = NULL WHERE id = $1 AND billing_ended_at IS NULL RETURNING id`,
      [a.id, ev.created ?? null, now],
    );
    if (!first.rowCount) return;
    await scheduleLapsedClosing(tc, a.id, closesAt);
    const job = { accountId: a.id, endedAt: now.toISOString(), paymentFailed: ev.reason === "payment_failed" };
    await enqueue(tc, "billing.ended_notice", { ...job, reminder: false });
    const remindAt = new Date(closesAt.getTime() - CLOSING_REMINDER_DAYS * DAY);
    if (remindAt > now) await enqueue(tc, "billing.ended_notice", { ...job, reminder: true }, { runAt: nextSendableTime(remindAt, a.timezone) });
  });
}

/** Tell the owner their subscription ended and until when they can restart it: by text (with its email copy), or by email alone if they don't take texts. */
export async function sendBillingEndedNotice(ctx: AppContext, p: { accountId: string; endedAt: string; paymentFailed: boolean; reminder: boolean }): Promise<void> {
  const a = await getAccount(ctx, p.accountId);
  // Restarted, closed, or lapsed again since this was queued.
  if (!a || !["active", "pending"].includes(a.status) || !a.offboard_at || a.billing_ended_at?.toISOString() !== p.endedAt) return;
  // STOP since then, or a STOP's own closing already on the way: they are leaving and have been told so. An older
  // STOP, from before they paid again on the web, only means this goes by email.
  const lapseCloses = a.billing_ended_at.getTime() + ctx.config.BILLING_GRACE_DAYS * DAY;
  if (a.sms_opted_out_at && (a.sms_opted_out_at > a.billing_ended_at || a.offboard_at.getTime() < lapseCloses)) return;
  const by = shortDate(localParts(a.offboard_at, a.timezone));
  const url = `${ctx.config.PUBLIC_BASE_URL}/history`;
  const why = p.paymentFailed ? "ended because the payment didn't go through" : "has ended";
  const body = a.disputed_at
    ? `Your Profile Pilot subscription ended while a card payment is disputed. Your account closes on ${by} unless that's settled. Questions: ${ctx.config.SUPPORT_EMAIL}`
    : p.reminder
    ? `Profile Pilot: your account closes on ${by} because your subscription ended. To keep it, restart at ${url}. If you don't want it, there's nothing to do.`
    : `Your Profile Pilot subscription ${why}, so review replies and posts are on hold. Restart by ${by} at ${url} to keep your account. After that we close it and delete its data.`;
  if (a.status === "active" && a.sms_opt_in_at && !a.sms_opted_out_at) {
    await sendToOwner(ctx, a, { kind: "billing_ended", body, once: `billing_ended:${p.endedAt}:${p.reminder ? "reminder" : "first"}` });
    return;
  }
  await ctx.adapters.email.send({ to: a.email, subject: "Profile Pilot: your subscription ended", text: `Hi ${a.owner_name.split(/\s+/)[0]},\n\n${body}\n\nProfile Pilot` });
}

/**
 * Record the plan the subscription is on. Moving to Calls gets the owner a voice number (once
 * they're set up); moving back to Pilot gives the number back. A Calls price arriving while the
 * tier is switched off is kept as Pilot, so nothing is bought until the flag is on.
 */
export async function applyPlan(ctx: AppContext, a: Account, plan: Plan): Promise<void> {
  const effective = allowedPlan(ctx, plan);
  if (plan === "calls" && effective !== "calls") {
    ctx.log.warn("calls plan while CALLS_TIER_ENABLED is off", { accountId: a.id });
    // Turning the tier off stops new sales. It must not move paying Calls customers to Pilot and give their numbers away.
    if (a.plan === "calls") return;
  }
  if (effective === a.plan) return;
  await ctx.db.query(`UPDATE accounts SET plan = $2 WHERE id = $1`, [a.id, effective]);
  if (effective === "calls" && a.status === "active") await enqueue(ctx, "calls.provision", { accountId: a.id });
  if (effective === "pilot" && a.voice_number) await enqueue(ctx, "calls.release", { accountId: a.id });
}

/** Work held for billing starts again: queued drafts go out, and reviews that came in meanwhile are picked up. */
async function resumeAfterHold(ctx: AppContext, accountId: string, db: Db): Promise<void> {
  await enqueue(ctx, "review.prompt_next", { accountId }, { db });
  await enqueue(ctx, "review.reconcile", { accountId }, { db, maxAttempts: 3 });
}

type DisputeEvent = Extract<BillingEvent, { type: "dispute_opened" | "dispute_closed" }>;

/** Dispute outcomes that end the hold: the bank sided with us, or the early warning closed without a chargeback. */
const DISPUTE_CLEARED = new Set(["won", "warning_closed"]);
/** Dispute outcomes in which the money went back to the cardholder: the hold stays until a person decides. */
const DISPUTE_LOST = new Set(["lost", "prevented"]);

async function disputeAccount(ctx: AppContext, ev: DisputeEvent): Promise<Account | null> {
  const known = await ctx.db.query<{ account_id: string }>(`SELECT account_id FROM billing_disputes WHERE id = $1`, [ev.disputeId]);
  if (known.rows[0]) return getAccount(ctx, known.rows[0].account_id);
  // A Stripe error here fails the webhook, so Stripe delivers the event again.
  const customerId = ev.customerId ?? (ev.chargeId ? await ctx.adapters.billing.customerForCharge(ev.chargeId) : null);
  return customerId ? findAccount(ctx, { customerId }) : null;
}

/**
 * A card dispute (chargeback, or an early warning of one). Work stops at once, as for an unpaid
 * account, and a person is alerted. The owner isn't texted: the cardholder who disputed may not
 * be them, and the history page says what's going on.
 */
async function disputeOpened(ctx: AppContext, ev: Extract<BillingEvent, { type: "dispute_opened" }>): Promise<void> {
  const a = await disputeAccount(ctx, ev);
  const detail = { disputeId: ev.disputeId, chargeId: ev.chargeId, status: ev.status, reason: ev.reason, amount: ev.amount, currency: ev.currency };
  if (!a) {
    await ctx.adapters.alerts.send({ title: "card dispute for an unknown customer", detail });
    return;
  }
  const now = ctx.clock.now();
  await ctx.db.tx(async (t) => {
    await t.query(
      `INSERT INTO billing_disputes (id, account_id, charge_id, status, reason, amount, currency, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [ev.disputeId, a.id, ev.chargeId ?? null, ev.status, ev.reason ?? null, ev.amount ?? null, ev.currency ?? null, now],
    );
    // Stripe doesn't promise the order: a dispute already closed (or cleared by us) by the time this arrives holds nothing.
    await t.query(
      `UPDATE accounts SET disputed_at = COALESCE(disputed_at, $2) WHERE id = $1 AND EXISTS (SELECT 1 FROM billing_disputes WHERE id = $3 AND cleared_at IS NULL AND (closed_at IS NULL OR NOT (status = ANY($4::text[]))))`,
      [a.id, now, ev.disputeId, [...DISPUTE_CLEARED]],
    );
  });
  await ctx.adapters.alerts.send({ title: "card dispute: work paused for the account", detail: { accountId: a.id, ...detail } });
}

async function disputeClosed(ctx: AppContext, ev: Extract<BillingEvent, { type: "dispute_closed" }>): Promise<void> {
  const a = await disputeAccount(ctx, ev);
  const detail = { disputeId: ev.disputeId, status: ev.status, reason: ev.reason, amount: ev.amount, currency: ev.currency };
  if (!a) {
    await ctx.adapters.alerts.send({ title: "card dispute closed for an unknown customer", detail });
    return;
  }
  const now = ctx.clock.now();
  const resumed = await ctx.db.tx(async (t) => {
    await t.query(`SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [a.id]);
    await t.query(
      `INSERT INTO billing_disputes (id, account_id, charge_id, status, reason, amount, currency, created_at, closed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, closed_at = COALESCE(billing_disputes.closed_at, EXCLUDED.closed_at)`,
      [ev.disputeId, a.id, ev.chargeId ?? null, ev.status, ev.reason ?? null, ev.amount ?? null, ev.currency ?? null, now],
    );
    // The hold lifts only when every dispute on the account has ended in our favour.
    const blocking = await t.query(`SELECT 1 FROM billing_disputes WHERE account_id = $1 AND cleared_at IS NULL AND (closed_at IS NULL OR NOT (status = ANY($2::text[]))) LIMIT 1`, [a.id, [...DISPUTE_CLEARED]]);
    if (blocking.rowCount) return false;
    const upd = await t.query(`UPDATE accounts SET disputed_at = NULL WHERE id = $1 AND disputed_at IS NOT NULL RETURNING id`, [a.id]);
    if (upd.rowCount && a.sms_opt_in_at) await resumeAfterHold(ctx, a.id, t);
    return upd.rowCount > 0;
  });
  const held = (await getAccount(ctx, a.id))?.disputed_at;
  const title = resumed
    ? "card dispute closed in our favour: work resumed"
    : !held
      ? "card dispute over: the account isn't on hold for it"
    : DISPUTE_LOST.has(ev.status)
      ? "card dispute lost: work stays paused until someone clears the hold or closes the account"
      : "card dispute closed, but the account is still on hold";
  await ctx.adapters.alerts.send({ title, detail: { accountId: a.id, ...detail } });
}

/** Cancelling in Stripe gives nothing back, and a returning customer's checkout charges straight away. */
const REFUND_CHECK = "refund it in Stripe if it was already charged";

/** End a second subscription on an account that already has one. Several events can name the same duplicate: it is dealt with once. */
async function cancelDuplicate(ctx: AppContext, accountId: string, subscriptionId: string): Promise<void> {
  const key = `duplicate:${subscriptionId}`;
  if ((await ctx.db.query(`SELECT 1 FROM stripe_events WHERE id = $1`, [key])).rowCount) return;
  await ctx.adapters.billing.cancelSubscription(subscriptionId);
  const first = await ctx.db.query(`INSERT INTO stripe_events (id, type, received_at) VALUES ($1, 'duplicate_cancelled', $2) ON CONFLICT DO NOTHING RETURNING id`, [key, ctx.clock.now()]);
  if (!first.rowCount) return;
  const kept = (await getAccount(ctx, accountId))?.stripe_subscription_id;
  await ctx.adapters.alerts.send({ title: "duplicate subscription cancelled", detail: { accountId, kept, cancelled: subscriptionId, todo: REFUND_CHECK } });
}

async function cancelOrphan(ctx: AppContext, a: Account, subscriptionId: string): Promise<void> {
  let error: string | undefined;
  try {
    await ctx.adapters.billing.cancelSubscription(subscriptionId);
  } catch (e) {
    error = (e as Error).message; // a person checks Stripe
  }
  await ctx.adapters.alerts.send({ title: error ? "could not cancel a subscription on a closed account" : "subscription on a closed account cancelled", detail: { accountId: a.id, subscriptionId, error, todo: REFUND_CHECK } });
}

/** The owner changed their name or email with us: Stripe's receipts and notices follow. */
export async function syncStripeCustomer(ctx: AppContext, accountId: string): Promise<void> {
  const a = await getAccount(ctx, accountId);
  if (!a?.stripe_customer_id || a.status === "deleted") return;
  await ctx.adapters.billing.updateCustomer(a.stripe_customer_id, { email: a.email, name: a.owner_name });
}

/** The company's legal name and postal address, for the foot of an email that asks someone to buy (US law wants an address there). */
export function companyLines(ctx: AppContext): string {
  const lines = [ctx.config.COMPANY_NAME, ctx.config.COMPANY_POSTAL_ADDRESS].filter(Boolean);
  return lines.length ? `\n${lines.join("\n")}` : "";
}

/** One email after an abandoned checkout. No text: they haven't opted in to texts yet. */
export async function sendCheckoutReminder(ctx: AppContext, accountId: string): Promise<void> {
  const a = await getAccount(ctx, accountId);
  if (!a || a.status !== "pending" || a.billing_status !== "none" || a.checkout_reminder_at) return;
  await ctx.db.query(`UPDATE accounts SET checkout_reminder_at = $2 WHERE id = $1`, [a.id, ctx.clock.now()]);
  const days = await trialDaysFor(ctx, a);
  const trial = days > 0;
  await ctx.adapters.email.send({
    to: a.email,
    subject: "Profile Pilot: your setup isn't finished",
    text:
      `Hi ${a.owner_name.split(/\s+/)[0]},\n\nYou started setting up Profile Pilot but didn't add a card, so ${trial ? `your ${days}-day free trial hasn't started` : "your plan hasn't started"} and nothing has been charged.\n\n` +
      `To pick up where you left off, enter your mobile number or email at ${ctx.config.PUBLIC_BASE_URL}/login and we'll email you a link straight back in.\n\n` +
      `If you've changed your mind, there's nothing to do: this is the only reminder we'll send, and unfinished sign-ups are deleted after 7 days.\n\nProfile Pilot${companyLines(ctx)}`,
  });
}

/** The trial-ending text goes this many days before the trial ends: day 12 of a 14-day trial. */
export const TRIAL_TEXT_DAYS_BEFORE = 2;

/**
 * Back after a STOP (`a` as it was before): the trial reminder may have come due meanwhile, and wasn't sent to someone who
 * was leaving. They are staying now, so it goes before the first charge. One text either way: the send has its own key.
 */
export async function catchUpTrialReminder(ctx: AppContext, a: Account): Promise<void> {
  const now = ctx.clock.now();
  if (a.billing_status !== "trialing" || !a.trial_ends_at || !a.sms_opted_out_at || a.trial_ends_at <= now) return;
  const due = new Date(a.trial_ends_at.getTime() - TRIAL_TEXT_DAYS_BEFORE * DAY);
  // Not due yet: the job Stripe's event queued is still waiting. An unfinished sign-up's email went out if it was due before the STOP.
  if (now < due || (a.status === "pending" && a.sms_opted_out_at > due)) return;
  await enqueue(ctx, "billing.trial_ending", { accountId: a.id, trialEnd: a.trial_ends_at.toISOString() }, { runAt: nextSendableTime(now, a.timezone) });
}

/** Day-12 text: what we did during the trial, before the first charge. Someone who never finished setting up gets an email instead. */
export async function sendTrialEndingText(ctx: AppContext, accountId: string, trialEnd: Date | null): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  if (a.sms_opted_out_at) return; // left by text: the account closes before the first charge
  // The trial was moved (extended in Stripe) since this was scheduled: the new end date gets its own notice.
  if (trialEnd && a.trial_ends_at && Math.abs(a.trial_ends_at.getTime() - trialEnd.getTime()) > HOUR) return;
  // Already cancelled in Stripe's portal, to end with the trial: there is no charge to warn about.
  if (a.subscription_ends_at && trialEnd && a.subscription_ends_at.getTime() <= trialEnd.getTime() + HOUR) return;
  if (a.status === "pending" && LIVE.has(a.billing_status)) {
    // Unfinished trials are cancelled, not charged: their reminder is one of the billing notices, which go by our own dates.
    if (endsUnfinished(ctx, a)) return;
    return sendUnfinishedTrialEmail(ctx, a, trialEnd);
  }
  if (a.status !== "active" || !a.sms_opt_in_at) return;
  const replies = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM review_drafts WHERE account_id = $1 AND status = 'posted'`, [a.id]);
  const photos = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM photos WHERE account_id = $1 AND status = 'posted'`, [a.id]);
  const r = Number(replies.rows[0]?.n ?? 0);
  const p = Number(photos.rows[0]?.n ?? 0);
  const when = trialEnd ? ` on ${shortDate(localParts(trialEnd, a.timezone))}` : " soon";
  const c = await callsCaughtSoFar(ctx, a); // Pilot + Calls only: the spec's day-12 text names calls caught
  const posted = `${r} ${r === 1 ? "reply" : "replies"} and ${p} ${p === 1 ? "photo" : "photos"}`;
  const did =
    c !== null && (r || p || c)
      ? `So far we've posted ${posted} and caught ${c} missed ${c === 1 ? "call" : "calls"} for you.`
      : r || p
        ? `So far we've posted ${posted} for you.`
        : "Text a job photo any time and I'll post it.";
  await sendToOwner(ctx, a, {
    kind: "trial_ending",
    body: `Your Profile Pilot trial ends${when}, then it's ${priceLabel(a.billing_interval, a.plan)}${ctx.config.BILLING_AUTOMATIC_TAX ? " plus any sales tax" : ""}. ${did} To cancel, reply CANCEL.`,
    once: `trial_ending:${a.id}:${trialEnd ? isoDate(localParts(trialEnd, a.timezone)) : "unknown"}`,
  });
}

/**
 * With UNFINISHED_SETUP=charge: the day-12 notice for someone who added a card but never finished setting up. They haven't agreed to
 * texts, so it goes by email. If the email provider is down the job fails and runs again, so the notice
 * can arrive twice in a bad hour but is never lost.
 */
async function sendUnfinishedTrialEmail(ctx: AppContext, a: Account, trialEnd: Date | null): Promise<void> {
  const base = ctx.config.PUBLIC_BASE_URL;
  const when = trialEnd ? `on ${shortDate(localParts(trialEnd, a.timezone))}` : "soon";
  await ctx.adapters.email.send({
    to: a.email,
    subject: `Profile Pilot: your trial ends ${when}, and setup isn't finished`,
    text:
      `Hi ${a.owner_name.split(/\s+/)[0]},\n\nYour Profile Pilot trial ends ${when}. After that your card is charged ${priceLabel(a.billing_interval, a.plan)}, even though you haven't finished setting up.\n\n` +
      `To finish, or to cancel and pay nothing, sign up again at ${base} with the same mobile number. We'll email you a link back into your account, and the cancel button is at the bottom of the setup page.\n\n` +
      `Stuck, or can't get in? Email ${ctx.config.SUPPORT_EMAIL} before then and we'll sort it out.\n\nProfile Pilot`,
  });
}
