import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig, missingRecommended, poolSize } from "../src/config.js";
import { createContext, formatLogLine, silentLogger, withLogFields } from "../src/context.js";
import { migrate } from "../src/db/migrate.js";
import { migrations } from "../src/db/migrations.js";
import { TokenCipher } from "../src/lib/crypto.js";
import { redact } from "../src/lib/redact.js";
import { enqueue } from "../src/queue/queue.js";
import { alertOnce } from "../src/services/alerting.js";
import { googleAccessToken, requireAccount } from "../src/services/accounts.js";
import { checkIn, watchWorker } from "../src/services/health.js";
import { reencryptTokens } from "../src/services/keys.js";
import { recordTrialUse, trialUsedBefore } from "../src/services/trials.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createFreshDatabase, createTestEnv, openDb, realPg, type TestEnv } from "./helpers.js";

const key = (n: number) => Buffer.alloc(32, n).toString("base64");

describe("the worker's alarm", () => {
  it("is raised by the web process: once an hour while the worker is silent, not at all while it checks in", async () => {
    const t = await createTestEnv();
    await checkIn(t.ctx, "w1", t.clock.now());
    await watchWorker(t.ctx);
    expect(t.mocks.alerts.sent).toHaveLength(0);
    for (let i = 0; i < 10; i++) {
      t.clock.advance(60_000);
      await watchWorker(t.ctx);
    }
    expect(t.mocks.alerts.sent.map((a) => a.title)).toEqual(["the worker has stopped: no texts, replies or posts are going out"]);
  });

  it("notices late missed-call work long before the general limit", async () => {
    const t = await createTestEnv();
    await enqueue(t.ctx, "retention.purge", {}, { priority: 10 });
    t.clock.advance(3 * 60_000);
    await checkIn(t.ctx, "w1", t.clock.now());
    expect((await watchWorker(t.ctx))?.problems).toEqual(["missed-call alerts late"]);
  });

  it("an alert that can't be delivered is tried again the next time, and a dead database doesn't silence it", async () => {
    const t = await createTestEnv();
    const send = t.mocks.alerts.send.bind(t.mocks.alerts);
    t.mocks.alerts.send = async () => {
      throw new Error("slack down");
    };
    expect(await alertOnce(t.ctx, "k", 3600_000, { title: "x" })).toBe(false);
    t.mocks.alerts.send = send;
    expect(await alertOnce(t.ctx, "k", 3600_000, { title: "x" })).toBe(true);
    const noDb = { ...t.ctx, db: { ...t.ctx.db, query: async () => Promise.reject(new Error("no database")) } };
    const before = t.mocks.alerts.sent.length;
    for (let i = 0; i < 5; i++) await alertOnce(noDb, "k", 3600_000, { title: "x" });
    expect(t.mocks.alerts.sent.length - before).toBe(1); // and an outage isn't one alert per failed request
  });
});

describe("web server", () => {
  it("answers 503 on /readyz only when the database is gone", async () => {
    const t = await createTestEnv();
    const app = await buildServer({ ...t.ctx, db: { ...t.ctx.db, query: async () => Promise.reject(new Error("gone")) } });
    expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    await app.close();
  });

  it("takes the visitor's address from the edge's header when told to, so visitors don't share one sign-up limit", async () => {
    const ipSeen = async (env: Record<string, string>) => {
      const t = await createTestEnv(env);
      const app = await buildServer(t.ctx);
      let ip = "";
      app.get("/_ip", async (req) => ((ip = req.ip), "ok"));
      // As Render sends it: whatever the client claimed, the client, then its own proxy.
      await app.inject({ method: "GET", url: "/_ip", headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.9, 10.0.0.7", "cf-connecting-ip": "203.0.113.9" } });
      await app.close();
      return ip;
    };
    expect(await ipSeen({ TRUST_PROXY_HOPS: "1" })).toBe("10.0.0.7");
    expect(await ipSeen({ TRUST_PROXY_HOPS: "1", CLIENT_IP_HEADER: "CF-Connecting-IP" })).toBe("203.0.113.9");
  });

  it("logs each request by route with an id, never the address asked for, and keeps pages out of caches", async () => {
    const t = await createTestEnv();
    const lines: Array<Record<string, unknown>> = [];
    const app = await buildServer({ ...t.ctx, log: { ...silentLogger, info: (msg, extra) => void lines.push(JSON.parse(formatLogLine("info", msg, extra))) } });
    const res = await app.inject({ method: "GET", url: "/login?code=secret-code", headers: { "rndr-id": "abcd1234-ef56" } });
    await app.inject({ method: "GET", url: "/healthz" });
    expect(res.headers["x-request-id"]).toBe("abcd1234-ef56");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-security-policy"]).toContain("form-action 'self' https://checkout.stripe.com");
    const requests = lines.filter((l) => l.msg === "request");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "GET", route: "/login", status: res.statusCode });
    expect(JSON.stringify(lines)).not.toContain("secret-code");
    await app.close();
  });

  it("log lines inside a posted request carry its id", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    let line = "";
    app.post("/_log", async () => ((line = formatLogLine("info", "inside")), "ok"));
    const res = await app.inject({ method: "POST", url: "/_log", payload: { a: 1 } });
    expect(JSON.parse(line).reqId).toBe(res.headers["x-request-id"]);
    await app.close();
  });

  it("a webhook body we can't read is refused for good; a fault of ours asks for a retry and tells a person once", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    expect((await app.inject({ method: "POST", url: "/webhooks/stripe", headers: { "content-type": "application/json" }, payload: "{nope" })).statusCode).toBe(400);
    expect(t.mocks.alerts.sent).toHaveLength(0);
    t.ctx.adapters.billing.parseWebhook = () => {
      throw new Error("bug");
    };
    for (let i = 0; i < 3; i++) expect((await app.inject({ method: "POST", url: "/webhooks/stripe", payload: {} })).statusCode).toBe(500);
    expect(t.mocks.alerts.sent).toHaveLength(1);
    await app.close();
  });
});

