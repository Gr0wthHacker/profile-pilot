import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { StripeBilling } from "../src/adapters/stripe.js";
import type { BillingEvent } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent, trialDaysFor } from "../src/services/billing.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { blockers, needsYou, overview, runAction } from "../src/services/operator.js";
import { cancelUnfinished, finishBy } from "../src/services/unfinished.js";
import { createActiveAccount, createTestEnv, drain, OWNER_MOBILE, ownerTexts, peer, realPg, type TestEnv, textsTo } from "./helpers.js";

const MIN = 60_000;
type Sub = Extract<BillingEvent, { type: "subscription_updated" }>;

/** A card on file and nothing else done, as Stripe's webhooks leave it. */
async function trialist(t: TestEnv, o: { days?: number; mobile?: string; email?: string; over?: Partial<Sub>; id?: string } = {}) {
  const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: o.mobile ?? OWNER_MOBILE, email: o.email ?? "maria@example.com" });
  const id = o.id ?? "sub_9";
  const trialEnd = new Date(t.clock.now().getTime() + (o.days ?? 14) * DAY);
  await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: `cus_${id}`, subscriptionId: id, plan: "pilot" });
  await event(t, a.id, { subscriptionId: id, trialEnd, periodEnd: trialEnd, startedAt: t.clock.now(), ...o.over });
  return { a, trialEnd, id };
}
const event = (t: TestEnv, accountId: string, over: Partial<Sub> = {}) =>
  handleBillingEvent(t.ctx, { type: "subscription_updated", accountId, customerId: "cus_sub_9", subscriptionId: "sub_9", status: "trialing", trialEnd: null, interval: "month", plan: "pilot", ...over });
/** Consent given and the YES text out: one answer away from finished. */
async function oneYesAway(t: TestEnv, id: string) {
  const loc = t.mocks.google.locations[0]!;
  await t.ctx.db.query(
    `UPDATE accounts SET consent_at = $2, opt_in_prompted_at = $2, google_sub = 'g1', google_account_name = $3, google_location_id = $4, google_location_title = $5, google_refresh_token_enc = $6 WHERE id = $1`,
    [id, t.clock.now(), loc.accountName, loc.locationId, loc.title, t.ctx.cipher.encrypt("refresh-1", `${id}:refresh`)],
  );
}
async function tick(t: TestEnv) {
  await schedulerTick(t.ctx);
  t.clock.advance(1000);
  await drain(t.ctx);
}
/** Lets the scheduler run every `step` until `to`. */
async function until(t: TestEnv, to: Date, step = 5 * MIN) {
  while (t.clock.now() < to) {
    await tick(t);
    t.clock.advance(Math.min(step, Math.max(1, to.getTime() - t.clock.now().getTime())));
  }
}
const mails = (t: TestEnv) => t.mocks.email.sent.map((m) => m.subject);
const before = (d: Date, ms: number) => new Date(d.getTime() - ms);
const titles = (t: TestEnv) => t.mocks.alerts.sent.map((a) => a.title);
const LATE = "a setup that was never finished isn't cancelled yet: the card may be charged";
const CHARGED = "someone who never finished setup was charged: refund them";

