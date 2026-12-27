import type { BillingEvent, BillingInterval, Plan } from "../adapters/types.js";
import { callsCaughtSoFar } from "../calls/service.js";
import { type AppContext, inTx } from "../context.js";
import type { Db } from "../db/db.js";
import { DAY, HOUR, isoDate, localParts, nextSendableTime, shortDate } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, getAccount, isServiceable, requireAccount } from "./accounts.js";
import { sendToOwner } from "./messaging.js";
import { requestCancellation } from "./offboarding.js";
import { hitRateLimit } from "./ratelimit.js";
import { recordTrialUse, trialUsedBefore } from "./trials.js";

/** Subscription states in which the account still has a live Stripe subscription. */
const LIVE = new Set(["trialing", "active", "past_due", "unpaid", "incomplete"]);

/** Stripe: 14-day trial with a card on file. Pilot is $24/mo; Pilot + Calls is $39/mo behind CALLS_TIER_ENABLED. */
export const PLAN_PRICE: Record<Plan, number> = { pilot: 24, calls: 39 };

/** The plan an owner may pick: Calls only while the tier is switched on. */
export function allowedPlan(ctx: AppContext, requested: unknown): Plan {
  return requested === "calls" && ctx.config.CALLS_TIER_ENABLED ? "calls" : "pilot";
}

/** Yearly is ten times monthly (two months free): Pilot $240, Pilot + Calls $390. */
export const PLAN_YEARLY_PRICE: Record<Plan, number> = { pilot: 240, calls: 390 };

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

