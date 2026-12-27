import { describe, expect, it } from "vitest";
import { buildServer } from "../src/web/server.js";
import { createAccount } from "../src/services/accounts.js";
import { createActiveAccount, createTestEnv, drain, lastText, OWNER_MOBILE, textsTo } from "./helpers.js";

type Jar = Map<string, string>;

function browser(app: Awaited<ReturnType<typeof buildServer>>, jar: Jar = new Map()) {
  const go = async (method: "GET" | "POST", url: string, payload?: Record<string, string>) => {
    const res = await app.inject({
      method,
      url,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(payload ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      payload: payload ? new URLSearchParams(payload).toString() : undefined,
    });
    cookieFrom(res, jar);
    return res;
  };
  const follow = async (url: string) => {
    let res = await go("GET", url);
    for (let i = 0; i < 10 && res.statusCode >= 300 && res.statusCode < 400; i++) {
      const loc = String(res.headers.location);
      res = await go("GET", loc.startsWith("http") ? new URL(loc).pathname + new URL(loc).search : loc);
    }
    return res;
  };
  return { go, follow, jar };
}

const field = (body: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(body)?.[1] ?? "";

/** Sign up, then use the link from the confirmation email (sign-up never signs a browser in by itself). */
async function signUp(b: ReturnType<typeof browser>, t?: Awaited<ReturnType<typeof createTestEnv>>) {
  const home = await b.go("GET", "/");
  const res = await b.go("POST", "/signup", {
    form_token: field(home.body, "form_token"),
    owner_name: "Maria Rivera",
    business_name: "Rivera Plumbing",
    mobile: "(512) 555-0142",
    email: "maria@example.com",
    timezone: "America/New_York",
    sms_consent: "yes",
  });
  if (t) await useEmailedLink(b, t, "maria@example.com");
  return res;
}

async function useEmailedLink(b: ReturnType<typeof browser>, t: Awaited<ReturnType<typeof createTestEnv>>, to: string) {
  await drain(t.ctx);
  const mail = [...t.mocks.email.sent].reverse().find((m) => m.to === to);
  const link = /https:\/\/pilot\.test\/resume\?t=(\S+)/.exec(mail?.text ?? "")?.[1];
  if (!link) throw new Error(`no sign-in link emailed to ${to}`);
  return b.go("POST", "/resume", { t: decodeURIComponent(link) });
}

function cookieFrom(res: { headers: Record<string, unknown> }, jar: Map<string, string>) {
  const set = res.headers["set-cookie"];
  for (const c of ([] as string[]).concat((set as string | string[] | undefined) ?? [])) {
    const [pair] = c.split(";");
    const [k, v] = (pair ?? "").split("=");
    if (k) jar.set(k, v ?? "");
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

describe("web onboarding with mocks", () => {
  it("signup → trial → Google → profile → consent → texted YES → history", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const jar = new Map<string, string>();
    const go = async (method: "GET" | "POST", url: string, payload?: Record<string, string>) => {
      const res = await app.inject({ method, url, headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(payload ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, payload: payload ? new URLSearchParams(payload).toString() : undefined });
      cookieFrom(res, jar);
      return res;
    };
    const follow = async (url: string) => {
      let res = await go("GET", url);
      for (let i = 0; i < 10 && res.statusCode >= 300 && res.statusCode < 400; i++) {
        const loc = String(res.headers.location);
        res = await go("GET", loc.startsWith("http") ? new URL(loc).pathname + new URL(loc).search : loc);
      }
      return res;
    };

    expect((await go("GET", "/healthz")).statusCode).toBe(200);
    const home = await go("GET", "/");
    expect(home.body).toContain("Msg frequency varies");
    const formToken = field(home.body, "form_token");
    const bad = await go("POST", "/signup", { form_token: formToken, owner_name: "Maria Rivera", business_name: "Rivera Plumbing", mobile: "123", email: "maria@example.com" });
    expect(bad.statusCode).toBe(400);

    const s = await go("POST", "/signup", { form_token: formToken, owner_name: "Maria Rivera", business_name: "Rivera Plumbing", mobile: "(512) 555-0142", email: "maria@example.com", timezone: "America/New_York", sms_consent: "yes" });
    // Sign-up answers "check your email" and signs nobody in: the emailed link is the way into setup.
    expect(s.statusCode).toBe(200);
    expect(s.body).toContain("Check your email");
    expect(jar.get("__Host-pp_session")).toBeUndefined();
    await drain(t.ctx);
    const mail = t.mocks.email.sent.at(-1)!;
    expect(mail.to).toBe("maria@example.com");
    expect(mail.subject).toBe("Profile Pilot: confirm your email");
    const link = /https:\/\/pilot\.test\/resume\?t=(\S+)/.exec(mail.text)![1]!;
    expect((await go("POST", "/resume", { t: decodeURIComponent(link) })).statusCode).toBe(302);
    let res = await follow("/onboarding");
    expect(res.body).toContain("Start your free trial");

    res = await follow("/onboarding/billing"); // mock checkout → trialing
    expect(res.body).toContain("Connect your Google profile");

    res = await follow("/auth/google/start"); // mock Google redirects straight back
    expect(res.body).toContain("Rivera Plumbing");
    const csrf = /name="csrf" value="([^"]+)"/.exec(res.body)?.[1] ?? "";
    const loc = /name="location" value="([^"]+)"/.exec(res.body)?.[1] ?? "";
    res = await go("POST", "/onboarding/location", { csrf, location: loc });
    res = await follow("/onboarding");
    expect(res.body).toContain("I authorize Profile Pilot");
    const csrf2 = /name="csrf" value="([^"]+)"/.exec(res.body)?.[1] ?? "";
    await go("POST", "/onboarding/consent", { csrf: csrf2, consent: "yes" });
    await drain(t.ctx);
    expect((await follow("/onboarding")).body).toContain("Reply <strong>YES</strong>");
    expect(lastText(t)).toContain("Reply YES to get review drafts");
    expect(lastText(t)).toContain("Msg frequency varies");

    const { handleInboundSms } = await import("../src/services/inbound.js");
    await handleInboundSms(t.ctx, { providerId: "w1", from: OWNER_MOBILE, to: "+15555550100", text: "Yes", media: [] });
    await drain(t.ctx);
    res = await follow("/onboarding");
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("History");
    await app.close();
  });

  it("rejects unsigned webhooks", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    expect((await app.inject({ method: "POST", url: "/webhooks/telnyx", payload: { data: {} } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/webhooks/google-pubsub", payload: { message: {} } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/webhooks/stripe", payload: {} })).statusCode).toBe(400);
    await app.close();
  });

  it("turns a Pub/Sub push into a review job", async () => {
    const t = await createTestEnv();
    const { createActiveAccount } = await import("./helpers.js");
    await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    const app = await buildServer(t.ctx);
    const data = Buffer.from(JSON.stringify({ type: "NEW_REVIEW", review: r.name })).toString("base64");
    const res = await app.inject({ method: "POST", url: "/webhooks/google-pubsub", headers: { authorization: "Bearer dev-pubsub-token" }, payload: { message: { data, messageId: "m1" } } });
    expect(res.statusCode).toBe(204);
    await drain(t.ctx);
    expect(lastText(t)).toContain("New 5-star review from Sam C.");
    await app.close();
  });

  it("refuses a sign-up posted from another site (no form token)", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const res = await app.inject({
      method: "POST",
      url: "/signup",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ owner_name: "X", mobile: "(512) 555-0142", email: "x@example.com" }).toString(),
    });
    expect(res.statusCode).toBe(400);
    expect((await t.ctx.db.query(`SELECT 1 FROM accounts`)).rowCount).toBe(0);
    await app.close();
  });

  it("finishes Google sign-in only in the browser that started it", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const attacker = browser(app);
    const start = await attacker.go("GET", "/login/google");
    const callback = String(start.headers.location);
    // The attacker sends the callback link to a victim, whose browser has no binding cookie.
    const victim = browser(app);
    const res = await victim.go("GET", new URL(callback).pathname + new URL(callback).search);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("start sign-in again");
    expect(victim.jar.get("__Host-pp_session")).toBeUndefined();
    await app.close();
  });

  it("signing out ends the session everywhere, and needs the CSRF token", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const laptop = browser(app);
    await signUp(laptop, t);
    const phone = browser(app, new Map(laptop.jar)); // same cookie on a second device
    expect((await phone.follow("/onboarding")).body).toContain("Start your free trial");

    // A cross-site POST without the token doesn't sign anyone out of the account.
    await app.inject({ method: "POST", url: "/logout", headers: { cookie: `__Host-pp_session=${laptop.jar.get("__Host-pp_session")}` } });
    const a = await t.ctx.db.query<{ session_version: number }>(`SELECT session_version FROM accounts`);
    expect(a.rows[0]?.session_version).toBe(0);

    await t.ctx.db.query(`UPDATE accounts SET session_version = session_version + 1`); // what /logout does with a valid token
    expect((await phone.follow("/onboarding")).body).toContain("Email me a sign-in link");
    await app.close();
  });

  it("serves terms and privacy, and sends security headers", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const terms = await app.inject({ method: "GET", url: "/terms" });
    expect(terms.body).toContain("Message frequency varies");
    expect(terms.body).toContain("help@example.com");
    expect(terms.headers["x-frame-options"]).toBe("DENY");
    expect(String(terms.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
    const privacy = await app.inject({ method: "GET", url: "/privacy" });
    expect(privacy.body).toContain("No mobile information will be sold or shared with third parties for promotional or marketing purposes.");
    await app.close();
  });

  it("starts checkout only once, and the mock checkout only for the signed-in account", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const b = browser(app);
    await signUp(b, t);
    await b.follow("/onboarding/billing");
    expect(t.mocks.billing.checkouts).toHaveLength(1);
    await b.follow("/onboarding/billing");
    expect(t.mocks.billing.checkouts).toHaveLength(1);

    const other = browser(app);
    const acct = await t.ctx.db.query<{ id: string }>(`SELECT id FROM accounts`);
    expect((await other.go("GET", `/dev/mock-checkout?account=${acct.rows[0]!.id}`)).statusCode).toBe(404);
    await app.close();
  });

  it("refuses to run mock adapters in production", async () => {
    const { loadConfig } = await import("../src/config.js");
    expect(() => loadConfig({ NODE_ENV: "production", DATABASE_URL: "postgres://x", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"), SESSION_SECRET: "s".repeat(40), PUBLIC_BASE_URL: "https://pilot.example" })).toThrow(/cannot run mock adapters/);
    expect(() => loadConfig({ ADAPTER_MODE: "mock", SMS_MODE: "live", TELNYX_API_KEY: "k", TELNYX_PUBLIC_KEY: "p" })).toThrow(/TOKEN_ENCRYPTION_KEY/);
  });
});

/** Sign up and get as far as "Check your phone". */
async function toTextingStep(b: ReturnType<typeof browser>, t: Awaited<ReturnType<typeof createTestEnv>>) {
  await signUp(b, t);
  await b.follow("/onboarding/billing");
  let res = await b.follow("/auth/google/start");
  const loc = field(res.body, "location");
  if (loc) {
    await b.go("POST", "/onboarding/location", { csrf: field(res.body, "csrf"), location: loc });
    res = await b.follow("/onboarding");
  }
  await b.go("POST", "/onboarding/consent", { csrf: field(res.body, "csrf"), consent: "yes" });
  await drain(t.ctx);
  return b.follow("/onboarding");
}

describe("pages: UI audit", () => {
  it("shows a real page for unknown addresses, and JSON for API callers", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const htmlRes = await app.inject({ method: "GET", url: "/no-such-page", headers: { accept: "text/html" } });
    expect(htmlRes.statusCode).toBe(404);
    expect(htmlRes.headers["content-type"]).toContain("text/html");
    expect(htmlRes.body).toContain("Page not found");
    const api = await app.inject({ method: "POST", url: "/no-such-page" });
    expect(api.statusCode).toBe(404);
    expect(api.json()).toEqual({ error: "not found" });
    await app.close();
  });

  it("styles links and focus so they're visible in dark mode and by keyboard", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const res = await app.inject({ method: "GET", url: "/resume?t=nope" });
    expect(res.body).toContain("a{color:var(--accent)}");
    expect(res.body).toContain(":focus-visible");
    expect(res.body).toContain('name="viewport"');
    await app.close();
  });

  it("texting step: readable number, resend after a short wait, and fixing a mistyped mobile", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const b = browser(app);
    let res = await toTextingStep(b, t);
    expect(res.body).toContain("(555) 555-0100");
    expect(res.body).not.toContain("+15555550100");
    expect(textsTo(t)).toHaveLength(1);

    // Straight away: asked to wait, nothing sent.
    await b.go("POST", "/onboarding/resend", { csrf: field(res.body, "csrf") });
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(1);
    expect((await b.follow("/onboarding?error=wait")).body).toContain("Texts can take a minute");

    // Three minutes later: sent again.
    t.clock.advance(3 * 60_000);
    res = await b.follow("/onboarding");
    const again = await b.go("POST", "/onboarding/resend", { csrf: field(res.body, "csrf") });
    expect(String(again.headers.location)).toContain("sent=1");
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(2);

    // A mistyped number: the prompt goes to the corrected one.
    res = await b.follow("/onboarding");
    await b.go("POST", "/onboarding/mobile", { csrf: field(res.body, "csrf"), mobile: "512-555-0199", sms_consent: "yes" });
    await drain(t.ctx);
    expect(textsTo(t, "+15125550199")).toHaveLength(1);
    expect(lastText(t, "+15125550199")).toContain("Reply YES");
    const a = await t.ctx.db.query<{ mobile: string }>(`SELECT mobile FROM accounts`);
    expect(a.rows[0]?.mobile).toBe("+15125550199");

    // Without the CSRF token nothing changes.
    await b.go("POST", "/onboarding/mobile", { mobile: "512-555-0177" });
    expect((await t.ctx.db.query<{ mobile: string }>(`SELECT mobile FROM accounts`)).rows[0]?.mobile).toBe("+15125550199");
    await app.close();
  });

  it("won't move setup onto a number that already has an account, and caps texts a day", async () => {
    const t = await createTestEnv();
    const other = await createActiveAccount(t, { mobile: "+15125550111" });
    await t.ctx.db.query(`UPDATE accounts SET google_location_id = 'another-profile' WHERE id = $1`, [other.id]);
    const app = await buildServer(t.ctx);
    const b = browser(app);
    let res = await toTextingStep(b, t);
    await b.go("POST", "/onboarding/mobile", { csrf: field(res.body, "csrf"), mobile: "(512) 555-0111" });
    expect(textsTo(t, "+15125550111")).toHaveLength(0);
    expect((await b.follow("/onboarding?error=taken")).body).toContain("already has an account");

    for (let i = 0; i < 4; i++) {
      t.clock.advance(5 * 60_000);
      res = await b.follow("/onboarding");
      await b.go("POST", "/onboarding/resend", { csrf: field(res.body, "csrf") });
    }
    await drain(t.ctx);
    expect(textsTo(t).length).toBeLessThanOrEqual(4); // first prompt + at most 3 resends
    await app.close();
  });

  it("one business profile can't be run by two accounts", async () => {
    const t = await createTestEnv();
    const first = await createActiveAccount(t, { mobile: "+15125550111" });
    const second = await createAccount(t.ctx, { ownerName: "Sam", mobile: "+15125550122", email: "sam@example.com" });
    const { selectLocation } = await import("../src/services/onboarding.js");
    await expect(selectLocation(t.ctx, second.id, t.mocks.google.locations[0]!)).rejects.toThrow("already connected to another");
    // The owner of the profile can still pick it again.
    await selectLocation(t.ctx, first.id, t.mocks.google.locations[0]!);

    // Through the web: a clear page, not a crash.
    const app = await buildServer(t.ctx);
    const b = browser(app);
    await signUp(b, t);
    await b.follow("/onboarding/billing");
    let res = await b.follow("/auth/google/start");
    const loc = field(res.body, "location");
    if (loc) res = await b.go("POST", "/onboarding/location", { csrf: field(res.body, "csrf"), location: t.mocks.google.locations[0]!.locationId });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.body).toContain("already connected to another Profile Pilot account");
    await app.close();
  });

  it("location picker: a Google outage and an account with no profiles get clear pages", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const b = browser(app);
    await signUp(b, t);
    await b.follow("/onboarding/billing");
    const saved = [...t.mocks.google.locations];
    t.mocks.google.locations.splice(0); // no profiles at all
    let res = await b.follow("/auth/google/start");
    expect(res.body).toContain("doesn&#39;t manage any business profiles");

    t.mocks.google.locations.push(...saved, { accountName: "accounts/1001", locationId: "2003", title: "Rivera Plumbing North" });
    res = await b.follow("/auth/google/start");
    expect(res.body).toContain("Rivera Plumbing North"); // two profiles: the picker
    const orig = t.mocks.google.listLocations.bind(t.mocks.google);
    t.mocks.google.listLocations = async () => {
      throw new Error("503 from Google");
    };
    res = await b.follow("/onboarding");
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain("load your Google profiles just now");
    t.mocks.google.listLocations = orig;
    await app.close();
  });

  it("history: local 12-hour times, plain billing words, real photo count, banners for STOP and failed payment", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET timezone = 'Asia/Kolkata' WHERE id = $1`, [a.id]);
    for (let i = 0; i < 25; i++) {
      await t.ctx.db.query(`INSERT INTO photos (account_id, status, caption, created_at, posted_at) VALUES ($1, 'posted', 'job', $2, $2)`, [a.id, new Date(t.clock.now().getTime() - i * 60_000)]);
    }
    await t.ctx.db.query(`INSERT INTO messages (account_id, direction, kind, body, created_at) VALUES ($1, 'in', 'owner_text', 'hi', $2)`, [a.id, t.clock.now()]);
    const app = await buildServer(t.ctx);
    const { hmac } = await import("../src/lib/crypto.js");
    const value = `${a.id}.0.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
    const cookie = `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`;
    let res = await app.inject({ method: "GET", url: "/history", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("25 photos posted");
    expect(res.body).toMatch(/Free trial/);
    expect(res.body).not.toContain("trialing");
    // T0 is 15:00 UTC = 8:30 PM in India; the half hour must survive.
    expect(res.body).toContain("8:30 PM");
    expect(res.body).toContain("(555) 555-0100");
    expect(res.body).toContain('href="/account/cancel"');
    expect(res.body).not.toContain("confirm(");

    await t.ctx.db.query(`UPDATE accounts SET billing_status = 'past_due', sms_opted_out_at = $2, offboard_at = $3 WHERE id = $1`, [a.id, t.clock.now(), new Date(t.clock.now().getTime() + 3 * 86400_000)]);
    res = await app.inject({ method: "GET", url: "/history", headers: { cookie } });
    expect(res.body).toContain("You texted STOP");
    expect(res.body).toContain("text START to (555) 555-0100");
    expect(res.body).toContain("Your last payment didn't go through");
    expect(res.body).toContain("Payment overdue");

    const confirm = await app.inject({ method: "GET", url: "/account/cancel", headers: { cookie } });
    expect(confirm.body).toContain("Cancel Profile Pilot?");
    expect(confirm.body).toContain('action="/account/cancel"');
    await app.close();
  });
});
