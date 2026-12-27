import type Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { StripeBilling } from "../src/adapters/stripe.js";
import { type BillingEvent, SendRejectedError } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent, sendCheckoutReminder } from "../src/services/billing.js";
import { dueNotices } from "../src/services/billing-notices.js";
import { createActiveAccount, createTestEnv, drain, OWNER_MOBILE, ownerTexts, type TestEnv } from "./helpers.js";

const at = (t: TestEnv, days: number) => new Date(t.clock.now().getTime() + days * DAY);
async function subscription(t: TestEnv, accountId: string, over: Partial<Extract<BillingEvent, { type: "subscription_updated" }>> = {}) {
  await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId, customerId: "cus_9", subscriptionId: "sub_9", status: "trialing", trialEnd: at(t, 14), periodEnd: at(t, 14), startedAt: t.clock.now(), interval: "month", plan: "pilot", ...over });
}
async function tick(t: TestEnv) {
  await schedulerTick(t.ctx);
  t.clock.advance(1000); // jobs of one step are spaced out
  await drain(t.ctx);
}
const notices = (t: TestEnv) => t.mocks.email.sent.filter((m) => /has started|trial ends on|renews on|yearly reminder/.test(m.subject));
/** Someone who has paid but not finished setting up. */
async function payer(t: TestEnv, mobile = OWNER_MOBILE) {
  return createAccount(t.ctx, { ownerName: "Maria Rivera", mobile, email: "maria@example.com" });
}

