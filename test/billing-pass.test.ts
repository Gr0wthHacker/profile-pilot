import type Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { StripeBilling } from "../src/adapters/stripe.js";
import type { BillingEvent } from "../src/adapters/types.js";
import { hmac } from "../src/lib/crypto.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { createAccount, markGoogleDisconnected, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent, reconcileWithStripe, sendTrialEndingText, startCheckout, trialDaysFor } from "../src/services/billing.js";
import { testNotice, sendNotice, writeNotice } from "../src/services/operator.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, OWNER_MOBILE, type TestEnv, textsTo } from "./helpers.js";
import { check, S } from "./preflight-world.js";

type Updated = Extract<BillingEvent, { type: "subscription_updated" }>;
const at = (t: TestEnv, days: number) => new Date(t.clock.now().getTime() + days * DAY);
const news = (t: TestEnv, over: Partial<Updated> = {}): Updated => ({
  type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, startedAt: at(t, -20), periodEnd: at(t, 10), interval: "month", plan: "pilot", priceCents: 3900, created: t.clock.now(), ...over,
});
/** Set up and paying $39 a month, next charge in ten days. */
async function payer(t: TestEnv, over: Partial<Updated> = {}) {
  const a = await createActiveAccount(t);
  await handleBillingEvent(t.ctx, news(t, over));
  t.clock.advance(1000);
  return requireAccount(t.ctx, a.id);
}
async function tick(t: TestEnv) {
  await schedulerTick(t.ctx);
  t.clock.advance(2 * 60_000);
  await drain(t.ctx);
}
const mails = (t: TestEnv, subject: RegExp) => t.mocks.email.sent.filter((m) => subject.test(m.subject));
async function get(t: TestEnv, accountId: string, url: string) {
  const app = await buildServer(t.ctx);
  const value = `${accountId}.0.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
  return app.inject({ method: "GET", url, headers: { cookie: `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}` } });
}

describe("what an owner pays is what we say they pay", () => {
  it("keeps saying the old price to someone who stayed on it", async () => {
    const t = await createTestEnv();
    const a = await payer(t, { priceCents: 2400, status: "trialing", trialEnd: at(t, 6), periodEnd: at(t, 6), startedAt: at(t, -8) });
    await tick(t);
    expect(mails(t, /trial ends/)[0]!.text).toContain("your card is charged $24 for Pilot, and then $24 every month until you cancel");
    await sendTrialEndingText(t.ctx, a.id, null);
    await drain(t.ctx);
    expect(textsTo(t).at(-1)).toContain("then it's $24 a month.");
    await handleBillingEvent(t.ctx, news(t, { priceCents: 2400 }));
    expect((await get(t, a.id, "/history")).body).toContain("Pilot, $24 a month");
  });

  it("puts a discount in the notice of the charge, and doesn't promise it for ever", async () => {
    const t = await createTestEnv();
    const a = await payer(t, { status: "trialing", trialEnd: at(t, 6), periodEnd: at(t, 6), startedAt: at(t, -8) });
    t.mocks.billing.upcoming.set("sub_1", { cents: 1950 });
    await tick(t);
    expect(mails(t, /trial ends/)[0]!.text).toContain("your card is charged $19.50 for Pilot, and then $39 every month until you cancel");
    await sendTrialEndingText(t.ctx, a.id, null);
    await drain(t.ctx);
    expect(textsTo(t).at(-1)).toContain("then it's $39 a month ($19.50 the first time).");
  });

  it("still announces the charge when Stripe doesn't answer", async () => {
    const t = await createTestEnv();
    await payer(t, { interval: "year", priceCents: 39000, periodEnd: at(t, 9), startedAt: at(t, -356) });
    vi.spyOn(t.mocks.billing, "nextCharge").mockRejectedValue(new Error("Stripe is down"));
    await tick(t);
    expect(mails(t, /renews on/)[0]!.text).toContain("your card is charged $390 for another year, and it renews every year until you cancel");
  });
});

describe("a plan switched in Stripe's portal", () => {
  it("is confirmed in writing, once, with the next charge and its date", async () => {
    const t = await createTestEnv();
    await payer(t);
    t.mocks.billing.upcoming.set("sub_1", { cents: 36900 });
    const change = news(t, { interval: "year", priceCents: 39000, periodEnd: at(t, 365), eventId: "e1" });
    await handleBillingEvent(t.ctx, change);
    await handleBillingEvent(t.ctx, { ...change, eventId: "e2" });
    t.clock.advance(2 * 60_000);
    await drain(t.ctx);
    expect(mails(t, /plan has changed/)).toHaveLength(1);
    expect(mails(t, /plan has changed/)[0]!.text).toContain("Plan: Pilot, $390 a year\nNext charge: $369 on December 2, 2027\nAfter that: $390 every year, until you cancel");
  });

  it("is confirmed too when only the price changed: we moved them to the new one", async () => {
    const t = await createTestEnv();
    await payer(t);
    await handleBillingEvent(t.ctx, news(t, { priceCents: 4900 }));
    t.clock.advance(2 * 60_000);
    await drain(t.ctx);
    expect(mails(t, /plan has changed/)[0]!.text).toContain("Plan: Pilot, $49 a month\nNext charge: $49 on December 12, 2026");
  });

  it("says nothing when the first news of a new subscription fills in what we didn't know", async () => {
    const t = await createTestEnv();
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", plan: "pilot" });
    await handleBillingEvent(t.ctx, news(t, { accountId: a.id, interval: "year", priceCents: 39000, startedAt: t.clock.now() }));
    // Ended, and started again on another interval: that is a new start, not a switch.
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" });
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_2", plan: "pilot" });
    await handleBillingEvent(t.ctx, news(t, { accountId: a.id, subscriptionId: "sub_2", startedAt: t.clock.now() }));
    t.clock.advance(5 * 60_000);
    await drain(t.ctx);
    expect(mails(t, /plan has changed/)).toHaveLength(0);
  });

  it("sends no 'your trial ends' text once the trial was ended early and paid", async () => {
    const t = await createTestEnv();
    const a = await payer(t, { trialEnd: at(t, 0) });
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd: t.clock.now() });
    t.clock.advance(DAY);
    await drain(t.ctx);
    await sendTrialEndingText(t.ctx, a.id, null);
    await drain(t.ctx);
    expect(textsTo(t).join("\n")).not.toContain("trial ends");
  });

  it("has the setup check insist that the portal keeps the free trial", async () => {
    const portal = (over: object) => (w: { answers: Record<string, unknown> }) => {
      const a = w.answers[`GET ${S}/billing_portal/configurations`] as { body: { data: Array<{ features: Record<string, unknown> }> } };
      a.body.data[0]!.features.subscription_update = { enabled: true, products: [], proration_behavior: "create_prorations", ...over };
    };
    expect((await check(portal({ trial_update_behavior: "end_trial" }))).fix.map((f) => f.act).join()).toContain("keep the free trial running");
    expect((await check(portal({ trial_update_behavior: "continue_trial" }))).fix).toEqual([]);
  });
});

describe("Google away for weeks while the plan is paid", () => {
  it("is said again after a week and before each charge, with the amount, and stops when they reconnect", async () => {
    const t = await createTestEnv();
    const a = await payer(t, { periodEnd: at(t, 25) });
    await markGoogleDisconnected(t.ctx, a);
    await tick(t);
    expect(mails(t, /can't reach your Google/)).toHaveLength(0);
    t.clock.advance(7 * DAY);
    await tick(t);
    await tick(t);
    expect(mails(t, /can't reach your Google/)).toHaveLength(1);
    expect(mails(t, /can't reach your Google/)[0]!.text).toMatch(/We lost access to your Google profile on December 2, 2026[\s\S]*your card is charged \$39 on December 27, 2026/);
    t.clock.advance(15.5 * DAY);
    await tick(t);
    expect(mails(t, /can't reach your Google/)).toHaveLength(2);
    await handleBillingEvent(t.ctx, news(t, { periodEnd: at(t, 32) }));
    await t.ctx.db.query(`UPDATE accounts SET google_disconnected_at = NULL WHERE id = $1`, [a.id]);
    t.clock.advance(30 * DAY);
    await tick(t);
    expect(mails(t, /can't reach your Google/)).toHaveLength(2);
  });
});

describe("events that never arrive", () => {
  it("are caught up with by the daily comparison: a cancellation, a switch and a pause", async () => {
    const t = await createTestEnv();
    const a = await payer(t);
    t.mocks.billing.subscriptions = [news(t, { interval: "year", priceCents: 39000, periodEnd: at(t, 365), created: undefined })];
    expect(await reconcileWithStripe(t.ctx)).toEqual({ looked: 1, missed: 1 });
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ billing_interval: "year", price_cents: 39000 });
    expect(await reconcileWithStripe(t.ctx)).toEqual({ looked: 1, missed: 0 });
    // An older event that turns up after all changes nothing.
    await handleBillingEvent(t.ctx, news(t, { created: new Date(t.clock.now().getTime() - HOUR) }));
    expect((await requireAccount(t.ctx, a.id)).billing_interval).toBe("year");
    t.mocks.billing.subscriptions = [{ type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "cancellation_requested" }];
    await reconcileWithStripe(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("cancelled");
  });

  it("don't cost someone the plan they started again: the old one only makes room", async () => {
    const t = await createTestEnv();
    const a = await payer(t);
    t.mocks.billing.subscriptions = [news(t, { accountId: a.id, subscriptionId: "sub_2" }), { type: "subscription_deleted", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" }];
    await reconcileWithStripe(t.ctx);
    expect(t.mocks.billing.cancelled).toEqual([]);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "active", billing_status: "active", stripe_subscription_id: "sub_2", offboard_at: null });
  });

  it("find someone who paid and whose checkout we never heard of, before the sign-up is deleted", async () => {
    const t = await createTestEnv();
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    t.mocks.billing.subscriptions = [news(t, { accountId: a.id, status: "trialing", trialEnd: at(t, 14), periodEnd: at(t, 14), startedAt: t.clock.now() })];
    await reconcileWithStripe(t.ctx);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ billing_status: "trialing", stripe_subscription_id: "sub_1", price_cents: 3900 });
    const b = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: "+15125550143", email: "maria@example.com" });
    expect(await trialDaysFor(t.ctx, b)).toBe(0); // their one trial is on record
  });

  it("alerts when Stripe charges someone we don't have, and runs once a day by itself", async () => {
    const t = await createTestEnv();
    t.mocks.billing.subscriptions = [news(t, { accountId: undefined, customerId: "cus_x", subscriptionId: "sub_x" })];
    const list = vi.spyOn(t.mocks.billing, "allSubscriptions");
    await tick(t);
    await tick(t);
    expect(list).toHaveBeenCalledTimes(1);
    expect(t.mocks.alerts.sent.map((x) => x.title)).toContain("Stripe is charging someone who has no account here");
  });
});

describe("agreeing to a plan that renews", () => {
  it("keeps the words they saw and what they picked", async () => {
    const t = await createTestEnv();
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    await t.ctx.db.query(`UPDATE accounts SET email_confirmed_at = now() WHERE id = $1`, [a.id]);
    const page = (await get(t, a.id, "/onboarding")).body;
    await get(t, a.id, "/onboarding/billing?plan=pilot&interval=year");
    const [row] = (await t.ctx.db.query<{ text_shown: string; source: string }>(`SELECT text_shown, source FROM consent_records WHERE account_id = $1 AND kind = 'auto_renewal'`, [a.id])).rows;
    const [words, picked] = row!.text_shown.split("\n\n");
    expect(page.replace(/&#39;/g, "'")).toContain(words);
    expect(words).toContain("again every month or year until you cancel");
    expect(picked).toBe("Picked: Pilot, $390 a year");
    expect(row!.source).toMatch(/^ip:/);
  });

  it("says beside the restart button that it renews", async () => {
    const t = await createTestEnv();
    const a = await payer(t);
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" });
    expect((await get(t, a.id, "/history")).body).toContain("Your card is charged today, and again every month until you cancel.");
  });

  it("tells someone signing up for a second business what it needs, before they pay", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const b = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: "+15125550143", email: "maria@example.com" });
    await t.ctx.db.query(`UPDATE accounts SET email_confirmed_at = now() WHERE id = $1`, [b.id]);
    expect((await get(t, b.id, "/onboarding")).body).toContain("needs its own Google sign-in and its own mobile number");
  });
});

describe("a price or terms notice", () => {
  it("is repeated once inside the last 30 days, by itself, to those who got it and stayed", async () => {
    const OP = "founder@example.com";
    const t = await createTestEnv({ OPERATOR_EMAILS: OP });
    const a = await payer(t, { periodEnd: at(t, 28) });
    const n = await writeNotice(t.ctx, OP, { subject: "Your price goes up", body: "From January 11, Pilot is $45 a month instead of $39.", audience: "all", effectiveOn: "2027-01-11" }); // 40 days ahead
    await testNotice(t.ctx, n.id!, OP, OP);
    await drain(t.ctx);
    await sendNotice(t.ctx, n.id!, OP, "SEND 1");
    await tick(t);
    const got = () => mails(t, /goes up/).filter((m) => m.to === a.email).map((m) => m.subject);
    expect(got()).toEqual(["Your price goes up"]);
    t.clock.advance(18 * DAY);
    await tick(t);
    expect(got()).toHaveLength(1);
    t.clock.advance(2 * DAY);
    await tick(t);
    await tick(t);
    expect(got()).toEqual(["Your price goes up", "Reminder: Your price goes up"]);
    expect(mails(t, /^Reminder/)[0]!.text).toContain("This starts on January 11, 2027. If you don't agree, you can cancel before then");
  });
});

describe("the Stripe adapter", () => {
  const live = () => {
    const b = new StripeBilling("sk_test_x", "whsec_x", { pilotMonthly: "price_m", pilotAnnual: "price_y" });
    return { b, api: (b as unknown as { stripe: Stripe }).stripe };
  };
  it("takes cards only, reads the price on the subscription, and asks what the next invoice will be", async () => {
    const { b, api } = live();
    const create = vi.spyOn(api.checkout.sessions, "create").mockResolvedValue({ url: "https://checkout.stripe.com/x" } as never);
    await b.createCheckout({ accountId: "a", email: "maria@example.com", plan: "pilot", interval: "month", successUrl: "https://x", cancelUrl: "https://x", trialDays: 14 });
    expect(create.mock.calls[0]![0]).toMatchObject({ allowed_payment_method_types: ["card"] });

    vi.spyOn(api.checkout.sessions, "retrieve").mockResolvedValue({ status: "complete", client_reference_id: "a", customer: "cus_1", metadata: {}, subscription: { id: "sub_1", customer: "cus_1", status: "active", metadata: {}, items: { data: [{ quantity: 1, price: { id: "price_old", unit_amount: 2400, recurring: { interval: "month" } } }] } } } as never);
    expect((await b.completedCheckout("cs_1"))![1]).toMatchObject({ priceCents: 2400, interval: "month", plan: undefined });

    const preview = vi.spyOn(api.invoices, "createPreview").mockResolvedValue({ amount_due: 2122, total: 2622, total_excluding_tax: 2450 } as never);
    expect(await b.nextCharge("sub_1")).toEqual({ cents: 1950 }); // $5 credit and $1.72 of tax taken off
    preview.mockRejectedValue(Object.assign(new Error("none"), { code: "invoice_upcoming_none", statusCode: 404 }));
    expect(await b.nextCharge("sub_1")).toBeNull();
  });
});

it("a checkout by someone who had their trial says so in the record", async () => {
  const t = await createTestEnv();
  const a = await payer(t);
  await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" });
  await startCheckout(t.ctx, await requireAccount(t.ctx, a.id));
  const r = await t.ctx.db.query<{ text_shown: string }>(`SELECT text_shown FROM consent_records WHERE kind = 'auto_renewal'`);
  expect(r.rows[0]!.text_shown).toContain("your card is charged today");
});
