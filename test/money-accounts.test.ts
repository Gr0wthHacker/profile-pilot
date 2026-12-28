import { describe, expect, it } from "vitest";
import { SendRejectedError } from "../src/adapters/types.js";
import { TelnyxSms } from "../src/adapters/telnyx.js";
import { normalizeUsMobile } from "../src/lib/phone.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { sendToOwner } from "../src/services/messaging.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { selectLocation } from "../src/services/onboarding.js";
import { startSignup } from "../src/services/signup.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, lastText, OWNER_MOBILE, ownerTexts, textsTo, type TestEnv } from "./helpers.js";

const NEW = "+12145550177";
type App = Awaited<ReturnType<typeof buildServer>>;

function browser(app: App, extra: Record<string, string> = {}) {
  const jar = new Map<string, string>();
  const go = async (method: "GET" | "POST", url: string, payload?: Record<string, string> | string) => {
    const res = await app.inject({
      method,
      url,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...extra, ...(payload !== undefined ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      payload: typeof payload === "string" ? payload : payload ? new URLSearchParams(payload).toString() : undefined,
    });
    for (const c of ([] as string[]).concat((res.headers["set-cookie"] as string | string[] | undefined) ?? [])) {
      const [k, v] = (c.split(";")[0] ?? "").split("=");
      if (k) v ? jar.set(k, v) : jar.delete(k);
    }
    return res;
  };
  return { go, jar };
}
const field = (body: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(body)?.[1] ?? "";
const mailTo = (t: TestEnv, to: string) => [...t.mocks.email.sent].reverse().find((m) => m.to === to);
const linkIn = (text: string | undefined, path: string) => {
  const m = new RegExp(`https://pilot\\.test(${path}\\?t=\\S+)`).exec(text ?? "");
  if (!m) throw new Error(`no ${path} link in: ${text}`);
  return m[1]!;
};

/** Sign in the way an owner without Google or their phone would: by the link emailed to them. */
async function signIn(t: TestEnv, app: App, who = "maria@example.com") {
  const b = browser(app);
  const form = await b.go("GET", "/login");
  await b.go("POST", "/login", { form_token: field(form.body, "form_token"), who });
  await drain(t.ctx);
  const mail = [...t.mocks.email.sent].reverse().find((m) => m.to === "maria@example.com" && m.text.includes("/resume?t="));
  const opened = await b.go("GET", linkIn(mail?.text, "/resume"));
  await b.go("POST", "/resume", { t: field(opened.body, "t") });
  return b;
}

async function submit(b: ReturnType<typeof browser>, path: string, values: Record<string, string> = {}) {
  const page = await b.go("GET", "/account");
  return b.go("POST", path, { csrf: field(page.body, "csrf"), ...values });
}

describe("signing in without Google", () => {
  it("emails a link for the email or the mobile number, and says the same thing when there is no account", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await createActiveAccount(t);
    for (const who of ["Maria@Example.com", "(512) 555-0142"]) {
      const b = await signIn(t, app, who);
      expect((await b.go("GET", "/history")).statusCode).toBe(200);
    }
    const ask = async (who: string) => {
      const b = browser(app);
      const form = await b.go("GET", "/login");
      return b.go("POST", "/login", { form_token: field(form.body, "form_token"), who });
    };
    const known = await ask("maria@example.com");
    const sent = t.mocks.email.sent.length;
    const jobs = async () => (await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'account.signup_email'`)).rowCount;
    const before = await jobs();
    const unknown = await ask("stranger@example.com");
    expect(unknown.body).toBe(known.body);
    expect(await jobs()).toBe(before + 1); // the same work either way
    await drain(t.ctx);
    expect(t.mocks.email.sent.length).toBe(sent + 1); // only the known one
    expect(mailTo(t, "stranger@example.com")).toBeUndefined();
    await app.close();
  });

  it("asking for another link doesn't kill the first one, and using one ends them all", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await createActiveAccount(t);
    const { startSignIn } = await import("../src/services/signup.js");
    await startSignIn(t.ctx, "maria@example.com");
    await drain(t.ctx);
    const first = linkIn(mailTo(t, "maria@example.com")?.text, "/resume");
    t.clock.advance(10 * 60_000);
    await startSignIn(t.ctx, "maria@example.com"); // a stranger can do this too
    await drain(t.ctx);
    const second = linkIn(mailTo(t, "maria@example.com")?.text, "/resume");
    const b = browser(app);
    const opened = await b.go("GET", first);
    expect(opened.statusCode).toBe(200);
    expect(opened.body).toContain("Maria Rivera");
    expect((await b.go("POST", "/resume", { t: field(opened.body, "t") })).headers.location).toBe("/onboarding");
    expect((await b.go("GET", second)).headers.location).toBe("/onboarding"); // signed in here already
    expect((await app.inject({ method: "GET", url: second })).statusCode).toBe(400); // spent anywhere else
    await app.close();
  });

  it("someone whose session ended is sent to sign in, not to sign up", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    // Our "lost access to Google" text links here.
    expect((await browser(app).go("GET", "/onboarding")).headers.location).toBe("/login");
    await app.close();
  });
});

describe("moving to a new mobile number", () => {
  it("takes over only after a YES from the new number, with its own opt-in on record, and tells the old one", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const b = await signIn(t, app);
    expect((await submit(b, "/account/mobile", { mobile: "(214) 555-0177" })).headers.location).toBe("/account?done=mobile");
    await drain(t.ctx);
    expect(lastText(t, NEW)).toContain("Reply YES to get the texts for Rivera Plumbing at this number");
    expect(lastText(t)).toContain("asked to move your texts to the number ending 0177");
    expect((await requireAccount(t.ctx, a.id)).mobile).toBe(OWNER_MOBILE);
    expect((await b.go("GET", "/account")).body).toContain("(214) 555-0177");

    // A YES from the old number is not the answer we're waiting for.
    await ownerTexts(t, "YES");
    expect((await requireAccount(t.ctx, a.id)).mobile).toBe(OWNER_MOBILE);
    expect(await ownerTexts(t, "who is this", { from: NEW })).toBe("ignored_unknown_sender");

    expect(await ownerTexts(t, "Yes", { from: NEW })).toBe("mobile_change");
    expect((await requireAccount(t.ctx, a.id)).mobile).toBe(NEW);
    expect(lastText(t)).toContain("now go to the number ending 0177");
    const consent = await t.ctx.db.query<{ phone: string; text_shown: string }>(`SELECT phone, text_shown FROM consent_records WHERE kind = 'sms_opt_in' AND granted ORDER BY created_at DESC LIMIT 1`);
    expect(consent.rows[0]?.phone).toBe(NEW);
    expect(consent.rows[0]?.text_shown).toContain("Reply YES to get the texts for Rivera Plumbing");
    // Whoever has the old number now is a stranger to us.
    expect(await ownerTexts(t, "STOP")).toBe("ignored_unknown_sender");
    expect(await ownerTexts(t, "HELP", { from: NEW })).toBe("help");
    await app.close();
  });

  it("asks again on the new phone about a draft that was waiting on the old one", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    const { requestMobileChange } = await import("../src/services/details.js");
    await requestMobileChange(t.ctx, a, NEW);
    await drain(t.ctx);
    await ownerTexts(t, "yes", { from: NEW });
    expect(lastText(t, NEW)).toContain("New 5-star review from Sam C.");
    await ownerTexts(t, "yes", { from: NEW });
    t.clock.advance(5 * 60_000);
    await ownerTexts(t, "yes", { from: NEW });
    expect(t.mocks.google.replies).toHaveLength(1);
  });

  it("STOP or no from the new number ends it, and nothing more is sent there", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const { requestMobileChange } = await import("../src/services/details.js");
    await requestMobileChange(t.ctx, a, NEW);
    await drain(t.ctx);
    expect(await ownerTexts(t, "STOP", { from: NEW })).toBe("mobile_change");
    expect(await ownerTexts(t, "YES", { from: NEW })).toBe("ignored_unknown_sender");
    const acct = await requireAccount(t.ctx, a.id);
    expect(acct).toMatchObject({ mobile: OWNER_MOBILE, pending_mobile: null, sms_opted_out_at: null, status: "active" });
  });

  it("rescues an owner whose old number was reassigned and whose new holder texted STOP", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    await ownerTexts(t, "STOP"); // the stranger
    const b = await signIn(t, app);
    expect((await b.go("GET", "/history")).body).toContain("move your account to your new number");
    await submit(b, "/account/mobile", { mobile: NEW });
    await drain(t.ctx);
    const toStranger = textsTo(t).length;
    await ownerTexts(t, "YES", { from: NEW });
    expect(textsTo(t).length).toBe(toStranger); // nothing goes to a number that opted out
    t.clock.advance(5 * DAY);
    await drain(t.ctx);
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "active", mobile: NEW, sms_opted_out_at: null, offboard_at: null });
    await app.close();
  });

  it("isn't blocked by the owner's own half-finished sign-up on the new number, but is by a real account", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const { requestMobileChange } = await import("../src/services/details.js");
    await startSignup(t.ctx, { ownerName: "Maria Rivera", mobile: NEW, email: "maria@example.com", consent: { text: "disclosure", source: "ip:1", granted: true } });
    await requestMobileChange(t.ctx, a, NEW);
    await drain(t.ctx);
    expect(await ownerTexts(t, "YES", { from: NEW })).toBe("mobile_change");
    expect((await requireAccount(t.ctx, a.id)).mobile).toBe(NEW);

    const other = await createAccount(t.ctx, { ownerName: "Bo", mobile: "+13035550111", email: "bo@example.com" });
    await t.ctx.db.query(`UPDATE accounts SET billing_status = 'trialing' WHERE id = $1`, [other.id]);
    await expect(requestMobileChange(t.ctx, await requireAccount(t.ctx, a.id), "+13035550111")).rejects.toThrow("already has its own");
  });

  it("can't be used to text numbers over and over, or numbers outside the US", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const { requestMobileChange } = await import("../src/services/details.js");
    for (let i = 0; i < 3; i++) await requestMobileChange(t.ctx, a, `+1214555010${i}`);
    await expect(requestMobileChange(t.ctx, a, NEW)).rejects.toThrow("try again tomorrow");
    for (const n of ["+18765550100", "+14165550100", "+18005550100", "+19005550100"]) expect(normalizeUsMobile(n)).toBeNull();
    expect(normalizeUsMobile("787-555-0100")).toBe("+17875550100");
  });
});

describe("changing email, name and time zone", () => {
  it("moves to the new email only through the link sent there, and tells the old one", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const b = await signIn(t, app);
    await submit(b, "/account/email", { email: "maria@new.example" });
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).email).toBe("maria@example.com");
    const link = linkIn(mailTo(t, "maria@new.example")?.text, "/account/email");
    const anywhere = browser(app); // opened on another device
    const opened = await anywhere.go("GET", link);
    expect((await requireAccount(t.ctx, a.id)).email).toBe("maria@example.com"); // a mail scanner's GET changes nothing
    expect((await anywhere.go("POST", "/account/email/confirm", { t: field(opened.body, "t") })).statusCode).toBe(200);
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).email).toBe("maria@new.example");
    expect(mailTo(t, "maria@example.com")?.subject).toContain("your email was changed");
    expect(lastText(t)).toContain("the email on your account was changed");
    expect(t.mocks.billing.customers.get("cus_1")).toEqual({ email: "maria@new.example", name: "Maria Rivera" });
    expect((await anywhere.go("POST", "/account/email/confirm", { t: field(opened.body, "t") })).statusCode).toBe(400); // once
    await app.close();
  });

  it("saves name and time zone, and refuses a time zone that isn't one", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const b = await signIn(t, app);
    await submit(b, "/account/details", { owner_name: "Ana Rivera", timezone: "Pacific/Honolulu" });
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ owner_name: "Ana Rivera", timezone: "Pacific/Honolulu" });
    const bad = await submit(b, "/account/details", { owner_name: "Ana", timezone: "Mars/Olympus" });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain("Please pick a time zone");
    await app.close();
  });

  it("a different Google profile needs permission again, and drops what was written for the old one", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET auto_reply_at = now() WHERE id = $1`, [a.id]);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    await selectLocation(t.ctx, a.id, { accountName: "accounts/1001", locationId: "3003", title: "Rivera Heating" });
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ google_location_id: "3003", consent_at: null, auto_reply_at: null });
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toEqual([]);
  });
});

