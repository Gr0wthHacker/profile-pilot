import { createHash } from "node:crypto";
import Stripe from "stripe";
import type { BillingAdapter, BillingEvent, BillingInterval, NextCharge, Plan, SubscriptionNow } from "./types.js";
import { WebhookAuthError } from "./types.js";

/** Shown beside the pay button. The same sentence goes in the invoice footer, which is a Stripe dashboard setting (see README). */
export const CHECKOUT_NOTICE = "Google Business Profile is free from Google. This charge is for Profile Pilot's own service.";

/** Stripe Checkout with a 14-day trial and a card on file, plus the billing portal. */
export class StripeBilling implements BillingAdapter {
  private stripe: Stripe;

  constructor(
    secretKey: string,
    private webhookSecret: string,
    private prices: { pilotMonthly: string; pilotAnnual?: string; callsMonthly?: string; callsAnnual?: string },
    private opts: { automaticTax?: boolean } = {},
  ) {
    // The version this file was written against. Upgrading the SDK makes this line fail to compile, on purpose:
    // read Stripe's changelog first. The default 80 second timeout is far too long for someone waiting on a page.
    this.stripe = new Stripe(secretKey, { apiVersion: "2026-12-16.endive", timeout: 20_000, maxNetworkRetries: 2 });
  }

