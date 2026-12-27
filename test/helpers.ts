import { MockAlerts, MockBilling, MockEmail, MockGoogle, MockLlm, MockPubSubVerifier, MockSms, MockStorage } from "../src/adapters/mocks.js";
import type { InboundSms } from "../src/adapters/types.js";
import { MockTranscriber, MockVoice } from "../src/calls/mocks.js";
import { loadConfig } from "../src/config.js";
import { type AppContext, createContext, silentLogger } from "../src/context.js";
import { createPgDb, createPgliteDb, type Db } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import { ManualClock } from "../src/lib/time.js";
import { drain } from "../src/queue/worker.js";
import { type Account, createAccount, requireAccount } from "../src/services/accounts.js";
import { handleInboundSms } from "../src/services/inbound.js";

export type Mocks = {
  alerts: MockAlerts;
  google: MockGoogle;
  sms: MockSms;
  email: MockEmail;
  storage: MockStorage;
  llm: MockLlm;
  billing: MockBilling;
  voice: MockVoice;
  transcriber: MockTranscriber;
};

export type TestEnv = { ctx: AppContext; clock: ManualClock; mocks: Mocks; dbUrl?: string };

/**
 * Set TEST_DATABASE_URL (a role allowed to CREATE DATABASE) to run every test against a real
 * Postgres server: each test env gets its own fresh database, migrated, and dropped after the test.
 * Without it the tests use PGlite, an in-process Postgres on one connection.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || undefined;
export const realPg = !!TEST_DATABASE_URL;

/** Databases and connections made by this test file's envs, closed and dropped after each test (test/setup.ts). */
const openDbs: Db[] = [];
const createdDatabases: string[] = [];
let adminDb: Db | null = null;

function admin(): Db {
  adminDb ??= createPgDb(TEST_DATABASE_URL!, { max: 2 });
  return adminDb;
}

function urlFor(database: string): string {
  const u = new URL(TEST_DATABASE_URL!);
  u.pathname = `/${database}`;
  return u.toString();
}

/** A fresh, empty database on the real server. Returns its connection string. */
export async function createFreshDatabase(): Promise<string> {
  const name = `pp_test_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await admin().query(`CREATE DATABASE ${name}`);
  createdDatabases.push(name);
  return urlFor(name);
}

/** Another connection pool to the same database, as a second process would have. Closed after the test. */
export function openDb(url: string, max = 10): Db {
  const db = createPgDb(url, { max });
  openDbs.push(db);
  return db;
}

/** Close every pool and drop every database the test made. Safe to call when there are none. */
export async function cleanupTestDbs(): Promise<void> {
  const dbs = openDbs.splice(0);
  await Promise.all(dbs.map((d) => d.close().catch(() => undefined)));
  const names = createdDatabases.splice(0);
  for (const n of names) {
    // Closed pools disconnect a moment later; Postgres waits a few seconds for them. FORCE only for leaks.
    await admin()
      .query(`DROP DATABASE IF EXISTS ${n}`)
      .catch(() => admin().query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`));
  }
}

export async function closeAdminDb(): Promise<void> {
  await adminDb?.close();
  adminDb = null;
}

/** Wednesday Dec 2 2026, 10:00 in New York. */
export const T0 = new Date("2026-12-02T15:00:00Z");

export async function createTestEnv(env: Record<string, string> = {}): Promise<TestEnv> {
  const config = loadConfig({ NODE_ENV: "test", ADAPTER_MODE: "mock", PUBLIC_BASE_URL: "https://pilot.test", TELNYX_FROM_NUMBERS: "+15555550100", ...env });
  let db: Db;
  let dbUrl: string | undefined;
  if (realPg) {
    dbUrl = await createFreshDatabase();
    db = openDb(dbUrl);
  } else {
    db = await createPgliteDb();
    openDbs.push(db); // each one holds a whole Postgres in memory: closed after the test, like the real connections
  }
  await migrate(db);
  const clock = new ManualClock(T0);
  const mocks: Mocks = {
    alerts: new MockAlerts(),
    google: new MockGoogle(),
    sms: new MockSms(),
    email: new MockEmail(),
    storage: new MockStorage(),
    llm: new MockLlm(),
    billing: new MockBilling(config.PUBLIC_BASE_URL),
    voice: new MockVoice(),
    transcriber: new MockTranscriber(),
  };
  mocks.google.now = () => clock.now().getTime();
  const ctx = createContext({ config, db, clock, log: silentLogger, adapters: { ...mocks, pubsub: new MockPubSubVerifier(config.PUBSUB_MOCK_TOKEN) } });
  return { ctx, clock, mocks, dbUrl };
}

