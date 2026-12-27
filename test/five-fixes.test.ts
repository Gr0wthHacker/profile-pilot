import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { StripeBilling } from "../src/adapters/stripe.js";
import { hmac } from "../src/lib/crypto.js";
import { isStopPhrase, mentionsOptOut } from "../src/lib/replies.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { DAILY_MISSED_CALL_CAP, sendToOwner } from "../src/services/messaging.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { giveConsent } from "../src/services/onboarding.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, lastText, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

/** Signed up and added a card, then stopped before connecting Google. */
async function cardButNoSetup(t: TestEnv) {
  const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
  const trialEnd = new Date(t.clock.now().getTime() + 14 * DAY);
  await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", eventId: "e1" });
  await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", status: "trialing", trialEnd, periodEnd: trialEnd, interval: "month", eventId: "e2" });
  return { a, trialEnd };
}

async function signedIn(t: TestEnv, accountId: string) {
  const app = await buildServer(t.ctx);
  const value = `${accountId}.0.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
  const cookie = `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`;
  return {
    get: (url: string) => app.inject({ method: "GET", url, headers: { cookie } }),
    post: (url: string, form: Record<string, string>) => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(form).toString() }),
  };
}

describe("1. a card on file with setup unfinished", () => {
  it("gets the trial-ending notice by email, once, two days before the charge", async () => {
    const t = await createTestEnv({ UNFINISHED_SETUP: "charge" });
    const { trialEnd } = await cardButNoSetup(t);
    t.clock.set(new Date(trialEnd.getTime() - 3 * DAY));
    for (const eventId of ["w1", "w2"]) await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd, eventId });
    await drain(t.ctx);
    expect(t.mocks.email.sent).toHaveLength(0);
    t.clock.set(new Date(trialEnd.getTime() - 2 * DAY + HOUR));
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(0); // no consent to texts yet
    expect(t.mocks.email.sent).toHaveLength(1);
    const mail = t.mocks.email.sent[0]!;
    expect(mail.to).toBe("maria@example.com");
    expect(mail.subject).toBe("Profile Pilot: your trial ends on Dec 16, and setup isn't finished");
    expect(mail.text).toContain("your card is charged $24 a month");
    expect(mail.text).toContain("cancel");
  });

  it("gets the text instead when they finish setting up in the last days, and nothing after cancelling", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await cardButNoSetup(t);
    t.clock.set(new Date(trialEnd.getTime() - 3 * DAY));
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd });
    await t.ctx.db.query(`UPDATE accounts SET status = 'active', sms_opt_in_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    t.clock.set(new Date(trialEnd.getTime() - 2 * DAY + HOUR));
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.startsWith("Your Profile Pilot trial ends on Dec 16"))).toHaveLength(1);
    expect(t.mocks.email.sent.filter((m) => /setup isn't finished/.test(m.subject))).toHaveLength(0);

    const u = await createTestEnv();
    const c = await cardButNoSetup(u);
    await handleBillingEvent(u.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd: c.trialEnd });
    await requestCancellation(u.ctx, c.a.id, "cancelled on the web");
    u.clock.set(new Date(c.trialEnd.getTime() - 2 * DAY + HOUR));
    await drain(u.ctx);
    expect(u.mocks.email.sent.filter((m) => /trial|setup/i.test(m.subject))).toHaveLength(0);
  });

  it("can cancel from the setup page, and isn't charged", async () => {
    const t = await createTestEnv();
    const { a } = await cardButNoSetup(t);
    const b = await signedIn(t, a.id);
    expect((await b.get("/onboarding")).body).toContain('href="/account/cancel"');
    const csrf = /name="csrf" value="([^"]+)"/.exec((await b.get("/account/cancel")).body)![1]!;
    await b.post("/account/cancel", { csrf });
    await drain(t.ctx);
    expect(t.mocks.billing.cancelled).toContain("sub_1");
    // Nothing to cancel before there's a card.
    const u = await createTestEnv();
    const fresh = await createAccount(u.ctx, { ownerName: "Sam", mobile: OWNER_MOBILE, email: "sam@example.com" });
    expect((await (await signedIn(u, fresh.id)).get("/onboarding")).body).not.toContain("/account/cancel");
  });
});

