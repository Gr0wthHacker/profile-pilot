import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { type Account, createAccount, isServiceable, requireAccount } from "../src/services/accounts.js";
import { catchUpWithStripe } from "../src/services/backup.js";
import { dueNotices, noticeEmail } from "../src/services/billing-notices.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { handleInboundSms } from "../src/services/inbound.js";
import { blockers, needsYou, sendNotice, testNotice, writeNotice } from "../src/services/operator.js";
import { createActiveAccount, createTestEnv, drain, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const MIN = 60_000;
type Over = Partial<{ status: string; trialEnd: Date | null; periodEnd: Date; subscriptionId: string; created: Date; interval: "month" | "year"; startedAt: Date }>;
const sub = (t: TestEnv, accountId: string, over: Over = {}) =>
  handleBillingEvent(t.ctx, { type: "subscription_updated", accountId, customerId: "cus_9", subscriptionId: "sub_9", status: "trialing", trialEnd: null, interval: "month", plan: "pilot", ...over });
async function trialist(t: TestEnv, days = 14) {
  const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
  const trialEnd = new Date(t.clock.now().getTime() + days * DAY);
  await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_9", subscriptionId: "sub_9", plan: "pilot" });
  await sub(t, a.id, { trialEnd, periodEnd: trialEnd, startedAt: t.clock.now() });
  return { a, trialEnd };
}
async function tick(t: TestEnv) {
  await schedulerTick(t.ctx);
  t.clock.advance(1000);
  await drain(t.ctx);
}
async function until(t: TestEnv, to: Date, step = 5 * MIN) {
  while (t.clock.now() < to) {
    await tick(t);
    t.clock.advance(Math.min(step, Math.max(1, to.getTime() - t.clock.now().getTime())));
  }
}
const mails = (t: TestEnv) => t.mocks.email.sent.filter((m) => m.to === "maria@example.com");
const subjects = (t: TestEnv) => mails(t).map((m) => m.subject);

describe("changing your mind while the account is closing", () => {
  it("START after the subscription was already cancelled doesn't promise that the account stays open", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "STOP");
    const revoke = t.mocks.google.revoke.bind(t.mocks.google);
    t.mocks.google.revoke = async () => {
      throw new Error("Google is down");
    };
    t.clock.advance(3 * DAY + MIN);
    await drain(t.ctx);
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]); // the money first, then Google fails
    await ownerTexts(t, "START");
    expect(textsTo(t).some((x) => x.includes("Your account stays open"))).toBe(false);
    t.mocks.google.revoke = revoke;
    t.clock.advance(DAY);
    await tick(t);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
    expect(subjects(t)).toContain("Profile Pilot: your account is closed");
  });

  it("paying again while a lapsed account's closing is stuck at Google keeps it open", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" });
    t.mocks.google.revoke = async () => {
      throw new Error("Google is down");
    };
    t.clock.advance(14 * DAY + MIN);
    await drain(t.ctx);
    const job = await t.ctx.db.query<{ attempts: number }>(`UPDATE jobs SET status = 'failed' WHERE type = 'account.offboard' RETURNING attempts`); // as after its tenth try
    expect(job.rows[0]!.attempts).toBeGreaterThan(0);
    await sub(t, a.id, { subscriptionId: "sub_new", status: "active", periodEnd: new Date(t.clock.now().getTime() + 30 * DAY), startedAt: t.clock.now() });
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "active", billing_status: "active", offboard_at: null });
    await until(t, new Date(t.clock.now().getTime() + 2 * DAY), 6 * HOUR);
    expect(t.mocks.billing.cancelled).toEqual([]);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
  });
});