/**
 * A second app process on the same database (real Postgres only): its own connection pool,
 * sharing the clock and the mock adapters so side effects can be counted in one place.
 */
export function peer(t: TestEnv, max = 10): AppContext {
  if (!t.dbUrl) throw new Error("peer() needs real Postgres (TEST_DATABASE_URL)");
  return { ...t.ctx, db: openDb(t.dbUrl, max) };
}

export const OWNER_MOBILE = "+15125550142";

/** An account that has finished setup: trial started, Google connected, consent given, texting opted in. */
export async function createActiveAccount(t: TestEnv, overrides: Partial<{ mobile: string; name: string; locationId: string }> = {}): Promise<Account> {
  const a = await createAccount(t.ctx, { ownerName: overrides.name ?? "Maria Rivera", businessName: "Rivera Plumbing", mobile: overrides.mobile ?? OWNER_MOBILE, email: "maria@example.com" });
  const now = t.clock.now();
  const loc = t.mocks.google.locations[0]!;
  await t.ctx.db.query(
    `UPDATE accounts SET status = 'active', sms_opt_in_at = $2, consent_at = $2, google_sub = $3,
       google_account_name = $4, google_location_id = $5, google_location_title = $6,
       google_refresh_token_enc = $7, google_access_token_enc = $8, google_token_expires_at = $9,
       stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_1', billing_status = 'trialing'
     WHERE id = $1`,
    [a.id, now, `sub-${a.id}`, loc.accountName, overrides.locationId ?? loc.locationId, loc.title, t.ctx.cipher.encrypt("refresh-1", `${a.id}:refresh`), t.ctx.cipher.encrypt("access-1", `${a.id}:access`), new Date(now.getTime() + 3600_000)],
  );
  return requireAccount(t.ctx, a.id);
}

let inboundSeq = 0;
/** The owner texts the shared line, then all resulting jobs run. */
export async function ownerTexts(t: TestEnv, text: string, opts: { from?: string; media?: InboundSms["media"] } = {}) {
  inboundSeq++;
  const outcome = await handleInboundSms(t.ctx, { providerId: `in-${inboundSeq}`, from: opts.from ?? OWNER_MOBILE, to: "+15555550100", text, media: opts.media ?? [] });
  await drain(t.ctx);
  return outcome;
}

/** Texts the owner received, in order. */
export function textsTo(t: TestEnv, mobile = OWNER_MOBILE): string[] {
  return t.mocks.sms.sent.filter((m) => m.to === mobile).map((m) => m.text);
}

export function lastText(t: TestEnv, mobile = OWNER_MOBILE): string {
  const all = textsTo(t, mobile);
  return all[all.length - 1] ?? "";
}

/** A minimal valid JPEG header (SOF0 with the given size) padded to `bytes`. */
export function fakeJpeg(width: number, height: number, bytes = 50_000): Buffer {
  const head = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // APP0
    0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, // SOF0
  ]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, bytes - head.length - 2)), Buffer.from([0xff, 0xd9])]);
}

export { drain };

/**
 * Make the first query matching `match` fail once with "connection reset", whether it runs on its own
 * or inside a transaction (in which case the whole transaction rolls back, as it would in Postgres).
 */
export function failQueryOnce(t: TestEnv, match: (sql: string, params?: unknown[]) => boolean) {
  const db = t.ctx.db;
  let done = false;
  type Q = typeof db.query;
  const wrap = (q: Q): Q =>
    (async (sql: string, params?: unknown[]) => {
      if (!done && match(sql, params)) {
        done = true;
        throw new Error("connection reset");
      }
      return q(sql, params);
    }) as Q;
  const origQuery = db.query.bind(db);
  const origTx = db.tx.bind(db);
  (db as { query: Q }).query = wrap(origQuery);
  (db as { tx: typeof db.tx }).tx = ((fn: (inner: typeof db) => Promise<unknown>) =>
    origTx((inner) => {
      const w = { ...inner, query: wrap(inner.query.bind(inner)) } as typeof db;
      w.tx = ((f: (x: typeof db) => Promise<unknown>) => f(w)) as typeof db.tx;
      return fn(w);
    })) as typeof db.tx;
}

