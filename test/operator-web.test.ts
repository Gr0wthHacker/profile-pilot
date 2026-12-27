import { describe, expect, it } from "vitest";
import { hmac } from "../src/lib/crypto.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { drain, schedulerTick } from "../src/queue/worker.js";
import { logInbound, sendToOwner } from "../src/services/messaging.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { OPS_SESSION_MS } from "../src/web/operator.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { recordAddressEvent } from "../src/services/delivery.js";
import { requestMobileChange } from "../src/services/details.js";
import { checkIn } from "../src/services/health.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, ownerTexts, type TestEnv } from "./helpers.js";

const OPERATOR = "founder@example.com";
const ops = (env: Record<string, string> = {}) => createTestEnv({ OPERATOR_EMAILS: `${OPERATOR}, second@example.com`, ...env });

type App = Awaited<ReturnType<typeof buildServer>>;

/** A browser: keeps cookies with their paths and sends only the ones that belong to the page asked for. */
function browser(app: App) {
  const jar = new Map<string, { value: string; path: string }>();
  const go = async (method: "GET" | "POST", url: string, form?: Record<string, string>, headers: Record<string, string> = {}) => {
    const path = url.split("?")[0]!;
    const cookie = [...jar].filter(([, c]) => path.startsWith(c.path)).map(([k, c]) => `${k}=${c.value}`).join("; ");
    const res = await app.inject({
      method,
      url,
      headers: { cookie, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...headers },
      payload: form ? new URLSearchParams(form).toString() : undefined,
    });
    for (const c of ([] as string[]).concat(res.headers["set-cookie"] ?? [])) {
      const [pair, ...attrs] = c.split(";").map((x) => x.trim());
      const eq = pair!.indexOf("=");
      const value = pair!.slice(eq + 1);
      const at = attrs.find((x) => x.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
      if (value) jar.set(pair!.slice(0, eq), { value, path: at });
      else jar.delete(pair!.slice(0, eq));
    }
    return res;
  };
  return { go, jar };
}

async function signIn(t: TestEnv, b: ReturnType<typeof browser>, identity: { sub: string; email: string; emailVerified?: boolean } = { sub: "op-1", email: OPERATOR, emailVerified: true }, next = "") {
  t.mocks.google.identity = identity;
  const start = await b.go("GET", `/ops/login${next}`);
  expect(start.statusCode).toBe(302);
  const back = new URL(String(start.headers.location));
  return b.go("GET", back.pathname + back.search);
}

const csrf = (body: string) => /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? "";

/** Signs in through Google, for a session from a real page, and returns its form token. */
async function operatorBrowser(t: TestEnv, app: App) {
  const b = browser(app);
  expect((await signIn(t, b)).statusCode).toBe(200);
  const home = await b.go("GET", "/ops");
  expect(home.statusCode).toBe(200);
  return { b, token: csrf(home.body) };
}

async function customerCookie(t: TestEnv, accountId: string): Promise<string> {
  const a = await requireAccount(t.ctx, accountId);
  const value = `${a.id}.${a.session_version}.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
  return `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`;
}

async function failJob(t: TestEnv, accountId: string, error = "socket hang up"): Promise<string> {
  const id = (await enqueue(t.ctx, "google.enable_notifications", { accountId }))!;
  await t.ctx.db.query(`UPDATE jobs SET status = 'failed', attempts = 5, last_error = $2, finished_at = $3 WHERE id = $1`, [id, error, t.clock.now()]);
  return id;
}

/** Every console route, with real ids where one is needed. */
function routes(accountId: string, jobId: string): Array<["GET" | "POST", string]> {
  const actions = ["resend-setup", "sign-in-email", "clear-dispute", "extend-trial", "hold", "unhold", "close"];
  return [
    ["GET", "/ops"],
    ["GET", "/ops/customers"],
    ["GET", "/ops/customers?q=maria"],
    ["GET", `/ops/customers/${accountId}`],
    ["GET", "/ops/jobs"],
    ["GET", `/ops/jobs/${jobId}/retry`],
    ["GET", "/ops/audit"],
    ["GET", "/ops/setup"],
    ["POST", "/ops/setup"],
    ...actions.map((a): ["GET", string] => ["GET", `/ops/customers/${accountId}/${a}`]),
    ...actions.map((a): ["POST", string] => ["POST", `/ops/customers/${accountId}/${a}`]),
    ["POST", `/ops/jobs/${jobId}/retry`],
    ["POST", "/ops/logout"],
  ];
}

const form = { reason: "testing the door", days: "7", word: "CLOSE", from: "" };
const snapshot = async (t: TestEnv) => ({
  accounts: (await t.ctx.db.query(`SELECT * FROM accounts ORDER BY id`)).rows,
  jobs: (await t.ctx.db.query(`SELECT id, status FROM jobs ORDER BY id`)).rows,
  audit: Number((await t.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM operator_audit`)).rows[0]!.n),
  emails: t.mocks.email.sent.length,
});

