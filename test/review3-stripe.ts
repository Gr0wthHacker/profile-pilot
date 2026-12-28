import type { BillingAdapter, BillingEvent, BillingInterval, NextCharge, Plan, SubscriptionNow } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { MockBilling } from "../src/adapters/mocks.js";

/**
 * Stripe as its docs describe it, on the test's clock: a trial turns active at its end and the card is charged an
 * hour later, a failed payment is tried again for two weeks and then ends the subscription, cancelling stops an
 * invoice that is still waiting, and events are snapshots that may arrive late, twice and out of order.
 */
export type Sub = {
  id: string;
  accountId: string;
  customerId: string;
  status: "trialing" | "active" | "past_due" | "canceled";
  plan: Plan;
  interval: BillingInterval;
  startedAt: Date;
  trialEnd: Date | null;
  periodEnd: Date;
  cancelAt: Date | null;
  paused: boolean;
  /** An invoice that will be collected. */
  invoice: { at: Date; tries: number; kind: Charge["kind"]; due: Date } | null;
  warned: string | null;
  /** The price they signed up at, or switched to. It stays theirs when the list changes. */
  cents: number;
  /** A discount put on by hand in the dashboard, 0 to 1. */
  off: number;
  /** Money of theirs that a switch left over: it pays for later invoices first. */
  credit: number;
  /** The rest of a switch made part way through a period: on the next invoice. */
  extra: number;
};
export type Charge = { sub: Sub; at: Date; cents: number; /** The date it was due by the subscription. */ due: Date; kind: "checkout" | "first" | "renewal" | "switch" };
type Delivery = { at: Date; ev: BillingEvent };

const later = (d: Date, ms: number) => new Date(d.getTime() + ms);
const nextPeriod = (from: Date, i: BillingInterval) => {
  const d = new Date(from);
  if (i === "year") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
};
export const CENTS: Readonly<Record<Plan, Record<BillingInterval, number>>> = { pilot: { month: 3900, year: 39000 }, calls: { month: 5900, year: 59000 } };
/** Three more tries after the first, then the subscription ends (the dashboard's setting in our README). */
const RETRIES = [3 * DAY, 5 * DAY, 7 * DAY];

export class FakeStripe extends MockBilling implements BillingAdapter {
  subs = new Map<string, Sub>();
  charges: Charge[] = [];
  deliveries: Delivery[] = [];
  cardWorks = new Map<string, boolean>();
  /** The API answers nothing: every call fails, though what was asked may still have happened. */
  down = () => false;
  loseNextAnswer = false;
  /** The webhook endpoint is switched off or its events are never delivered: they are gone for good. */
  webhookOff = () => false;
  /** What new subscriptions cost. */
  prices: Record<Plan, Record<BillingInterval, number>> = { pilot: { ...CENTS.pilot }, calls: { ...CENTS.calls } };
  sessions = new Map<string, { accountId: string; customerId?: string; plan: Plan; interval: BillingInterval; trialDays: number; subId?: string }>();
  private n = 0;

  constructor(
    private now: () => Date,
    /** How long each event takes to reach us. More than one: it is delivered again. */
    private delays: () => number[],
  ) {
    super("https://pilot.test");
  }

  private api(): void {
    if (this.down()) throw Object.assign(new Error("Stripe is down"), { status: 503 });
  }
  private answer(): void {
    if (!this.loseNextAnswer) return;
    this.loseNextAnswer = false;
    throw new Error("socket hang up");
  }
  private emit(at: Date, ev: BillingEvent): void {
    const full = { ...ev, eventId: `evt_${++this.n}`, created: new Date(Math.floor(at.getTime() / 1000) * 1000) };
    if (this.webhookOff()) return;
    for (const d of this.delays()) this.deliveries.push({ at: later(at, d), ev: full });
  }
  state(s: Sub): BillingEvent {
    return { type: "subscription_updated", accountId: s.accountId, customerId: s.customerId, subscriptionId: s.id, status: s.status, trialEnd: s.trialEnd, startedAt: s.startedAt, periodEnd: s.periodEnd, plan: s.plan, interval: s.interval, priceCents: s.cents, collectionPaused: s.paused, endsAt: s.cancelAt };
  }

