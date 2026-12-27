import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { S3BackupStore } from "../src/adapters/backup-store.js";
import type { BackupStore } from "../src/adapters/types.js";
import { loadConfig } from "../src/config.js";
import { createPgliteDb, type Db } from "../src/db/db.js";
import { newKeyPair, open, seal } from "../src/lib/sealed.js";
import { DAY } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { schedulerTick } from "../src/queue/worker.js";
import { getAccount } from "../src/services/accounts.js";
import { backupHealth, catchUpWithStripe, CHANGED, checkCopy, COPIED_WHOLE, copyLine, LEFT_OUT, restoreCopy, runBackup, tidyBackups } from "../src/services/backup.js";
import { buildDigest } from "../src/services/ops-digest.js";
import { needsYou } from "../src/services/operator.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createFreshDatabase, createTestEnv, drain, openDb, realPg, type TestEnv } from "./helpers.js";
import { startFakeS3 } from "./infra-fake-s3.js";

const KEYS = newKeyPair();

class MemoryStore implements BackupStore {
  files = new Map<string, Buffer>();
  broken?: string;
  async put(name: string, data: AsyncIterable<Buffer>) {
    const parts: Buffer[] = [];
    for await (const c of data) parts.push(c);
    if (this.broken) throw new Error(this.broken);
    this.files.set(name, Buffer.concat(parts));
    return this.files.get(name)!.length;
  }
  async get(name: string) {
    return Readable.from([this.files.get(name)!]);
  }
  async list() {
    return [...this.files.keys()].sort();
  }
  async delete(name: string) {
    this.files.delete(name);
  }
}

async function withStore(env: Record<string, string> = {}): Promise<TestEnv & { store: MemoryStore }> {
  const t = await createTestEnv({ BACKUP_PUBLIC_KEY: KEYS.publicKey, ...env });
  const store = new MemoryStore();
  t.ctx.adapters.backups = store;
  return { ...t, store };
}

const extra: Db[] = [];
afterEach(async () => {
  for (const d of extra.splice(0)) await d.close();
});
async function emptyDb(): Promise<Db> {
  if (realPg) return openDb(await createFreshDatabase());
  const d = await createPgliteDb();
  extra.push(d);
  return d;
}

const collect = async (r: AsyncIterable<Buffer>): Promise<Buffer> => {
  const out: Buffer[] = [];
  for await (const c of r) out.push(c);
  return Buffer.concat(out);
};
/** Only the holder of the private key can do this. */
const plainText = async (file: Buffer): Promise<string> => gunzipSync(await collect(Readable.from([file]).pipe(open({ privateKey: KEYS.privateKey })))).toString("utf8");