export async function startCheckout(ctx: AppContext, account: Account, plan: Plan = "pilot", interval: BillingInterval = "month"): Promise<string> {
  const chosen = allowedPlan(ctx, plan);
  const base = ctx.config.PUBLIC_BASE_URL;
  const trialDays = (await trialUsedBefore(ctx, account)) ? 0 : ctx.config.TRIAL_DAYS;
  const { url } = await ctx.adapters.billing.createCheckout({
    accountId: account.id,
    email: account.email,
    customerId: account.stripe_customer_id ?? undefined,
    plan: chosen,
    interval: interval === "year" && annualOffered(ctx, chosen) ? "year" : "month",
    successUrl: `${base}/onboarding?checkout=done`,
    cancelUrl: `${base}/onboarding?checkout=cancelled`,
    trialDays,
  });
  return url;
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
      if (a.stripe_subscription_id && a.stripe_subscription_id !== ev.subscriptionId && LIVE.has(a.billing_status)) {
        await ctx.adapters.billing.cancelSubscription(ev.subscriptionId);
        await ctx.adapters.alerts.send({ title: "duplicate subscription cancelled", detail: { accountId: a.id, kept: a.stripe_subscription_id, cancelled: ev.subscriptionId } });
        return;
      }
      // The same check again inside the update: two checkouts finishing at the same moment both pass the one above.
      const upd = await ctx.db.query(
        `UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3,
           billing_status = CASE WHEN billing_status = 'none' THEN 'trialing' ELSE billing_status END
         WHERE id = $1 AND (stripe_subscription_id IS NULL OR stripe_subscription_id = $3 OR NOT (billing_status = ANY($4::text[])))`,
        [a.id, ev.customerId, ev.subscriptionId, [...LIVE]],
      );
      if (!upd.rowCount) {
        const now = await getAccount(ctx, a.id);
        await ctx.adapters.billing.cancelSubscription(ev.subscriptionId);
        await ctx.adapters.alerts.send({ title: "duplicate subscription cancelled", detail: { accountId: a.id, kept: now?.stripe_subscription_id, cancelled: ev.subscriptionId } });
        return;
      }
      if (ev.plan) await applyPlan(ctx, a, ev.plan);
      await recordTrialUse(ctx, a);
      return;
    }
    case "subscription_updated": {
      const a = await findAccount(ctx, ev);
      if (!a) return ctx.log.warn("subscription for unknown account", { customerId: ev.customerId });
      if ((a.status === "deleted" || a.status === "cancelled") && LIVE.has(ev.status) && a.stripe_subscription_id !== ev.subscriptionId) return cancelOrphan(ctx, a, ev.subscriptionId);
      // Events about a duplicate subscription we cancelled must not replace the real one.
      if (a.stripe_subscription_id && a.stripe_subscription_id !== ev.subscriptionId && LIVE.has(a.billing_status)) return;
      if (ev.created && a.billing_event_at && ev.created.getTime() < a.billing_event_at.getTime()) return; // stale
      const now = ctx.clock.now();
      const applied = await ctx.db.tx(async (t) => {
        // The state change and the texts it calls for commit together, so a crash can't lose or double a text.
        const before = (await t.query<Account>(`SELECT * FROM accounts WHERE id = $1 FOR UPDATE`, [a.id])).rows[0]!;
        // The checks above again, under the row lock, for events that arrive at the same moment as another.
        if (before.stripe_subscription_id && before.stripe_subscription_id !== ev.subscriptionId && LIVE.has(before.billing_status)) return false;
        if (ev.created && before.billing_event_at && ev.created.getTime() < before.billing_event_at.getTime()) return false;
        const pausedAt = ev.collectionPaused === undefined ? before.billing_paused_at : ev.collectionPaused ? (before.billing_paused_at ?? now) : null;
        await t.query(
          `UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3, billing_status = $4, trial_ends_at = $5, billing_event_at = COALESCE($6, billing_event_at),
             billing_interval = COALESCE($7, billing_interval), billing_paused_at = $8, current_period_ends_at = COALESCE($9, current_period_ends_at) WHERE id = $1`,
          [a.id, ev.customerId, ev.subscriptionId, ev.status, ev.trialEnd, ev.created ?? null, ev.interval ?? null, pausedAt, ev.periodEnd ?? null],
        );
        const after: Account = { ...before, billing_status: ev.status, billing_paused_at: pausedAt };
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
        // Back in good standing (a failed payment fixed, or a pause ended): drafts that queued meanwhile go out.
        const wasHeld = ["past_due", "unpaid", "incomplete"].includes(before.billing_status) || unpaused;
        if (wasHeld && ["active", "trialing"].includes(ev.status) && before.sms_opt_in_at) await resumeAfterHold(ctx, a.id, t);
        return true;
      });
      if (applied && ev.plan) await applyPlan(ctx, (await getAccount(ctx, a.id)) ?? a, ev.plan);
      return;
    }
    case "subscription_deleted": {
      const a = await findAccount(ctx, ev);
      if (!a) return;
      if (a.stripe_subscription_id && a.stripe_subscription_id !== ev.subscriptionId) return; // a duplicate we cancelled
      await ctx.db.query(`UPDATE accounts SET billing_status = 'canceled', billing_event_at = COALESCE($2, billing_event_at) WHERE id = $1`, [a.id, ev.created ?? null]);
      // Ending the subscription (e.g. from Stripe's portal) is leaving: revoke Google access and delete data.
      if (a.status !== "deleted" && a.status !== "cancelled") await requestCancellation(ctx, a.id, "subscription ended");
      return;
    }
    case "trial_will_end": {
      const a = await findAccount(ctx, ev);
      // Pending counts too: the card is on file, so the trial ends in a charge whether or not they finished setting up.
      if (!a || !["pending", "active"].includes(a.status) || a.sms_opted_out_at) return;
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
      if (!a || a.status !== "active" || a.sms_opted_out_at) return;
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
    await t.query(`UPDATE accounts SET disputed_at = COALESCE(disputed_at, $2) WHERE id = $1`, [a.id, now]);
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
    await t.query(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [a.id]);
    await t.query(
      `INSERT INTO billing_disputes (id, account_id, charge_id, status, reason, amount, currency, created_at, closed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, closed_at = COALESCE(billing_disputes.closed_at, EXCLUDED.closed_at)`,
      [ev.disputeId, a.id, ev.chargeId ?? null, ev.status, ev.reason ?? null, ev.amount ?? null, ev.currency ?? null, now],
    );
    // The hold lifts only when every dispute on the account has ended in our favour.
    const blocking = await t.query(`SELECT 1 FROM billing_disputes WHERE account_id = $1 AND (closed_at IS NULL OR NOT (status = ANY($2::text[]))) LIMIT 1`, [a.id, [...DISPUTE_CLEARED]]);
    if (blocking.rowCount) return false;
    const upd = await t.query(`UPDATE accounts SET disputed_at = NULL WHERE id = $1 AND disputed_at IS NOT NULL RETURNING id`, [a.id]);
    if (upd.rowCount && a.sms_opt_in_at) await resumeAfterHold(ctx, a.id, t);
    return upd.rowCount > 0;
  });
  const title = resumed
    ? "card dispute closed in our favour: work resumed"
    : DISPUTE_LOST.has(ev.status)
      ? "card dispute lost: work stays paused until someone clears accounts.disputed_at or cancels the account"
      : "card dispute closed, but the account is still on hold";
  await ctx.adapters.alerts.send({ title, detail: { accountId: a.id, ...detail } });
}