describe("STOP in the hour between a period's start and its payment", () => {
  // Stripe turns the trial into a plan at once and takes the money about an hour later. Cancelling before that stops it.
  it.each([
    ["the trial just ended", (now: Date) => ({ trialEnd: new Date(now.getTime() - 25 * MIN), periodEnd: new Date("2027-01-02T14:35:00Z") })],
    ["a paid month just began", (now: Date) => ({ trialEnd: new Date(now.getTime() - 60 * DAY), periodEnd: new Date("2027-01-02T14:35:00Z") })],
  ])("closes at once when %s", async (_, dates) => {
    const t = await createTestEnv(); // Dec 2, 15:00 UTC
    const a = await createActiveAccount(t);
    await sub(t, a.id, { subscriptionId: "sub_1", status: "active", startedAt: new Date(t.clock.now().getTime() - 74 * DAY), ...dates(t.clock.now()) });
    await ownerTexts(t, "STOP");
    expect(textsTo(t).at(-1)).toContain("our access to your Google profile removed now.");
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);
  });
  it("still leaves three days once the payment is through", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await sub(t, a.id, { subscriptionId: "sub_1", status: "active", trialEnd: new Date(t.clock.now().getTime() - 3 * HOUR), periodEnd: new Date("2027-01-02T12:00:00Z") });
    await ownerTexts(t, "STOP");
    expect(textsTo(t).at(-1)).toContain("removed on Dec 5. Changed your mind? Reply START before then.");
    expect(t.mocks.billing.cancelled).toEqual([]);
  });
});

describe("a payment that lands while the closing runs", () => {
  it("never leaves a closed account with a running subscription", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" });
    const revoke = t.mocks.google.revoke.bind(t.mocks.google);
    let refusals = 0;
    t.mocks.google.revoke = async (token) => {
      // An old Checkout tab is paid at this very moment.
      await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_new", plan: "pilot" });
      await sub(t, a.id, { subscriptionId: "sub_new", status: "active", periodEnd: new Date(t.clock.now().getTime() + 30 * DAY), startedAt: t.clock.now() }).catch(() => refusals++);
      return revoke(token);
    };
    t.clock.advance(14 * DAY + MIN);
    await drain(t.ctx);
    expect(refusals).toBe(1); // Stripe will send it again
    t.clock.advance(HOUR);
    await tick(t);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
    expect(t.mocks.billing.cancelled).toEqual(["sub_new"]);
    expect(t.mocks.alerts.sent.map((x) => x.title)).toContain("someone paid again while their account was closing: refund them");
  });
});