describe("operator console: who gets in", () => {
  it("doesn't exist without OPERATOR_EMAILS", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const job = await failJob(t, a.id);
    for (const [method, url] of [...routes(a.id, job), ["GET", "/ops/login"] as const]) {
      const res = await app.inject({ method, url, headers: { accept: "text/html", ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, payload: method === "POST" ? new URLSearchParams(form).toString() : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    // Even a cookie signed for a console that was once on.
    const value = `${Buffer.from(OPERATOR).toString("base64url")}.${t.clock.now().getTime()}`;
    const res = await app.inject({ method: "GET", url: "/ops", headers: { cookie: `__Host-pp_ops=${value}.${hmac(t.ctx.sessionSecret, `ops_session:${value}`)}` } });
    expect(res.statusCode).toBe(404);
  });

  it("shows nothing and does nothing when signed out, or signed in as a customer, on every route", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const job = await failJob(t, a.id);
    const before = await snapshot(t);
    const asCustomer = await customerCookie(t, a.id);
    expect((await app.inject({ method: "GET", url: "/history", headers: { cookie: asCustomer } })).statusCode).toBe(200); // the customer session itself is good
    // A customer's cookie value under the console's name must not work either.
    const renamed = asCustomer.replace("__Host-pp_session=", "__Host-pp_ops=");
    for (const [method, url] of routes(a.id, job)) {
      for (const cookie of ["", asCustomer, renamed]) {
        const res = await app.inject({ method, url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: method === "POST" ? new URLSearchParams({ ...form, csrf: "x" }).toString() : undefined });
        expect(res.statusCode, `${method} ${url} with ${cookie.slice(0, 10)}`).toBe(401);
        expect(res.body).not.toContain("Rivera");
        expect(res.headers["x-robots-tag"]).toContain("noindex");
        expect(res.headers["cache-control"]).toBe("no-store");
      }
    }
    expect(await snapshot(t)).toEqual(before);
  });

  it("refuses the wrong Google account, an unverified email, and one that only looks alike", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const refused = [
      { sub: "x", email: "owner@example.com", emailVerified: true },
      { sub: "x", email: OPERATOR, emailVerified: false },
      { sub: "x", email: OPERATOR }, // Google said nothing about it
      { sub: "x", email: `x${OPERATOR}`, emailVerified: true },
      { sub: "x", email: `${OPERATOR}.evil.com`, emailVerified: true },
      { sub: "x", email: "", emailVerified: true },
    ];
    for (const identity of refused) {
      const b = browser(app);
      const res = await signIn(t, b, identity);
      expect(res.statusCode, JSON.stringify(identity)).toBe(403);
      expect(b.jar.has("__Host-pp_ops")).toBe(false);
      expect((await b.go("GET", "/ops")).statusCode).toBe(401);
    }
    expect((await t.ctx.db.query(`SELECT 1 FROM operator_audit`)).rowCount).toBe(0);
    // Capital letters are the same address.
    expect((await signIn(t, browser(app), { sub: "x", email: "Founder@Example.com", emailVerified: true })).statusCode).toBe(200);
  });

  it("a customer's sign-in never opens the console, and an operator's never opens a customer account", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    // The founder is also a customer with the same Google account.
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET google_sub = 'op-1' WHERE id = $1`, [a.id]);
    const b = browser(app);
    await signIn(t, b);
    expect(b.jar.has("__Host-pp_session")).toBe(false);

    const c = browser(app);
    const start = await c.go("GET", "/login/google");
    const back = new URL(String(start.headers.location));
    expect((await c.go("GET", back.pathname + back.search)).headers.location).toBe("/history");
    expect(c.jar.has("__Host-pp_ops")).toBe(false);
    expect((await c.go("GET", "/ops")).statusCode).toBe(401);
  });

  it("must finish in the browser that started it, once", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    t.mocks.google.identity = { sub: "op-1", email: OPERATOR, emailVerified: true };
    const mine = browser(app);
    const start = await mine.go("GET", "/ops/login");
    const back = new URL(String(start.headers.location));
    expect((await browser(app).go("GET", back.pathname + back.search)).statusCode).toBe(400); // someone else's browser
    expect((await mine.go("GET", back.pathname + back.search)).statusCode).toBe(400); // and the state is spent
  });

  it("uses a strict, short-lived cookie of its own, and leaves Google's site with a page, not a redirect", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const b = browser(app);
    const res = await signIn(t, b);
    const cookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []).find((c) => c.startsWith("__Host-pp_ops="))!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toMatch(/Path=\/(?:;|$)/); // what the __Host- prefix asks for
    expect(cookie).toContain("Max-Age=43200");
    // A redirect here would reach /ops without the Strict cookie, and the operator would look signed out.
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`http-equiv="refresh" content="0;url=/ops"`);
    // The same when a link in an email or a chat opens the console: ask again from our own page, once.
    const linked = await browser(app).go("GET", "/ops/jobs", undefined, { "sec-fetch-site": "cross-site" });
    expect(linked.body).toContain(`content="0;url=/ops/jobs"`);
    expect((await browser(app).go("GET", "/ops/jobs", undefined, { "sec-fetch-site": "same-origin" })).statusCode).toBe(401);
  });

  it("returns to the page asked for, but only to a console page", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    expect((await signIn(t, browser(app), undefined, "?next=/ops/jobs")).body).toContain("url=/ops/jobs");
    for (const bad of ["https://evil.example", "//evil.example", "/ops/../login", "/ops/customers/x\"><script>"]) {
      expect((await signIn(t, browser(app), undefined, `?next=${encodeURIComponent(bad)}`)).body).toContain(`url=/ops"`);
    }
  });

  it("ends after 12 hours, when the email comes off the list, on sign-out everywhere, and for a changed cookie", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const { b, token } = await operatorBrowser(t, app);
    const other = (await operatorBrowser(t, app)).b;

    const good = b.jar.get("__Host-pp_ops")!;
    const [who, at, sig] = good.value.split(".") as [string, string, string];
    for (const bad of [`${Buffer.from("second@example.com").toString("base64url")}.${at}.${sig}`, `${who}.${Number(at) + 1}.${sig}`, `${who}.${at}.${sig}x`, `${good.value}.x`, "a.b.c"]) {
      expect((await app.inject({ method: "GET", url: "/ops", headers: { cookie: `__Host-pp_ops=${bad}` } })).statusCode).toBe(401);
    }

    const list = t.ctx.config.operatorEmails;
    t.ctx.config.operatorEmails = ["second@example.com"];
    expect((await b.go("GET", "/ops")).statusCode).toBe(401);
    t.ctx.config.operatorEmails = list;
    expect((await b.go("GET", "/ops")).statusCode).toBe(200);

    t.clock.advance(1000);
    expect((await b.go("POST", "/ops/logout", { csrf: token })).statusCode).toBe(200);
    expect((await other.go("GET", "/ops")).statusCode).toBe(401); // the other device too
    t.clock.advance(1000);
    const again = (await operatorBrowser(t, app)).b;
    t.clock.advance(OPS_SESSION_MS - 1000);
    expect((await again.go("GET", "/ops")).statusCode).toBe(200);
    t.clock.advance(1001);
    expect((await again.go("GET", "/ops")).statusCode).toBe(401);
  });

  it("changes nothing on a POST without this session's form token", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const job = await failJob(t, a.id);
    const { b } = await operatorBrowser(t, app);
    t.clock.advance(5);
    const { token: othersToken } = await operatorBrowser(t, app);
    const before = await snapshot(t);
    for (const [method, url] of routes(a.id, job).filter(([m]) => m === "POST")) {
      for (const bad of [{}, { csrf: "" }, { csrf: "nope" }, { csrf: othersToken }]) {
        expect((await b.go(method, url, { ...form, ...(bad as Record<string, string>) })).statusCode, url).toBe(403);
      }
    }
    expect(await snapshot(t)).toEqual(before);
    expect((await b.go("GET", "/ops")).statusCode).toBe(200); // still signed in
  });

  it("limits sign-in attempts from one network", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const codes = [];
    for (let i = 0; i < 21; i++) codes.push((await browser(app).go("GET", "/ops/login")).statusCode);
    expect(codes.slice(0, 20).every((c) => c === 302)).toBe(true);
    expect(codes[20]).toBe(429);
  });
});