describe("a trial nobody finishes setting up", () => {
  it("is cancelled before the charge, with the same story in every email", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: "op@example.com" });
    const { a, trialEnd } = await trialist(t);
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_sub_9", trialEnd }); // Stripe's own reminder event changes nothing
    await until(t, trialEnd, 4 * HOUR);
    const mine = t.mocks.email.sent.filter((m) => m.to === "maria@example.com");
    expect(mine.map((m) => m.subject)).toEqual([
      "Profile Pilot: your free trial has started",
      "Profile Pilot: finish setting up by December 15, 2026, or we'll cancel your trial",
      "Profile Pilot: finish setting up by December 15, 2026, or we'll cancel your trial",
      "Profile Pilot: your free trial is cancelled",
    ]);
    for (const m of mine.slice(0, 3)) {
      expect(m.text).toContain("Finish by December 15, 2026. If you don't, we'll cancel your trial and you won't be charged.");
      expect(m.text).not.toMatch(/either way|even though|nothing to do\. To cancel and pay/);
    }
    // Whoever does finish has been told the day and the amount.
    expect(mine[1]!.text).toContain("your free trial ends on December 16, 2026. That day your card is charged $24 for Pilot");
    expect(mine[3]!.text).toContain("You haven't been charged.");
    expect(mine[3]!.text).toContain("Sign up at https://pilot.test/start any time with the same mobile number. You still get your 14 free days.");
    expect(mine[3]!.text).not.toMatch(/invite|undefined|null/);
    expect(t.mocks.billing.cancelled).toEqual(["sub_9"]);
    expect(t.clock.now() <= trialEnd).toBe(true);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "deleted", billing_status: "canceled", setup_charged_cents: null });
    expect(titles(t)).toEqual([]);
    expect(textsTo(t)).toEqual([]);
    // Stripe's events about it arrive afterwards, in any order, and start nothing.
    await event(t, a.id, { status: "active", trialEnd, periodEnd: new Date(trialEnd.getTime() + 30 * DAY), created: trialEnd });
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_sub_9", subscriptionId: "sub_9", reason: "cancellation_requested", created: trialEnd });
    await until(t, new Date(trialEnd.getTime() + DAY), 6 * HOUR);
    expect(t.mocks.email.sent.filter((m) => m.to === "maria@example.com")).toHaveLength(4);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "deleted", billing_status: "canceled" });
  });

  it("removes what they had connected, and gives the trial back when they return", async () => {
    const t = await createTestEnv({ SIGNUP_INVITE_CODE: "TRADE7" });
    const { a, trialEnd } = await trialist(t);
    await oneYesAway(t, a.id);
    expect((await t.ctx.db.query(`SELECT 1 FROM trials_used`)).rowCount).toBeGreaterThan(0);
    t.clock.set(before(trialEnd, 5 * HOUR));
    await tick(t);
    expect(t.mocks.google.revoked).toHaveLength(1);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "deleted", google_refresh_token_enc: null, google_sub: null, google_location_id: null });
    expect((await t.ctx.db.query(`SELECT 1 FROM trials_used`)).rowCount).toBe(0);
    expect(t.mocks.email.sent.at(-1)!.text).toContain("You'll need your invite code.");
    const again = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    expect(await trialDaysFor(t.ctx, again)).toBe(14);
    // Served this time, then gone: no third one.
    await t.ctx.db.query(`UPDATE accounts SET status = 'active', sms_opt_in_at = $2, stripe_subscription_id = 'sub_10', billing_status = 'trialing' WHERE id = $1`, [again.id, t.clock.now()]);
    await runAction(t.ctx, again.id, "close", { operator: "op", reason: "asked" });
    await drain(t.ctx);
    const third = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    expect(await trialDaysFor(t.ctx, third)).toBe(0);
    // Everything about the closed accounts goes in the end, like any other.
    t.clock.advance(6 * 365 * DAY);
    await purgeExpired(t.ctx);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ email: "", mobile: "" });
  });

  it("doesn't hand a second trial to someone who had one before, or to two sign-ups side by side", async () => {
    const t = await createTestEnv();
    const served = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: served.id, customerId: "cus_1", subscriptionId: "sub_1", plan: "pilot" });
    // Same email, other phone. While the first is open, and after this one is closed unfinished, the trial stays used.
    const { a } = await trialist(t, { mobile: "+15125550177" });
    expect(await trialDaysFor(t.ctx, await requireAccount(t.ctx, a.id))).toBe(0);
    await runAction(t.ctx, a.id, "close", { operator: "op", reason: "asked" });
    await drain(t.ctx);
    const next = await createAccount(t.ctx, { ownerName: "Maria", mobile: "+15125550177", email: "new@example.com" });
    expect(await trialDaysFor(t.ctx, next)).toBe(0);
  });

  it("follows the setting: with charge nothing is cancelled and the emails say so", async () => {
    const t = await createTestEnv({ UNFINISHED_SETUP: "charge" });
    const { a, trialEnd } = await trialist(t);
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_sub_9", trialEnd });
    await until(t, new Date(trialEnd.getTime() + DAY), 6 * HOUR);
    expect(mails(t)).toEqual(["Profile Pilot: your free trial has started", "Profile Pilot: your free trial ends on December 16, 2026", "Profile Pilot: your trial ends on Dec 16, and setup isn't finished"]);
    expect(t.mocks.email.sent.map((m) => m.text).join()).not.toContain("we'll cancel your");
    expect(t.mocks.billing.cancelled).toEqual([]);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("pending");
  });
});

