import { describe, expect, it } from "vitest";
import { LiveGoogle } from "../src/adapters/google-live.js";
import { createContext, silentLogger } from "../src/context.js";
import { enqueue } from "../src/queue/queue.js";
import { getAccount, googleAccessToken } from "../src/services/accounts.js";
import { createActiveAccount, createTestEnv, drain, type TestEnv, textsTo } from "./helpers.js";

/** Google as seen from the live adapter: `good` is the only access token it accepts. */
function fakeGoogle(opts: { good: string; refresh: () => { status: number; body: object } }) {
  const calls: string[] = [];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(url));
    if (u.pathname === "/token") {
      calls.push("refresh");
      const r = opts.refresh();
      return new Response(JSON.stringify(r.body), { status: r.status });
    }
    const token = new Headers(init.headers).get("authorization");
    calls.push(`${init.method} ${token}`);
    if (token !== `Bearer ${opts.good}`) return new Response(`{"error":{"code":401,"status":"UNAUTHENTICATED"}}`, { status: 401 });
    return new Response(`{"reviews":[]}`, { status: 200 });
  }) as typeof fetch;
  return { calls, adapter: new LiveGoogle("id", "secret", "projects/p/topics/t", f) };
}

function live(t: TestEnv, google: LiveGoogle) {
  return createContext({ config: t.ctx.config, db: t.ctx.db, clock: t.clock, log: silentLogger, adapters: { ...t.ctx.adapters, google } });
}

const granted = (token: string) => () => ({ status: 200, body: { access_token: token, expires_in: 3600 } });

describe("an access token Google stops accepting early", () => {
  it("is replaced at once, the call is asked again once, and the new token is kept", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const g = fakeGoogle({ good: "access-new", refresh: granted("access-new") });
    const ctx = live(t, g.adapter);
    const token = await googleAccessToken(ctx, a);
    expect(token).toBe("access-1");
    await expect(ctx.adapters.google.listReviews(token, "accounts/1001", "2002")).resolves.toMatchObject({ reviews: [] });
    expect(g.calls).toEqual(["GET Bearer access-1", "refresh", "GET Bearer access-new"]);
    // The next call in the same job still holds the old one: no second refresh.
    await ctx.adapters.google.listReviews(token, "accounts/1001", "2002");
    expect(g.calls.filter((c) => c === "refresh")).toHaveLength(1);
    expect(await googleAccessToken(ctx, (await getAccount(ctx, a.id))!)).toBe("access-new");
  });

  it("doesn't loop when the new token is refused too", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const g = fakeGoogle({ good: "never", refresh: granted("access-new") });
    const ctx = live(t, g.adapter);
    const token = await googleAccessToken(ctx, a);
    await expect(ctx.adapters.google.listReviews(token, "accounts/1001", "2002")).rejects.toMatchObject({ status: 401 });
    expect(g.calls).toEqual(["GET Bearer access-1", "refresh", "GET Bearer access-new"]);
    expect((await getAccount(ctx, a.id))!.google_disconnected_at).toBeNull();
  });

  it("still finds out when the owner really took our access away, and tells them once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const g = fakeGoogle({ good: "never", refresh: () => ({ status: 400, body: { error: "invalid_grant" } }) });
    const ctx = live(t, g.adapter);
    await enqueue(ctx, "review.reconcile", { accountId: a.id });
    await drain(ctx);
    const after = (await getAccount(ctx, a.id))!;
    expect(after.google_disconnected_at).not.toBeNull();
    expect(after.google_refresh_token_enc).toBeNull();
    expect(textsTo(t).filter((x) => x.includes("lost access to your Google profile"))).toHaveLength(1);
    expect(g.calls).toEqual(["GET Bearer access-1", "refresh"]);
  });

  it("leaves other errors alone", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    let calls = 0;
    const f = (async () => (calls++, new Response("{}", { status: 403 }))) as unknown as typeof fetch;
    const ctx = live(t, new LiveGoogle("id", "secret", "t", f));
    await expect(ctx.adapters.google.listReviews(await googleAccessToken(ctx, a), "accounts/1001", "2002")).rejects.toMatchObject({ status: 403 });
    expect(calls).toBe(1);
  });
});