describe("logs", () => {
  it("masks what providers quote back at us", () => {
    expect(redact("to +15125550142 from (512) 555-0143, maria@example.com")).toBe("to [phone ..0142] from [phone ..0143], [email]");
    expect(redact("Authorization: Bearer abcdefgh12345678 sk_live_abcdefghijk123")).toBe("Authorization: Bearer [key] [key]");
    expect(redact("GET https://x.test/cb?code=4/abc&state=zzz failed")).toBe("GET https://x.test/cb?code=[hidden]&state=[hidden] failed");
    // Our own ids stay readable: they are how a line is traced.
    const id = "3f0b9a3e-1234-4123-8123-1234567890ab";
    expect(redact(`job ${id} accounts/123456789012/locations/99 2026-12-07T13:05:00Z`)).toBe(`job ${id} accounts/123456789012/locations/99 2026-12-07T13:05:00Z`);
  });

  it("adds the scope to every line", () => {
    const line = withLogFields({ service: "worker" }, () => withLogFields({ jobId: "j1" }, () => formatLogLine("warn", "m", { error: "a@b.co" })));
    expect(JSON.parse(line)).toMatchObject({ level: "warn", service: "worker", jobId: "j1", error: "[email]" });
  });
});

describe("changing a secret", () => {
  const withKeys = (t: TestEnv, env: Record<string, string>) =>
    createContext({ config: loadConfig({ NODE_ENV: "test", PUBLIC_BASE_URL: "https://pilot.test", ...env }), db: t.ctx.db, adapters: t.ctx.adapters, clock: t.clock, log: silentLogger });

  it("tokens stored under the old key still open, and can be rewritten so the old key can go", async () => {
    const t = await createTestEnv({ TOKEN_ENCRYPTION_KEY: key(1) });
    const a = await createActiveAccount(t);
    const both = withKeys(t, { TOKEN_ENCRYPTION_KEY: key(2), TOKEN_ENCRYPTION_KEYS_OLD: key(1) });
    const only = withKeys(t, { TOKEN_ENCRYPTION_KEY: key(2) });
    expect(await googleAccessToken(both, await requireAccount(both, a.id))).toBe("access-1");
    await expect(googleAccessToken(only, await requireAccount(only, a.id))).rejects.toThrow();
    expect(await reencryptTokens(both)).toEqual({ rewritten: 2, unreadable: 0 });
    expect(await reencryptTokens(both)).toEqual({ rewritten: 0, unreadable: 0 });
    expect(await googleAccessToken(only, await requireAccount(only, a.id))).toBe("access-1");
  });

  it("the old key first: a process that hasn't switched yet can read what a switched one writes", () => {
    const early = new TokenCipher(key(1), [key(2)]);
    const late = new TokenCipher(key(2), [key(1)]);
    expect(early.decrypt(late.encrypt("x", "c"), "c")).toBe("x");
    expect(() => early.decrypt(late.encrypt("x", "c"), "other")).toThrow();
  });

  it("nobody is signed out while the old session secret is still listed", async () => {
    const t = await createTestEnv({ SESSION_SECRET: "a".repeat(40) });
    const a = await createActiveAccount(t);
    const { setSession } = await import("../src/web/session.js");
    const appWith = async (ctx: typeof t.ctx) => {
      const app = await buildServer(ctx);
      app.get("/_in", async (_req, reply) => (setSession(ctx, reply, a.id, 0), "ok"));
      return app;
    };
    const before = await appWith(t.ctx);
    const cookie = String((await before.inject({ method: "GET", url: "/_in" })).headers["set-cookie"]).split(";")[0]!;
    await before.close();
    const visit = async (env: Record<string, string>) => {
      const app = await appWith(withKeys(t, env));
      const res = await app.inject({ method: "GET", url: "/history", headers: { cookie } });
      await app.close();
      return res.statusCode;
    };
    expect(await visit({ SESSION_SECRET: "b".repeat(40), SESSION_SECRETS_OLD: "a".repeat(40) })).toBe(200);
    expect(await visit({ SESSION_SECRET: "b".repeat(40) })).toBe(302);
  });

  it("the one-trial-each record survives a new session secret", async () => {
    const t = await createTestEnv({ SESSION_SECRET: "a".repeat(40) });
    const a = await createActiveAccount(t);
    await recordTrialUse(t.ctx, a);
    const again = { ...a, id: "00000000-0000-4000-8000-000000000001" };
    expect(await trialUsedBefore(withKeys(t, { SESSION_SECRET: "b".repeat(40) }), again)).toBe(false);
    expect(await trialUsedBefore(withKeys(t, { SESSION_SECRET: "b".repeat(40), SESSION_SECRETS_OLD: "a".repeat(40) }), again)).toBe(true);
    const own = withKeys(t, { SESSION_SECRET: "a".repeat(40), TRIAL_HASH_SECRET: "t".repeat(40) });
    expect(await trialUsedBefore(own, again)).toBe(true); // adding the separate secret later keeps the old records
    await recordTrialUse(own, { ...a, mobile: "+15125559999" });
    expect(await trialUsedBefore(withKeys(t, { SESSION_SECRET: "c".repeat(40), TRIAL_HASH_SECRET: "t".repeat(40) }), again)).toBe(true);
  });
});