describe("trial emails", () => {
  it("says the trial has started, once, with the plan, the first charge and how to cancel", async () => {
    const t = await createTestEnv();
    const a = await payer(t);
    await subscription(t, a.id);
    await tick(t);
    expect(notices(t)).toHaveLength(1);
    expect(notices(t)[0]).toMatchObject({ to: "maria@example.com", subject: "Profile Pilot: your free trial has started" });
    expect(notices(t)[0]!.text).toBe(
      "Hi Maria,\n\nYour free trial of Profile Pilot has started. You haven't been charged anything.\n\n" +
        "Plan: Pilot, $39 a month\nFirst charge: $39 on December 16, 2026, if you've finished setting up\nAfter that: $39 every month, until you cancel\n\n" +
        "Haven't finished setting up yet? Pick it up at https://pilot.test/onboarding. Finish by December 15, 2026. If you don't, we'll cancel your trial and you won't be charged.\n\n" +
        "To cancel, open https://pilot.test/account/cancel. Cancel before December 16, 2026 and you pay nothing. If you're signed out, we'll email you a sign-in link first.\n\n" +
        "Google Business Profile itself is free from Google. What you pay is for Profile Pilot's own service. Google's notice about working with companies like ours: https://support.google.com/business/answer/7163406\n\n" +
        "Questions? Write to help@example.com.\n\nProfile Pilot",
    );
    for (let i = 0; i < 3; i++) {
      t.clock.advance(20 * HOUR);
      await tick(t);
    }
    expect(notices(t)).toHaveLength(1);
  });

  it("offers CANCEL by text only to someone whose texts are on", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET stripe_subscription_id = NULL, billing_status = 'none' WHERE id = $1`, [a.id]);
    await subscription(t, a.id);
    await tick(t);
    expect(notices(t)[0]!.text).toContain("To cancel, text CANCEL to (555) 555-0100, or open https://pilot.test/account/cancel.");
  });

  it("tells a returning customer what was charged instead", async () => {
    const t = await createTestEnv({ BILLING_AUTOMATIC_TAX: "true" });
    const a = await payer(t);
    await subscription(t, a.id, { status: "active", trialEnd: null, periodEnd: at(t, 365), interval: "year" });
    await tick(t);
    expect(notices(t)[0]!.subject).toBe("Profile Pilot: your subscription has started");
    expect(notices(t)[0]!.text).toContain("Plan: Pilot, $390 a year\nCharged on December 2, 2026: $390 plus any sales tax\nAfter that: $390 plus any sales tax every year, until you cancel\nNext charge: December 2, 2027");
    expect(notices(t)[0]!.text).not.toContain("trial");
  });

  it("writes seven days before the first charge, whether or not setup is finished", async () => {
    const t = await createTestEnv({ UNFINISHED_SETUP: "charge" }); // the other setting is in rules-unfinished.test.ts
    const a = await payer(t);
    await subscription(t, a.id);
    await tick(t);
    t.clock.advance(6 * DAY);
    await tick(t);
    expect(notices(t)).toHaveLength(1);
    t.clock.advance(DAY - 30 * 60_000); // half an hour more than seven days left
    await tick(t);
    expect(notices(t)).toHaveLength(2);
    const m = notices(t)[1]!;
    expect(m.subject).toBe("Profile Pilot: your free trial ends on December 16, 2026");
    expect(m.text).toContain("That day your card is charged $39 for Pilot, and then $39 every month until you cancel.");
    expect(m.text).toContain("You haven't finished setting up yet.");
    expect(m.text).toContain("https://pilot.test/account/cancel");
    t.clock.advance(3 * DAY);
    await tick(t);
    expect(notices(t)).toHaveLength(2);
    // The trial is extended in Stripe: a new date gets its own notice.
    await subscription(t, a.id, { trialEnd: at(t, 20), startedAt: at(t, -10) });
    t.clock.advance(13 * DAY);
    await tick(t);
    expect(notices(t)).toHaveLength(3);
  });

  it("sends only the first email for a trial shorter than eight days", async () => {
    const t = await createTestEnv();
    const a = await payer(t);
    await subscription(t, a.id, { trialEnd: at(t, 7) });
    for (let i = 0; i < 6; i++) {
      await tick(t);
      t.clock.advance(DAY);
    }
    expect(notices(t).map((m) => m.subject)).toEqual(["Profile Pilot: your free trial has started"]);
  });

  it("sends nothing to anyone leaving, ending before the charge, paused, disputed or with a dead address", async () => {
    const t = await createTestEnv();
    const a = await payer(t);
    await subscription(t, a.id);
    expect((await dueNotices(t.ctx)).map((n) => n.kind)).toEqual(["started"]);
    for (const set of [
      `sms_opted_out_at = now(), offboard_at = now()`,
      `offboard_at = now()`,
      `status = 'cancelled'`,
      `status = 'deleted'`,
      `billing_status = 'canceled'`,
      `billing_paused_at = now()`,
      `disputed_at = now()`,
      `email_failed_address = 'maria@example.com'`,
      `subscription_ends_at = trial_ends_at`,
    ]) {
      await t.ctx.db.query(`UPDATE accounts SET ${set} WHERE id = $1`, [a.id]);
      expect(await dueNotices(t.ctx), set).toEqual([]);
      await t.ctx.db.query(`UPDATE accounts SET sms_opted_out_at = NULL, offboard_at = NULL, status = 'pending', billing_status = 'trialing', billing_paused_at = NULL, disputed_at = NULL, email_failed_address = NULL, subscription_ends_at = NULL WHERE id = $1`, [a.id]);
    }
    expect(await dueNotices(t.ctx)).toHaveLength(1);
    await t.ctx.db.query(`UPDATE accounts SET subscription_ends_at = trial_ends_at + interval '30 days' WHERE id = $1`, [a.id]);
    expect(await dueNotices(t.ctx)).toHaveLength(1);
  });

  it("checks again before sending: a cancellation after the job was queued stops it", async () => {
    const t = await createTestEnv();
    const a = await payer(t);
    await subscription(t, a.id);
    await schedulerTick(t.ctx);
    await subscription(t, a.id, { endsAt: at(t, 14) });
    t.clock.advance(1000);
    await drain(t.ctx);
    expect(notices(t)).toEqual([]);
  });

  it("tries again after an outage, and remembers an address that is refused", async () => {
    const t = await createTestEnv();
    const a = await payer(t);
    await subscription(t, a.id);
    const send = vi.spyOn(t.mocks.email, "send").mockRejectedValueOnce(new Error("Postmark is down"));
    await tick(t);
    expect(notices(t)).toEqual([]);
    t.clock.advance(5 * 60_000);
    await tick(t);
    expect(notices(t)).toHaveLength(1);

    send.mockRejectedValueOnce(new SendRejectedError("inactive recipient", "bad_address"));
    t.clock.advance(7 * DAY);
    await tick(t);
    expect((await requireAccount(t.ctx, a.id)) as unknown as { email_failed_address: string }).toMatchObject({ email_failed_address: "maria@example.com" });
    t.clock.advance(DAY);
    await tick(t);
    expect(notices(t)).toHaveLength(1);
  });

  it("leaves subscriptions from before this existed alone until their own dates come up", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t); // no start date stored
    await tick(t);
    expect(notices(t)).toEqual([]);
  });
});

describe("renewal emails", () => {
  it("yearly: 35 and 10 days before each renewal", async () => {
    const t = await createTestEnv({ UNFINISHED_SETUP: "charge" }); // the payer here never sets up
    const a = await payer(t);
    const start = t.clock.now();
    const renews = at(t, 100);
    await subscription(t, a.id, { status: "active", trialEnd: null, interval: "year", startedAt: new Date(start.getTime() - 265 * DAY), periodEnd: renews });
    const sentOn: number[] = [];
    for (let d = 0; d < 105; d++) {
      const before = notices(t).length;
      await tick(t);
      if (notices(t).length > before) sentOn.push(Math.ceil((renews.getTime() - t.clock.now().getTime()) / DAY));
      t.clock.advance(DAY - 1000);
    }
    expect(sentOn).toEqual([35, 10]);
    expect(notices(t)[0]!.subject).toBe("Profile Pilot: your yearly plan renews on March 12, 2027");
    expect(notices(t)[0]!.text).toContain("That day your card is charged $390 for another year, and it renews every year until you cancel.");
    // Renewed: next year's date brings both again.
    await subscription(t, a.id, { status: "active", trialEnd: null, interval: "year", startedAt: start, periodEnd: at(t, 20) });
    await tick(t);
    expect(notices(t)).toHaveLength(3);
  });

  it("monthly: once, in the 35 days before each twelve-month mark", async () => {
    const t = await createTestEnv({ UNFINISHED_SETUP: "charge" });
    const a = await payer(t);
    const startedAt = new Date("2025-02-10T15:00:00Z");
    await subscription(t, a.id, { status: "active", trialEnd: null, startedAt, periodEnd: at(t, 8) });
    const sent: string[] = [];
    for (let d = 0; d < 480; d += 3) {
      const before = notices(t).length;
      await tick(t);
      if (notices(t).length > before) sent.push(t.clock.now().toISOString().slice(0, 10));
      t.clock.advance(3 * DAY - 1000);
    }
    expect(sent).toHaveLength(2);
    expect(sent[0]! >= "2027-01-06" && sent[0]! <= "2027-01-10").toBe(true);
    expect(sent[1]! >= "2028-01-06" && sent[1]! <= "2028-01-10").toBe(true);
    expect(notices(t)[0]!.text).toContain("On February 10, 2027 you'll have had Profile Pilot for 2 years. Your plan (Pilot) keeps renewing at $39 every month until you cancel.");
  });

  it("finds what is due among 2,000 accounts with one quick query, and queues each once", async () => {
    const t = await createTestEnv();
    await t.ctx.db.query(
      `INSERT INTO accounts (owner_name, mobile, email, timezone, texting_line, created_at, status, stripe_subscription_id, billing_status, billing_interval, trial_ends_at, subscription_started_at, current_period_ends_at)
       SELECT 'Owner ' || n, '+1303' || lpad(n::text, 7, '0'), 'o' || n || '@example.com', 'America/New_York', '+15555550100', $1, 'active', 'sub_' || n, 'active', CASE WHEN n % 100 = 0 THEN 'year' ELSE 'month' END, NULL,
              $1::timestamptz - interval '200 days', $1::timestamptz + interval '34 days' FROM generate_series(1, 2000) n`,
      [t.clock.now()],
    );
    const query = vi.spyOn(t.ctx.db, "query");
    const from = performance.now();
    const due = await dueNotices(t.ctx);
    expect(performance.now() - from).toBeLessThan(1000);
    expect(query).toHaveBeenCalledTimes(1);
    expect(due).toHaveLength(20);
    await tick(t);
    await tick(t);
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'billing.notice'`)).rowCount).toBe(20);
  });
});

