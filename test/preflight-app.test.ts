import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildAdapters } from "../src/adapters/index.js";
import { loadConfig, readSettings } from "../src/config.js";
import { createContext, silentLogger } from "../src/context.js";
import { migrations } from "../src/db/migrations.js";
import { fingerprints, SHARED } from "../src/preflight/agree.js";
import { runChecks } from "../src/preflight/index.js";
import { report } from "../src/preflight/report.js";
import { liveBuckets } from "../src/preflight/storage.js";
import { drain } from "../src/queue/worker.js";
import { outside } from "../src/services/setup-check.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, type TestEnv } from "./helpers.js";
import { startFakeS3 } from "./infra-fake-s3.js";
import { check, fakeFetch, goodEnv, goodWorld, inputOf, NOW, SITE, type World } from "./preflight-world.js";

const web = (w: World, o: Partial<{ headerPresent: boolean; header: string | null; forwarded: number; hops: number }> = {}, env = w.env) => ({ salt: "s", prints: fingerprints(readSettings(env).config, "s"), address: { header: "cf-connecting-ip", headerPresent: true, forwarded: 2, hops: 2, ...o } });

describe("the app's own settings", () => {
  const cases: Array<[string, (w: World) => void, string, RegExp]> = [
    ["a page at the end of the address", (w) => (w.env.PUBLIC_BASE_URL = `${SITE}/start`), "Public address", /something after the host name/],
    ["an address that isn't secure", (w) => (w.env.PUBLIC_BASE_URL = "http://pilot-shop.net"), "Public address", /https/],
    ["an address that sends people on", (w) => (w.answers[`GET ${SITE}/healthz`] = { status: 301 }), "The site", /sends visitors on/],
    ["an address someone else has", (w) => (w.answers[`GET ${SITE}/healthz`] = { body: "<h1>Parked</h1>" }), "The site", /isn't this app/],
    ["a stopped worker", (w) => (w.answers[`GET ${SITE}/workerz`] = { status: 503, body: { problems: ["worker silent"] } }), "The worker", /worker silent/],
    ["a placeholder on the privacy page", (w) => (w.answers[`GET ${SITE}/privacy`] = { body: "In effect from January 4, 2027. Email help@example.com" }), "Terms and privacy", /\/privacy still shows a placeholder: help@example\.com/],
    ["terms from a date to come", (w) => (w.answers[`GET ${SITE}/terms`] = { body: String((w.answers[`GET ${SITE}/terms`] as { body: string }).body).replace("January 4, 2027", "March 1, 2027") }), "Terms and privacy", /still to come/],
    ["pages with an older company name", (w) => (w.env.COMPANY_NAME = "New Name LLC"), "Terms and privacy", /doesn't show the COMPANY_NAME/],
    ["a door that lets anyone in", (w) => (w.answers[`POST ${SITE}/webhooks/telnyx`] = { status: 200 }), "Webhook doors", /no signature/],
    ["a support address elsewhere", (w) => ((w.env.SUPPORT_EMAIL = "founder@gmail.com"), (w.dns["mx gmail.com"] = ["mx"]), (w.answers[`GET ${SITE}/terms`] = w.answers[`GET ${SITE}/privacy`] = { body: "In effect from January 4, 2027. Pilot &amp; Shop LLC, PO Box 1, Austin, TX 78701. founder@gmail.com" })), "Support email", /own domain/],
    ["two secrets that are the same", (w) => (w.env.TRIAL_HASH_SECRET = w.env.SESSION_SECRET!), "Our own secrets", /Two of the three/],
    ["a short session secret", (w) => (w.env.SESSION_SECRET = "hunter2"), "SESSION_SECRET", /Too short/],
    ["an encryption key of the wrong length", (w) => (w.env.TOKEN_ENCRYPTION_KEY = "YWJj"), "TOKEN_ENCRYPTION_KEY", /32 random bytes/],
    ["a date written the American way", (w) => (w.env.LEGAL_EFFECTIVE_DATE = "12/26/2026"), "LEGAL_EFFECTIVE_DATE", /can't be read/],
    ["a service left on pretend", (w) => (w.env.SMS_MODE = "mock"), "Mode", /Still pretending for: sms/],
    ["operators with a semicolon between", (w) => (w.env.OPERATOR_EMAILS = "a@pilot-shop.net;b@pilot-shop.net"), "Operator emails", /isn't an email address/],
    ["a domain that points nowhere", (w) => (w.dns["address pilot-shop.net"] = null), "The site's name", /doesn't point anywhere/],
    ["a domain that gets no mail", (w) => (w.dns["mx pilot-shop.net"] = []), "Support mailbox", /no mail server/],
    ["two SPF records", (w) => (w.dns["txt pilot-shop.net"] = ["v=spf1 a ~all", "v=spf1 b ~all"]), "SPF", /2 SPF records/],
    ["a Return-Path to somewhere else", (w) => (w.dns["cname pm-bounces.pilot-shop.net"] = ["old.mail.test"]), "Return-Path", /doesn't point to Postmark/],
  ];
  it.each(cases)("%s", async (_, breakIt, name, says) => {
    const r = await check(breakIt);
    expect(r.fix.map((f) => f.name)).toEqual([name]);
    expect(r.fix[0]!.text).toMatch(says);
    expect(r.fix[0]!.act).toBeTruthy();
  });

  it("before anything exists: a list of what to do, and nothing called wrong", async () => {
    const r = await check((w) => ((w.env = {}), (w.answers = {}), (w.dns = {})));
    expect(r.fix).toEqual([]);
    expect(new Set(r.todo.map((f) => f.area))).toEqual(new Set(["The app", "Google", "Telnyx (texts)", "Postmark (email)", "Storage", "Anthropic (drafts)", "Stripe (payments)"]));
    expect(r.w.asked).toEqual([]);
    // The same gaps on opening day are mistakes.
    expect((await check((w) => ((w.env = {}), (w.overrides.stage = "launch")))).fix.length).toBeGreaterThan(10);
  });

  it("with only Stripe set, checks Stripe", async () => {
    const r = await check((w) => (w.env = { STRIPE_SECRET_KEY: "sk_test_stripesecret123", STRIPE_PRICE_PILOT_MONTHLY: "price_month" }));
    expect(r.fix).toEqual([]);
    expect(r.find("Pilot monthly price")!.status).toBe("ok");
    expect(r.w.asked.every((x) => x.includes("api.stripe.com"))).toBe(true);
  });

  it("never lets a secret out, whatever a supplier says back", async () => {
    const broken = await check((w) => {
      w.env.DATABASE_URL = "postgres://app:dbpassword@db.test/x";
      for (const k of Object.keys(w.answers)) if (!k.includes("pilot-shop")) w.answers[k] = { status: 400, body: { error: { message: Object.values(w.env).join(" ") }, failureReasons: w.env.TELNYX_API_KEY } };
      for (const b of Object.values(w.buckets)) b.fail.put = "AccessDenied";
    });
    for (const r of [broken, await check(), await check((w) => (w.answers["GET https://api.telnyx.com/v2/10dlc/campaign/camp-1"] = { body: { campaignStatus: "TCR_FAILED", failureReasons: `bad key ${w.env.TELNYX_API_KEY} and sk_live_abcdefghijkl` } }))]) {
      const out = report(r.all);
      for (const [k, v] of Object.entries(r.w.env)) if (/KEY|SECRET|TOKEN|DATABASE|WEBHOOK_URL|INVITE/.test(k) && k !== "BACKUP_PUBLIC_KEY") expect(out, k).not.toContain(v);
      expect(out).not.toMatch(/profile-v1-secret|sk_live_abc|dbpassword|customer\.test/);
    }
  });
});

describe("web and worker", () => {
  it("compares every setting the two share in render.yaml", () => {
    const yaml = readFileSync("render.yaml", "utf8");
    const copied = [...yaml.matchAll(/key: (\w+), fromService/g)].map((m) => m[1]!);
    const group = yaml.slice(yaml.indexOf("envVarGroups:"), yaml.indexOf("\nservices:"));
    const shared = [...group.matchAll(/\{ key: (\w+)/g)].map((m) => m[1]!);
    // Each process's own business, not something they have to agree on.
    const own = new Set(["NODE_ENV", "DATABASE_SSL", "WORKER_CONCURRENCY"]);
    expect([...SHARED].sort()).toEqual([...new Set([...copied, ...shared])].filter((k) => !own.has(k)).sort());
  });

  it("names what differs, and nothing about the values", async () => {
    const same = await check((w) => (w.overrides.fromWeb = web(w)));
    expect(same.find("Web and worker")!.status).toBe("ok");
    const r = await check((w) => (w.overrides.fromWeb = web(w, {}, { ...w.env, TELNYX_API_KEY: "KEY_other", S3_BUCKET: "", SENTRY_DSN: "https://k@sentry.test/1" })));
    expect(r.find("Web and worker")).toMatchObject({ status: "fix", text: expect.stringContaining("SENTRY_DSN (blank on the worker), TELNYX_API_KEY, S3_BUCKET (blank on the web service)") });
    const key = await check((w) => (w.overrides.fromWeb = web(w, {}, { ...w.env, TOKEN_ENCRYPTION_KEY: goodEnv().TOKEN_ENCRYPTION_KEY! })));
    expect(key.find("Web and worker")!.text).toMatch(/^TOKEN_ENCRYPTION_KEY isn't the same/);
  });

  it("knows from the operator's own request whether visitors' addresses arrive", async () => {
    const seen = async (o: Parameters<typeof web>[1]) => (await check((w) => (w.overrides.fromWeb = web(w, o)))).find("Visitors' addresses")!.status;
    expect(await seen({})).toBe("ok");
    expect(await seen({ headerPresent: false })).toBe("fix");
    expect(await seen({ header: null, forwarded: 1, hops: 1 })).toBe("ok");
    expect(await seen({ header: null, forwarded: 3, hops: 1 })).toBe("fix");
  });
});

/** The world, with our own address answered by the real app and its live adapters. */
async function realSite(t: TestEnv, w: World): Promise<() => Promise<void>> {
  const config = loadConfig({ ...w.env, DATABASE_URL: "postgres://unused" });
  const app = await buildServer(createContext({ config, db: t.ctx.db, clock: t.clock, log: silentLogger, adapters: buildAdapters(config) }));
  const rest = fakeFetch(w);
  w.overrides.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(input));
    if (u.origin !== SITE) return rest(input, init);
    const r = await app.inject({ method: (init.method ?? "GET") as "GET", url: u.pathname, headers: init.headers as Record<string, string>, payload: init.body as string | undefined });
    const headers = new Headers();
    for (const [k, v] of Object.entries(r.headers)) for (const one of ([] as unknown[]).concat(v)) headers.append(k, String(one));
    return new Response(r.body || null, { status: r.statusCode, headers });
  }) as typeof fetch;
  return () => app.close();
}

describe("against the real app and database", () => {
  it("a right setup passes: its pages, doors, cookies and tables", async () => {
    const t = await createTestEnv();
    await t.ctx.db.query(`INSERT INTO worker_heartbeats (worker_id, started_at, seen_at) VALUES ('w', $1, $1)`, [t.clock.now()]);
    const w = goodWorld();
    delete w.env.SIGNUP_INVITE_CODE; // the form, and with it the cookie, is on the page
    w.env.LEGAL_EFFECTIVE_DATE = "2027-01-04";
    w.overrides.db = t.ctx.db;
    const close = await realSite(t, w);
    const all = await runChecks(inputOf(w));
    expect(all.filter((f) => f.status === "fix")).toEqual([]);
    for (const n of ["The site", "Database behind the site", "The worker", "Terms and privacy", "Webhook doors", "Cookies", "Tables"]) expect(all.find((f) => f.name === n)!.status, n).toBe("ok");
    await close();
  });

  it("finds proof in the database: events, texts and copies we accepted", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const run = () => check((w) => (w.overrides.db = t.ctx.db));
    const before = await run();
    expect([before.find("Webhook secret")!.status, before.find("Public key")!.status, before.find("Last copy")!.status]).toEqual(["look", "look", "todo"]);
    await t.ctx.db.query(`INSERT INTO stripe_events (id, type, received_at) VALUES ('evt_1', 'x', $1)`, [NOW]);
    await t.ctx.db.query(`INSERT INTO messages (account_id, direction, kind, body, provider_id, created_at) VALUES ($1, 'in', 'owner_text', 'HELP', 'm1', $2)`, [a.id, NOW]);
    await t.ctx.db.query(`INSERT INTO backups (name, started_at, finished_at, bytes) VALUES ('x', $1, $1, 5)`, [NOW]);
    const after = await run();
    expect([after.find("Webhook secret")!.status, after.find("Public key")!.status, after.find("Last copy")!.status]).toEqual(["ok", "ok", "ok"]);
    await t.ctx.db.query(`UPDATE backups SET started_at = $1`, [new Date(NOW.getTime() - 12 * 86400_000)]);
    expect((await run()).find("Last copy")).toMatchObject({ status: "fix", text: "The last good copy is 12 days old." });
  });

  it("says when the tables are behind, and when the database doesn't answer", async () => {
    const t = await createTestEnv();
    await t.ctx.db.query(`DELETE FROM schema_migrations WHERE id = $1`, [migrations.at(-1)!.id]);
    expect((await check((w) => (w.overrides.db = t.ctx.db))).find("Tables")).toMatchObject({ status: "fix", text: "1 changes to the tables haven't been made yet." });
    const down = { query: async () => Promise.reject(Object.assign(new Error("connect postgres://secret"), { code: "ECONNREFUSED" })) } as unknown as typeof t.ctx.db;
    const r = await check((w) => (w.overrides.db = down));
    expect(r.fix).toEqual([]);
    expect(r.all.find((f) => f.area === "Database")!.text).toBe("Couldn't reach the database (no connection, ECONNREFUSED).");
  });

  describe("with a connected profile", () => {
    const G = "googleapis.com/v1";
    const live = (t: TestEnv, w: World, id: string) => {
      w.env.TOKEN_ENCRYPTION_KEY = goodKey;
      w.overrides.db = t.ctx.db;
      w.answers["POST https://oauth2.googleapis.com/token"] = (_u, init) => (String(init.body).includes("real-refresh") ? { body: { access_token: "access-token-1" } } : { status: 400, body: { error: "invalid_grant" } });
      const loc = "locations/loc-1";
      Object.assign(w.answers, {
        [`GET https://mybusinessaccountmanagement.${G}/accounts`]: { body: { accounts: [] } },
        [`GET https://mybusinessbusinessinformation.${G}/${loc}`]: { body: {} },
        [`GET https://mybusinessverifications.${G}/${loc}/VoiceOfMerchantState`]: { body: {} },
        [`GET https://mybusinessnotifications.${G}/accounts/1/notificationSetting`]: { body: { pubsubTopic: w.env.GOOGLE_PUBSUB_TOPIC } },
        [`GET https://businessprofileperformance.${G}/${loc}:fetchMultiDailyMetricsTimeSeries`]: { body: {} },
        [`GET https://mybusiness.googleapis.com/v4/accounts/1/${loc}/reviews`]: (u: URL) => (u.searchParams.get("fields") === "totalReviewCount" ? { body: { totalReviewCount: 4 } } : { status: 500 }),
      });
      void id;
    };
    const goodKey = goodEnv().TOKEN_ENCRYPTION_KEY!;
    const connect = async () => {
      const t = await createTestEnv({ TOKEN_ENCRYPTION_KEY: goodKey, SESSION_SECRET: "x".repeat(40) });
      const a = await createActiveAccount(t);
      await t.ctx.db.query(`UPDATE accounts SET google_refresh_token_enc = $2, google_account_name = 'accounts/1', google_location_id = 'loc-1' WHERE id = $1`, [a.id, t.ctx.cipher.encrypt("real-refresh", `${a.id}:refresh`)]);
      return { t, a };
    };

    it("asks each Google API one small question", async () => {
      const { t, a } = await connect();
      const r = await check((w) => live(t, w, a.id));
      expect(r.fix).toEqual([]);
      expect(r.find("Google's APIs")).toMatchObject({ status: "ok", text: expect.stringContaining("All of them answer") });
    });

    it("tells an API that is off from a request Google hasn't approved, and a wrong encryption key from both", async () => {
      const { t, a } = await connect();
      const off = await check((w) => {
        live(t, w, a.id);
        w.answers["GET https://mybusiness.googleapis.com/v4/accounts/1/locations/loc-1/reviews"] = { status: 403, body: { error: { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } } };
        w.answers[`GET https://mybusinessaccountmanagement.${G}/accounts`] = { status: 429, body: {} };
      });
      expect(off.fix.map((f) => f.name)).toEqual(["Google My Business (v4, reviews)"]);
      expect(off.find("My Business Account Management")).toMatchObject({ status: "look", act: expect.stringContaining("not approved yet") });
      const key = await check((w) => (live(t, w, a.id), (w.env.TOKEN_ENCRYPTION_KEY = goodEnv().TOKEN_ENCRYPTION_KEY!)));
      expect(key.fix.map((f) => f.name)).toEqual(["Stored Google access"]);
      const topic = await check((w) => (live(t, w, a.id), (w.answers[`GET https://mybusinessnotifications.${G}/accounts/1/notificationSetting`] = { body: { pubsubTopic: "projects/old/topics/x" } })));
      expect(topic.fix.map((f) => f.name)).toEqual(["Notifications of the connected account"]);
    });
  });

  it("the real storage client writes, reads and deletes", async () => {
    const s3 = await startFakeS3();
    const b = liveBuckets({ bucket: "photos", region: "auto", endpoint: s3.url, accessKeyId: "k", secretAccessKey: "s" });
    await b.put("setup-check/a.txt", Buffer.from("hi"));
    expect((await b.get("setup-check/a.txt")).toString()).toBe("hi");
    await b.delete("setup-check/a.txt");
    expect(s3.objects.size).toBe(0);
    s3.failNext.match = /lifecycle/;
    expect(await b.expiry()).toBe("hidden");
    await s3.close();
  });
});

describe("/ops/setup", () => {
  const real = { ...outside };
  afterEach(() => void Object.assign(outside, real));

  async function console_() {
    const w = goodWorld();
    const t = await createTestEnv({ OPERATOR_EMAILS: "founder@example.com", CLIENT_IP_HEADER: "cf-connecting-ip", STRIPE_SECRET_KEY: w.env.STRIPE_SECRET_KEY!, STRIPE_PRICE_PILOT_MONTHLY: "price_month" });
    outside.fetch = fakeFetch(w);
    outside.dns = () => inputOf(w).dns;
    outside.buckets = inputOf(w).buckets;
    const app = await buildServer(t.ctx);
    t.mocks.google.identity = { sub: "op-1", email: "founder@example.com", emailVerified: true };
    const jar = new Map<string, string>();
    const go = async (method: "GET" | "POST", url: string, form?: Record<string, string>) => {
      const res = await app.inject({ method, url, headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "cf-connecting-ip": "203.0.113.9", ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, payload: form && new URLSearchParams(form).toString() });
      for (const c of ([] as string[]).concat(res.headers["set-cookie"] ?? [])) {
        const pair = c.split(";")[0]!;
        jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
      }
      return res;
    };
    const start = await go("GET", "/ops/login?next=/ops/setup");
    const back = new URL(String(start.headers.location));
    expect((await go("GET", back.pathname + back.search)).body).toContain('url=/ops/setup"');
    const csrf = /name="csrf" value="([^"]+)"/.exec((await go("GET", "/ops/setup")).body)![1]!;
    return { t, w, go, csrf };
  }

  it("runs on the worker, once for two presses, and shows what it found with what to do", async () => {
    const { t, w, go, csrf } = await console_();
    w.answers["GET https://api.stripe.com/v1/prices/price_month"] = { body: { active: true, currency: "usd", unit_amount: 9900, recurring: { interval: "month", interval_count: 1 }, product: {} } };
    expect((await go("POST", "/ops/setup", { csrf, stage: "setup" })).statusCode).toBe(303);
    await go("POST", "/ops/setup", { csrf, stage: "setup" });
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'ops.setup_check'`)).rows).toHaveLength(1);
    const waiting = await go("GET", "/ops/setup");
    expect(waiting.headers.refresh).toBe("5");
    expect(waiting.body).toContain("Checking.");
    expect(w.asked).toEqual([]); // nothing from the web service itself

    await drain(t.ctx);
    const page = await go("GET", "/ops/setup");
    expect(page.headers.refresh).toBeUndefined();
    expect(page.body).toContain("Stripe would charge $99 every month");
    expect(page.body).toContain("Do this:");
    expect(page.body).toContain("Read from cf-connecting-ip");
    expect(page.body).toContain("shared settings");
    expect(page.body).not.toContain(w.env.STRIPE_SECRET_KEY);
    const kept = JSON.stringify((await t.ctx.db.query(`SELECT * FROM setup_checks`)).rows);
    expect(kept).not.toContain(w.env.STRIPE_SECRET_KEY);
    expect((await go("GET", "/ops/audit")).body).toContain("Ran the setup check");
    expect(t.mocks.sms.sent).toHaveLength(0);
    expect(t.mocks.email.sent).toHaveLength(0);
  });

  it("asks the AI only with the box ticked, counts a test key as wrong for opening day, and needs the page's own token", async () => {
    const { t, w, go, csrf } = await console_();
    expect((await go("POST", "/ops/setup", { csrf: "x" })).statusCode).toBe(403);
    await go("POST", "/ops/setup", { csrf, stage: "launch", ai: "on" });
    await drain(t.ctx);
    expect((await go("GET", "/ops/setup")).body).toContain("Still a test key");
    expect((await t.ctx.db.query<{ options: { askAi: boolean } }>(`SELECT options FROM setup_checks`)).rows[0]!.options.askAi).toBe(true);
    void w;
  });

  it("says when the worker never picks it up, and offers the other way", async () => {
    const { t, go, csrf } = await console_();
    await go("POST", "/ops/setup", { csrf, stage: "setup" });
    t.clock.advance(6 * 60_000);
    const page = await go("GET", "/ops/setup");
    expect(page.body).toContain("The worker never answered");
    expect(page.body).toContain("doctor.js");
    expect(page.body).toContain("Run the check");
  });
});

describe("npm run doctor", () => {
  const run = (env: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "scripts/doctor.ts", ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 60_000 });

  it("ends with 0 when things are only missing, 1 when something is wrong, 2 for a flag it doesn't know", () => {
    const empty = run({});
    expect(empty.stderr).toBe("");
    expect(empty.stdout).toMatch(/still to set up, .* 0 fine\./);
    expect(empty.status).toBe(0);
    const wrong = run({ TRIAL_DAYS: "two weeks", STRIPE_SECRET_KEY: "pk_test_abcdefghijklmn" });
    expect(wrong.status).toBe(1);
    expect(wrong.stdout).toContain("FIX    TRIAL_DAYS");
    expect(wrong.stdout).toContain("Start with:");
    expect(wrong.stdout).not.toContain("pk_test_abcdefghijklmn");
    expect(run({}, "--launch").status).toBe(1);
    expect(run({}, "--fix").status).toBe(2);
  }, 60_000);
});