describe("2. CANCEL close to a renewal", () => {
  async function paid(renewsInMs: number, interval: "month" | "year" = "month") {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const periodEnd = new Date(t.clock.now().getTime() + renewsInMs);
    await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, periodEnd, interval });
    return { t, a, periodEnd };
  }

  it("closes before the renewal is charged, monthly or yearly", async () => {
    for (const interval of ["month", "year"] as const) {
      const { t, a, periodEnd } = await paid(DAY, interval);
      await ownerTexts(t, "CANCEL");
      expect((await requireAccount(t.ctx, a.id)).offboard_at!.getTime()).toBe(periodEnd.getTime() - 2 * HOUR);
      expect(lastText(t)).toContain("Reply START before then");
      t.clock.set(new Date(periodEnd.getTime() - HOUR));
      await drain(t.ctx);
      expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);
    }
  });

  it("closes at once when the renewal is about to happen", async () => {
    const { t } = await paid(HOUR);
    await ownerTexts(t, "CANCEL");
    expect(lastText(t)).toContain("removed now");
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);
  });

  it("keeps the full three days when the renewal is further off, or has just gone through", async () => {
    for (const ms of [20 * DAY, -HOUR]) {
      const { t, a } = await paid(ms);
      await ownerTexts(t, "CANCEL");
      expect((await requireAccount(t.ctx, a.id)).offboard_at!.getTime()).toBe(t.clock.now().getTime() + 3 * DAY);
    }
  });

  it("START undoes it for someone still setting up too", async () => {
    const t = await createTestEnv();
    const { a } = await cardButNoSetup(t);
    await ownerTexts(t, "CANCEL");
    expect(lastText(t)).toContain("Reply START");
    expect(await ownerTexts(t, "START")).toBe("start");
    expect(lastText(t)).toContain("your account stays open");
    const now = await requireAccount(t.ctx, a.id);
    expect(now.sms_opted_out_at).toBeNull();
    expect(now.offboard_at).toBeNull();
    t.clock.advance(4 * DAY);
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("pending");
    // And the YES that finishes setup still works afterwards.
    await t.ctx.db.query(`UPDATE accounts SET google_account_name = 'accounts/1' WHERE id = $1`, [a.id]);
    await giveConsent(t.ctx, a.id, "test");
    await drain(t.ctx);
    expect(await ownerTexts(t, "YES")).toBe("opt_in");
  });
});

describe("3. opt-out words inside a longer text", () => {
  const OURS = ["stop please", "Stop texting me", "stop texting", "unsubscribe me", "Unsubscribe", "STOP!", "please stop sending me these", "Can you stop sending these texts please", "I want to unsubscribe", "opt me out", "I'd like to opt out", "Please stop texting me, I don't want this any more", "stop messaging me ok"];
  const THEIRS = [
    "Thanks Dana. We've asked the office to stop sending invoices twice, sorry about that.",
    "Sorry about the reminder emails, you can unsubscribe from them at the bottom",
    "You can opt out of the service plan at any time, just call us",
    "We'll stop sending two trucks when one will do!",
    "Please don't stop texting us your feedback",
    "stop by the house on Friday to look at the leak",
  ];

  it("tells an opt-out from an owner's own words", () => {
    for (const s of OURS) expect(isStopPhrase(s), s).toBe(true);
    for (const s of THEIRS) expect(isStopPhrase(s), s).toBe(false);
    expect(mentionsOptOut(THEIRS[0]!)).toBe(true);
    expect(mentionsOptOut('Liked "Reply STOP to unsubscribe"')).toBe(false);
  });

  it("reads a review reply back instead of closing the account, and says how to cancel", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(
      `INSERT INTO review_drafts (account_id, review_name, draft_text, star_rating, status, prompted_at, expires_at, created_at) VALUES ($1, 'accounts/1/locations/2/reviews/3', 'Thanks.', 3, 'awaiting', $2, $3, $2)`,
      [a.id, t.clock.now(), new Date(t.clock.now().getTime() + 2 * DAY)],
    );
    expect(await ownerTexts(t, THEIRS[0]!)).toBe("decision");
    expect(lastText(t)).toContain(`"${THEIRS[0]}"`);
    expect(lastText(t)).toContain("reply STOP and I'll cancel");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).toBeNull();
    // A plain opt-out still works with a draft waiting.
    expect(await ownerTexts(t, "stop texting me")).toBe("stop");
  });

  it("asks when nothing is waiting, and doesn't close the account on a guess", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "how do I get you to stop sending the Monday one");
    expect(lastText(t)).toContain("did you want these texts to stop? Reply STOP");
    expect((await requireAccount(t.ctx, a.id)).offboard_at).toBeNull();
  });
});

