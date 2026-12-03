import { describe, expect, it } from "vitest";
import { buildServer } from "../src/web/server.js";
import { createTestEnv, drain, lastText, OWNER_MOBILE } from "./helpers.js";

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

async function signUp(b: ReturnType<typeof browser>) {
  const home = await b.go("GET", "/");
  return b.go("POST", "/signup", {
    form_token: field(home.body, "form_token"),
    owner_name: "Maria Rivera",
    business_name: "Rivera Plumbing",
    mobile: "(512) 555-0142",
    email: "maria@example.com",
    timezone: "America/New_York",
  });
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

    const s = await go("POST", "/signup", { form_token: formToken, owner_name: "Maria Rivera", business_name: "Rivera Plumbing", mobile: "(512) 555-0142", email: "maria@example.com", timezone: "America/New_York" });
    expect(s.statusCode).toBe(302);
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
    const start = await attacker.go("GET", "/login");
    const callback = String(start.headers.location);
    // The attacker sends the callback link to a victim, whose browser has no binding cookie.
    const victim = browser(app);
    const res = await victim.go("GET", new URL(callback).pathname + new URL(callback).search);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("start sign-in again");
    expect(victim.jar.get("pp_session")).toBeUndefined();
    await app.close();
  });

  it("signing out ends the session everywhere, and needs the CSRF token", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const laptop = browser(app);
    await signUp(laptop);
    const phone = browser(app, new Map(laptop.jar)); // same cookie on a second device
    expect((await phone.follow("/onboarding")).body).toContain("Start your free trial");

    // A cross-site POST without the token doesn't sign anyone out of the account.
    await app.inject({ method: "POST", url: "/logout", headers: { cookie: `pp_session=${laptop.jar.get("pp_session")}` } });
    const a = await t.ctx.db.query<{ session_version: number }>(`SELECT session_version FROM accounts`);
    expect(a.rows[0]?.session_version).toBe(0);

    await t.ctx.db.query(`UPDATE accounts SET session_version = session_version + 1`); // what /logout does with a valid token
    expect((await phone.follow("/onboarding")).body).toContain("Your Google profile, run by text");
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
    expect(privacy.body).toContain("never shared with third parties for their marketing");
    await app.close();
  });

  it("starts checkout only once, and the mock checkout only for the signed-in account", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const b = browser(app);
    await signUp(b);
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