describe("the last hours", () => {
  it("names a day they can use to the end, whatever the hour of the charge", () => {
    const now = new Date("2026-12-02T15:00:00Z");
    const by = (charge: string, from = now) => finishBy(new Date(charge), "America/New_York", from);
    expect(by("2026-12-16T15:00:00Z")).toBe("December 15, 2026"); // 10 AM: we cancel at 4 AM on the 16th
    expect(by("2026-12-16T07:00:00Z")).toBe("December 14, 2026"); // 2 AM: we cancel at 8 PM on the 15th
    expect(by("2026-12-17T04:00:00Z")).toBe("December 15, 2026"); // 11 PM on the 16th: 5 PM that day
    expect(by("2026-12-16T15:00:00Z", new Date("2026-12-16T06:00:00Z"))).toBe("4:00 AM on December 16, 2026");
    expect(by("2026-12-16T15:00:00Z", new Date("2026-12-16T09:00:00Z"))).toBe(null);
  });

  it("a YES before we cancel keeps the account and the charge", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    await oneYesAway(t, a.id);
    t.clock.set(before(trialEnd, 6 * HOUR + 10 * MIN));
    await tick(t);
    expect(await ownerTexts(t, "Yes")).toBe("opt_in");
    await until(t, trialEnd, 30 * MIN);
    expect(t.mocks.billing.cancelled).toEqual([]);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
  });

  it("they can still finish while Stripe is down, and the job then leaves them alone", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    await oneYesAway(t, a.id);
    const real = t.mocks.billing.subscriptionNow;
    t.mocks.billing.subscriptionNow = async () => {
      throw new Error("Stripe is down");
    };
    await until(t, before(trialEnd, 4 * HOUR), 5 * MIN * 12);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("pending");
    await ownerTexts(t, "YES");
    t.mocks.billing.subscriptionNow = real;
    await until(t, trialEnd, 5 * MIN);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
    expect(t.mocks.billing.cancelled).toEqual([]);
  });

  it("a YES that lands while it is closing doesn't bring it back, and says so", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    await oneYesAway(t, a.id);
    t.clock.set(before(trialEnd, 5 * HOUR));
    await cancelUnfinished(t.ctx, a.id); // claimed; the closing job hasn't run
    const real = t.mocks.billing.cancelSubscription.bind(t.mocks.billing);
    t.mocks.billing.cancelSubscription = async () => {
      throw new Error("Stripe is down");
    };
    await ownerTexts(t, "YES");
    expect(textsTo(t)).toEqual(["Profile Pilot: this account is being closed, so there's nothing left to set up. You can sign up again in a few minutes at https://pilot.test"]);
    t.mocks.billing.cancelSubscription = real;
    t.clock.advance(HOUR);
    await drain(t.ctx);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "deleted", sms_opt_in_at: null });
    expect(t.mocks.billing.cancelled).toEqual(["sub_9"]);
  });

  it.skipIf(!realPg)("a YES and the cancellation at the same instant: one of them happens, never both", async () => {
    for (let i = 0; i < 8; i++) {
      const t = await createTestEnv();
      const { a, trialEnd } = await trialist(t);
      await oneYesAway(t, a.id);
      t.clock.set(before(trialEnd, 5 * HOUR));
      const other = peer(t);
      await Promise.all([cancelUnfinished(other, a.id), ownerTexts(t, "YES")]);
      await drain(t.ctx);
      const after = await requireAccount(t.ctx, a.id);
      if (after.status === "active") expect([after.setup_cancelled_at, t.mocks.billing.cancelled]).toEqual([null, []]);
      else expect([after.status, after.sms_opt_in_at, t.mocks.billing.cancelled]).toEqual(["deleted", null, ["sub_9"]]);
    }
  });

  it("an extended trial gets its own dates, even when Stripe's word is late", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    t.clock.set(before(trialEnd, 1.5 * DAY));
    await tick(t);
    const now = await requireAccount(t.ctx, a.id);
    expect((await runAction(t.ctx, a.id, "extend-trial", { operator: "op", reason: "needs time", days: 7, from: now.trial_ends_at!.toISOString() })).ok).toBe(true);
    await until(t, new Date(trialEnd.getTime() + 6 * DAY), 6 * HOUR);
    expect(t.mocks.billing.cancelled).toEqual([]);
    expect(mails(t).filter((s) => s.includes("December 22, 2026"))).toHaveLength(2);
    // Extended by hand in Stripe, and its event hasn't come.
    t.mocks.billing.live.set("sub_9", { status: "trialing", trialEnd: new Date(trialEnd.getTime() + 10 * DAY), lastPayment: null });
    t.clock.set(new Date(trialEnd.getTime() + 7 * DAY - 5 * HOUR));
    await tick(t);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "pending", trial_ends_at: new Date(trialEnd.getTime() + 10 * DAY) });
    t.clock.set(new Date(trialEnd.getTime() + 10 * DAY - 5 * HOUR));
    await tick(t);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
  });

  it("leaves alone whoever is leaving, paused, or set to end by themselves", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    t.clock.set(before(trialEnd, 5 * HOUR));
    for (const [set, undo] of [["offboard_at = now()", "offboard_at = NULL"], ["billing_paused_at = now()", "billing_paused_at = NULL"], ["subscription_ends_at = trial_ends_at", "subscription_ends_at = NULL"], ["status = 'active'", "status = 'pending'"]]) {
      await t.ctx.db.query(`UPDATE accounts SET ${set} WHERE id = $1`, [a.id]);
      await cancelUnfinished(t.ctx, a.id);
      expect((await requireAccount(t.ctx, a.id)).setup_cancelled_at, set).toBe(null);
      await t.ctx.db.query(`UPDATE accounts SET ${undo} WHERE id = $1`, [a.id]);
    }
    await cancelUnfinished(t.ctx, a.id);
    expect((await requireAccount(t.ctx, a.id)).setup_cancelled_at).not.toBe(null);
  });
});