describe("4. a returning customer", () => {
  function liveStripe() {
    const s = new StripeBilling("sk_test_x", "whsec_x", { pilotMonthly: "price_pm" });
    const create = vi.fn(async (_input: Stripe.Checkout.SessionCreateParams, _opts?: Stripe.RequestOptions) => ({ url: "https://checkout.stripe.test/x" }));
    (s as unknown as { stripe: unknown }).stripe = { checkout: { sessions: { create } }, webhooks: { constructEvent: (raw: string) => JSON.parse(raw) } };
    return { s, create };
  }
  const base = { accountId: "a1", email: "maria@example.com", plan: "pilot" as const, interval: "month" as const, successUrl: "https://x.test/ok", cancelUrl: "https://x.test/no" };

  it("is sent to Stripe with no trial at all, never a zero-day one", async () => {
    const { s, create } = liveStripe();
    await s.createCheckout({ ...base, trialDays: 0 });
    expect(create.mock.calls[0]![0].subscription_data).toEqual({ metadata: { account_id: "a1", plan: "pilot" } });
    await s.createCheckout({ ...base, trialDays: 14 });
    expect(create.mock.calls[1]![0].subscription_data).toMatchObject({ trial_period_days: 14, trial_settings: { end_behavior: { missing_payment_method: "cancel" } } });
    // Stripe refuses a reused idempotency key with different contents.
    expect(create.mock.calls[0]![1]!.idempotencyKey).not.toBe(create.mock.calls[1]![1]!.idempotencyKey);
  });

  it("reads the renewal date from the item, or from the subscription on older API versions", () => {
    const { s } = liveStripe();
    const at = Math.floor(Date.parse("2027-01-05T15:00:00Z") / 1000);
    const event = (object: object) => JSON.stringify({ id: "evt", type: "customer.subscription.updated", created: at, data: { object: { id: "sub_1", customer: "cus_1", status: "active", trial_end: null, metadata: {}, ...object } } });
    for (const o of [{ items: { data: [{ current_period_end: at, price: { id: "price_pm" } }] } }, { current_period_end: at, items: { data: [{ price: { id: "price_pm" } }] } }])
      expect(s.parseWebhook(event(o), "sig")).toMatchObject({ type: "subscription_updated", periodEnd: new Date(at * 1000) });
  });

  it("is told the card is charged today, not that the first 14 days are free", async () => {
    const t = await createTestEnv();
    const first = await createActiveAccount(t);
    await requestCancellation(t.ctx, first.id, "cancelled on the web");
    await drain(t.ctx);
    const again = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    const body = (await (await signedIn(t, again.id)).get("/onboarding")).body;
    expect(body).toContain("your card is charged today");
    expect(body).not.toMatch(/won't be charged today|14 days free|Calls/);
    expect(body).toContain("/onboarding/billing?plan=pilot&interval=year");
  });
});

describe("5. more missed calls than the daily text limit", () => {
  it("emails the rest, and texts once a day to say so", async () => {
    const t = await createTestEnv({ CALLS_TIER_ENABLED: "true" });
    const a = await createActiveAccount(t);
    const extra = 3;
    for (let i = 1; i <= DAILY_MISSED_CALL_CAP + extra; i++) await sendToOwner(t.ctx, a, { kind: "missed_call", body: `Missed call ${i}.`, emailText: `Missed call ${i}, in full.` });
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.startsWith("Missed call"))).toHaveLength(DAILY_MISSED_CALL_CAP);
    const mails = t.mocks.email.sent.filter((m) => m.subject === "Profile Pilot: Missed call").map((m) => m.text);
    expect(new Set(mails).size).toBe(DAILY_MISSED_CALL_CAP + extra);
    expect(mails).toHaveLength(DAILY_MISSED_CALL_CAP + extra); // each once
    expect(textsTo(t).filter((m) => m.includes("going to your email instead: maria@example.com"))).toHaveLength(1);
    // Texts start again once the day has passed.
    t.clock.advance(DAY + HOUR);
    await sendToOwner(t.ctx, a, { kind: "missed_call", body: "Missed call tomorrow." });
    await drain(t.ctx);
    expect(lastText(t)).toBe("Missed call tomorrow.");
  });
});
