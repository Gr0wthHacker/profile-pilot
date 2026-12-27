import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { StripeBilling } from "../src/adapters/stripe.js";
import type { BillingEvent } from "../src/adapters/types.js";
import { hmac } from "../src/lib/crypto.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { buildServer } from "../src/web/server.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { applyCheckoutReturn, handleBillingEvent, startCheckout, verifyPrices } from "../src/services/billing.js";
import { purgeExpired, requestCancellation, sweepOffboarding } from "../src/services/offboarding.js";
import { createActiveAccount, createTestEnv, drain, lastText, OWNER_MOBILE, ownerTexts, textsTo, type TestEnv } from "./helpers.js";

const lapse: BillingEvent = { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" };
const emails = (t: TestEnv, subject: string) => t.mocks.email.sent.filter((m) => m.subject.includes(subject));

describe("a subscription that lapses", () => {
  it("keeps the account for the grace period, warns twice, then closes it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, lapse);
    await drain(t.ctx);
    let acct = await requireAccount(t.ctx, a.id);
    expect(acct.status).toBe("active");
    expect(acct.google_refresh_token_enc).not.toBeNull();
    expect(t.mocks.google.revoked).toEqual([]);
    expect(lastText(t)).toBe(
      "Your Profile Pilot subscription ended because the payment didn't go through, so review replies and posts are on hold. Restart by Dec 16 at https://pilot.test/history to keep your account. After that we close it and delete its data.",
    );
    // Work is on hold meanwhile.
    expect(await ownerTexts(t, "hello")).toBe("not_active");

    t.clock.advance(11 * DAY + HOUR);
    await drain(t.ctx);
    expect(lastText(t)).toContain("your account closes on Dec 16");
    expect(await sweepOffboarding(t.ctx)).toEqual({ requeued: 0, overdue: 0 });

    t.clock.advance(3 * DAY);
    await sweepOffboarding(t.ctx);
    await drain(t.ctx);
    acct = await requireAccount(t.ctx, a.id);
    expect(acct.status).toBe("deleted");
    expect(t.mocks.google.revoked).toHaveLength(1);
    // Nobody asked to leave until today, so Google's removal deadline hasn't been running for two weeks.
    expect(t.mocks.alerts.sent.filter((x) => x.title.includes("unfinished"))).toEqual([]);
  });

  it("restarting in time keeps everything, with no second free trial", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, lapse);
    await drain(t.ctx);
    const spy = vi.spyOn(t.mocks.billing, "createCheckout");
    await startCheckout(t.ctx, await requireAccount(t.ctx, a.id));
    expect((spy.mock.calls[0]![0] as { trialDays?: number }).trialDays).toBe(0);

    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_2" });
    await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_2", status: "active", trialEnd: null });
    await drain(t.ctx);
    expect(lastText(t)).toContain("your account stays open");
    t.clock.advance(20 * DAY);
    await drain(t.ctx);
    const acct = await requireAccount(t.ctx, a.id);
    expect(acct).toMatchObject({ status: "active", billing_status: "active", stripe_subscription_id: "sub_2", billing_ended_at: null, offboard_at: null });
    expect(textsTo(t).filter((m) => m.includes("your account closes on"))).toEqual([]);
    expect(t.mocks.billing.cancelled).toEqual([]);
  });

  it("STOP during the grace period brings the closing forward, and START puts the lapsed date back", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, lapse);
    await drain(t.ctx);
    await ownerTexts(t, "STOP");
    await ownerTexts(t, "START");
    expect((await requireAccount(t.ctx, a.id)).offboard_at?.toISOString()).toBe("2026-12-16T15:00:00.000Z");
    await ownerTexts(t, "STOP");
    t.clock.advance(3 * DAY + HOUR);
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
  });

  it("doesn't take a new payment while a dispute keeps the work on hold", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET disputed_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    await handleBillingEvent(t.ctx, { ...lapse, reason: "payment_disputed" } as BillingEvent);
    await drain(t.ctx);
    expect(lastText(t)).toContain("Questions: help@example.com");
    expect(lastText(t)).not.toContain("Restart");
    const app = await buildServer(t.ctx);
    const value = `${a.id}.0.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
    const headers = { cookie: `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}` };
    expect((await app.inject({ method: "GET", url: "/history", headers })).body).not.toContain("/onboarding/billing");
    expect((await app.inject({ method: "GET", url: "/onboarding/billing", headers })).statusCode).toBe(409);
    expect(t.mocks.billing.checkouts).toEqual([]);
    await app.close();
  });

  it("an owner who never finished setup hears about it by email", async () => {
    const t = await createTestEnv();
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    await t.ctx.db.query(`UPDATE accounts SET stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_1', billing_status = 'trialing' WHERE id = $1`, [a.id]);
    await handleBillingEvent(t.ctx, lapse);
    await drain(t.ctx);
    expect(emails(t, "your subscription ended")).toHaveLength(1);
    expect(textsTo(t)).toEqual([]);
  });
});