describe("download my data", () => {
  it("gives the signed-in owner everything of theirs, no keys, and nobody else anything", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await createActiveAccount(t);
    await ownerTexts(t, "hello there");
    const b = await signIn(t, app);
    const res = await submit(b, "/account/export");
    expect(res.headers["content-disposition"]).toContain("attachment");
    expect(res.headers["cache-control"]).toBe("no-store");
    const data = JSON.parse(res.body) as { account: { mobile: string }; messages: Array<{ body: string }> };
    expect(data.account.mobile).toBe(OWNER_MOBILE);
    expect(data.messages.map((m) => m.body)).toContain("hello there");
    for (const secret of ["v1.", "cus_1", "sub_1", "resume_nonce"]) expect(res.body).not.toContain(secret);
    expect((await b.go("POST", "/account/export", { csrf: "wrong" })).headers.location).toBe("/login");
    expect((await browser(app).go("POST", "/account/export", {})).headers.location).toBe("/login");
    await app.close();
  });
});

describe("texts the carrier refuses", () => {
  it("knows Telnyx's opt-out error, doesn't retry it, and emails the news instead", async () => {
    const sms = new TelnyxSms("key", Buffer.alloc(32, 1).toString("base64"), undefined, (async () => new Response(JSON.stringify({ errors: [{ code: "40300", title: "Blocked due to STOP message" }] }), { status: 400 })) as typeof fetch);
    await expect(sms.send({ from: "+1", to: "+2", text: "x" })).rejects.toBeInstanceOf(SendRejectedError);

    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.sms.send = async () => {
      throw new SendRejectedError("blocked", "blocked", "40300");
    };
    await ownerTexts(t, "STOP");
    const mail = mailTo(t, "maria@example.com");
    expect(mail?.text).toContain("Reply START before then");
    expect(mail?.text).toContain("no longer takes texts from us");
    expect(t.mocks.alerts.sent).toEqual([]);
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'message.deliver' AND status IN ('queued', 'failed')`)).rowCount).toBe(0);
  });

  it("holds unprompted texts overnight, but answers an owner who is texting", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.clock.set(new Date("2026-12-03T04:00:00Z")); // 11 p.m. in New York
    await sendToOwner(t.ctx, a, { kind: "reply_posted", body: "Posted a thank-you by itself." });
    await drain(t.ctx);
    expect(textsTo(t)).toEqual([]);
    await ownerTexts(t, "AUTO ON");
    expect(textsTo(t).at(-1)).toContain("Auto-replies are on");
    t.clock.set(new Date("2026-12-03T13:00:00Z"));
    await drain(t.ctx);
    expect(textsTo(t)).toContain("Posted a thank-you by itself.");
  });

  it("STOP before setup was finished can still be undone with START", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET status = 'pending', sms_opt_in_at = NULL WHERE id = $1`, [a.id]);
    await ownerTexts(t, "STOP");
    expect(lastText(t)).toContain("Reply START");
    expect(await ownerTexts(t, "START")).toBe("start");
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ status: "active", sms_opted_out_at: null, offboard_at: null });
    expect(textsTo(t).some((m) => m.includes("you're all set"))).toBe(true);
  });
});