describe("the cancel link in those emails", () => {
  it("works signed out: sign-in comes back to the cancel page, and only there", async () => {
    const { buildServer } = await import("../src/web/server.js");
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const app = await buildServer(t.ctx);
    expect((await app.inject({ method: "GET", url: "/account/cancel" })).headers.location).toBe("/login?next=cancel");
    const login = await app.inject({ method: "GET", url: "/login?next=cancel" });
    expect(login.body).toContain("Sign in to cancel your account.");
    expect((await app.inject({ method: "GET", url: "/login?next=https://evil.example" })).body).not.toContain("evil");
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    const headers = { cookie, "content-type": "application/x-www-form-urlencoded" };
    const token = /name="form_token" value="([^"]+)"/.exec(login.body)![1]!;
    await app.inject({ method: "POST", url: "/login", headers, payload: new URLSearchParams({ form_token: token, who: a.email, next: "cancel" }).toString() });
    await drain(t.ctx);
    const link = /https:\/\/pilot\.test(\/resume\?t=\S+)/.exec(t.mocks.email.sent.at(-1)!.text)![1]!;
    expect(link).toMatch(/&next=cancel$/);
    const page = await app.inject({ method: "GET", url: link });
    expect(page.body).toContain('name="next" value="cancel"');
    const tk = new URL(link, "https://pilot.test").searchParams.get("t")!;
    const done = await app.inject({ method: "POST", url: "/resume", headers, payload: new URLSearchParams({ t: tk, next: "cancel" }).toString() });
    expect(done.headers.location).toBe("/account/cancel");
    await app.close();
  });
});

