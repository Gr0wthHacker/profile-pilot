import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { StripeBilling } from "../src/adapters/stripe.js";
import { hmac } from "../src/lib/crypto.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { type Account, createAccount, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { giveConsent } from "../src/services/onboarding.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { runAction } from "../src/services/operator.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, ownerTexts, type TestEnv } from "./helpers.js";

const plain = (s: string) => s.replace(/<style>.*?<\/style>/gs, "").replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/\s+/g, " ");

/** The business was a customer once: it had its trial, used it, and left. */
async function formerCustomer(t: TestEnv) {
  const a = await createActiveAccount(t, { mobile: "+15125550111" });
  await t.ctx.db.query(`UPDATE accounts SET email = 'old@example.com', google_sub = 'g-old' WHERE id = $1`, [a.id]);
  await requestCancellation(t.ctx, a.id, "test");
  await drain(t.ctx);
  expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
}
/** Back with another number and address: checkout gives a trial, then the same Google profile is picked. */
async function newcomer(t: TestEnv, o: { sub?: string; locationId?: string; mobile?: string; sms?: string } = {}): Promise<Account> {
  const a = await createAccount(t.ctx, { ownerName: "Lee Park", businessName: "Rivera Plumbing", mobile: o.mobile ?? "+15125550122", email: `new${o.mobile ?? ""}@example.com` });
  const end = new Date(t.clock.now().getTime() + 14 * DAY);
  const sub = `sub_${a.id.slice(0, 4)}`;
  await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: `cus_${a.id.slice(0, 4)}`, subscriptionId: sub, plan: "pilot" });
  await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId: a.id, customerId: `cus_${a.id.slice(0, 4)}`, subscriptionId: sub, status: "trialing", trialEnd: end, periodEnd: end, startedAt: t.clock.now(), interval: "month", plan: "pilot" });
  const loc = t.mocks.google.locations[0]!;
  await t.ctx.db.query(`UPDATE accounts SET google_sub = $2, google_account_name = $3, google_location_id = $4, google_location_title = $5, google_refresh_token_enc = $6 WHERE id = $1`, [a.id, o.sub ?? "g-new", loc.accountName, o.locationId ?? loc.locationId, loc.title, t.ctx.cipher.encrypt("refresh-2", `${a.id}:refresh`)]);
  return requireAccount(t.ctx, a.id);
}
async function browser(t: TestEnv, a: Account) {
  const app = await buildServer(t.ctx);
  const value = `${a.id}.${a.session_version}.${Math.floor(t.clock.now().getTime() / 1000) + 40 * 86400}`;
  const cookie = `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`;
  const get = (url: string) => app.inject({ method: "GET", url, headers: { cookie } });
  const post = (url: string, form: Record<string, string>) => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(form).toString() });
  const choose = async (choice: string) => post("/onboarding/trial", { choice, csrf: /name="csrf" value="([^"]+)"/.exec((await get("/onboarding/trial")).body)?.[1] ?? "" });
  return { get, post, choose, close: () => app.close() };
}