describe("migrations and deploys", () => {
  it("an older build runs on a newer database, unless a migration was marked breaking", async () => {
    const t = await createTestEnv();
    await migrate(t.ctx.db, [...migrations, { id: "900_adds_something", sql: `CREATE TABLE extra (id int)` }]);
    expect(await migrate(t.ctx.db)).toEqual([]); // the rollback starts
    await migrate(t.ctx.db, [...migrations, { id: "900_adds_something", sql: "" }, { id: "901_removes_something", sql: `DROP TABLE extra`, breaking: true }]);
    await expect(migrate(t.ctx.db)).rejects.toThrow(/901_removes_something/);
  });

  it.skipIf(!realPg)("a migration that can't get its lock gives up instead of blocking every query behind it", async () => {
    const t = await createTestEnv();
    const other = openDb(t.dbUrl!, 1);
    await other.tx(async (tx) => {
      await tx.query(`SELECT 1 FROM jobs`); // a long-running reader
      const change = [...migrations, { id: "900_alter", sql: `ALTER TABLE jobs ADD COLUMN extra int` }];
      await expect(migrate(t.ctx.db, change, 100)).rejects.toThrow(/lock timeout/);
    });
    expect((await t.ctx.db.query(`SELECT 1 FROM schema_migrations WHERE id = '900_alter'`)).rows).toHaveLength(0);
  });

  it.skipIf(!realPg)("a connection that dies mid-transaction reports the first error, and the pool recovers", async () => {
    const url = await createFreshDatabase();
    const db = openDb(url, 1);
    const killer = openDb(url, 1);
    await expect(
      db.tx(async (tx) => {
        const pid = (await tx.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid;
        await killer.query(`SELECT pg_terminate_backend($1)`, [pid]);
        await tx.query(`SELECT 1`);
      }),
    ).rejects.toThrow(/terminat|closed|Connection/i);
    expect((await db.query<{ n: number }>(`SELECT 1 AS n`)).rows[0]!.n).toBe(1);
  });
});

describe("configuration", () => {
  const live: Record<string, string> = {
    NODE_ENV: "production", ADAPTER_MODE: "live", PUBLIC_BASE_URL: "https://profilepilot.test", DATABASE_URL: "postgres://x/y", TOKEN_ENCRYPTION_KEY: key(3), SESSION_SECRET: "s".repeat(44),
    GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x", GOOGLE_PUBSUB_TOPIC: "x", GOOGLE_PUBSUB_AUDIENCE: "x", GOOGLE_PUBSUB_SERVICE_ACCOUNT: "x", TELNYX_API_KEY: "x", TELNYX_PUBLIC_KEY: "x", TELNYX_FROM_NUMBERS: "+15125550111",
    POSTMARK_SERVER_TOKEN: "x", EMAIL_FROM: "Pilot <p@profilepilot.test>", SUPPORT_EMAIL: "help@profilepilot.test", S3_BUCKET: "x", S3_ACCESS_KEY_ID: "x", S3_SECRET_ACCESS_KEY: "x", ANTHROPIC_API_KEY: "x", STRIPE_SECRET_KEY: "x", STRIPE_WEBHOOK_SECRET: "x", STRIPE_PRICE_PILOT_MONTHLY: "x",
  };

  it("treats a blank variable as not set", () => {
    const c = loadConfig({ NODE_ENV: "test", GOOGLE_MODE: "", ALERT_WEBHOOK_URL: "", PORT: "", TRIAL_DAYS: " " });
    expect([c.modes.google, c.ALERT_WEBHOOK_URL, c.PORT, c.TRIAL_DAYS]).toEqual(["mock", undefined, 3000, 14]);
  });

  it("refuses to go live with an example support address, sender or texting number", () => {
    expect(() => loadConfig(live)).not.toThrow();
    for (const k of ["SUPPORT_EMAIL", "EMAIL_FROM", "TELNYX_FROM_NUMBERS"]) expect(() => loadConfig({ ...live, [k]: "" })).toThrow(k);
    expect(missingRecommended(loadConfig(live))).toContain("ALERT_WEBHOOK_URL");
  });

  it("gives a worker enough connections for every slot, and stays inside the smallest Render database during a deploy", () => {
    const c = loadConfig({ NODE_ENV: "test" });
    expect(poolSize(c, true, false)).toBeGreaterThanOrEqual(2 * c.WORKER_CONCURRENCY);
    expect(2 * (poolSize(c, true, false) + poolSize(c, false, true))).toBeLessThan(97);
  });

  it("render.yaml sets every variable the app reads, or this list says why not", () => {
    const yaml = readFileSync("render.yaml", "utf8");
    const source = readFileSync("src/config.ts", "utf8");
    const all = [...source.slice(source.indexOf("z.object({"), source.indexOf("export type Mode")).matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]!);
    expect(all.length).toBeGreaterThan(50);
    const fine = new Set([
      "PORT", // Render sets it
      "PUBSUB_MOCK_TOKEN", "WORKER_POLL_MS", "DATABASE_POOL_MAX", "PHOTO_LINK_TTL_SECONDS", "TELNYX_MEDIA_HOSTS", // defaults are right
      ...["GOOGLE", "SMS", "EMAIL", "STORAGE", "LLM", "BILLING", "VOICE", "TRANSCRIBE"].map((m) => `${m}_MODE`), // ADAPTER_MODE covers them
      "TOKEN_ENCRYPTION_KEYS_OLD", "SESSION_SECRETS_OLD", // only while changing a secret
      "APPROVAL_WINDOW_HOURS", "STOP_GRACE_DAYS", "API_CONTENT_RETENTION_DAYS", "CALL_RECORDING_RETENTION_DAYS", "SUMMARY_LOCAL_HOUR", "TRIAL_DAYS", "CALLS_QUIET_DAYS", "TELNYX_TTS_VOICE", // product defaults
    ]);
    const has = (k: string) => new RegExp(`key: ${k}\\b`).test(yaml);
    expect(all.filter((k) => !has(k) && !fine.has(k))).toEqual([]);
    // And .env.example names them all.
    const example = readFileSync(".env.example", "utf8");
    expect(all.filter((k) => !new RegExp(`^#? ?${k}=`, "m").test(example) && !["PUBSUB_MOCK_TOKEN", "WORKER_POLL_MS"].includes(k))).toEqual([]);
    // Render refuses a blueprint whose env group holds a "sync: false" variable.
    expect(yaml.slice(yaml.indexOf("envVarGroups:"), yaml.indexOf("services:"))).not.toContain("sync: false }");
    expect(yaml).toContain("healthCheckPath: /readyz");
  });
});
