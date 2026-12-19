import type { BillingEvent, BillingInterval, Plan } from "../adapters/types.js";
import { callsCaughtSoFar } from "../calls/service.js";
import type { AppContext } from "../context.js";
import { isoDate, localParts, shortDate } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, getAccount, requireAccount } from "./accounts.js";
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
      await ctx.db.query(
        `UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3,
           billing_status = CASE WHEN billing_status = 'none' THEN 'trialing' ELSE billing_status END WHERE id = $1`,
        [a.id, ev.customerId, ev.subscriptionId],
      );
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
      await ctx.db.query(
        `UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3, billing_status = $4, trial_ends_at = $5, billing_event_at = COALESCE($6, billing_event_at),
           billing_interval = COALESCE($7, billing_interval) WHERE id = $1`,
        [a.id, ev.customerId, ev.subscriptionId, ev.status, ev.trialEnd, ev.created ?? null, ev.interval ?? null],
      );
      if (ev.plan) await applyPlan(ctx, a, ev.plan);
      // Back in good standing after a failed payment: drafts that queued meanwhile go out.
      if (["past_due", "unpaid", "incomplete"].includes(a.billing_status) && ["active", "trialing"].includes(ev.status) && a.sms_opt_in_at) {
        await enqueue(ctx, "review.prompt_next", { accountId: a.id });
      }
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
      if (!a || a.status !== "active" || a.sms_opted_out_at) return;
      const day = ev.trialEnd ? isoDate(localParts(ev.trialEnd, a.timezone)) : "unknown";
      await enqueue(ctx, "billing.trial_ending", { accountId: a.id, trialEnd: ev.trialEnd?.toISOString() ?? null }, { dedupeKey: `trial_ending:${a.id}:${day}` });
      return;
    }
    case "payment_failed": {
      const a = await findAccount(ctx, ev);
      if (!a || a.status !== "active" || a.sms_opted_out_at) return;
      // Stripe retries a failed payment several times; one text every few days is enough.
      if (await hitRateLimit(ctx, `payment_failed:${a.id}`, 1, 3 * 24 * 3600_000)) return;
      await sendToOwner(ctx, a, {
        kind: "payment_failed",
        body: `Profile Pilot: your card payment didn't go through. To keep your review replies and posts going, update your card under Manage billing at ${ctx.config.PUBLIC_BASE_URL}/history`,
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
  await ctx.adapters.email.send({
    to: a.email,
    subject: "Profile Pilot: your setup isn't finished",
    text:
      `Hi ${a.owner_name.split(/\s+/)[0]},\n\nYou started setting up Profile Pilot but didn't add a card, so your 14-day free trial hasn't started and nothing has been charged.\n\n` +
      `To pick up where you left off, sign up again at ${ctx.config.PUBLIC_BASE_URL} with the same mobile number and we'll email you a link straight back in.\n\n` +
      `If you've changed your mind, there's nothing to do: unfinished sign-ups are deleted after 7 days.\n\nProfile Pilot`,
  });
}

/** Day-12 text: what we did during the trial (Stripe fires trial_will_end three days before the end). */
export async function sendTrialEndingText(ctx: AppContext, accountId: string, trialEnd: Date | null): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  if (a.status !== "active" || a.sms_opted_out_at) return;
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
  });
}