describe("closing", () => {
  it("cancels Stripe even while Google is down, and says so by email once closed", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const real = t.mocks.google.revoke.bind(t.mocks.google);
    t.mocks.google.revoke = async () => {
      throw new Error("Google is down");
    };
    await requestCancellation(t.ctx, a.id, "cancelled on the web");
    await drain(t.ctx);
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);
    expect(emails(t, "your account is closed")).toHaveLength(0);
    t.mocks.google.revoke = real;
    t.clock.advance(HOUR);
    await drain(t.ctx);
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);
    expect(emails(t, "your account is closed")[0]?.text).toContain("you won't be charged again");
  });

  it("removes Google access even while Stripe is down", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const real = t.mocks.billing.cancelSubscription.bind(t.mocks.billing);
    t.mocks.billing.cancelSubscription = async () => {
      throw new Error("Stripe is down");
    };
    await requestCancellation(t.ctx, a.id, "cancelled on the web");
    await drain(t.ctx);
    expect(t.mocks.google.revoked).toHaveLength(1);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("cancelled");
    t.mocks.billing.cancelSubscription = real;
    t.clock.advance(HOUR);
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
  });

  it("clears name, number and email of a closed account after CONSENT_RETENTION_YEARS, and not before", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "STOP");
    t.clock.advance(4 * DAY);
    await drain(t.ctx);
    t.clock.advance(5 * 365 * DAY - 30 * DAY);
    await purgeExpired(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).mobile).toBe(OWNER_MOBILE);
    t.clock.advance(40 * DAY);
    await purgeExpired(t.ctx);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ owner_name: "[removed]", business_name: null, mobile: "", email: "", stripe_customer_id: null });
    const c = await t.ctx.db.query<{ phone: string | null; text_shown: string }>(`SELECT phone, text_shown FROM consent_records WHERE account_id = $1`, [a.id]);
    expect(c.rowCount).toBeGreaterThan(0);
    expect(c.rows.every((r) => r.phone === null && r.text_shown)).toBe(true);
    expect((await t.ctx.db.query(`SELECT 1 FROM trials_used`)).rowCount).toBe(0);
  });
});

describe("Stripe states the owner sees", () => {
  it("a subscription cancelled in the portal isn't told it will be charged after the trial", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const trialEnd = new Date(t.clock.now().getTime() + 3 * DAY);
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "trialing", trialEnd, endsAt: trialEnd });
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd });
    t.clock.advance(2 * DAY);
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("trial ends"))).toEqual([]);
  });

  it("a payment the bank wants confirmed asks for that, not for a new card", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "past_due", trialEnd: null });
    await handleBillingEvent(t.ctx, { type: "payment_action_required", customerId: "cus_1", subscriptionId: "sub_1", url: "https://invoice.stripe.com/i/acct_1/test_1" });
    await handleBillingEvent(t.ctx, { type: "payment_failed", customerId: "cus_1", subscriptionId: "sub_1" });
    await drain(t.ctx);
    expect(textsTo(t)).toEqual(["Profile Pilot: your bank wants you to confirm your payment before it goes through. Open https://pilot.test/history and tap Confirm payment."]);
    expect((await requireAccount(t.ctx, a.id)).payment_action_url).toContain("invoice.stripe.com");
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null });
    expect((await requireAccount(t.ctx, a.id)).payment_action_url).toBeNull();
  });

  it("only links to Stripe for confirming a payment", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    for (const url of ["https://evil.example/i/1", "https://stripe.com.evil.example/", "javascript:alert(1)"]) await handleBillingEvent(t.ctx, { type: "payment_action_required", customerId: "cus_1", url });
    expect((await requireAccount(t.ctx, a.id)).payment_action_url).toBeNull();
  });

  it("a failed payment at 3 a.m. is texted in the morning", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.clock.set(new Date("2026-12-03T08:00:00Z")); // 3 a.m. in New York
    await handleBillingEvent(t.ctx, { type: "payment_failed", customerId: "cus_1", subscriptionId: "sub_1" });
    await drain(t.ctx);
    expect(textsTo(t)).toEqual([]);
    t.clock.set(new Date("2026-12-03T13:00:00Z"));
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(1);
  });

  it("back from Stripe before the webhook: the finished checkout is read and applied, but only this owner's", async () => {
    const t = await createTestEnv();
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    const events = (accountId: string): BillingEvent[] => [
      { type: "checkout_completed", accountId, customerId: "cus_9", subscriptionId: "sub_9", plan: "pilot" },
      { type: "subscription_updated", accountId, customerId: "cus_9", subscriptionId: "sub_9", status: "trialing", trialEnd: new Date(t.clock.now().getTime() + 14 * DAY) },
    ];
    t.mocks.billing.completed.set("cs_test_someone_else", events("11111111-1111-1111-1111-111111111111"));
    t.mocks.billing.completed.set("cs_test_mine_12345", events(a.id));
    expect(await applyCheckoutReturn(t.ctx, a, "cs_test_someone_else")).toBe(false);
    expect(await applyCheckoutReturn(t.ctx, a, "cs_test_mine_12345")).toBe(true);
    expect((await requireAccount(t.ctx, a.id)).billing_status).toBe("trialing");
  });

  it("an old checkout tab that starts a second subscription is ended once, with a note to refund it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const dup: BillingEvent = { type: "subscription_updated", accountId: a.id, customerId: "cus_2", subscriptionId: "sub_dup", status: "active", trialEnd: null };
    await handleBillingEvent(t.ctx, dup);
    await handleBillingEvent(t.ctx, dup);
    // A subscription on the same Stripe customer that we didn't make is left alone.
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_other_product", status: "active", trialEnd: null });
    expect(t.mocks.billing.cancelled).toEqual(["sub_dup"]);
    expect(t.mocks.alerts.sent.filter((x) => x.title.includes("duplicate"))).toHaveLength(1);
    expect(t.mocks.alerts.sent[0]?.detail?.todo).toContain("refund");
    expect((await requireAccount(t.ctx, a.id)).stripe_subscription_id).toBe("sub_1");
  });

  it("alerts when a price doesn't match our pages", async () => {
    const t = await createTestEnv();
    await verifyPrices(t.ctx);
    expect(t.mocks.alerts.sent).toEqual([]);
    t.mocks.billing.priceProblems = ["STRIPE_PRICE_PILOT_MONTHLY is 240 usd per 1 month, but our pages say $24 per month"];
    await verifyPrices(t.ctx);
    expect(t.mocks.alerts.sent[0]?.title).toContain("prices don't match");
  });
});