describe("Stripe Checkout", () => {
  const base = { accountId: "a1", email: "maria@example.com", plan: "pilot" as const, interval: "month" as const, successUrl: "https://x.test/ok", cancelUrl: "https://x.test/no", trialDays: 14 };
  function live(opts?: { automaticTax?: boolean }) {
    const s = new StripeBilling("sk_test_x", "whsec_x", { pilotMonthly: "price_m" }, opts);
    const create = vi.fn(async (_input: Stripe.Checkout.SessionCreateParams) => ({ url: "https://checkout.stripe.test/x" }));
    (s as unknown as { stripe: unknown }).stripe = { checkout: { sessions: { create } }, webhooks: { constructEvent: (raw: string) => JSON.parse(raw) } };
    return { s, create };
  }

  it("asks for a billing address and says the Google profile is free", async () => {
    const { s, create } = live();
    await s.createCheckout(base);
    expect(create.mock.calls[0]![0]).toMatchObject({ billing_address_collection: "required", custom_text: { submit: { message: "Google Business Profile is free from Google. This charge is for Profile Pilot's own service." } } });
    expect(create.mock.calls[0]![0].automatic_tax).toBeUndefined();
  });

  it("turns on Stripe Tax when told to, letting a known customer's address be updated", async () => {
    const { s, create } = live({ automaticTax: true });
    await s.createCheckout(base);
    expect(create.mock.calls[0]![0]).toMatchObject({ automatic_tax: { enabled: true } });
    expect(create.mock.calls[0]![0].customer_update).toBeUndefined();
    await s.createCheckout({ ...base, customerId: "cus_1" });
    expect(create.mock.calls[1]![0]).toMatchObject({ customer: "cus_1", customer_update: { address: "auto", name: "auto" } });
  });

  it("reads the subscription's start date", () => {
    const { s } = live();
    const ev = s.parseWebhook(JSON.stringify({ id: "evt_1", type: "customer.subscription.updated", created: 1_780_000_000, data: { object: { id: "sub_1", customer: "cus_1", status: "active", start_date: 1_779_000_000, items: { data: [] } } } }), "x");
    expect(ev).toMatchObject({ startedAt: new Date(1_779_000_000_000) });
  });
});

describe("the unfinished checkout reminder", () => {
  it("is the only one, and carries the company's name and address when they're set", async () => {
    const t = await createTestEnv({ COMPANY_NAME: "Example Co LLC", COMPANY_POSTAL_ADDRESS: "1 Main St, Austin, TX 78701" });
    const a = await payer(t);
    await sendCheckoutReminder(t.ctx, a.id);
    const m = t.mocks.email.sent.at(-1)!;
    expect(m.text).toContain("this is the only reminder we'll send");
    expect(m.text.endsWith("Profile Pilot\nExample Co LLC\n1 Main St, Austin, TX 78701")).toBe(true);
    const t2 = await createTestEnv();
    await sendCheckoutReminder(t2.ctx, (await payer(t2)).id);
    expect(t2.mocks.email.sent.at(-1)!.text.endsWith("Profile Pilot")).toBe(true);
  });
});

it("STOP ends the notices with everything else", async () => {
  const t = await createTestEnv();
  const a = await createActiveAccount(t);
  await subscription(t, a.id, { subscriptionId: (await requireAccount(t.ctx, a.id)).stripe_subscription_id!, status: "active", trialEnd: null, interval: "year", periodEnd: at(t, 9), startedAt: at(t, -356) });
  expect((await dueNotices(t.ctx)).map((n) => n.kind)).toEqual(["renew10"]);
  await ownerTexts(t, "STOP");
  expect(await dueNotices(t.ctx)).toEqual([]);
});