describe("when something is down near the charge", () => {
  it("keeps trying, alerts with time to spare, and still cancels", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    let tries = 0;
    const real = t.mocks.billing.subscriptionNow.bind(t.mocks.billing);
    t.mocks.billing.subscriptionNow = async () => {
      tries++;
      throw new Error("Stripe is down");
    };
    t.clock.set(before(trialEnd, 6 * HOUR));
    await until(t, before(trialEnd, 3 * HOUR + 10 * MIN));
    expect(tries).toBeGreaterThan(8);
    expect(titles(t)).toEqual([]); // not yet worth waking anyone
    await until(t, before(trialEnd, 2 * HOUR));
    expect(titles(t)).toEqual([LATE]);
    expect(t.mocks.alerts.sent[0]!.detail).toMatchObject({ accountId: a.id, subscriptionId: "sub_9", chargeAt: trialEnd.toISOString() });
    t.mocks.billing.subscriptionNow = real;
    await until(t, before(trialEnd, HOUR));
    expect(t.mocks.billing.cancelled).toEqual(["sub_9"]);
    expect(t.mocks.email.sent.at(-1)!.text).toContain("You haven't been charged.");
  });

  it("alerts too when the closing itself is stuck at Stripe", async () => {
    const t = await createTestEnv();
    const { trialEnd } = await trialist(t);
    t.mocks.billing.cancelSubscription = async () => {
      throw new Error("Stripe refuses");
    };
    t.clock.set(before(trialEnd, 5 * HOUR));
    await until(t, before(trialEnd, 2.5 * HOUR));
    expect(titles(t)).toContain(LATE);
  });

  it("the trial ended while our worker was down: cancelled within Stripe's hour, nothing was taken", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    t.clock.set(new Date(trialEnd.getTime() + 10 * MIN));
    await event(t, a.id, { status: "active", trialEnd, periodEnd: new Date(trialEnd.getTime() + 30 * DAY), created: trialEnd }); // the web side took the event
    t.mocks.billing.live.set("sub_9", { status: "active", trialEnd, lastPayment: null });
    await tick(t);
    expect(t.mocks.billing.cancelled).toEqual(["sub_9"]);
    expect(titles(t)).toEqual([]);
    expect(t.mocks.email.sent.at(-1)!.text).toContain("You haven't been charged.");
  });

  for (const heard of [true, false]) {
    it(`a charge slipped through${heard ? "" : ", and we never got Stripe's event"}: cancelled, the owner told the truth, a person told to refund`, async () => {
      const t = await createTestEnv();
      const { a, trialEnd } = await trialist(t);
      const paidAt = new Date(trialEnd.getTime() + HOUR);
      t.clock.set(new Date(trialEnd.getTime() + 5 * HOUR));
      if (heard) await event(t, a.id, { status: "active", trialEnd, periodEnd: new Date(trialEnd.getTime() + 30 * DAY) });
      t.mocks.billing.live.set("sub_9", { status: "active", trialEnd, lastPayment: { cents: 2400, at: paidAt } });
      await tick(t);
      expect(t.mocks.billing.cancelled).toEqual(["sub_9"]);
      expect(titles(t)).toEqual([CHARGED]);
      expect(t.mocks.alerts.sent[0]!.detail).toMatchObject({ accountId: a.id, amount: "$24.00" });
      const mail = t.mocks.email.sent.at(-1)!;
      expect(mail.text).toContain("Your card was charged $24.00 before we got to it.");
      expect(mail.text).toContain("We're refunding all of it");
      expect(mail.text).not.toContain("haven't been charged");
      expect((await needsYou(t.ctx)).find((n) => n.kind === "refund")).toMatchObject({ accountId: a.id, daily: true, text: expect.stringContaining("charged $24.00") });
      expect(blockers(await requireAccount(t.ctx, a.id), t.clock.now()).join(" ")).toContain("before we cancelled");
    });
  }
});