describe("operator console: pages", () => {
  it("never prints a token, a key or a card number, whatever ended up in the database", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const secrets = ["4242 4242 4242 4242", "4111111111111111", "sk_live_abcdefgh12345678", "ya29.a0AfH6SMBxyz-token", "1//0gRefreshTokenValue", "whsec_9f8e7d6c5b4a", "AIzaSyA1234567890abcdefghijklmnopq", "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl", "X9f8K2m4Q7w1Z3r5T6y8U0i2O4p6A8s1", "SIGNEDLINKVALUE"];
    await logInbound(t.ctx, a.id, { providerId: "in-secret", body: `my card is ${secrets[0]} exp 12/29, or ${secrets[1]}`, mediaCount: 0, kind: "owner_text" });
    const error = `Provider said no: Bearer ${secrets[3]} key ${secrets[2]} ${secrets[4]} ${secrets[5]} ${secrets[6]} ${secrets[7]} ${secrets[8]} https://x.test/resume?t=${secrets[9]} for +15125550142 maria@example.com`;
    const job = await failJob(t, a.id, error);
    await t.ctx.db.query(`UPDATE accounts SET resume_nonce = 'nonce-value-123456' WHERE id = $1`, [a.id]);
    await t.ctx.db.query(`INSERT INTO messages (account_id, direction, kind, body, status, error, created_at) VALUES ($1, 'out', 'info', 'hello there', 'failed', $2, $3)`, [a.id, error, t.clock.now()]);
    await t.ctx.db.query(`INSERT INTO photos (account_id, source_url, storage_key, status, error, created_at) VALUES ($1, 'https://media.test/secret-photo-link', 'photos/secret-key', 'failed', $2, $3)`, [a.id, error, t.clock.now()]);
    const full = await requireAccount(t.ctx, a.id);

    const { b } = await operatorBrowser(t, app);
    const pages: string[] = [];
    for (const [, url] of routes(a.id, job).filter(([m]) => m === "GET")) {
      const res = await b.go("GET", url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers["x-robots-tag"]).toContain("noindex");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(res.body).not.toContain("<script");
      pages.push(res.body);
    }
    const all = pages.join("\n");
    expect(all).toContain("Provider said no"); // the error itself is shown
    expect(all).toContain("my card is [number removed]");
    for (const s of [...secrets, full.google_refresh_token_enc!, full.google_access_token_enc!, "refresh-1", "access-1", "nonce-value-123456", "secret-photo-link", "photos/secret-key", t.ctx.sessionSecret]) {
      expect(all, s).not.toContain(s);
    }
    // An error is read out of context: whose number it was belongs to the customer page, not the failed jobs list.
    const jobs = (await b.go("GET", "/ops/jobs")).body;
    expect(jobs).not.toContain("5125550142");
    expect(jobs).not.toContain("maria@example.com");
  });

  it("escapes everything a customer typed", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createAccount(t.ctx, { ownerName: "Maria", businessName: "Rivera", mobile: "(512) 555-0142", email: "maria@example.com" });
    // The sign-up form refuses names like these. The console must not rely on that.
    await t.ctx.db.query(`UPDATE accounts SET owner_name = '<img src=x onerror=alert(1)>', business_name = '"><script>alert(2)</script>' WHERE id = $1`, [a.id]);
    await logInbound(t.ctx, a.id, { providerId: "in-x", body: "<b>hi</b>", mediaCount: 0, kind: "owner_text" });
    const { b } = await operatorBrowser(t, app);
    for (const url of ["/ops", "/ops/customers", `/ops/customers?q=${encodeURIComponent(`"><script>`)}`, `/ops/customers/${a.id}`, `/ops/customers/${a.id}/close`, "/ops/audit"]) {
      const { body } = await b.go("GET", url);
      expect(body).not.toMatch(/<script|<img|<b>hi/);
    }
  });

  it("records every look at a customer, every search, and every sign-in", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const { b } = await operatorBrowser(t, app);
    await b.go("GET", `/ops/customers/${a.id}`);
    await b.go("GET", "/ops/customers?q=5125550142");
    const log = (await t.ctx.db.query<{ operator: string; action: string; account_id: string | null; detail: string | null }>(`SELECT operator, action, account_id, detail FROM operator_audit ORDER BY action`)).rows;
    expect(log).toEqual([
      { operator: OPERATOR, action: "searched", account_id: null, detail: "1 result" }, // not what was typed
      { operator: OPERATOR, action: "signed_in", account_id: null, detail: null },
      { operator: OPERATOR, action: "viewed", account_id: a.id, detail: null },
    ]);
    const page = await b.go("GET", "/ops/audit");
    expect(page.body).toContain("Viewed a customer");
    expect(page.body).toContain("Rivera Plumbing");
  });

  it("shows a customer's history, with old Google content gone even if the purge is late", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    await sendToOwner(t.ctx, a, { kind: "review_prompt", body: "New 5-star review from Sam C", containsApiContent: true });
    await drain(t.ctx);
    await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at) VALUES ($1, 'r1', 5, 'Thanks Sam!', 'awaiting', $2)`, [a.id, t.clock.now()]);
    await t.ctx.db.query(`INSERT INTO calls (account_id, call_control_id, caller, status, caller_name, summary, started_at, ended_at) VALUES ($1, 'c1', '+15125559876', 'processed', 'Pat Caller', 'burst pipe', $2, $2)`, [a.id, t.clock.now()]);
    const { b } = await operatorBrowser(t, app);
    const page = (await b.go("GET", `/ops/customers/${a.id}`)).body;
    expect(page).toContain("New 5-star review from Sam C");
    expect(page).toContain("Thanks Sam!");
    expect(page).toContain("from a number ending 9876");
    expect(page).not.toContain("Pat Caller"); // the caller isn't our customer
    expect(page).toContain("Working.");

    t.clock.advance(31 * DAY);
    const later = (await (await operatorBrowser(t, app)).b.go("GET", `/ops/customers/${a.id}`)).body;
    expect(later).not.toContain("Sam C");
    expect(later).not.toContain("Thanks Sam!");
    expect(later).toContain("removed after 30 days");
  });

  it("pages through a long history without losing or repeating anything", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    t.clock.advance(2 * DAY);
    for (let i = 0; i < 150; i++) {
      await t.ctx.db.query(`INSERT INTO messages (account_id, direction, kind, body, created_at) VALUES ($1, 'in', 'owner_text', $2, $3)`, [a.id, `text number ${i}.`, new Date(t.clock.now().getTime() - i * 60_000)]);
    }
    const { b } = await operatorBrowser(t, app);
    let url: string | undefined = `/ops/customers/${a.id}`;
    const seen: string[] = [];
    let signedUp = 0;
    while (url) {
      const { body } = await b.go("GET", url);
      seen.push(...[...body.matchAll(/text number (\d+)\./g)].map((m) => m[1]!));
      signedUp += body.split("Signed up</strong>").length - 1;
      url = /href="([^"]+before=[^"]+)"/.exec(body)?.[1];
    }
    expect(seen.map(Number)).toEqual(Array.from({ length: 150 }, (_, i) => i));
    expect(signedUp).toBe(1);
  });

  it("says when the worker is down", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const { b } = await operatorBrowser(t, app);
    expect((await b.go("GET", "/ops")).body).toContain("The worker looks down");
    await checkIn(t.ctx, "w1", t.clock.now());
    // Checking in, but the five minute round hasn't come: stuck behind something, which restarting won't fix.
    const behind = (await b.go("GET", "/ops")).body;
    expect(behind).not.toContain("The worker looks down");
    expect(behind).toContain("The worker is running but behind.");
    await enqueue(t.ctx, "scheduler.tick", {});
    await drain(t.ctx);
    const fine = (await b.go("GET", "/ops")).body;
    expect(fine).not.toContain("The worker");
    t.clock.advance(4 * 60_000);
    expect((await b.go("GET", "/ops")).body).toContain("It last checked in 4 minutes ago.");
  });

  it("answers 404 for a customer, job or action that doesn't exist", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const { b } = await operatorBrowser(t, app);
    const nobody = "11111111-1111-4111-8111-111111111111";
    for (const url of [`/ops/customers/${nobody}`, "/ops/customers/not-an-id", `/ops/customers/${a.id}/text-them`, `/ops/jobs/${nobody}/retry`, "/ops/jobs/x/retry", "/ops/nothing"]) {
      expect((await b.go("GET", url)).statusCode, url).toBe(404);
    }
  });
});

describe("operator console: actions through the pages", () => {
  it("asks first, needs a reason, then does it and writes it down", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const { b, token } = await operatorBrowser(t, app);
    const url = `/ops/customers/${a.id}/hold`;
    const ask = await b.go("GET", url);
    expect(ask.body).toContain("Stripe keeps charging them");
    expect((await requireAccount(t.ctx, a.id)).operator_hold_at).toBeNull();

    const noReason = await b.go("POST", url, { csrf: token, reason: "  " });
    expect(noReason.statusCode).toBe(400);
    expect(noReason.body).toContain("Say why in a few words.");
    expect((await requireAccount(t.ctx, a.id)).operator_hold_at).toBeNull();

    const done = await b.go("POST", url, { csrf: token, reason: "asked us to wait a week" });
    expect(done.statusCode).toBe(200);
    expect((await requireAccount(t.ctx, a.id)).operator_hold_at).not.toBeNull();
    const row = (await t.ctx.db.query(`SELECT operator, account_id, reason, result FROM operator_audit WHERE action = 'hold'`)).rows;
    expect(row).toEqual([{ operator: OPERATOR, account_id: a.id, reason: "asked us to wait a week", result: "done" }]);
    // The customer is told on their own page.
    for (const url of ["/history", "/account"]) {
      const page = await app.inject({ method: "GET", url, headers: { cookie: await customerCookie(t, a.id) } });
      expect(page.body, url).toContain("Your account is on hold.");
    }
  });

  it("closes an account only when CLOSE is typed, and signs the customer out", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const { b, token } = await operatorBrowser(t, app);
    const url = `/ops/customers/${a.id}/close`;
    expect((await b.go("GET", url)).body).toContain("This can&#39;t be undone.".replace("&#39;", "'"));
    expect((await b.go("POST", url, { csrf: token, reason: "asked by phone" })).statusCode).toBe(400);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
    const cookie = await customerCookie(t, a.id);
    expect((await b.go("POST", url, { csrf: token, reason: "asked by phone", word: "close" })).statusCode).toBe(200);
    await drain(t.ctx);
    const closed = await requireAccount(t.ctx, a.id);
    expect(closed.status).toBe("deleted");
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);
    expect(t.mocks.google.revoked).toEqual(["refresh-1"]);
    expect((await app.inject({ method: "GET", url: "/history", headers: { cookie } })).headers.location).toBe("/login");
    expect((await b.go("GET", `/ops/customers/${a.id}`)).body).toContain("Closed");
  });

  it("extends a trial once, even when the form is sent twice", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const end = new Date(t.clock.now().getTime() + 5 * DAY);
    await t.ctx.db.query(`UPDATE accounts SET trial_ends_at = $2 WHERE id = $1`, [a.id, end]);
    const { b, token } = await operatorBrowser(t, app);
    const url = `/ops/customers/${a.id}/extend-trial`;
    const from = /name="from" value="([^"]+)"/.exec((await b.go("GET", url)).body)![1]!;
    for (const days of ["0", "31", "-3", "1.5", "seven", ""]) {
      expect((await b.go("POST", url, { csrf: token, reason: "slow week", days, from })).statusCode, days).toBe(400);
    }
    expect((await b.go("POST", url, { csrf: token, reason: "slow week", days: "7", from })).statusCode).toBe(200);
    const twice = await b.go("POST", url, { csrf: token, reason: "slow week", days: "7", from });
    expect(twice.statusCode).toBe(400);
    expect(twice.body).toContain("has changed since you opened that page");
    expect(t.mocks.billing.trialsExtended).toEqual([{ subscriptionId: "sub_1", trialEnd: new Date(end.getTime() + 7 * DAY) }]);
    expect((await requireAccount(t.ctx, a.id)).trial_ends_at).toEqual(new Date(end.getTime() + 7 * DAY));
  });

  it("retries a failed job", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const job = await failJob(t, a.id);
    const { b, token } = await operatorBrowser(t, app);
    expect((await b.go("GET", "/ops/jobs")).body).toContain(`/ops/jobs/${job}/retry`);
    expect((await b.go("POST", `/ops/jobs/${job}/retry`, { csrf: token })).statusCode).toBe(400);
    expect((await b.go("POST", `/ops/jobs/${job}/retry`, { csrf: token, reason: "Google is back" })).statusCode).toBe(200);
    await drain(t.ctx);
    expect(t.mocks.google.notificationsEnabledFor).toEqual(["accounts/1001"]);
    expect((await b.go("POST", `/ops/jobs/${job}/retry`, { csrf: token, reason: "again" })).body).toContain("It has finished since.");
  });

  it("offers no way to write a text to an owner", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const { b, token } = await operatorBrowser(t, app);
    const pages = [];
    for (const [, url] of routes(a.id, await failJob(t, a.id)).filter(([m]) => m === "GET")) pages.push((await b.go("GET", url)).body);
    expect(pages.join("")).not.toContain("<textarea");
    // Extra fields on a real action are ignored.
    await b.go("POST", `/ops/customers/${a.id}/hold`, { csrf: token, reason: "waiting on them", body: "free words", message: "free words" });
    await schedulerTick(t.ctx);
    await drain(t.ctx);
    expect(t.mocks.sms.sent.map((m) => m.text).join()).not.toMatch(/free words|waiting on them/);
  });
});

describe("the morning after", () => {
  it("keeps the session apart from the 30-day customer one", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const { b } = await operatorBrowser(t, app);
    t.clock.advance(13 * HOUR);
    const res = await b.go("GET", "/ops");
    expect(res.statusCode).toBe(401);
    expect(res.body).toContain("Sign in with Google");
  });
});

describe("operator console: what the rest of the app knows", () => {
  it("shows a number on its way, a dead email, an ended subscription and an hours change on the customer's page", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const { b } = await operatorBrowser(t, app);
    t.mocks.google.profile.regularHours = [{ openDay: "THURSDAY", openTime: { hours: 8 }, closeDay: "THURSDAY", closeTime: { hours: 17 } }];
    await ownerTexts(t, "closed Dec 24");
    await requestMobileChange(t.ctx, await requireAccount(t.ctx, a.id), "+15125550188");
    await recordAddressEvent(t.ctx, { address: a.email, dead: true, reason: "bounce" });
    let page = (await b.go("GET", `/ops/customers/${a.id}`)).body;
    expect(page).toContain("moving to (512) 555-0188 once that phone answers YES");
    expect(page).toContain("Not working: our emails to it come back");
    expect(page).toContain("Hours change asked for");
    expect(page).toContain("Waiting for their answer");
    expect(page).not.toContain(`/ops/customers/${a.id}/sign-in-email`); // it would only bounce
    expect((await b.go("GET", "/ops")).body).toContain("emails to them come back since Dec 2");

    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "payment_failed" });
    page = (await b.go("GET", `/ops/customers/${a.id}`)).body;
    expect(page).toContain("Subscription ended, can restart");
    expect(page).toContain("unless they restart it on their account page");
    expect(page).not.toContain("They texted STOP");
    expect(page).not.toContain("Asked to close the account");
    const home = (await b.go("GET", "/ops")).body;
    expect(home).toContain("subscription ended Dec 2. The account closes Dec 16 unless they restart it.");
    expect(home).toContain("/ops/customers?state=lapsed");
  });

  it("refuses a form sent from another website, even with a good token", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const a = await createActiveAccount(t);
    const { b, token } = await operatorBrowser(t, app);
    for (const site of ["cross-site", "same-site"]) {
      expect((await b.go("POST", `/ops/customers/${a.id}/hold`, { csrf: token, reason: "testing" }, { "sec-fetch-site": site })).statusCode).toBe(403);
    }
    expect((await requireAccount(t.ctx, a.id)).operator_hold_at).toBeNull();
  });

  it("keeps an operator signed in while the session secret is being changed", async () => {
    const t = await ops();
    const app = await buildServer(t.ctx);
    const { b, token } = await operatorBrowser(t, app);
    const old = t.ctx.sessionSecret;
    t.ctx.sessionSecret = "a-new-session-secret-for-this-test-0123456789";
    expect((await b.go("GET", "/ops")).statusCode).toBe(401);
    t.ctx.oldSessionSecrets = [old];
    expect((await b.go("GET", "/ops")).statusCode).toBe(200);
    expect((await b.go("POST", "/ops/logout", { csrf: token })).statusCode).toBe(200);
  });
});