/** One customer with something in every table that matters, and one who left. */
async function fill(t: TestEnv) {
  const a = await createActiveAccount(t);
  const gone = await createActiveAccount(t, { mobile: "+15125550177", locationId: "3003", name: "Lee Gone" });
  const now = t.clock.now();
  const q = (sql: string, params: unknown[]) => t.ctx.db.query(sql, params);
  await q(`UPDATE accounts SET status = 'deleted', stripe_subscription_id = 'sub_gone', deleted_at = $2, google_refresh_token_enc = NULL WHERE id = $1`, [gone.id, now]);
  await q(`INSERT INTO api_content (account_id, kind, ref, data, fetched_at) VALUES ($1, 'review', 'r1', '{"comment":"SECRETREVIEW from Priscilla"}', $2)`, [a.id, now]);
  const msg = `INSERT INTO messages (account_id, direction, kind, body, email_text, contains_api_content, status, created_at) VALUES ($1, 'out', $2, $3, $4, $5, $6, $7)`;
  await q(msg, [a.id, "review_prompt", "Priscilla left 5 stars: SECRETREVIEW", "SECRETREVIEW long", true, "sent", now]);
  await q(msg, [a.id, "missed_call", "CALLERNAME called about a leak", "CALLERNAME", false, "sent", now]);
  await q(msg, [a.id, "checkin", "Day 3 check-in, plain \"quotes\", a \\ slash\nand a new line, ñ 🛠", null, false, "queued", now]);
  const draft = `INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, final_text, status, reply_state_reason, created_at) VALUES ($1, $2, 5, $3, $3, $4, 'SECRETREASON', $5)`;
  await q(draft, [a.id, "accounts/1/locations/2/reviews/posted", "Thanks Priscilla!", "posted", now]);
  await q(draft, [a.id, "accounts/1/locations/2/reviews/waiting", "Thanks Priscilla!", "awaiting", now]);
  await q(`INSERT INTO consent_records (account_id, kind, granted, text_shown, created_at, phone) VALUES ($1, 'sms_opt_in', true, 'I agree', $2, '+15125550142')`, [a.id, now]);
  const call = (await q(`INSERT INTO calls (account_id, call_control_id, caller, status, caller_name, job, summary, started_at) VALUES ($1, 'cc1', '+15125550188', 'in_progress', 'CALLERNAME', 'CALLERJOB', 'CALLERSUM', $2) RETURNING id`, [a.id, now])).rows[0] as { id: string };
  await q(`INSERT INTO call_recordings (call_id, prompt, transcript, created_at) VALUES ($1, 'name', 'CALLERNAME', $2)`, [call.id, now]);
  await q(`INSERT INTO photos (account_id, storage_key, owner_text, status, created_at) VALUES ($1, 'photos/1.jpg', 'New boiler', 'posted', $2)`, [a.id, now]);
  await q(`INSERT INTO rate_events (bucket, at) VALUES ('signup:ip:203.0.113.9', $1)`, [now]);
  await enqueue(t.ctx, "onboarding.day3", { accountId: a.id }, { dedupeKey: `day3:${a.id}`, runAt: new Date(now.getTime() + 2 * DAY) });
  await enqueue(t.ctx, "review.reconcile", { accountId: a.id }, { runAt: new Date(now.getTime() + 2 * DAY) });
  return { a, gone };
}

describe("the sealed file", () => {
  const big = randomBytes(300_000);
  const sealed = async () => {
    const s = seal(KEYS.publicKey);
    return { file: await collect(Readable.from([big.subarray(0, 7), big.subarray(7)]).pipe(s.stream)), key: s.key };
  };
  const reopen = (file: Buffer, how: Parameters<typeof open>[0], size: number) => {
    const chunks: Buffer[] = [];
    for (let i = 0; i < file.length; i += size) chunks.push(file.subarray(i, i + size));
    const o = open(how);
    const src = Readable.from(chunks);
    return collect(src.pipe(o));
  };

  it("opens with the private key or the file's own key, whatever pieces it arrives in", async () => {
    const { file, key } = await sealed();
    expect(file.includes(big.subarray(0, 32))).toBe(false);
    for (const size of [1000, 17, 65536, file.length]) expect((await reopen(file, { privateKey: KEYS.privateKey }, size)).equals(big)).toBe(true);
    expect((await reopen(file, { fileKey: key }, 4096)).equals(big)).toBe(true);
  });

  it("refuses a changed or shortened file, another key, and the public key", async () => {
    const { file } = await sealed();
    const flipped = Buffer.from(file);
    flipped[1000]! ^= 1;
    const mine = { privateKey: KEYS.privateKey };
    await expect(reopen(flipped, mine, 4096)).rejects.toThrow("doesn't open");
    await expect(reopen(file.subarray(0, file.length - 1), mine, 4096)).rejects.toThrow("doesn't open");
    await expect(reopen(file.subarray(0, 20), mine, 4096)).rejects.toThrow("doesn't open");
    await expect(reopen(file, { privateKey: newKeyPair().privateKey }, 4096)).rejects.toThrow("doesn't open");
    await expect(reopen(file, { privateKey: KEYS.publicKey }, 4096)).rejects.toThrow("doesn't open");
    await expect(reopen(Buffer.from("not a copy at all, but long enough to have a header in it"), mine, 4096)).rejects.toThrow("isn't one of our");
  });

  it("a mistyped public key stops the app at start, not a week later", () => {
    expect(() => loadConfig({ BACKUP_PUBLIC_KEY: "nope" })).toThrow("BACKUP_PUBLIC_KEY must be 32 bytes");
  });
});