describe("a plan started without a trial, never set up", () => {
  for (const interval of ["month", "year"] as const) {
    it(`by the ${interval}: cancelled before the next payment, with no renewal announced`, async () => {
      const t = await createTestEnv();
      const days = interval === "year" ? 60 : 30; // a year in, for the yearly one
      const start = new Date(t.clock.now().getTime() - (interval === "year" ? 305 * DAY : 0));
      const renews = new Date(t.clock.now().getTime() + days * DAY);
      const { a } = await trialist(t, { over: { status: "active", trialEnd: null, periodEnd: renews, interval, startedAt: start } });
      t.mocks.billing.live.set("sub_9", { status: "active", trialEnd: null, lastPayment: { cents: interval === "year" ? 24000 : 2400, at: start } });
      await until(t, renews, 6 * HOUR);
      expect(mails(t).filter((s) => /renews|yearly reminder|trial/.test(s))).toEqual([]);
      expect(mails(t).filter((s) => s.includes("or we'll cancel your subscription"))).toHaveLength(2);
      expect(mails(t).at(-1)).toBe("Profile Pilot: your subscription is cancelled");
      expect(t.mocks.email.sent.at(-1)!.text).toContain("You won't be charged again.");
      expect(t.mocks.email.sent.at(-1)!.text).not.toMatch(/free days|refund/);
      expect(t.mocks.billing.cancelled).toEqual(["sub_9"]);
      expect(titles(t)).toEqual([]); // the first payment was one they agreed to
      expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
    });
  }
});

describe("the console", () => {
  it("says what will happen, and counts these trials apart", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    t.clock.set(before(trialEnd, 2 * DAY));
    const cancel = { cancelsUnfinished: true };
    expect(blockers(await requireAccount(t.ctx, a.id), t.clock.now(), cancel).join(" ")).toContain("If they haven't finished by Dec 16, 4:00 AM, it is cancelled and they aren't charged.");
    expect((await needsYou(t.ctx)).find((n) => n.kind === "setup")!.text).toContain("The trial is cancelled Dec 16, 4:00 AM unless they finish");
    t.clock.set(before(trialEnd, 5 * HOUR));
    await tick(t);
    t.clock.advance(3 * DAY);
    expect((await overview(t.ctx)).trials90d).toEqual({ ended: 1, paid: 0, unfinished: 1 });
    expect(blockers(await requireAccount(t.ctx, a.id), t.clock.now(), cancel)[0]).toContain("because they never finished setup");
  });
});

describe("Stripe", () => {
  it("reads the subscription and the last money it took", async () => {
    const s = new StripeBilling("sk_test_x", "whsec_x", { pilotMonthly: "price_m" });
    let sub: unknown;
    (s as unknown as { stripe: unknown }).stripe = {
      subscriptions: {
        retrieve: async () => {
          if (!sub) throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
          return sub as Stripe.Subscription;
        },
      },
    };
    expect(await s.subscriptionNow("sub_1")).toBe(null);
    sub = { status: "trialing", trial_end: 1_800_000_000, latest_invoice: { amount_paid: 0, created: 1, status_transitions: { paid_at: 1 } } };
    expect(await s.subscriptionNow("sub_1")).toEqual({ status: "trialing", trialEnd: new Date(1_800_000_000_000), lastPayment: null });
    sub = { status: "active", trial_end: null, latest_invoice: { amount_paid: 2400, created: 1, status_transitions: { paid_at: 1_800_003_600 } } };
    expect(await s.subscriptionNow("sub_1")).toEqual({ status: "active", trialEnd: null, lastPayment: { cents: 2400, at: new Date(1_800_003_600_000) } });
  });
});