  override async createCheckout(i: { accountId: string; email: string; customerId?: string; plan: Plan; interval: BillingInterval; successUrl: string; trialDays?: number }) {
    this.api();
    const id = `cs_test_${++this.n}abcdefgh`;
    this.sessions.set(id, { accountId: i.accountId, customerId: i.customerId, plan: i.plan, interval: i.interval, trialDays: i.trialDays ?? 0 });
    return { url: `https://checkout.stripe.test/${id}` };
  }
  /** The person fills in the card on Stripe's page. */
  finishCheckout(sessionId: string): Sub {
    const c = this.sessions.get(sessionId)!;
    const at = this.now();
    const trialEnd = c.trialDays ? later(at, c.trialDays * DAY) : null;
    const s: Sub = {
      id: `sub_${++this.n}`, accountId: c.accountId, customerId: c.customerId ?? `cus_${++this.n}`, status: trialEnd ? "trialing" : "active", plan: c.plan, interval: c.interval,
      startedAt: at, trialEnd, periodEnd: trialEnd ?? nextPeriod(at, c.interval), cancelAt: null, paused: false, invoice: null, warned: null, cents: this.prices[c.plan][c.interval], off: 0, credit: 0, extra: 0,
    };
    c.subId = s.id;
    this.subs.set(s.id, s);
    this.cardWorks.set(s.customerId, true);
    if (!trialEnd) this.charges.push({ sub: s, at, due: at, cents: s.cents, kind: "checkout" });
    this.emit(at, { type: "checkout_completed", accountId: s.accountId, customerId: s.customerId, subscriptionId: s.id, plan: s.plan });
    this.emit(at, this.state(s));
    return s;
  }
  override async completedCheckout(sessionId: string) {
    this.api();
    const c = this.sessions.get(sessionId);
    const s = c?.subId ? this.subs.get(c.subId) : undefined;
    return s ? [{ type: "checkout_completed" as const, accountId: s.accountId, customerId: s.customerId, subscriptionId: s.id, plan: s.plan }, this.state(s)] : null;
  }

  private end(s: Sub, at: Date, reason: string): void {
    s.status = "canceled";
    s.invoice = null;
    this.emit(at, { type: "subscription_deleted", accountId: s.accountId, customerId: s.customerId, subscriptionId: s.id, reason });
  }
  override async cancelSubscription(id: string) {
    this.api();
    const s = this.subs.get(id);
    if (s && s.status !== "canceled") {
      this.end(s, this.now(), "cancellation_requested");
      this.cancelled.push(id);
    }
    this.answer();
  }
  override async subscriptionNow(id: string): Promise<SubscriptionNow | null> {
    this.api();
    const s = this.subs.get(id);
    if (!s) return null;
    const paid = this.charges.filter((c) => c.sub === s).at(-1);
    return { status: s.status, trialEnd: s.trialEnd, lastPayment: paid ? { cents: paid.cents, at: paid.at } : null };
  }
  private due(s: Sub): number {
    return Math.max(0, Math.round(s.cents * (1 - s.off)) + s.extra - s.credit);
  }
  override async nextCharge(id: string): Promise<NextCharge | null> {
    this.api();
    const s = this.subs.get(id);
    return !s || s.status === "canceled" || s.cancelAt ? null : { cents: this.due(s) };
  }
  override async extendTrial(id: string, trialEnd: Date) {
    this.api();
    const s = this.subs.get(id)!;
    if (s.status !== "trialing") throw new Error(`the subscription is ${s.status} in Stripe, not in its trial`);
    s.trialEnd = trialEnd;
    s.periodEnd = trialEnd;
    this.emit(this.now(), this.state(s));
  }
  override async *allSubscriptions() {
    for (const s of [...this.subs.values()].reverse()) yield s.status === "canceled" ? ({ type: "subscription_deleted", accountId: s.accountId, customerId: s.customerId, subscriptionId: s.id } as BillingEvent) : this.state(s);
  }

