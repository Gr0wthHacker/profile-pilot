import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { StripeBilling } from "../src/adapters/stripe.js";
import { enqueue } from "../src/queue/queue.js";
import { requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

async function newReview(t: TestEnv, accountId: string, reviewer = "Sam Carter") {
  const r = t.mocks.google.addReview({ reviewerName: reviewer, starRating: 5, comment: "Great work, fast and tidy." });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  return r;
}

const dispute = (type: "dispute_opened" | "dispute_closed", id: string, status: string, eventId: string) =>
  ({ type, disputeId: id, chargeId: "ch_1", status, reason: "fraudulent", amount: 2400, currency: "usd", eventId }) as const;

describe("card disputes", () => {
  it("a dispute holds all work and alerts us without texting the owner; winning it picks the work back up", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.billing.chargeCustomers.set("ch_1", "cus_1");

    await handleBillingEvent(t.ctx, dispute("dispute_opened", "dp_1", "needs_response", "evt_d1"));
    await handleBillingEvent(t.ctx, dispute("dispute_opened", "dp_1", "needs_response", "evt_d1b")); // sent twice by Stripe under two ids
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).disputed_at).not.toBeNull();
    expect(t.mocks.alerts.sent.filter((x) => x.title.startsWith("card dispute: work paused"))).toHaveLength(2);
    expect(t.mocks.alerts.sent[0]!.detail).toMatchObject({ accountId: a.id, disputeId: "dp_1", reason: "fraudulent" });
    expect(textsTo(t)).toHaveLength(0);

    // Nothing is drafted or posted while it's open, and the owner is told why if they text.
    await newReview(t, a.id);
    expect(textsTo(t)).toHaveLength(0);
    expect(await ownerTexts(t, "hello?")).toBe("not_active");
    expect(lastText(t)).toContain("on hold while a card payment on your account is looked into");

    await handleBillingEvent(t.ctx, dispute("dispute_closed", "dp_1", "won", "evt_d2"));
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).disputed_at).toBeNull();
    expect(t.mocks.alerts.sent.at(-1)!.title).toBe("card dispute closed in our favour: work resumed");
    // The review that came in during the hold is drafted and texted now.
    expect(lastText(t)).toContain("New 5-star review from Sam C.");
  });

  it("a lost dispute keeps the hold and says so to us", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { ...dispute("dispute_opened", "dp_2", "needs_response", "evt_1"), customerId: "cus_1" });
    await handleBillingEvent(t.ctx, { ...dispute("dispute_closed", "dp_2", "lost", "evt_2"), customerId: "cus_1" });
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).disputed_at).not.toBeNull();
    expect(t.mocks.alerts.sent.at(-1)!.title).toMatch(/^card dispute lost: work stays paused/);
  });

  it("the hold lifts only when every dispute on the account has ended in our favour", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.billing.chargeCustomers.set("ch_1", "cus_1");
    await handleBillingEvent(t.ctx, dispute("dispute_opened", "dp_a", "needs_response", "e1"));
    await handleBillingEvent(t.ctx, dispute("dispute_opened", "dp_b", "warning_needs_response", "e2"));
    await handleBillingEvent(t.ctx, dispute("dispute_closed", "dp_a", "won", "e3"));
    expect((await requireAccount(t.ctx, a.id)).disputed_at).not.toBeNull();
    await handleBillingEvent(t.ctx, dispute("dispute_closed", "dp_b", "warning_closed", "e4"));
    expect((await requireAccount(t.ctx, a.id)).disputed_at).toBeNull();
  });

  it("a dispute we can't match to an account still reaches a person", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await handleBillingEvent(t.ctx, dispute("dispute_opened", "dp_x", "needs_response", "e1"));
    expect(t.mocks.alerts.sent.at(-1)!.title).toBe("card dispute for an unknown customer");
  });

  it("the history page explains the hold", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { ...dispute("dispute_opened", "dp_3", "needs_response", "e1"), customerId: "cus_1" });
    const { buildServer } = await import("../src/web/server.js");
    const { hmac } = await import("../src/lib/crypto.js");
    const app = await buildServer(t.ctx);
    const value = `${a.id}.0.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
    const res = await app.inject({ method: "GET", url: "/history", headers: { cookie: `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}` } });
    expect(res.body).toContain("A card payment on this account is disputed.");
    await app.close();
  });
});

describe("paused collection", () => {
  const sub = (collectionPaused: boolean | undefined, eventId: string, created: Date) =>
    ({ type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, collectionPaused, eventId, created }) as const;

  it("stops drafting and posting like an unpaid account, texts once each way, and picks up on resume", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const at = (m: number) => new Date(t.clock.now().getTime() + m * 60_000);

    await handleBillingEvent(t.ctx, sub(true, "evt_p1", at(1)));
    await handleBillingEvent(t.ctx, sub(true, "evt_p2", at(2))); // another update while still paused
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).billing_paused_at).not.toBeNull();
    expect(textsTo(t).filter((m) => m.startsWith("Profile Pilot is paused"))).toHaveLength(1);

    await newReview(t, a.id);
    expect(textsTo(t).some((m) => m.includes("New 5-star review"))).toBe(false);
    expect(await ownerTexts(t, "hi")).toBe("not_active");
    expect(lastText(t)).toContain("Resume it under Manage billing");

    // An update that doesn't mention the pause leaves it as it is.
    await handleBillingEvent(t.ctx, sub(undefined, "evt_p3", at(3)));
    expect((await requireAccount(t.ctx, a.id)).billing_paused_at).not.toBeNull();

    await handleBillingEvent(t.ctx, sub(false, "evt_p4", at(4)));
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).billing_paused_at).toBeNull();
    expect(textsTo(t).filter((m) => m.startsWith("Profile Pilot is back on"))).toHaveLength(1);
    expect(lastText(t)).toContain("New 5-star review from Sam C.");

    // An older event arriving late doesn't pause it again.
    await handleBillingEvent(t.ctx, sub(true, "evt_old", at(2.5)));
    expect((await requireAccount(t.ctx, a.id)).billing_paused_at).toBeNull();
  });
});

describe("Stripe adapter: dispute and pause events", () => {
  const secret = "whsec_test_secret";
  const adapter = new StripeBilling("sk_test_not_a_real_key", secret, { pilotMonthly: "price_m" });
  const signed = (event: Record<string, unknown>) => {
    const payload = JSON.stringify(event);
    return { payload, header: Stripe.webhooks.generateTestHeaderString({ payload, secret }) };
  };

  it("reads charge.dispute.created and charge.dispute.closed", () => {
    const base = { object: "dispute", amount: 2400, currency: "usd", charge: "ch_9", payment_intent: "pi_9", reason: "fraudulent", metadata: {} };
    const opened = signed({ id: "evt_1", object: "event", type: "charge.dispute.created", created: 1_800_000_000, data: { object: { id: "dp_9", status: "needs_response", ...base } } });
    expect(adapter.parseWebhook(opened.payload, opened.header)).toMatchObject({
      type: "dispute_opened",
      disputeId: "dp_9",
      chargeId: "ch_9",
      status: "needs_response",
      reason: "fraudulent",
      amount: 2400,
      currency: "usd",
      eventId: "evt_1",
    });
    const closed = signed({ id: "evt_2", object: "event", type: "charge.dispute.closed", created: 1_800_000_100, data: { object: { id: "dp_9", status: "won", ...base } } });
    expect(adapter.parseWebhook(closed.payload, closed.header)).toMatchObject({ type: "dispute_closed", disputeId: "dp_9", status: "won" });
  });

  it("reads pause_collection on a subscription update", () => {
    const subscription = (pause: unknown) => ({
      id: "sub_9",
      object: "subscription",
      customer: "cus_9",
      status: "active",
      trial_end: null,
      metadata: {},
      items: { data: [{ price: { recurring: { interval: "month" } } }] },
      pause_collection: pause,
    });
    const paused = signed({ id: "evt_3", object: "event", type: "customer.subscription.updated", created: 1_800_000_000, data: { object: subscription({ behavior: "void", resumes_at: null }) } });
    expect(adapter.parseWebhook(paused.payload, paused.header)).toMatchObject({ type: "subscription_updated", collectionPaused: true, status: "active" });
    const running = signed({ id: "evt_4", object: "event", type: "customer.subscription.updated", created: 1_800_000_100, data: { object: subscription(null) } });
    expect(adapter.parseWebhook(running.payload, running.header)).toMatchObject({ type: "subscription_updated", collectionPaused: false });
  });
});