async function cancelOrphan(ctx: AppContext, a: Account, subscriptionId: string): Promise<void> {
  let error: string | undefined;
  try {
    await ctx.adapters.billing.cancelSubscription(subscriptionId);
  } catch (e) {
    error = (e as Error).message; // a person checks Stripe
  }
  await ctx.adapters.alerts.send({ title: error ? "could not cancel a subscription on a closed account" : "subscription on a closed account cancelled", detail: { accountId: a.id, subscriptionId, error } });
}

/** One email after an abandoned checkout. No text: they haven't opted in to texts yet. */
export async function sendCheckoutReminder(ctx: AppContext, accountId: string): Promise<void> {
  const a = await getAccount(ctx, accountId);
  if (!a || a.status !== "pending" || a.billing_status !== "none" || a.checkout_reminder_at) return;
  await ctx.db.query(`UPDATE accounts SET checkout_reminder_at = $2 WHERE id = $1`, [a.id, ctx.clock.now()]);
  const unpaid = (await trialUsedBefore(ctx, a)) ? "your plan hasn't started" : `your ${ctx.config.TRIAL_DAYS}-day free trial hasn't started`;
  await ctx.adapters.email.send({
    to: a.email,
    subject: "Profile Pilot: your setup isn't finished",
    text:
      `Hi ${a.owner_name.split(/\s+/)[0]},\n\nYou started setting up Profile Pilot but didn't add a card, so ${unpaid} and nothing has been charged.\n\n` +
      `To pick up where you left off, sign up again at ${ctx.config.PUBLIC_BASE_URL} with the same mobile number and we'll email you a link straight back in.\n\n` +
      `If you've changed your mind, there's nothing to do: unfinished sign-ups are deleted after 7 days.\n\nProfile Pilot`,
  });
}

/** The trial-ending text goes this many days before the trial ends: day 12 of a 14-day trial. */
export const TRIAL_TEXT_DAYS_BEFORE = 2;

/** Day-12 text: what we did during the trial, before the first charge. Someone who never finished setting up gets an email instead. */
export async function sendTrialEndingText(ctx: AppContext, accountId: string, trialEnd: Date | null): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  if (a.sms_opted_out_at) return; // left by text: the account closes before the first charge
  // The trial was moved (extended in Stripe) since this was scheduled: the new end date gets its own notice.
  if (trialEnd && a.trial_ends_at && Math.abs(a.trial_ends_at.getTime() - trialEnd.getTime()) > HOUR) return;
  if (a.status === "pending" && LIVE.has(a.billing_status)) return sendUnfinishedTrialEmail(ctx, a, trialEnd);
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
    body: `Your Profile Pilot trial ends${when}, then it's ${priceLabel(a.billing_interval, a.plan)}. ${did} To cancel, reply CANCEL.`,
    once: `trial_ending:${a.id}:${trialEnd ? isoDate(localParts(trialEnd, a.timezone)) : "unknown"}`,
  });
}

/**
 * The day-12 notice for someone who added a card but never finished setting up. They haven't agreed to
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