describe("a business that has had its free trial, back with another number and address", () => {
  it("is stopped before it gives permission, told plainly, and not charged for doing nothing", async () => {
    const t = await createTestEnv();
    await formerCustomer(t);
    const a = await newcomer(t);
    const b = await browser(t, a);
    expect((await b.get("/onboarding/consent")).headers.location).toBe("/onboarding/trial");
    const text = plain((await b.get("/onboarding/trial")).body);
    expect(text).toContain("had a free trial of Profile Pilot on an earlier account");
    expect(text).toContain("You haven't been charged.");
    expect(text).toContain("End my free trial and charge my card $24 today, then every month until I cancel.");
    expect(text).toContain("Pay $24 and carry on");
    expect(text).toContain("Do nothing, and we cancel before your card is charged.");
    // The step can't be jumped, by the form or by the service.
    await b.post("/onboarding/consent", { consent: "yes", csrf: "x" });
    await expect(giveConsent(t.ctx, a.id, "test")).rejects.toThrow("free trial");
    expect((await requireAccount(t.ctx, a.id)).consent_at).toBeNull();
    // Two weeks later: cancelled, not charged.
    for (let h = 0; h < 14 * 24 + 6; h += 3) {
      await schedulerTick(t.ctx);
      await drain(t.ctx);
      t.clock.advance(3 * HOUR);
    }
    expect(t.mocks.billing.trialsEnded).toEqual([]);
    expect(t.mocks.billing.cancelled).toContain(a.stripe_subscription_id);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
    await b.close();
  });

  it("pays only on the button, once, and then finishes setup", async () => {
    const t = await createTestEnv();
    await formerCustomer(t);
    const a = await newcomer(t);
    const b = await browser(t, a);
    expect((await b.choose("nonsense")).statusCode).toBe(400);
    expect(t.mocks.billing.trialsEnded).toEqual([]);
    expect((await b.choose("pay")).headers.location).toBe("/onboarding");
    expect((await b.choose("pay")).headers.location).toBe("/login"); // the page is gone, and so is its form token
    expect(t.mocks.billing.trialsEnded).toEqual([a.stripe_subscription_id]);
    const after = await requireAccount(t.ctx, a.id);
    expect(after).toMatchObject({ repeat_trial: "paid", billing_status: "active" });
    expect(after.current_period_ends_at!.getTime() - t.clock.now().getTime()).toBeGreaterThan(27 * DAY);
    const proof = await t.ctx.db.query<{ text_shown: string }>(`SELECT text_shown FROM consent_records WHERE account_id = $1 AND kind = 'charge_today'`, [a.id]);
    expect(proof.rows[0]!.text_shown).toContain("charge my card $24 today");
    // Not taken for an unfinished setup whose charge is due.
    await schedulerTick(t.ctx);
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("pending");
    expect((await b.get("/onboarding/consent")).statusCode).toBe(200);
    await giveConsent(t.ctx, a.id, "test");
    await drain(t.ctx);
    expect(await ownerTexts(t, "YES", { from: a.mobile })).toBe("opt_in");
    await b.close();
  });

  it("a declined card changes nothing, and neither does Stripe being down", async () => {
    const t = await createTestEnv();
    await formerCustomer(t);
    const a = await newcomer(t);
    const b = await browser(t, a);
    t.mocks.billing.endTrialAnswer = "declined";
    const no = await b.choose("pay");
    expect(no.statusCode).toBe(402);
    expect(plain(no.body)).toContain("Nothing was charged.");
    t.mocks.billing.endTrialAnswer = "down";
    expect((await b.choose("pay")).statusCode).toBe(503);
    expect(t.mocks.alerts.sent.map((x) => x.title)).toContain("ending a trial early at an owner's request failed");
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ repeat_trial: null, billing_status: "trialing" });
    expect((await b.get("/onboarding/trial")).statusCode).toBe(200);
    await b.close();
  });

  it("a new owner keeps the trial on their word, once for the profile, and we are told", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: "op@example.com" });
    await formerCustomer(t);
    const a = await newcomer(t);
    const b = await browser(t, a);
    expect((await b.choose("took_over")).headers.location).toBe("/onboarding");
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ repeat_trial: "took_over", billing_status: "trialing" });
    expect(t.mocks.alerts.sent.map((x) => x.title)).toContain("a business that had a free trial before is having another: the new owner says they took it over");
    await giveConsent(t.ctx, a.id, "test");
    await drain(t.ctx);
    await ownerTexts(t, "YES", { from: a.mobile });
    await requestCancellation(t.ctx, a.id, "test");
    await drain(t.ctx);
    await b.close();

    const third = await newcomer(t, { sub: "g-third", mobile: "+15125550133" });
    const c = await browser(t, third);
    expect((await c.get("/onboarding/trial")).body).not.toContain("took_over");
    expect((await c.choose("took_over")).statusCode).toBe(409);
    expect((await requireAccount(t.ctx, third.id)).repeat_trial).toBeNull();
    // A person can still settle it by hand.
    expect(await runAction(t.ctx, third.id, "allow-trial", { operator: "op@example.com", reason: "sold twice this year" })).toMatchObject({ ok: true });
    expect((await c.get("/onboarding/consent")).statusCode).toBe(200);
    await c.close();
  });

  it("the same Google login is the same person: no new-owner button", async () => {
    const t = await createTestEnv();
    await formerCustomer(t);
    const b = await browser(t, await newcomer(t, { sub: "g-old" }));
    const page = await b.get("/onboarding/trial");
    expect(page.statusCode).toBe(200);
    expect(page.body).not.toContain("took_over");
    expect((await b.choose("took_over")).statusCode).toBe(409);
    await b.close();
  });

  it("a trial that never gave any service doesn't count, and nor does a different business", async () => {
    const t = await createTestEnv();
    const first = await newcomer(t, { sub: "g-first" });
    await requestCancellation(t.ctx, first.id, "test"); // never finished setup
    await drain(t.ctx);
    const again = await newcomer(t, { sub: "g-first", mobile: "+15125550144" });
    const b = await browser(t, again);
    expect((await b.get("/onboarding/consent")).statusCode).toBe(200);
    await b.close();

    const u = await createTestEnv();
    await formerCustomer(u);
    const other = await browser(u, await newcomer(u, { locationId: "9999" }));
    expect((await other.get("/onboarding/consent")).statusCode).toBe(200);
    expect((await other.get("/onboarding/trial")).headers.location).toBe("/onboarding");
    await other.close();
  });
});

describe("ending a trial in Stripe", () => {
  function live(status: string, fail?: { statusCode: number }) {
    const calls: Array<{ params: Stripe.SubscriptionUpdateParams; key?: string }> = [];
    const b = new StripeBilling("sk_test_x", "whsec_x", { pilotMonthly: "price_1" });
    (b as unknown as { stripe: unknown }).stripe = {
      subscriptions: {
        retrieve: async () => ({ status }),
        update: async (_id: string, params: Stripe.SubscriptionUpdateParams, o: { idempotencyKey: string }) => {
          calls.push({ params, key: o.idempotencyKey });
          if (fail) throw Object.assign(new Error("card declined"), fail);
        },
      },
    };
    return { b, calls };
  }
  it("charges now or changes nothing, and never touches one that is already paid for", async () => {
    const ok = live("trialing");
    expect(await ok.b.endTrialNow("sub_1")).toBe("paid");
    expect(ok.calls[0]!.params).toEqual({ trial_end: "now", proration_behavior: "none", payment_behavior: "error_if_incomplete" });
    expect(await live("trialing", { statusCode: 402 }).b.endTrialNow("sub_1")).toBe("declined");
    await expect(live("trialing", { statusCode: 500 }).b.endTrialNow("sub_1")).rejects.toThrow();
    const paid = live("active");
    expect(await paid.b.endTrialNow("sub_1")).toBe("paid");
    expect(paid.calls).toHaveLength(0);
    await expect(live("canceled").b.endTrialNow("sub_1")).rejects.toThrow("canceled");
  });
});
