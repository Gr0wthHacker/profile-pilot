import { describe, expect, it } from "vitest";
import { buildServer } from "../src/web/server.js";
import { createTestEnv, drain, lastText, OWNER_MOBILE } from "./helpers.js";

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
    const bad = await go("POST", "/signup", { owner_name: "Maria Rivera", business_name: "Rivera Plumbing", mobile: "123", email: "maria@example.com" });
    expect(bad.statusCode).toBe(400);

    const s = await go("POST", "/signup", { owner_name: "Maria Rivera", business_name: "Rivera Plumbing", mobile: "(512) 555-0142", email: "maria@example.com", timezone: "America/New_York" });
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
    expect(lastText(t)).toContain("Reply YES to get your Monday report");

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
});