describe("a setup nobody finished", () => {
  it("is still cancelled when a STOP and a START came between the decision and the job", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    t.clock.set(new Date(trialEnd.getTime() - 6 * HOUR + MIN));
    await schedulerTick(t.ctx); // queued, not yet run
    await t.ctx.db.query(`UPDATE jobs SET run_at = $1 WHERE type <> 'billing.cancel_unfinished'`, [new Date(trialEnd.getTime() + DAY)]);
    await ownerTexts(t, "STOP"); // the job runs now and finds a STOP that already closes the account
    await ownerTexts(t, "START");
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "pending", offboard_at: null });
    await until(t, trialEnd);
    expect(t.mocks.billing.cancelled).toEqual(["sub_9"]);
  });

  it("keeps trying to cancel however long Stripe is away, and does it the moment Stripe is back", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    const cancel = t.mocks.billing.cancelSubscription.bind(t.mocks.billing);
    // Reading works and cancelling doesn't, until 20 minutes after the trial's end: the charge is 40 minutes away.
    t.mocks.billing.cancelSubscription = async (id) => {
      if (t.clock.now().getTime() < trialEnd.getTime() + 20 * MIN) throw new Error("Stripe is down");
      return cancel(id);
    };
    await until(t, new Date(trialEnd.getTime() - 7 * HOUR), 6 * HOUR);
    await until(t, new Date(trialEnd.getTime() + 25 * MIN));
    expect(t.mocks.billing.cancelled).toEqual(["sub_9"]);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
  });

  it("hears of a late charge even when Stripe's own event marks the account cancelled between two tries", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    t.clock.set(new Date(trialEnd.getTime() + 2 * HOUR)); // our worker was away
    t.mocks.billing.live.set("sub_9", { status: "active", trialEnd, lastPayment: { cents: 3900, at: new Date(trialEnd.getTime() + HOUR) } });
    const read = t.mocks.billing.subscriptionNow.bind(t.mocks.billing);
    let n = 0;
    t.mocks.billing.subscriptionNow = async (id) => {
      if (++n === 2) throw new Error("socket hang up"); // the read after the cancel
      return read(id);
    };
    await tick(t);
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", accountId: a.id, customerId: "cus_9", subscriptionId: "sub_9", reason: "cancellation_requested" });
    t.clock.advance(5 * MIN);
    await tick(t);
    const last = mails(t).at(-1)!;
    expect(last.subject).toBe("Profile Pilot: your free trial is cancelled");
    expect(last.text).toContain("Your card was charged $39.00 before we got to it.");
  });

  it("doesn't tell someone who has paid for months that they were never charged", async () => {
    // Sign-ups from before the rule: charged at the end of the trial and every month since, setup never finished.
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    const paidUntil = new Date(trialEnd.getTime() + 61 * DAY);
    t.clock.set(new Date(paidUntil.getTime() - 5 * HOUR));
    await sub(t, a.id, { status: "active", trialEnd, periodEnd: paidUntil, startedAt: new Date(trialEnd.getTime() - 14 * DAY) });
    await t.ctx.db.query(`UPDATE accounts SET setup_charge_at = NULL WHERE id = $1`, [a.id]);
    t.mocks.billing.live.set("sub_9", { status: "active", trialEnd, lastPayment: { cents: 3900, at: new Date(trialEnd.getTime() + 30 * DAY) } });
    await tick(t);
    const last = mails(t).at(-1)!;
    expect(last.subject).toBe("Profile Pilot: your subscription is cancelled");
    expect(last.text).toContain("You won't be charged again.");
    expect(last.text).not.toContain("You haven't been charged");
    expect(last.text).not.toContain("free days");
  });

  it("a new subscription after the old one lapsed gets its own time to finish", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t);
    t.clock.set(new Date(trialEnd.getTime() + MIN));
    await sub(t, a.id, { status: "active", trialEnd, periodEnd: new Date(trialEnd.getTime() + 30 * DAY) }); // seen before the scheduler runs
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", accountId: a.id, customerId: "cus_9", subscriptionId: "sub_9", reason: "payment_failed" });
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_9", subscriptionId: "sub_10", plan: "pilot" });
    await sub(t, a.id, { subscriptionId: "sub_10", status: "active", periodEnd: new Date(t.clock.now().getTime() + 30 * DAY), startedAt: t.clock.now() });
    await tick(t);
    expect(t.mocks.billing.cancelled).toEqual([]);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("pending");
  });
});

describe("a yearly renewal while a payment is disputed", () => {
  it("is announced all the same: Stripe charges for it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const renews = new Date(t.clock.now().getTime() + 40 * DAY);
    await sub(t, a.id, { subscriptionId: "sub_1", status: "active", interval: "year", periodEnd: renews, startedAt: new Date(renews.getTime() - 365 * DAY) });
    await handleBillingEvent(t.ctx, { type: "dispute_opened", disputeId: "dp_1", customerId: "cus_9", status: "needs_response" });
    expect((await requireAccount(t.ctx, a.id)).disputed_at).not.toBeNull();
    await until(t, renews, 6 * HOUR);
    expect(subjects(t).filter((s) => s.includes("yearly plan renews"))).toHaveLength(2);
  });
});

describe("a price notice and people who come and go", () => {
  it("reaches someone who was leaving when it went out and stayed, and says who still has to get it", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: "op@example.com" });
    const a = await createActiveAccount(t);
    await sub(t, a.id, { subscriptionId: "sub_1", status: "active", periodEnd: new Date(t.clock.now().getTime() + 25 * DAY) });
    const saved = await writeNotice(t.ctx, "op@example.com", { subject: "New price", body: "Pilot goes from $39 to $45 a month.", audience: "all", effectiveOn: "2027-02-15" });
    await testNotice(t.ctx, saved.id!, "op@example.com", "op@example.com");
    await drain(t.ctx);
    expect(await sendNotice(t.ctx, saved.id!, "op@example.com", "SEND 1")).toMatchObject({ ok: true });
    await handleInboundSms(t.ctx, { providerId: "in-stop", from: OWNER_MOBILE, to: "+15555550100", text: "STOP", media: [] }); // before its job runs
    await drain(t.ctx);
    expect(subjects(t)).not.toContain("New price");
    await ownerTexts(t, "START");
    // Someone else signs up at the old price.
    const b = await createActiveAccount(t, { mobile: "+15125550177", locationId: "3003" });
    await t.ctx.db.query(`UPDATE accounts SET stripe_subscription_id = 'sub_b', stripe_customer_id = 'cus_b' WHERE id = $1`, [b.id]);
    expect((await needsYou(t.ctx)).map((n) => n.text)).toContain('Your notice "New price" hasn\'t gone to 2 customers who joined or came back since you sent it. Send it to them from its page before it starts on Feb 15.');
    expect(await sendNotice(t.ctx, saved.id!, "op@example.com", "SEND 2")).toMatchObject({ ok: true });
    t.clock.advance(1000);
    await drain(t.ctx);
    expect(subjects(t).filter((s) => s === "New price")).toHaveLength(2);
    expect((await needsYou(t.ctx)).filter((n) => n.kind === "notice")).toEqual([]);
  });
});

