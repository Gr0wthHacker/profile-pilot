import { describe, expect, it } from "vitest";
import type { BillingEvent } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { requestMobileChange } from "../src/services/details.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const NEW = "+12145550177";
const at = (t: TestEnv, days: number) => new Date(t.clock.now().getTime() + days * DAY);
const subscription = (t: TestEnv, accountId: string, over: Partial<Extract<BillingEvent, { type: "subscription_updated" }>> = {}) =>
  handleBillingEvent(t.ctx, { type: "subscription_updated", accountId, customerId: "cus_1", subscriptionId: "sub_1", status: "trialing", trialEnd: at(t, 14), periodEnd: at(t, 14), startedAt: t.clock.now(), interval: "month", plan: "pilot", ...over });
/** Time goes by with the scheduler and the worker running. */
async function pass(t: TestEnv, days: number, step = 6 * HOUR) {
  const end = t.clock.now().getTime() + days * DAY;
  while (t.clock.now().getTime() < end) {
    t.clock.advance(Math.min(step, end - t.clock.now().getTime()));
    await schedulerTick(t.ctx);
    t.clock.advance(1000);
    await drain(t.ctx);
  }
}
const trialTexts = (t: TestEnv, to?: string) => textsTo(t, to).filter((x) => x.startsWith("Your Profile Pilot trial ends"));

describe("the trial reminder and a STOP that is taken back", () => {
  /** STOP on day `stop`, Stripe's one event on day 11, START (or a move to a new number) on day `back`. */
  async function stopAndBack(stop: number, back: number, how: (t: TestEnv, id: string) => Promise<unknown>) {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const trialEnd = at(t, 14);
    await subscription(t, a.id);
    for (let day = 1; day <= back; day++) {
      await pass(t, 1);
      if (day === stop) await ownerTexts(t, "STOP");
      if (day === 11) await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd });
    }
    await how(t, a.id);
    await pass(t, 14 - back - 0.1);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
    return t;
  }

  it("comes once, before the first charge, whenever the START arrives", async () => {
    for (const [stop, back] of [[10, 11], [10, 12], [11, 13], [12, 13]] as const) {
      const t = await stopAndBack(stop, back, (x) => ownerTexts(x, "START"));
      expect(trialTexts(t)).toEqual([expect.stringContaining("Your Profile Pilot trial ends on Dec 16, then it's $24 a month.")]);
    }
  });

  it("goes to the new number when that is how they came back", async () => {
    const t = await stopAndBack(10, 12, async (x, id) => {
      await requestMobileChange(x.ctx, await requireAccount(x.ctx, id), NEW);
      await drain(x.ctx);
      await ownerTexts(x, "YES", { from: NEW });
    });
    expect(trialTexts(t, NEW)).toHaveLength(1);
    expect(trialTexts(t)).toHaveLength(0);
  });

  it("isn't sent to someone who left", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const trialEnd = at(t, 14);
    await subscription(t, a.id);
    await pass(t, 10);
    await ownerTexts(t, "STOP");
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd });
    await pass(t, 3.9);
    expect(lastText(t)).toContain("you're unsubscribed");
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);
  });
});

const lapse = (t: TestEnv, subscriptionId = "sub_1") => handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId, reason: "payment_failed" });

describe("STOP from someone whose subscription lapsed", () => {
  it("names the day the account really closes, and START until then takes it back", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await lapse(t);
    await pass(t, 12, 12 * HOUR);
    expect(lastText(t)).toBe("Profile Pilot: your account closes on Dec 16 because your subscription ended. To keep it, restart at https://pilot.test/history. If you don't want it, there's nothing to do.");
    await ownerTexts(t, "STOP");
    expect(lastText(t)).toContain("removed on Dec 16. Changed your mind? Reply START before then.");
    const job = await t.ctx.db.query<{ run_at: Date }>(`SELECT run_at FROM jobs WHERE dedupe_key = $1`, [`offboard:${a.id}`]);
    expect((await requireAccount(t.ctx, a.id)).offboard_at).toEqual(job.rows[0]!.run_at);
    await pass(t, 1.5);
    expect(await ownerTexts(t, "START")).toBe("start");
    await pass(t, 0.5);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
  });
});