  // What an owner can do in the billing portal.
  portalCancel(s: Sub): void {
    s.cancelAt = s.periodEnd;
    this.emit(this.now(), this.state(s));
  }
  portalKeep(s: Sub): void {
    s.cancelAt = null;
    this.emit(this.now(), this.state(s));
  }
  pause(s: Sub, on: boolean): void {
    s.paused = on;
    this.emit(this.now(), this.state(s));
  }
  portalNewCard(s: Sub): void {
    this.cardWorks.set(s.customerId, true);
    if (s.status === "past_due" && s.invoice) s.invoice.at = this.now();
  }
  /**
   * Another plan, or monthly to yearly, in the portal. In a trial nothing is charged until it ends (the portal set as our README says).
   * The same interval: the difference goes on the next invoice. Another interval: a new period starts and is charged at once, less what was left.
   */
  portalSwitch(s: Sub, plan: Plan, interval: BillingInterval): void {
    const at = this.now();
    const was = s.cents;
    const start = s.interval === "year" ? 365 * DAY : 30 * DAY;
    const left = s.status === "trialing" ? 0 : Math.min(1, Math.max(0, (s.periodEnd.getTime() - at.getTime()) / start));
    const other = s.interval !== interval;
    s.plan = plan;
    s.interval = interval;
    s.cents = this.prices[plan][interval];
    if (left && !other) {
      const difference = Math.round((s.cents - was) * left);
      if (difference > 0) s.extra += difference;
      else s.credit -= difference;
    } else if (other && s.status !== "trialing") {
      s.credit += Math.round(was * left);
      const cents = this.due(s);
      s.credit = Math.max(0, s.credit - s.cents - s.extra);
      s.extra = 0;
      s.periodEnd = nextPeriod(at, interval);
      if (cents) this.charges.push({ sub: s, at, due: at, cents, kind: "switch" });
    }
    this.emit(at, this.state(s));
  }
  /** Cancelled there and then in the dashboard. */
  cancelNow(s: Sub): void {
    this.end(s, this.now(), "cancellation_requested");
  }
  dispute(s: Sub, id: string, closed?: "won" | "lost"): void {
    this.emit(this.now(), { type: closed ? "dispute_closed" : "dispute_opened", disputeId: id, customerId: s.customerId, status: closed ?? "needs_response", reason: "fraudulent" });
  }

  private nextOf(s: Sub): Date | null {
    if (s.status === "canceled") return null;
    const at = [s.invoice?.at, s.status === "past_due" ? undefined : s.periodEnd].filter((d): d is Date => Boolean(d));
    if (s.status === "trialing" && s.warned !== s.trialEnd!.toISOString()) at.push(later(s.trialEnd!, -3 * DAY));
    return at.length ? new Date(Math.min(...at.map(Number))) : null;
  }
  next(): Date | null {
    const all = [...this.subs.values()].map((s) => this.nextOf(s)).filter((d): d is Date => d !== null);
    return all.length ? new Date(Math.min(...all.map(Number))) : null;
  }
  /** Do what is due by now. Returns the charges made. */
  run(): Charge[] {
    const now = this.now();
    const made: Charge[] = [];
    for (const s of this.subs.values()) {
      for (let at = this.nextOf(s); at && at <= now; at = this.nextOf(s)) {
        if (s.invoice && s.invoice.at <= at) {
          if (s.paused) s.invoice = null; // pause_collection: void
          else if (this.cardWorks.get(s.customerId)) {
            const c: Charge = { sub: s, at: s.invoice.at, due: s.invoice.due, cents: this.due(s), kind: s.invoice.kind };
            s.credit = Math.max(0, s.credit - Math.round(s.cents * (1 - s.off)) - s.extra);
            s.extra = 0;
            if (c.cents) {
              this.charges.push(c);
              made.push(c);
            }
            const was = s.status;
            s.status = "active";
            s.invoice = null;
            if (was === "past_due") this.emit(at, this.state(s));
          } else {
            const wait = RETRIES[s.invoice.tries++];
            this.emit(at, { type: "payment_failed", customerId: s.customerId, subscriptionId: s.id });
            if (wait === undefined) this.end(s, at, "payment_failed");
            else {
              s.invoice.at = later(at, wait);
              if (s.status !== "past_due") {
                s.status = "past_due";
                this.emit(at, this.state(s));
              }
            }
          }
        } else if (s.status === "trialing" && s.warned !== s.trialEnd!.toISOString() && later(s.trialEnd!, -3 * DAY) <= at) {
          s.warned = s.trialEnd!.toISOString();
          this.emit(at, { type: "trial_will_end", accountId: s.accountId, customerId: s.customerId, trialEnd: s.trialEnd });
        } else if (s.cancelAt && s.cancelAt <= at) this.end(s, at, "cancellation_requested");
        else {
          s.invoice = { at: later(at, HOUR), tries: 0, kind: s.status === "trialing" ? "first" : "renewal", due: s.periodEnd };
          s.status = "active";
          s.periodEnd = nextPeriod(s.periodEnd, s.interval);
          this.emit(at, this.state(s));
        }
      }
    }
    return made;
  }
}