describe("sign-up and checkout pages", () => {
  const signup = { owner_name: "Maria Rivera", business_name: "Rivera Plumbing", mobile: "(512) 555-0142", email: "maria@example.com" };
  async function post(app: App, values: Record<string, string> | string, extra: Record<string, string> = {}) {
    const b = browser(app, extra);
    const token = field((await b.go("GET", "/")).body, "form_token");
    return b.go("POST", "/signup", typeof values === "string" ? `form_token=${token}&${values}` : { form_token: token, ...values });
  }

  it("won't relay a link in a name, a huge field or a repeated one", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    for (const owner_name of ["http://evil.example/prize", "evil.com", "www.evil.example", "x".repeat(5000)]) expect((await post(app, { ...signup, owner_name })).statusCode).toBe(400);
    expect((await post(app, "owner_name=a&owner_name=b&mobile=5125550142&email=a%40b.co")).statusCode).toBe(400);
    await app.close();
    const app2 = await buildServer((await createTestEnv()).ctx);
    for (const owner_name of ["J.R. O'Neil-Smith", "José Núñez"]) expect((await post(app2, { ...signup, owner_name })).statusCode).toBe(200);
    await app2.close();
  });

  it("keeps the texting disclosure shown at sign-up, and still forgets a sign-up that went nowhere", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await post(app, signup);
    await drain(t.ctx);
    const c = await t.ctx.db.query<{ kind: string; phone: string; text_shown: string }>(`SELECT kind, phone, text_shown FROM consent_records`);
    expect(c.rows[0]).toMatchObject({ kind: "sms_signup", phone: OWNER_MOBILE });
    expect(c.rows[0]?.text_shown).toContain("Msg frequency varies");
    t.clock.advance(8 * DAY);
    await purgeExpired(t.ctx);
    expect((await t.ctx.db.query(`SELECT 1 FROM accounts`)).rowCount).toBe(0);
    await app.close();
  });

  it("refuses forms sent from another website", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    expect((await post(app, signup, { "sec-fetch-site": "cross-site" })).statusCode).toBe(403);
    expect((await post(app, signup, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await post(app, signup, { origin: "https://pilot.test", "sec-fetch-site": "same-origin" })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/calls/test", headers: { "sec-fetch-site": "cross-site" } })).statusCode).toBe(403);
    // Webhooks aren't browsers and aren't affected.
    expect((await app.inject({ method: "POST", url: "/webhooks/stripe", headers: { origin: "https://x.example", "content-type": "application/json" }, payload: "{}" })).json()).toEqual({ error: "bad signature" });
    await app.close();
  });

  it("tells a returning customer their card is charged today", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const first = await createActiveAccount(t);
    const { requestCancellation } = await import("../src/services/offboarding.js");
    await requestCancellation(t.ctx, first.id, "test");
    await drain(t.ctx);
    const again = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    const b = await signIn(t, app);
    const page = await b.go("GET", "/onboarding");
    expect(page.body).toContain("your card is charged today");
    expect(page.body).not.toContain("won't be charged today");
    expect((await requireAccount(t.ctx, again.id)).billing_status).toBe("none");

    // Back from Stripe before the webhook: no second offer to pay.
    const back = await b.go("GET", "/onboarding?checkout=done&session_id=cs_test_unknown_1");
    expect(back.body).toContain("Finishing up");
    expect(back.body).not.toContain("/onboarding/billing");
    expect(String(back.headers.refresh)).toContain("url=/onboarding?checkout=done");
    await app.close();
  });

  it("a first payment that never went through leads back to checkout, not to a dead end", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", status: "incomplete_expired", trialEnd: null });
    const b = await signIn(t, app);
    expect((await b.go("GET", "/onboarding")).body).toContain("/onboarding/billing?plan=pilot");
    expect(String((await b.go("GET", "/onboarding/billing?plan=pilot")).headers.location)).toContain("mock-checkout");
    await app.close();
  });

  it("a Stripe error at checkout is explained, and a person is alerted once", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    t.mocks.billing.createCheckout = async () => {
      throw new Error("No such price: 'price_typo'");
    };
    const b = await signIn(t, app);
    for (let i = 0; i < 2; i++) {
      const res = await b.go("GET", "/onboarding/billing");
      expect(res.statusCode).toBe(503);
      expect(res.body).toContain("nothing was charged");
      expect(res.body).not.toContain("price_typo");
    }
    expect(t.mocks.alerts.sent.filter((x) => x.title.includes("Checkout failed"))).toHaveLength(1);
    await app.close();
  });

  it("a lapsed owner can still see their history, with a way to restart", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" });
    const b = await signIn(t, app);
    const page = await b.go("GET", "/history");
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Restart by Dec 16");
    expect(page.body).toContain("/onboarding/billing?plan=pilot&interval=month");
    await b.go("GET", "/onboarding/billing?plan=pilot&interval=month");
    await b.go("GET", String(new URL((await b.go("GET", "/onboarding/billing?plan=pilot")).headers.location as string).href.replace("https://pilot.test", "")));
    expect((await b.go("GET", "/history")).body).not.toContain("Your subscription has ended");
    await app.close();
  });

  it("private pages aren't cached, and session cookies are locked to this host", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await createActiveAccount(t);
    const b = await signIn(t, app);
    expect((await b.go("GET", "/history")).headers["cache-control"]).toBe("no-store");
    expect([...b.jar.keys()].filter((k) => k.includes("pp_")).every((k) => k.startsWith("__Host-"))).toBe(true);
    const out = await submit(b, "/logout");
    expect(String(out.headers["set-cookie"])).toMatch(/__Host-pp_session=;.*Path=\/.*Secure/);
    t.clock.advance(HOUR);
    await app.close();
  });
});
