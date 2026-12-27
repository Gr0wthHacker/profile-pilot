/**
 * Load test on a local Postgres with mock services (nothing leaves the machine). It creates its own
 * database, fills it with customers and a month of finished work, and prints how fast the queue
 * drains and how quickly webhooks answer. Never point it at a real database server.
 *
 *   LOADTEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm run loadtest -- --accounts 2000
 *
 * Options: --accounts 2000  --done-jobs 300000  --seconds 30  --concurrency 8  --google-ms 250  --sms-ms 150  --unspaced 0
 * --unspaced 1 makes every queued job due at once, to see what the worker can do when nothing holds it back.
 */
import { MockAlerts, MockBilling, MockEmail, MockGoogle, MockLlm, MockPubSubVerifier, MockSms, MockStorage } from "../src/adapters/mocks.js";
import { MockTranscriber, MockVoice } from "../src/calls/mocks.js";
import { loadConfig } from "../src/config.js";
import { type AppContext, createContext, silentLogger } from "../src/context.js";
import { createPgDb } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import { DEV_TOKEN_KEY, TokenCipher } from "../src/lib/crypto.js";
import { schedulerTick, startWorker } from "../src/queue/worker.js";
import { buildServer } from "../src/web/server.js";

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const ACCOUNTS = arg("accounts", 2000);
const DONE_JOBS = arg("done-jobs", 300_000);
const SECONDS = arg("seconds", 30);
const CONCURRENCY = arg("concurrency", 8);
const GOOGLE_MS = arg("google-ms", 250);
const SMS_MS = arg("sms-ms", 150);

const adminUrl = process.env.LOADTEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (!adminUrl || !["localhost", "127.0.0.1"].includes(new URL(adminUrl).hostname)) {
  console.error("Set LOADTEST_DATABASE_URL to a Postgres on localhost.");
  process.exit(1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Every async method of a mock answers after `ms`, like a real service would. */
function slow<T extends object>(target: T, ms: number, only?: string[]): T {
  return new Proxy(target, {
    get(o, k, r) {
      const v = Reflect.get(o, k, r);
      if (typeof v !== "function" || k === "authUrl" || k === "parseInbound" || k === "parseWebhook") return v;
      if (only && !only.includes(String(k))) return v.bind(o);
      return async (...a: unknown[]) => {
        await sleep(ms * (0.7 + Math.random() * 0.6));
        return v.apply(o, a);
      };
    },
  });
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))] ?? 0;
const timed = async (fn: () => Promise<unknown>) => {
  const t = performance.now();
  await fn();
  return Math.round(performance.now() - t);
};
const print = (label: string, value: unknown) => console.log(`${label.padEnd(58)} ${typeof value === "string" ? value : JSON.stringify(value)}`);

const name = `pp_load_${Date.now().toString(36)}`;
const admin = createPgDb(adminUrl);
await admin.query(`CREATE DATABASE ${name}`);
const u = new URL(adminUrl);
u.pathname = `/${name}`;

const config = loadConfig({ NODE_ENV: "test", ADAPTER_MODE: "mock", PUBLIC_BASE_URL: "https://pilot.test", WORKER_CONCURRENCY: String(CONCURRENCY) });
const db = createPgDb(u.toString(), { max: CONCURRENCY + 6 });
const webDb = createPgDb(u.toString(), { max: 10 });
let stop: (() => Promise<void>) | null = null;

