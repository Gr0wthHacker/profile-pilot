import Stripe from "stripe";
import type { BillingAdapter, BillingEvent, BillingInterval, Plan } from "./types.js";
import { WebhookAuthError } from "./types.js";

/** Stripe Checkout with a 14-day trial and a card on file, plus the billing portal. */
export class StripeBilling implements BillingAdapter {
  private stripe: Stripe;

  constructor(
    secretKey: string,
    private webhookSecret: string,
    private prices: { pilotMonthly: string; pilotAnnual?: string; callsMonthly?: string; callsAnnual?: string },
  ) {
    this.stripe = new Stripe(secretKey, { timeout: 20_000, maxNetworkRetries: 2 }); // the default waits 80 seconds, with an owner looking at a blank page
  }

  async createCheckout(input: { accountId: string; email: string; customerId?: string; plan: Plan; interval: BillingInterval; successUrl: string; cancelUrl: string; trialDays: number }) {
    const year = input.interval === "year";
    const price = input.plan === "calls" ? (year ? this.prices.callsAnnual : this.prices.callsMonthly) : year ? this.prices.pilotAnnual : this.prices.pilotMonthly;
    if (!price) throw new Error(`No Stripe price configured for plan ${input.plan}, ${input.interval}ly billing`);
    const session = await this.stripe.checkout.sessions.create({
      mode: "subscription",
      // Reuse the customer from an earlier, abandoned checkout so one owner never gets two.
      ...(input.customerId ? { customer: input.customerId } : { customer_email: input.email }),
      client_reference_id: input.accountId,
      line_items: [{ price, quantity: 1 }],
      payment_method_collection: "always",
      subscription_data: {
        metadata: { account_id: input.accountId, plan: input.plan },
        // Stripe's minimum is 1 day. Someone who has had their trial gets none, so the field is left out, not sent as 0.
        ...(input.trialDays >= 1 ? { trial_period_days: input.trialDays, trial_settings: { end_behavior: { missing_payment_method: "cancel" as const } } } : {}),
      },
      metadata: { account_id: input.accountId, plan: input.plan },
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
    }, { idempotencyKey: `checkout:${input.accountId}:${input.plan}:${input.interval}:${input.trialDays}:${Math.floor(Date.now() / 600_000)}` }); // a double click within 10 minutes gets the same session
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

  async customerForCharge(chargeId: string): Promise<string | null> {
    const charge = await this.stripe.charges.retrieve(chargeId);
    const c = charge.customer;
    return typeof c === "string" ? c : (c?.id ?? null);
  }

  parseWebhook(rawBody: string, signature: string | undefined): BillingEvent {
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, signature ?? "", this.webhookSecret);
    } catch (e) {
      throw new WebhookAuthError(`Stripe signature check failed: ${(e as Error).message}`);
    }
    const id = (x: string | { id: string } | null | undefined) => (typeof x === "string" ? x : (x?.id ?? ""));
    const meta = { eventId: event.id, created: new Date(event.created * 1000) };
    return { ...this.toEvent(event, id), ...meta };
  }

  private toEvent(event: Stripe.Event, id: (x: string | { id: string } | null | undefined) => string): BillingEvent {
    switch (event.type) {
      case "checkout.session.completed": {
        const s = event.data.object;
        const plan = s.metadata?.plan === "calls" ? "calls" : s.metadata?.plan === "pilot" ? "pilot" : undefined;
        return { type: "checkout_completed", accountId: s.client_reference_id ?? s.metadata?.account_id ?? "", customerId: id(s.customer), subscriptionId: id(s.subscription), plan };
      }
      case "customer.subscription.created":
      case "customer.subscription.updated": {
        const s = event.data.object;
        // The plan and interval follow the price on the subscription, so a switch made in Stripe's portal carries over.
        const item = s.items?.data?.[0];
        const price = item?.price;
        // Stripe moved this date from the subscription to its items in API version 2025-03-31; older webhook endpoints still send it on the subscription.
        const periodEnd = item?.current_period_end ?? (s as { current_period_end?: number }).current_period_end;
        const priceId = price?.id;
        const plan = priceId && (priceId === this.prices.callsMonthly || priceId === this.prices.callsAnnual) ? "calls" : priceId && (priceId === this.prices.pilotMonthly || priceId === this.prices.pilotAnnual) ? "pilot" : undefined;
        const recurring = price?.recurring?.interval;
        const interval = recurring === "year" ? "year" : recurring === "month" ? "month" : undefined;
        return {
          type: "subscription_updated",
          accountId: s.metadata?.account_id,
          customerId: id(s.customer),
          subscriptionId: s.id,
          status: s.status,
          trialEnd: s.trial_end ? new Date(s.trial_end * 1000) : null,
          periodEnd: periodEnd ? new Date(periodEnd * 1000) : undefined,
          plan,
          interval,
          // pause_collection is null unless collection is paused (behavior keep_as_draft, mark_uncollectible or void).
          collectionPaused: s.pause_collection != null,
        };
      }
      case "customer.subscription.deleted": {
        const s = event.data.object;
        return { type: "subscription_deleted", customerId: id(s.customer), subscriptionId: s.id };
      }
      case "customer.subscription.trial_will_end": {
        const s = event.data.object;
        return { type: "trial_will_end", customerId: id(s.customer), trialEnd: s.trial_end ? new Date(s.trial_end * 1000) : null };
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
        const inv = event.data.object as Stripe.Invoice & { subscription?: string | { id: string } | null };
        return { type: "payment_failed", customerId: id(inv.customer), subscriptionId: id(inv.subscription) || undefined };
      }
      default:
        return { type: "ignored", stripeType: event.type };
    }
  }
}