describe("after the database came back from a copy", () => {
  it("nobody who may have finished setup since the copy is cancelled for not finishing", async () => {
    const t = await createTestEnv();
    const { a, trialEnd } = await trialist(t); // in the copy: card on file, setup not finished
    t.clock.set(new Date(trialEnd.getTime() + 3 * DAY)); // and now they have finished, and paid
    const state = { type: "subscription_updated" as const, accountId: a.id, customerId: "cus_9", subscriptionId: "sub_9", status: "active", trialEnd, periodEnd: new Date(trialEnd.getTime() + 30 * DAY), interval: "month" as const, plan: "pilot" as const };
    t.mocks.billing.subscriptions = [state];
    const r = await catchUpWithStripe(t.ctx);
    expect(r).toMatchObject({ looked: 1, left: 0, unfinished: [a.id] });
    await until(t, new Date(state.periodEnd.getTime() + HOUR), 6 * HOUR);
    expect(t.mocks.billing.cancelled).toEqual([]);
    const now = await requireAccount(t.ctx, a.id);
    expect(now.status).toBe("pending");
    expect(mails(t).filter((m) => /finish setting up|cancelled/i.test(m.subject))).toEqual([]);
    expect(blockers(now, t.clock.now(), { cancelsUnfinished: true }).join(" ")).not.toContain("it is cancelled and they aren't charged");
  });

  it("someone who lapsed and paid again since the copy keeps the subscription they pay for", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const running = { type: "subscription_updated" as const, accountId: a.id, customerId: "cus_1", subscriptionId: "sub_2", status: "active", trialEnd: null, periodEnd: new Date(t.clock.now().getTime() + 20 * DAY), interval: "month" as const, plan: "pilot" as const };
    // Stripe lists the newest first.
    t.mocks.billing.subscriptions = [running, { type: "subscription_deleted", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" }];
    await catchUpWithStripe(t.ctx);
    await drain(t.ctx);
    expect(t.mocks.billing.cancelled).toEqual([]);
    const now = await requireAccount(t.ctx, a.id);
    expect(now).toMatchObject({ status: "active", billing_status: "active", stripe_subscription_id: "sub_2", offboard_at: null });
    expect(isServiceable(now)).toBe(true);
  });

  it("a STOP from before the copy still closes in time, and START still undoes it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const trialEnd = new Date(t.clock.now().getTime() + 2 * DAY);
    await sub(t, a.id, { subscriptionId: "sub_1", trialEnd, periodEnd: trialEnd });
    await tick(t); // today's sweep has run
    await ownerTexts(t, "STOP");
    await t.ctx.db.query(`DELETE FROM jobs WHERE type = 'account.offboard'`); // closings aren't in a copy
    await ownerTexts(t, "START");
    expect(textsTo(t).filter((x) => x.includes("you're back on"))).toHaveLength(1);
    await ownerTexts(t, "STOP");
    await t.ctx.db.query(`DELETE FROM jobs WHERE type = 'account.offboard'`);
    t.clock.set(new Date(trialEnd.getTime() - 5 * HOUR));
    await tick(t);
    t.clock.set(new Date(trialEnd.getTime() - 110 * MIN));
    await tick(t);
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);
  });
});
