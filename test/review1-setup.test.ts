import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { runAction } from "../src/services/operator.js";
import type { Account } from "../src/services/accounts.js";
import { createTestEnv, drain, lastText, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";
import { field, plain, toTexting } from "./review1-web.js";

const WRONG = "+15125550999";
const only = async (t: TestEnv) => (await t.ctx.db.query<Account>(`SELECT * FROM accounts`)).rows[0]!;
async function pass(t: TestEnv, days: number) {
  for (let i = 0; i < days * 2; i++) {
    t.clock.advance(12 * HOUR);
    await schedulerTick(t.ctx);
    t.clock.advance(1000);
    await drain(t.ctx);
  }
}

describe("a STOP at the last step of setup", () => {
  it("from a mistyped number doesn't follow the owner to the right one", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true, "(512) 555-0999");
    expect(textsTo(t, WRONG)).toHaveLength(1);
    await ownerTexts(t, "STOP", { from: WRONG });
    const page = await b.follow("/onboarding");
    expect(plain(page.body)).toContain("That phone texted STOP, so we've stopped texting it, and your account closes on Dec 5.");
    await b.go("POST", "/onboarding/mobile", { csrf: field(page.body, "csrf"), mobile: OWNER_MOBILE, sms_consent: "yes" });
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(1); // the opt-in text really goes
    await ownerTexts(t, "YES");
    expect(lastText(t)).toContain("you're all set");
    await pass(t, 5);
    expect(await only(t)).toMatchObject({ status: "active", offboard_at: null, sms_opted_out_at: null });
    expect(t.mocks.billing.cancelled).toEqual([]);
    expect(textsTo(t, WRONG)).toHaveLength(2); // the first text and the STOP confirmation, nothing since
  });

  it("a number that said STOP isn't texted because someone ticks the box for it again", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true, "(512) 555-0999");
    await ownerTexts(t, "STOP", { from: WRONG });
    let page = await b.follow("/onboarding");
    for (const mobile of [OWNER_MOBILE, WRONG]) {
      await b.go("POST", "/onboarding/mobile", { csrf: field(page.body, "csrf"), mobile, sms_consent: "yes" });
      await drain(t.ctx);
      page = await b.follow("/onboarding");
    }
    expect(textsTo(t, WRONG)).toHaveLength(2);
    expect(plain(page.body)).toContain("Text START to (555) 555-0100");
    await ownerTexts(t, "START", { from: WRONG });
    expect((await only(t)).status).toBe("active");
  });

  it("the page says what happened and how to go on, and never claims to have texted", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    await ownerTexts(t, "STOP");
    const page = await b.follow("/onboarding");
    t.clock.advance(5 * 60_000);
    const res = await b.go("POST", "/onboarding/resend", { csrf: field(page.body, "csrf") });
    await drain(t.ctx);
    const after = plain((await b.follow(String(res.headers.location))).body);
    expect(after).not.toContain("Sent again.");
    expect(after).toContain("To carry on, text START from it.");
    await ownerTexts(t, "START");
    expect(await only(t)).toMatchObject({ status: "active", offboard_at: null });
    t.clock.advance(4 * DAY);
    await drain(t.ctx);
    expect((await only(t)).status).toBe("active");
  });
});

describe("a YES that comes after the subscription ended", () => {
  it("isn't answered with \"you're all set\", and work starts once they restart", async () => {
    const t = await createTestEnv();
    await toTexting(t, true);
    const a = await only(t);
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: a.stripe_customer_id!, subscriptionId: a.stripe_subscription_id!, reason: "payment_failed" });
    await drain(t.ctx);
    await ownerTexts(t, "YES");
    expect(lastText(t)).toBe("Profile Pilot: texts to this phone are on, Maria, but your account isn't active right now, so nothing gets posted yet. See why and fix it at https://pilot.test/history\n\nReply HELP for help, STOP to cancel.");
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: a.stripe_customer_id!, subscriptionId: "sub_2", plan: "pilot" });
    await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId: a.id, customerId: a.stripe_customer_id!, subscriptionId: "sub_2", status: "active", trialEnd: null });
    await drain(t.ctx);
    expect(textsTo(t).some((x) => x.includes("subscription is running again"))).toBe(true);
    expect((await only(t)).offboard_at).toBeNull();
  });
});

describe("an operator and someone who left the texting box unticked", () => {
  it("is told why no setup text can go, instead of that it is on its way", async () => {
    const t = await createTestEnv();
    await toTexting(t, false);
    const r = await runAction(t.ctx, (await only(t)).id, "resend-setup", { operator: "op@pilot.test", reason: "they asked for it" });
    await drain(t.ctx);
    expect(r).toEqual({ ok: false, message: "They left the texting box unticked, so we can't text first. Their setup page asks them to text START." });
    expect(textsTo(t)).toEqual([]);
  });
});