  async createCheckout(input: { accountId: string; email: string; customerId?: string; plan: Plan; interval: BillingInterval; successUrl: string; cancelUrl: string; trialDays: number }) {
    const year = input.interval === "year";
    const price = input.plan === "calls" ? (year ? this.prices.callsAnnual : this.prices.callsMonthly) : year ? this.prices.pilotAnnual : this.prices.pilotMonthly;
    if (!price) throw new Error(`No Stripe price configured for plan ${input.plan}, ${input.interval}ly billing`);
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: "subscription",
      // Reuse the customer from an earlier, abandoned checkout so one owner never gets two.
      ...(input.customerId ? { customer: input.customerId } : { customer_email: input.email }),
      client_reference_id: input.accountId,
      line_items: [{ price, quantity: 1 }],
      payment_method_collection: "always",
      // Cards only (Apple Pay and Google Pay are cards). Stripe's dashboard can switch on bank debits and pay-later plans, which take
      // days to say whether the money came, and every page and email of ours says "your card is charged".
      allowed_payment_method_types: ["card"],
      // The address on file is what sales tax and a disputed charge are both settled with.
      billing_address_collection: "required",
      // Stripe Tax. A returning customer's address is whatever they type now, not what an old checkout saved.
      ...(this.opts.automaticTax ? { automatic_tax: { enabled: true }, ...(input.customerId ? { customer_update: { address: "auto" as const, name: "auto" as const } } : {}) } : {}),
      // Google's policy for companies that manage profiles: owners must know the profile itself is free.
      custom_text: { submit: { message: CHECKOUT_NOTICE } },
      subscription_data: {
        metadata: { account_id: input.accountId, plan: input.plan },
        // Stripe's minimum is 1 day. Someone who has had their trial gets none, so the field is left out, not sent as 0.
        ...(input.trialDays >= 1 ? { trial_period_days: input.trialDays, trial_settings: { end_behavior: { missing_payment_method: "cancel" as const } } } : {}),
      },
      metadata: { account_id: input.accountId, plan: input.plan },
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    };
    // A double click within 10 minutes gets the same session. The key covers everything we send, because Stripe
    // refuses a key that comes back with different parameters (a corrected email, a trial already used).
    const fingerprint = createHash("sha256").update(JSON.stringify(params)).digest("hex").slice(0, 24);
    const session = await this.stripe.checkout.sessions.create(params, { idempotencyKey: `checkout:${input.accountId}:${fingerprint}:${Math.floor(Date.now() / 600_000)}` });
    if (!session.url) throw new Error("Stripe returned no checkout URL");
    return { url: session.url };
  }

  async createPortal({ customerId, returnUrl }: { customerId: string; returnUrl: string }) {
    const s = await this.stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
    return { url: s.url };
  }

  async cancelSubscription(subscriptionId: string) {
    try {
      await this.stripe.subscriptions.cancel(subscriptionId);
    } catch (e) {
      // Already cancelled is fine.
      if ((e as { code?: string }).code !== "resource_missing") throw e;
    }
  }

  async subscriptionNow(subscriptionId: string): Promise<SubscriptionNow | null> {
    let s: Stripe.Subscription;
    try {
      s = await this.stripe.subscriptions.retrieve(subscriptionId, { expand: ["latest_invoice"] });
    } catch (e) {
      if ((e as { code?: string }).code === "resource_missing") return null;
      throw e;
    }
    const inv = s.latest_invoice && typeof s.latest_invoice !== "string" ? s.latest_invoice : null;
    return {
      status: s.status,
      trialEnd: s.trial_end ? new Date(s.trial_end * 1000) : null,
      lastPayment: inv && inv.amount_paid > 0 ? { cents: inv.amount_paid, at: new Date((inv.status_transitions?.paid_at ?? inv.created) * 1000) } : null,
    };
  }

  async nextCharge(subscriptionId: string): Promise<NextCharge | null> {
    try {
      const inv = await this.stripe.invoices.createPreview({ subscription: subscriptionId });
      // amount_due has the customer's credit taken off. Tax is said in words, as everywhere else.
      const tax = inv.total_excluding_tax === null ? 0 : inv.total - inv.total_excluding_tax;
      return { cents: Math.max(0, inv.amount_due - tax) };
    } catch (e) {
      if ((e as { code?: string }).code === "invoice_upcoming_none") return null; // it ends before the next one
      throw e; // whoever asks goes on with the plan's price (services/billing.ts)
    }
  }

  async extendTrial(subscriptionId: string, trialEnd: Date) {
    // Setting trial_end on a paying subscription would put it back in a trial, so look first.
    const s = await this.stripe.subscriptions.retrieve(subscriptionId);
    if (s.status !== "trialing") throw new Error(`the subscription is ${s.status} in Stripe, not in its trial`);
    const at = Math.floor(trialEnd.getTime() / 1000);
    await this.stripe.subscriptions.update(subscriptionId, { trial_end: at, proration_behavior: "none" }, { idempotencyKey: `extend_trial:${subscriptionId}:${at}` });
  }

  async endTrialNow(subscriptionId: string): Promise<"paid" | "declined"> {
    // On a subscription that isn't in its trial this would start a new period and charge again, so look first.
    const s = await this.stripe.subscriptions.retrieve(subscriptionId);
    if (s.status === "active") return "paid";
    if (s.status !== "trialing") throw new Error(`the subscription is ${s.status} in Stripe, not in its trial`);
    try {
      // error_if_incomplete: if the card is refused, or the bank wants a confirmation, Stripe answers 402 and leaves the trial as it was.
      // The key covers a double click. It changes every minute, because Stripe repeats its first answer to a key and a declined card can be replaced.
      await this.stripe.subscriptions.update(subscriptionId, { trial_end: "now", proration_behavior: "none", payment_behavior: "error_if_incomplete" }, { idempotencyKey: `end_trial:${subscriptionId}:${Math.floor(Date.now() / 60_000)}` });
      return "paid";
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 402) return "declined";
      throw e;
    }
  }

  async customerForCharge(chargeId: string): Promise<string | null> {
    const charge = await this.stripe.charges.retrieve(chargeId);
    const c = charge.customer;
    return typeof c === "string" ? c : (c?.id ?? null);
  }

  async completedCheckout(sessionId: string): Promise<BillingEvent[] | null> {
    const s = await this.stripe.checkout.sessions.retrieve(sessionId, { expand: ["subscription"] });
    if (s.status !== "complete" || !s.subscription || typeof s.subscription === "string") return null;
    return [this.checkoutCompleted(s), this.subscriptionState(s.subscription)];
  }

  async updateCustomer(customerId: string, input: { email: string; name: string }): Promise<void> {
    await this.stripe.customers.update(customerId, { email: input.email, name: input.name });
  }

  async checkPrices(expected: Record<Plan, Record<BillingInterval, number>>): Promise<string[]> {
    const problems: string[] = [];
    const all: Array<[string, string | undefined, number, BillingInterval]> = [
      ["STRIPE_PRICE_PILOT_MONTHLY", this.prices.pilotMonthly, expected.pilot.month, "month"],
      ["STRIPE_PRICE_PILOT_ANNUAL", this.prices.pilotAnnual, expected.pilot.year, "year"],
      ["STRIPE_PRICE_CALLS_MONTHLY", this.prices.callsMonthly, expected.calls.month, "month"],
      ["STRIPE_PRICE_CALLS_ANNUAL", this.prices.callsAnnual, expected.calls.year, "year"],
    ];
    for (const [name, id, dollars, interval] of all) {
      if (!id) continue;
      try {
        const p = await this.stripe.prices.retrieve(id);
        const is = `${(p.unit_amount ?? 0) / 100} ${p.currency} per ${p.recurring?.interval_count ?? 1} ${p.recurring?.interval ?? "one-time"}`;
        const ok = p.active && p.currency === "usd" && p.unit_amount === dollars * 100 && p.recurring?.interval === interval && p.recurring.interval_count === 1;
        if (!ok) problems.push(`${name} is ${p.active ? "" : "archived, "}${is}, but our pages say $${dollars} per ${interval}`);
      } catch (e) {
        problems.push(`${name} could not be read: ${(e as Error).message}`);
      }
    }
    return problems;
  }

  async *allSubscriptions(): AsyncIterable<BillingEvent> {
    for await (const s of this.stripe.subscriptions.list({ status: "all", limit: 100 })) {
      if (s.status === "canceled") yield { type: "subscription_deleted", accountId: s.metadata?.account_id, customerId: id(s.customer), subscriptionId: s.id, reason: s.cancellation_details?.reason ?? undefined };
      else yield this.subscriptionState(s);
    }
  }

  parseWebhook(rawBody: string, signature: string | undefined): BillingEvent {
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, signature ?? "", this.webhookSecret);
    } catch (e) {
      throw new WebhookAuthError(`Stripe signature check failed: ${(e as Error).message}`);
    }
    const meta = { eventId: event.id, created: new Date(event.created * 1000) };
    return { ...this.toEvent(event), ...meta };
  }

  private checkoutCompleted(s: Stripe.Checkout.Session): BillingEvent {
    const plan = s.metadata?.plan === "calls" ? "calls" : s.metadata?.plan === "pilot" ? "pilot" : undefined;
    return { type: "checkout_completed", accountId: s.client_reference_id ?? s.metadata?.account_id ?? "", customerId: id(s.customer), subscriptionId: id(s.subscription), plan };
  }

  private subscriptionState(s: Stripe.Subscription): BillingEvent {
    const item = s.items?.data?.[0];
    // The plan and interval follow the price on the subscription, so a switch made in Stripe's portal carries over.
    const price = item?.price;
    const priceId = price?.id;
    const plan = priceId && (priceId === this.prices.callsMonthly || priceId === this.prices.callsAnnual) ? "calls" : priceId && (priceId === this.prices.pilotMonthly || priceId === this.prices.pilotAnnual) ? "pilot" : undefined;
    const recurring = price?.recurring?.interval;
    const interval = recurring === "year" ? "year" : recurring === "month" ? "month" : undefined;
    // The period end moved from the subscription to its items in API version 2025-03-31.
    const periodEnd = item?.current_period_end ?? (s as { current_period_end?: number }).current_period_end;
    const ends = s.cancel_at ?? (s.cancel_at_period_end ? periodEnd : undefined);
    return {
      type: "subscription_updated",
      accountId: s.metadata?.account_id,
      customerId: id(s.customer),
      subscriptionId: s.id,
      status: s.status,
      trialEnd: s.trial_end ? new Date(s.trial_end * 1000) : null,
      startedAt: s.start_date ? new Date(s.start_date * 1000) : undefined,
      periodEnd: periodEnd ? new Date(periodEnd * 1000) : undefined,
      plan,
      interval,
      priceCents: price?.unit_amount != null ? price.unit_amount * (item?.quantity ?? 1) : undefined,
      // Two different pauses. pause_collection leaves the status alone and collects nothing. The portal's
      // "pause subscription" (and the pause endpoint) gives the subscription a status of its own.
      collectionPaused: s.pause_collection != null || s.status === "paused",
      endsAt: ends ? new Date(ends * 1000) : null,
    };
  }

  private toEvent(event: Stripe.Event): BillingEvent {
    switch (event.type) {
      case "checkout.session.completed":
        return this.checkoutCompleted(event.data.object);
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.paused":
      case "customer.subscription.resumed":
        return this.subscriptionState(event.data.object);
      case "customer.subscription.deleted": {
        const s = event.data.object;
        const why = s.cancellation_details;
        return { type: "subscription_deleted", accountId: s.metadata?.account_id, customerId: id(s.customer), subscriptionId: s.id, reason: why?.reason ?? undefined, ...(why?.feedback ? { feedback: why.feedback } : {}), ...(why?.comment ? { comment: why.comment } : {}) };
      }
      case "customer.subscription.trial_will_end": {
        const s = event.data.object;
        return { type: "trial_will_end", accountId: s.metadata?.account_id, customerId: id(s.customer), trialEnd: s.trial_end ? new Date(s.trial_end * 1000) : null };
      }
      case "checkout.session.expired": {
        const s = event.data.object;
        return { type: "checkout_expired", accountId: s.client_reference_id ?? s.metadata?.account_id ?? "", customerId: id(s.customer) || undefined };
      }
      case "charge.dispute.created":
      case "charge.dispute.closed": {
        // VERIFY against a live event: a Dispute carries `charge` (an id unless expanded), `status`, `reason`,
        // `amount` and `currency`, but no customer, so the billing service looks the customer up from the charge.
        const d = event.data.object;
        const charge = d.charge as string | { id: string; customer?: string | { id: string } | null } | null;
        const customerId = charge && typeof charge !== "string" ? id(charge.customer ?? null) || undefined : undefined;
        return {
          type: event.type === "charge.dispute.created" ? "dispute_opened" : "dispute_closed",
          disputeId: d.id,
          chargeId: id(charge) || undefined,
          customerId,
          status: d.status,
          reason: d.reason,
          amount: d.amount,
          currency: d.currency,
        };
      }
      case "invoice.payment_failed": {
        const inv = event.data.object;
        return { type: "payment_failed", customerId: id(inv.customer), subscriptionId: invoiceSubscription(inv) };
      }
      case "invoice.payment_action_required": {
        const inv = event.data.object;
        return { type: "payment_action_required", customerId: id(inv.customer), subscriptionId: invoiceSubscription(inv), url: inv.hosted_invoice_url ?? undefined };
      }
      default:
        return { type: "ignored", stripeType: event.type };
    }
  }
}

const id = (x: string | { id: string } | null | undefined) => (typeof x === "string" ? x : (x?.id ?? ""));

/** The subscription an invoice is for. It moved from `subscription` to `parent.subscription_details` in API version 2025-03-31; the webhook endpoint's version decides which we get. */
function invoiceSubscription(inv: Stripe.Invoice): string | undefined {
  const old = (inv as { subscription?: string | { id: string } | null }).subscription;
  return id(inv.parent?.subscription_details?.subscription ?? old) || undefined;
}
