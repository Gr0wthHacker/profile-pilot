import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { StripeBilling } from "../src/adapters/stripe.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { type Account, findByMobile, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent, sendCheckoutReminder, trialDaysFor } from "../src/services/billing.js";
import { createInvite, listInvites } from "../src/services/invite-console.js";
import { inviteLastDay, newInviteToken } from "../src/services/invites.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { recordTrialUse } from "../src/services/trials.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, peer, realPg, type TestEnv, textsTo } from "./helpers.js";

const CLOSED = { SIGNUP_INVITE_CODE: "NOBODY-HAS-THIS" };
const PHONE = { "sec-fetch-dest": "document", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1" };
const plain = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/\s+/g, " ");

async function invite(t: TestEnv, over: Partial<Parameters<typeof createInvite>[2]> = {}) {
  const r = await createInvite(t.ctx, "op@example.com", { firstName: "Maria", businessName: "Rivera Plumbing", mobile: "(512) 555-0142", email: "maria@example.com", ...over });
  expect(r.ok, r.message).toBe(true);
  return (await listInvites(t.ctx, r.id))[0]!;
}
const status = async (t: TestEnv, id: string) => (await listInvites(t.ctx, id))[0]!.status;

/** One visitor: opens the link, sends the form, follows the emailed link. */
async function visitor(t: TestEnv) {
  const app = await buildServer(t.ctx);
  const jar = new Map<string, string>();
  const go = async (method: "GET" | "POST", url: string, form?: Record<string, string>, headers: Record<string, string> = PHONE) => {
    const res = await app.inject({ method, url, headers: { ...headers, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, payload: form ? new URLSearchParams(form).toString() : undefined });
    for (const c of ([] as string[]).concat(res.headers["set-cookie"] ?? [])) jar.set(c.split("=")[0]!, c.slice(c.indexOf("=") + 1).split(";")[0]!);
    return res;
  };
  const open = (token: string) => go("GET", `/start?invite=${token}`);
  const signUp = async (token: string, over: Record<string, string> = {}) => {
    const page = await open(token);
    const res = await go("POST", "/signup", { form_token: /name="form_token" value="([^"]+)"/.exec(page.body)?.[1] ?? "", invite: token, owner_name: "Maria Rivera", business_name: "Rivera Plumbing", mobile: "(512) 555-0142", email: "maria@example.com", ...over });
    await drain(t.ctx);
    return res;
  };
  const confirm = async (to = "maria@example.com") => {
    const mail = t.mocks.email.sent.filter((m) => m.to === to && m.text.includes("/resume?t=")).at(-1)!;
    return go("POST", "/resume", { t: decodeURIComponent(/resume\?t=(\S+)/.exec(mail.text)![1]!) });
  };
  return { go, open, signUp, confirm, close: () => app.close() };
}
const accounts = async (t: TestEnv) => (await t.ctx.db.query<Account>(`SELECT * FROM accounts ORDER BY created_at`)).rows;

describe("a personal invite", () => {
  it("is still theirs when they look at another page first, and is forgotten once it has been used", async () => {
    for (const closed of [CLOSED, {}]) {
      const t = await createTestEnv(closed);
      const i = await invite(t);
      const v = await visitor(t);
      await v.open(i.token);
      await v.go("GET", "/pricing");
      for (const path of ["/", "/start"]) {
        const page = await v.go("GET", path);
        expect(page.statusCode, path).toBe(200);
        expect(page.body, path).toContain(`name="invite" value="${i.token}"`);
        expect(page.headers["cache-control"], path).toBe("no-store");
      }
      await v.signUp(i.token);
      await t.ctx.db.query(`UPDATE accounts SET email_confirmed_at = now()`);
      for (const path of ["/", "/start"]) {
        const page = await v.go("GET", path);
        expect(page.statusCode, path).toBe(200);
        expect(page.body, path).not.toContain(i.token);
      }
      expect((await v.open(i.token)).statusCode).toBe(410);
      await v.close();
    }
  });

  it("opens the form filled in, with the longer trial on it, while sign-up is closed", async () => {
    const t = await createTestEnv(CLOSED);
    const i = await invite(t);
    const v = await visitor(t);
    const page = await v.open(i.token);
    expect(page.statusCode).toBe(200);
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.body).toMatch(/name="owner_name"[^>]*value="Maria"/);
    expect(page.body).toMatch(/name="business_name"[^>]*value="Rivera Plumbing"/);
    expect(page.body).toMatch(/name="mobile"[^>]*value="\(512\) 555-0142"/);
    expect(page.body).toMatch(/name="email"[^>]*value="maria@example.com"/);
    expect(page.body).toContain("noindex");
    expect(page.body).not.toContain("Invite code");
    expect(/<input type="checkbox" name="sms_consent"[^>]*>/.exec(page.body)![0]).not.toContain("checked");
    const text = plain(page.body);
    expect(text).toContain("Maria, your first 30 days are free.");
    expect(text).toContain("Your 30 free days start here");
    expect(text).toContain("after 30 days");
    expect(text).not.toMatch(/14[ -](?:free )?days?/);
    // The home page with the same link leads there too.
    expect((await v.go("GET", `/?invite=${i.token}`)).headers.location).toBe(`/start?invite=${i.token}`);

    // A mistake keeps the invite, the longer trial and what they typed.
    const bad = await v.signUp(i.token, { mobile: "12" });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain(`name="invite" value="${i.token}"`);
    expect(plain(bad.body)).toContain("your first 30 days are free");
    expect((await v.signUp(i.token)).statusCode).toBe(200);
    expect((await v.confirm()).headers.location).toBe("/onboarding");
    const billing = plain((await v.go("GET", "/onboarding")).body);
    expect(billing).toContain("30 days free, and you won't be charged today.");
    expect(await trialDaysFor(t.ctx, (await accounts(t))[0]!)).toBe(30);
    await v.close();
  });

  it("carries the same dates into Stripe and every email up to the first charge", async () => {
    const t = await createTestEnv(CLOSED);
    const v = await visitor(t);
    await v.signUp((await invite(t, { days: "45" })).token, { sms_consent: "yes" });
    await v.confirm();
    let a = (await accounts(t))[0]!;

    // What Stripe is asked for.
    const asked: Stripe.Checkout.SessionCreateParams[] = [];
    const live = new StripeBilling("sk_test_x", "whsec_x", { pilotMonthly: "price_1" });
    (live as unknown as { stripe: unknown }).stripe = { checkout: { sessions: { create: async (p: Stripe.Checkout.SessionCreateParams) => (asked.push(p), { url: "https://checkout.stripe.com/x" }) } } };
    await live.createCheckout({ accountId: a.id, email: a.email, plan: "pilot", interval: "month", successUrl: "https://x.test", cancelUrl: "https://x.test", trialDays: await trialDaysFor(t.ctx, a) });
    expect(asked[0]!.subscription_data!.trial_period_days).toBe(45);

    await v.go("GET", `/dev/mock-checkout?account=${a.id}&plan=pilot`);
    a = await requireAccount(t.ctx, a.id);
    expect(a.trial_ends_at!.getTime() - t.clock.now().getTime()).toBe(45 * DAY);
    await t.ctx.db.query(`UPDATE accounts SET status = 'active', sms_opt_in_at = $2, consent_at = $2 WHERE id = $1`, [a.id, t.clock.now()]); // Jan 16, 2027 is 45 days on
    const start = t.clock.now().getTime();
    for (const day of [0, 7, 14, 30, 37, 38.1, 43.1]) {
      t.clock.set(new Date(start + day * DAY));
      if (day === 43.1) await handleBillingEvent(t.ctx, { type: "trial_will_end", accountId: a.id, customerId: a.stripe_customer_id!, trialEnd: a.trial_ends_at });
      await schedulerTick(t.ctx);
      await drain(t.ctx);
    }
    const mail = t.mocks.email.sent.filter((m) => /free trial (?:has started|ends)/.test(m.subject));
    expect(mail.map((m) => m.subject)).toEqual(["Profile Pilot: your free trial has started", "Profile Pilot: your free trial ends on January 16, 2027"]);
    expect(mail[0]!.text).toContain("First charge: $39 on January 16, 2027");
    expect(textsTo(t).filter((x) => x.includes("trial ends"))[0]).toContain("Your Profile Pilot trial ends");
    await v.close();
  });

  it("works once, and can still be sent again to fix a typo before the email link is opened", async () => {
    const t = await createTestEnv(CLOSED);
    const i = await invite(t);
    const v = await visitor(t);
    expect(plain((await v.signUp(i.token, { mobile: "(512) 555-0143", email: "typo@example.com" })).body)).toContain("Check your email");
    const again = await v.signUp(i.token);
    expect(again.statusCode).toBe(200);
    expect(again.body).toContain(`/start?invite=${i.token}`); // "sign up again" keeps the invite
    expect((await accounts(t)).map((a) => [a.mobile, a.trial_days])).toEqual([["+15125550142", 30]]);
    expect((await v.confirm("typo@example.com")).statusCode).toBe(400); // the replaced sign-up's link is dead
    await v.confirm();

    const other = await visitor(t);
    const used = await other.open(i.token);
    expect(used.statusCode).toBe(410);
    expect(used.body).toContain("That invite has been used");
    expect(used.body).not.toMatch(/Maria|555-0142|maria@/);
    expect((await other.signUp(i.token, { mobile: "(512) 555-0177", email: "someone@example.com" })).statusCode).toBe(410);
    expect(await accounts(t)).toHaveLength(1);
    expect(await status(t, i.id)).toBe("Signed up. Setup: no card yet");
    await v.close();
    await other.close();
  });

  it("isn't used up, or counted as opened, by a preview robot or by someone who only looks", async () => {
    const t = await createTestEnv(CLOSED);
    const i = await invite(t);
    const v = await visitor(t);
    const bots = ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0", "WhatsApp/2.24", "curl/8"];
    for (const ua of bots) await v.go("GET", `/start?invite=${i.token}`, undefined, { "user-agent": ua, "sec-fetch-dest": "document" });
    await v.go("GET", `/start?invite=${i.token}`, undefined, { "user-agent": PHONE["user-agent"] }); // a scanner: no Sec-Fetch headers
    expect(await status(t, i.id)).toBe("Not opened");
    for (let n = 0; n < 3; n++) await v.open(i.token);
    expect(await status(t, i.id)).toBe("Opened, not signed up");
    expect((await v.signUp(i.token)).statusCode).toBe(200);
    await v.close();
  });

  it("can't be guessed, and a wrong one is no way round the code", async () => {
    const t = await createTestEnv(CLOSED);
    const seen = new Set(Array.from({ length: 200 }, newInviteToken));
    expect(seen.size).toBe(200);
    for (const s of seen) expect(s).toMatch(/^[a-z2-9]{20}$/);
    const v = await visitor(t);
    const guess = newInviteToken();
    const page = await v.open(guess);
    expect(page.body).toContain("Invite code"); // the ordinary closed form
    expect((await v.signUp(guess)).statusCode).toBe(400);
    expect(await accounts(t)).toHaveLength(0);
    await v.close();
  });

  it("stops when withdrawn or run out, and its details are deleted", async () => {
    const t = await createTestEnv(CLOSED);
    const i = await invite(t, { note: "met at the supply house" });
    expect(inviteLastDay(i)).toBe("Dec 16");
    t.clock.set(new Date(i.expires_at.getTime() - 1000));
    const v = await visitor(t);
    expect((await v.open(i.token)).statusCode).toBe(200);
    t.clock.advance(2000);
    const late = await v.signUp(i.token);
    expect(late.statusCode).toBe(410);
    expect(late.body).not.toContain("Maria");
    expect(await accounts(t)).toHaveLength(0);
    await purgeExpired(t.ctx);
    expect((await listInvites(t.ctx, i.id))[0]).toMatchObject({ first_name: null, business_name: null, mobile: null, email: null, note: null, status: "Ran out Dec 16, opened but not used" });
    t.clock.advance(91 * DAY);
    await purgeExpired(t.ctx);
    expect(await listInvites(t.ctx)).toEqual([]);
    await v.close();
  });

  it("gives itself back when a sign-up is dropped for want of a card, and lets go of the details once the trial starts", async () => {
    const t = await createTestEnv(CLOSED);
    const i = await invite(t);
    const v = await visitor(t);
    await v.signUp(i.token);
    await v.confirm();
    t.clock.advance(8 * DAY);
    await purgeExpired(t.ctx);
    expect(await accounts(t)).toHaveLength(0);
    expect(await status(t, i.id)).toBe("Opened, not signed up");

    const second = await visitor(t);
    await second.signUp(i.token);
    await second.confirm();
    const a = (await accounts(t))[0]!;
    await second.go("GET", `/dev/mock-checkout?account=${a.id}&plan=pilot`);
    await purgeExpired(t.ctx);
    expect((await listInvites(t.ctx, i.id))[0]).toMatchObject({ first_name: null, mobile: null, email: null, account_name: "Rivera Plumbing", status: "Signed up. Setup: Google not connected" });
    expect((await requireAccount(t.ctx, a.id)).trial_days).toBe(30);
    await v.close();
    await second.close();
  });

  it("gives no second trial to someone who has had one, and says so before they pay", async () => {
    const t = await createTestEnv(CLOSED);
    const old = await createActiveAccount(t);
    await recordTrialUse(t.ctx, old);
    await t.ctx.db.query(`UPDATE accounts SET status = 'deleted', deleted_at = $2 WHERE id = $1`, [old.id, t.clock.now()]);
    const v = await visitor(t);
    await v.signUp((await invite(t)).token);
    await v.confirm();
    const a = (await findByMobile(t.ctx, "+15125550142"))!;
    expect(a.trial_days).toBe(30);
    expect(await trialDaysFor(t.ctx, a)).toBe(0);
    expect(plain((await v.go("GET", "/onboarding")).body)).toContain("You've already had your free trial, so your card is charged today");
    await v.close();
  });

  it("leaves an account that already has a plan alone, and stays unused", async () => {
    const t = await createTestEnv(CLOSED);
    const a = await createActiveAccount(t);
    const i = await invite(t);
    const v = await visitor(t);
    expect(plain((await v.signUp(i.token)).body)).toContain("Check your email");
    expect(t.mocks.email.sent.at(-1)!.subject).toBe("Profile Pilot: sign in to your account");
    expect((await requireAccount(t.ctx, a.id)).trial_days).toBeNull();
    expect(await status(t, i.id)).toBe("Opened, not signed up");
    await v.close();
  });

  it("the shared code still works, with the usual trial, and the unfinished-checkout email names the right one", async () => {
    const t = await createTestEnv(CLOSED);
    const v = await visitor(t);
    const page = await v.go("GET", "/start?invite=NOBODY-HAS-THIS");
    expect(page.body).toMatch(/id="invite"[^>]*value="NOBODY-HAS-THIS"/);
    expect((await v.signUp("nobody-has-this")).statusCode).toBe(200);
    const usual = (await accounts(t))[0]!;
    expect(await trialDaysFor(t.ctx, usual)).toBe(14);
    await v.signUp((await invite(t, { mobile: "(512) 555-0199" })).token, { mobile: "(512) 555-0199", email: "sam@example.com" });
    const sam = (await findByMobile(t.ctx, "+15125550199"))!;
    await sendCheckoutReminder(t.ctx, sam.id);
    expect(t.mocks.email.sent.at(-1)!.text).toContain("your 30-day free trial hasn't started");
    expect(t.mocks.email.sent.at(-1)!.text).toContain("https://pilot.test/login"); // the form would ask for a code they don't have
    await v.close();
  });

  it.runIf(realPg)("two people sending the form with one invite at the same moment: one sign-up is left", async () => {
    const t = await createTestEnv(CLOSED);
    const i = await invite(t);
    const { startSignup } = await import("../src/services/signup.js");
    const who = [["(512) 555-0142", "a@example.com"], ["(512) 555-0143", "b@example.com"], ["(512) 555-0144", "c@example.com"]] as const;
    await Promise.all(who.map(([mobile, email]) => startSignup(peer(t), { ownerName: "Sam Lee", mobile, email }, i)));
    const left = await accounts(t);
    expect(left).toHaveLength(1);
    expect((await t.ctx.db.query<{ account_id: string }>(`SELECT account_id FROM invites WHERE id = $1`, [i.id])).rows[0]!.account_id).toBe(left[0]!.id);
    t.clock.advance(HOUR);
  });
});