describe("someone who texted STOP after a lapse, then paid again on the web", () => {
  it("still hears about every charge and about the next lapse, by email, and gets no text", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await lapse(t);
    await pass(t, 1);
    await ownerTexts(t, "STOP");
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_2", plan: "pilot" });
    await subscription(t, a.id, { subscriptionId: "sub_2", status: "active", trialEnd: null, periodEnd: at(t, 365), interval: "year" });
    const texts = t.mocks.sms.sent.length;
    await pass(t, 1);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
    const about = (words: string) => t.mocks.email.sent.filter((m) => m.subject.includes(words));
    expect(about("your subscription has started")).toHaveLength(1);
    t.clock.advance(332 * DAY);
    await pass(t, 1);
    expect(about("your yearly plan renews on")).toHaveLength(1);
    expect(about("your yearly plan renews on")[0]!.text).not.toContain("text CANCEL");
    t.mocks.email.sent.length = 0;
    await lapse(t, "sub_2");
    await pass(t, 13, 12 * HOUR);
    expect(about("your subscription ended")).toHaveLength(2);
    expect(t.mocks.sms.sent.slice(texts)).toEqual([]);
  });

  it("someone leaving by STOP isn't written to about restarting", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await lapse(t);
    await ownerTexts(t, "STOP");
    await pass(t, 2.5);
    expect(t.mocks.email.sent.filter((m) => m.text.includes("Restart by") && m.subject.includes("ended"))).toEqual([]);
  });
});

describe("a billing notice and a worker that dies", () => {
  it("still goes when the worker is killed while the email is on its way out", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await subscription(t, a.id);
    await schedulerTick(t.ctx);
    t.clock.advance(1000);
    const send = t.mocks.email.send.bind(t.mocks.email);
    let killed = false;
    t.mocks.email.send = (m) => {
      if (killed || !m.subject.includes("has started")) return send(m);
      killed = true;
      return new Promise(() => undefined); // this worker never comes back
    };
    void drain(t.ctx).catch(() => undefined);
    while (!killed) await new Promise((r) => setTimeout(r, 10));
    t.clock.advance(6 * 60_000); // its lock runs out and another worker takes the job
    await drain(t.ctx);
    await pass(t, 2);
    expect(t.mocks.email.sent.filter((m) => m.subject.includes("has started"))).toHaveLength(1);
  });
});

describe("billing notices when the email address bounces", () => {
  it("announces a yearly renewal by text", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await subscription(t, a.id, { status: "active", trialEnd: null, interval: "year", periodEnd: at(t, 40), startedAt: at(t, -325) });
    await t.ctx.db.query(`UPDATE accounts SET email_failed_address = email WHERE id = $1`, [a.id]);
    await pass(t, 39);
    const texts = textsTo(t).filter((x) => x.includes("renews on"));
    expect(texts).toEqual(Array(2).fill("Profile Pilot: your yearly plan renews on January 11, 2027, and your card is charged $240 that day. To cancel, reply CANCEL. We're texting this because our emails to you are bouncing."));
    await ownerTexts(t, "CANCEL");
    await pass(t, 1);
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]); // before the charge
  });

  it("does the same a week before a trial ends, and says nothing to someone who takes no texts", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await subscription(t, a.id);
    await t.ctx.db.query(`UPDATE accounts SET email_failed_address = email WHERE id = $1`, [a.id]);
    await pass(t, 8);
    const about = () => textsTo(t).filter((x) => x.includes("free trial ends"));
    expect(about()).toEqual(["Profile Pilot: your free trial ends on December 16, 2026. That day your card is charged $24, then every month until you cancel. To cancel, reply CANCEL. We're texting this because our emails to you are bouncing."]);
    await t.ctx.db.query(`UPDATE accounts SET sms_opt_in_at = NULL, status = 'pending' WHERE id = $1`, [a.id]);
    await t.ctx.db.query(`DELETE FROM billing_notices`);
    await pass(t, 1);
    expect(about()).toHaveLength(1);
  });
});