describe("what a copy holds", () => {
  it("every table has been looked at: left out, changed, or fine to copy whole", async () => {
    const t = await createTestEnv();
    const tables = (await t.ctx.db.query<{ n: string }>(`SELECT table_name AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows.map((r) => r.n);
    const decided = [...Object.keys(LEFT_OUT), ...Object.keys(CHANGED), ...COPIED_WHOLE];
    // A new table? Decide in src/services/backup.ts. Google's content and callers' details must be left out.
    expect(tables.filter((n) => !decided.includes(n))).toEqual([]);
    expect(decided.filter((n) => !tables.includes(n))).toEqual([]);
    for (const [table, c] of Object.entries(CHANGED)) {
      const cols = (await t.ctx.db.query<{ n: string }>(`SELECT column_name AS n FROM information_schema.columns WHERE table_name = $1`, [table])).rows.map((r) => r.n);
      expect(Object.keys(c.set ?? {}).filter((x) => !cols.includes(x))).toEqual([]);
    }
  });

  it("nothing from Google, nothing callers said, no internet addresses, and nothing readable without the private key", async () => {
    const t = await withStore();
    await fill(t);
    await t.ctx.db.query(`UPDATE accounts SET google_location_title = 'SECRETTITLE'`);
    const r = (await runBackup(t.ctx))!;
    const file = t.store.files.get(r.name)!;
    expect(file.toString("latin1")).not.toContain("accounts");
    const text = await plainText(file);
    for (const secret of ["SECRETREVIEW", "Priscilla", "SECRETREASON", "SECRETTITLE", "CALLERNAME", "CALLERJOB", "CALLERSUM", "203.0.113.9"]) expect(text).not.toContain(secret);
    expect(text).toContain("maria@example.com");
    expect(text).toContain("I agree");
  });
});

describe("restoring", () => {
  it("brings everything back into an empty database, and the app carries on", async () => {
    const t = await withStore();
    const { a, gone } = await fill(t);
    const r = (await runBackup(t.ctx))!;
    const file = t.store.files.get(r.name)!;
    expect(await checkCopy(Readable.from([file]), open({ privateKey: KEYS.privateKey }))).toEqual({ made: t.clock.now(), counts: r.counts });

    const db = await emptyDb();
    const back = await restoreCopy(db, Readable.from([file]), open({ privateKey: KEYS.privateKey }), t.clock.now());
    expect(back.counts).toEqual(r.counts);
    expect(back.migrated).toEqual([]);
    const ctx = { ...t.ctx, db };
    const was = (await getAccount(t.ctx, a.id))!;
    const now = (await getAccount(ctx, a.id))!;
    expect(now).toEqual({ ...was, google_location_title: null, google_access_token_enc: null, google_token_expires_at: null });
    expect((await getAccount(ctx, gone.id))!.status).toBe("deleted");
    // Exact to the character and the microsecond.
    const plain = `SELECT id, body, status, created_at::text AS at FROM messages WHERE kind = 'checkin'`;
    expect((await db.query<{ body: string }>(plain)).rows[0]).toEqual({ ...(await t.ctx.db.query<object>(plain)).rows[0], status: "failed" });
    // The posted reply is remembered, so the review isn't answered twice. The one that was waiting starts over.
    expect((await db.query(`SELECT review_name FROM review_drafts`)).rows).toEqual([{ review_name: "accounts/1/locations/2/reviews/posted" }]);
    expect((await db.query(`SELECT type FROM jobs`)).rows).toEqual([{ type: "onboarding.day3" }]);
    // New rows get new numbers.
    await enqueue(ctx, "review.reconcile", { accountId: a.id });
    expect((await db.query(`SELECT count(DISTINCT seq)::int AS n FROM jobs`)).rows).toEqual([{ n: 2 }]);
  });

  it("drops scheduled texts that came due since the copy", async () => {
    const t = await withStore();
    await fill(t);
    const r = (await runBackup(t.ctx))!;
    const db = await emptyDb();
    const back = await restoreCopy(db, await t.store.get(r.name), open({ privateKey: KEYS.privateKey }), new Date(t.clock.now().getTime() + 5 * DAY));
    expect(back.dropped).toBe(1);
  });

  it("refuses a database that has anything in it, and leaves nothing behind when the copy is damaged", async () => {
    const t = await withStore();
    await fill(t);
    const r = (await runBackup(t.ctx))!;
    const key = { privateKey: KEYS.privateKey };
    await expect(restoreCopy(t.ctx.db, await t.store.get(r.name), open(key))).rejects.toThrow("isn't empty");
    const db = await emptyDb();
    const file = t.store.files.get(r.name)!;
    const bad = Buffer.from(file);
    bad[bad.length - 1]! ^= 1; // only the very last byte
    await expect(restoreCopy(db, Readable.from([bad]), open(key))).rejects.toThrow("doesn't open");
    await expect(restoreCopy(db, Readable.from([file.subarray(0, file.length - 500)]), open(key))).rejects.toThrow();
    expect((await db.query(`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'`)).rowCount).toBe(0);
    await restoreCopy(db, Readable.from([file]), open(key)); // and it is still usable
  });

  it("a copy from an older version is loaded as it was, then brought up to date", async () => {
    const t = await withStore();
    await fill(t);
    await t.ctx.db.query(`DROP TABLE backups`);
    await t.ctx.db.query(`DELETE FROM schema_migrations WHERE id = '016_infra'`);
    await t.ctx.db.query(`CREATE TABLE backups (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, started_at timestamptz, finished_at timestamptz, bytes bigint, row_count int, error text)`);
    const r = (await runBackup(t.ctx))!;
    const db = await emptyDb();
    expect((await restoreCopy(db, await t.store.get(r.name), open({ privateKey: KEYS.privateKey }))).migrated).toEqual(["016_infra"]);
  });
});

describe("every week", () => {
  it("one copy a week, checked, and old ones deleted by age", async () => {
    const t = await withStore();
    for (let d = 0; d < 60; d++) {
      await schedulerTick(t.ctx);
      await drain(t.ctx);
      t.clock.advance(DAY);
    }
    expect((await t.ctx.db.query(`SELECT 1 FROM backups WHERE error IS NULL`)).rowCount).toBe(9); // days 0, 7, ... 56
    expect(t.store.files.size).toBe(4);
    const oldest = (await t.store.list())[0]!;
    expect(t.clock.now().getTime() - Date.parse(oldest.slice(0, 10))).toBeLessThanOrEqual(30 * DAY);
    expect(t.mocks.alerts.sent).toEqual([]);
    expect(copyLine(await backupHealth(t.ctx))).toMatch(/, \d+ KB, checked$/);
  });

  it("a failure is alerted, tried again the next day, and after 8 days is on the alert, the console and the morning email", async () => {
    const t = await withStore();
    const run = async () => {
      await schedulerTick(t.ctx);
      await drain(t.ctx);
      for (let i = 0; i < 4; i++) {
        t.clock.advance(3600_000);
        await drain(t.ctx);
      }
      t.clock.advance(20 * 3600_000);
    };
    await run();
    expect(t.store.files.size).toBe(1);
    t.store.broken = "Access Denied for key AKIA with maria@example.com";
    for (let d = 1; d < 8; d++) await run();
    expect(t.mocks.alerts.sent.map((x) => x.title)).toEqual(["job backup.run gave up"]);
    expect((await t.ctx.db.query<{ error: string }>(`SELECT error FROM backups WHERE error IS NOT NULL LIMIT 1`)).rows[0]!.error).not.toContain("maria@");
    expect((await backupHealth(t.ctx)).stale).toBe(false);
    await run();
    await run();
    expect(t.mocks.alerts.sent.map((x) => x.title)).toContain("no good copy of the database for more than a week");
    expect((await needsYou(t.ctx)).filter((n) => n.kind === "backup")).toHaveLength(1);
    expect((await buildDigest(t.ctx))!.text).toContain("No good copy of the database outside the host for");
    // Working again: the next day's try clears it.
    t.store.broken = undefined;
    await run();
    expect((await backupHealth(t.ctx)).stale).toBe(false);
    expect((await needsYou(t.ctx)).filter((n) => n.kind === "backup")).toHaveLength(0);
  });

  it("an upload that arrives damaged counts as a failure and is removed", async () => {
    const t = await withStore();
    const get = t.store.get.bind(t.store);
    t.store.get = async (name) => {
      const f = Buffer.from(t.store.files.get(name)!);
      f[f.length - 40]! ^= 1;
      t.store.files.set(name, f);
      return get(name);
    };
    await expect(runBackup(t.ctx)).rejects.toThrow("doesn't open");
    expect(t.store.files.size).toBe(0);
    expect((await backupHealth(t.ctx)).last).toBeNull();
  });

  it("old copies go even when no new one works, and files that aren't ours stay", async () => {
    const t = await withStore();
    await runBackup(t.ctx);
    t.store.files.set("notes.txt", Buffer.from("x"));
    t.clock.advance(28 * DAY + 1000);
    expect(await tidyBackups(t.ctx)).toBe(1);
    expect(await t.store.list()).toEqual(["notes.txt"]);
  });

  it("the privacy page mentions copies when there are any", async () => {
    for (const on of [true, false]) {
      const t = on ? await withStore() : await createTestEnv();
      const app = await buildServer(t.ctx);
      const page = (await app.inject({ url: "/privacy" })).body;
      expect(page.includes("Each is deleted after 28 days")).toBe(on);
      await app.close();
    }
  });

  it("does nothing at all until it is set up", async () => {
    const t = await createTestEnv();
    await schedulerTick(t.ctx);
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type LIKE 'backup%'`)).rowCount).toBe(0);
    expect(copyLine(await backupHealth(t.ctx))).toBe("not set up");
    expect(await needsYou(t.ctx)).toEqual([]);
  });
});

describe("the storage client", () => {
  it("uploads in equal parts without holding it all, lists every page, reads back and deletes", async () => {
    const s3 = await startFakeS3();
    try {
      const store = new S3BackupStore("copies", { region: "auto", endpoint: s3.url, accessKeyId: "k", secretAccessKey: "s" });
      const data = randomBytes(21 * 1024 * 1024 + 123);
      const chunks = function* () {
        for (let i = 0; i < data.length; i += 100_000) yield data.subarray(i, i + 100_000);
      };
      expect(await store.put("a", Readable.from(chunks()))).toBe(data.length);
      expect(s3.requests.filter((r) => r.includes("partNumber"))).toHaveLength(5);
      expect(s3.objects.get("backups/a")!.equals(data)).toBe(true);
      expect((await collect(await store.get("a"))).equals(data)).toBe(true);
      for (const n of ["b", "c", "d", "e"]) await store.put(n, Readable.from([Buffer.from(n)]));
      expect(await store.list()).toEqual(["a", "b", "c", "d", "e"]);
      await store.delete("a");
      expect(await store.list()).toEqual(["b", "c", "d", "e"]);
      // A failed upload leaves no parts behind to be billed for.
      s3.failNext.match = /partNumber=2/;
      await expect(store.put("f", Readable.from(chunks()))).rejects.toThrow();
      expect(s3.uploads.size).toBe(0);
    } finally {
      await s3.close();
    }
  });
});

describe("catching up with Stripe after a restore", () => {
  it("closes accounts that left since, applies what changed, and names customers nobody here knows", async () => {
    const t = await createTestEnv();
    const stays = await createActiveAccount(t);
    const left = await createActiveAccount(t, { mobile: "+15125550177", locationId: "3003" });
    await t.ctx.db.query(`UPDATE accounts SET stripe_subscription_id = 'sub_left', stripe_customer_id = 'cus_left' WHERE id = $1`, [left.id]);
    t.mocks.billing.subscriptions = [
      { type: "subscription_updated", accountId: stays.id, customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null },
      { type: "subscription_deleted", accountId: left.id, customerId: "cus_left", subscriptionId: "sub_left", reason: "cancellation_requested" },
      { type: "subscription_updated", accountId: "7d0c1c1e-0000-4000-8000-000000000000", customerId: "cus_new", subscriptionId: "sub_new", status: "trialing", trialEnd: null },
      { type: "subscription_deleted", customerId: "cus_old", subscriptionId: "sub_old" },
    ];
    expect(await catchUpWithStripe(t.ctx)).toEqual({ looked: 4, left: 1, strangers: ["cus_new"], unfinished: [] });
    expect((await getAccount(t.ctx, stays.id))!.billing_status).toBe("active");
    await drain(t.ctx);
    expect((await getAccount(t.ctx, left.id))!.status).toBe("deleted");
    expect((await getAccount(t.ctx, stays.id))!.status).toBe("active");
    // Running it again changes nothing.
    expect(await catchUpWithStripe(t.ctx)).toMatchObject({ left: 0 });
  });
});