describe("Stripe webhook shapes (API 2026-12-16)", () => {
  const secret = "whsec_test";
  const adapter = new StripeBilling("sk_test_not_a_real_key", secret, { pilotMonthly: "price_m", pilotAnnual: "price_y" });
  const read = (type: string, object: Record<string, unknown>) => {
    const payload = JSON.stringify({ id: "evt_1", object: "event", type, created: 1_780_000_000, data: { object } });
    return adapter.parseWebhook(payload, new Stripe("sk_test_not_a_real_key").webhooks.generateTestHeaderString({ payload, secret }));
  };

  it("finds the subscription of an invoice in both places Stripe has put it", () => {
    expect(read("invoice.payment_failed", { customer: "cus_1", parent: { type: "subscription_details", subscription_details: { subscription: "sub_new" } } })).toMatchObject({ type: "payment_failed", subscriptionId: "sub_new" });
    expect(read("invoice.payment_failed", { customer: "cus_1", subscription: "sub_old" })).toMatchObject({ subscriptionId: "sub_old" });
    expect(read("invoice.payment_action_required", { customer: "cus_1", hosted_invoice_url: "https://invoice.stripe.com/i/x" })).toMatchObject({ type: "payment_action_required", url: "https://invoice.stripe.com/i/x" });
  });

  it("reads a portal pause, a scheduled end and why a subscription ended", () => {
    const sub = { id: "sub_1", customer: "cus_1", status: "active", trial_end: null, pause_collection: null, metadata: { account_id: "acct" }, items: { data: [{ current_period_end: 1_790_000_000, price: { id: "price_y", recurring: { interval: "year" } } }] } };
    expect(read("customer.subscription.paused", { ...sub, status: "paused" })).toMatchObject({ type: "subscription_updated", status: "paused", collectionPaused: true });
    expect(read("customer.subscription.updated", { ...sub, cancel_at_period_end: true })).toMatchObject({ endsAt: new Date(1_790_000_000_000), interval: "year", plan: "pilot", collectionPaused: false });
    expect(read("customer.subscription.updated", { ...sub, cancel_at: 1_785_000_000 })).toMatchObject({ endsAt: new Date(1_785_000_000_000) });
    expect(read("customer.subscription.updated", sub)).toMatchObject({ endsAt: null });
    expect(read("customer.subscription.deleted", { ...sub, cancellation_details: { reason: "payment_failed" } })).toMatchObject({ type: "subscription_deleted", accountId: "acct", reason: "payment_failed" });
  });

  it("a portal pause holds the work and says so, and resuming picks it up", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "paused", trialEnd: null, collectionPaused: true });
    await drain(t.ctx);
    expect(lastText(t)).toContain("your subscription is paused");
    await ownerTexts(t, "hello");
    expect(lastText(t)).toContain("Resume it under Manage billing");
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, collectionPaused: false });
    await drain(t.ctx);
    expect(lastText(t)).toContain("back on");
  });
});