try {
  await migrate(db);
  // Monday 8:00 in New York when the test starts, then real time.
  const start = Date.parse("2026-12-07T13:00:00Z");
  const t0 = Date.now();
  const clock = { now: () => new Date(start + Date.now() - t0) };
  const google = new MockGoogle();
  const sms = new MockSms();
  const adapters = {
    alerts: new MockAlerts(),
    google: slow(google, GOOGLE_MS),
    sms: slow(sms, SMS_MS),
    email: slow(new MockEmail(), SMS_MS),
    storage: new MockStorage(),
    llm: slow(new MockLlm(), 1500),
    billing: new MockBilling(config.PUBLIC_BASE_URL),
    voice: new MockVoice(),
    transcriber: new MockTranscriber(),
    pubsub: new MockPubSubVerifier(config.PUBSUB_MOCK_TOKEN),
  };
  const ctx: AppContext = createContext({ config, db, clock, log: silentLogger, adapters });
  const webCtx: AppContext = { ...ctx, db: webDb };

  const cipher = new TokenCipher(DEV_TOKEN_KEY);
  const ago = (days: number) => new Date(start - days * 86_400_000);
  print("seeding", `${ACCOUNTS} accounts, ${DONE_JOBS} finished jobs, 60 messages each`);
  for (let i = 0; i < ACCOUNTS; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    await db.query(
      `INSERT INTO accounts (id, owner_name, business_name, mobile, email, timezone, texting_line, created_at, status, sms_opt_in_at, consent_at, google_sub, google_account_name,
         google_location_id, google_location_title, google_refresh_token_enc, google_access_token_enc, google_token_expires_at, stripe_customer_id, stripe_subscription_id, billing_status)
       VALUES ($1, 'Load Owner', 'Load Plumbing', $2, $3, $4, '+15555550100', $5, 'active', $5, $5, $6, $7, $8, 'Load Plumbing', $9, $10, $11, $12, $13, 'active')`,
      [id, `+1512${String(2_000_000 + i)}`, `load${i}@example.com`, ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles"][i % 4], ago(60), `sub-${i}`, `accounts/${i}`, String(100_000 + i),
        cipher.encrypt("r", `${id}:refresh`), cipher.encrypt("a", `${id}:access`), new Date(start + 86_400_000), `cus_${i}`, `sub_${i}`],
    );
  }
  await db.query(
    `INSERT INTO jobs (type, payload, status, run_at, created_at, finished_at, dedupe_key, attempts)
     SELECT 'message.deliver', '{}'::jsonb, 'done', $1::timestamptz - (g % 2592000) * interval '1 second', $1::timestamptz - (g % 2592000) * interval '1 second', $1, 'old:' || g, 1 FROM generate_series(1, $2::int) g`,
    [ago(0), DONE_JOBS],
  );
  await db.query(
    `INSERT INTO messages (account_id, direction, kind, body, status, created_at, sent_at, provider_id)
     SELECT a.id, CASE WHEN g % 3 = 0 THEN 'in' ELSE 'out' END, 'info', repeat('x', 160), 'sent', $1::timestamptz - g * interval '12 hours', $1::timestamptz - g * interval '12 hours', 'old-' || a.id || '-' || g
     FROM accounts a, generate_series(1, 60) g`,
    [ago(0)],
  );
  await db.query(`ANALYZE`);

  // 1. The five-minute scheduler run.
  print("scheduler tick, first of the day (ms)", await timed(() => schedulerTick(ctx)));
  print("scheduler tick, nothing new to do (ms)", await timed(() => schedulerTick(ctx)));
  const due = await db.query<{ type: string; n: number }>(`SELECT type, count(*)::int AS n FROM jobs WHERE status = 'queued' GROUP BY type ORDER BY type`);
  print("queued by the first tick", Object.fromEntries(due.rows.map((r) => [r.type, r.n])));

  if (arg("unspaced", 0)) await db.query(`UPDATE jobs SET run_at = $1 WHERE status = 'queued'`, [new Date(start)]);

  // 2. Monday morning, with a few owners texting us each second: how long do they wait for an answer?
  const app = await buildServer(webCtx);
  const text = (id: string, i: number) =>
    app.inject({
      method: "POST",
      url: "/webhooks/telnyx",
      headers: { "content-type": "application/json", "x-mock-signature": "ok" },
      payload: JSON.stringify({ providerId: id, from: `+1512${String(2_000_000 + (i % ACCOUNTS))}`, to: "+15555550100", text: "HELP", media: [] }),
    });
  stop = startWorker(ctx).stop;
  const began = Date.now();
  for (let n = 0; Date.now() - began < SECONDS * 1000; n++) {
    await text(`owner-${n}`, n * 97);
    await sleep(200);
  }
  await stop();
  stop = null;
  const secs = (Date.now() - began) / 1000;
  const done = await db.query<{ type: string; n: number; wait: number }>(
    `SELECT type, count(*)::int AS n, round(percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM finished_at - run_at))::numeric, 1)::float AS wait
     FROM jobs WHERE status = 'done' AND finished_at > $1 GROUP BY type ORDER BY type`,
    [new Date(start + 1)],
  );
  print(`jobs a minute (${CONCURRENCY} slots, ${GOOGLE_MS} ms Google calls)`, Math.round((done.rows.reduce((n, r) => n + Number(r.n), 0) / secs) * 60));
  for (const r of done.rows) print(`  ${r.type}`, `${r.n} done, 95% within ${r.wait} s of being due`);

  // 3. A burst of webhooks: 20 at a time for ten seconds.
  const lat: number[] = [];
  let failures = 0;
  const burst = Date.now();
  await Promise.all(
    Array.from({ length: 20 }, async (_, s) => {
      for (let n = 0; Date.now() - burst < 10_000; n++) {
        const t = performance.now();
        const res = await text(`burst-${s}-${n}`, s * 97 + n);
        lat.push(performance.now() - t);
        if (res.statusCode !== 200) failures++;
      }
    }),
  );
  print("webhook burst, 20 at a time", `${Math.round(lat.length / 10)} a second, ${failures} failed`);
  print("webhook time in ms", { p50: Math.round(pct(lat, 50)), p95: Math.round(pct(lat, 95)), p99: Math.round(pct(lat, 99)), max: Math.round(Math.max(...lat)) });
  await app.close();
} finally {
  await stop?.();
  await db.close();
  await webDb.close();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.close();
}
