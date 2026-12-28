import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import type { Transform } from "node:stream";
import type { BillingEvent } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { migrate } from "../db/migrate.js";
import { migrations } from "../db/migrations.js";
import { randomToken } from "../lib/crypto.js";
import { redact } from "../lib/redact.js";
import { open, seal, WONT_OPEN } from "../lib/sealed.js";
import { DAY, HOUR, localParts, shortDate } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { alertOnce } from "./alerting.js";
import { handleBillingEvent } from "./billing.js";

/**
 * A weekly copy of the database outside the host, for the day the host or our account there is gone. (For an
 * ordinary mistake, the host's own recovery to a point in time is newer and quicker.)
 *
 * Made here rather than with pg_dump: pg_dump has to be at least as new as the server, and the image's isn't.
 * It also couldn't leave things out. Rows are read a few hundred at a time in one read-only snapshot, zipped,
 * encrypted (lib/sealed.ts) and uploaded as they come, so memory stays flat however big the database is.
 *
 * What a copy must not hold: Google's content may be kept 30 days at most, and a copy made on day 29 would
 * outlive that. So review text, ratings, profile details, metrics and every text that quoted them are left out
 * when the copy is made, not cleaned up later. The same goes for what callers said, which we promise to delete
 * after 30 days. What is left is ours and our customers' own: accounts, consent, billing, the log.
 * People who close their account age out with the copies, within BACKUP_KEEP_DAYS (28).
 */

const GONE = "[not in the copy: contained Google data or a caller's details]";
const NOT_SENT = "not sent: the database was restored from a copy";

/** Tables whose rows stay behind, and why. A test makes every new table choose: here, CHANGED or COPIED_WHOLE. */
export const LEFT_OUT: Record<string, string> = {
  api_content: "Google's content",
  oauth_states: "sign-ins under way, an hour old at most",
  rate_events: "internet addresses, a week old at most",
  voice_events: "which webhooks were handled",
  forwarding_tests: "test calls of the last minutes",
  worker_heartbeats: "which workers are running",
  alert_log: "when alerts last went out",
  setup_checks: "what the setup check found, which is out of date the day after",
  backups: "where the copies are, which the store itself knows",
  schema_migrations: "written by the restore",
};

/**
 * Tables copied with some values or rows changed. Work that was under way is closed or left out: its jobs aren't
 * in the copy, and a text or post that did go out after the copy must not go out again.
 */
export const CHANGED: Record<string, { set?: Record<string, string>; where?: string }> = {
  accounts: {
    // The profile's name is Google's. The daily profile check fills it in again; until then the name typed at sign-up is used.
    set: { google_location_title: "NULL", google_access_token_enc: "NULL", google_token_expires_at: "NULL", payment_action_url: "NULL", resume_nonce: "NULL" },
  },
  messages: {
    set: {
      body: `CASE WHEN redacted_at IS NULL AND (contains_api_content OR kind = 'missed_call') THEN '${GONE.replace("'", "''")}' ELSE body END`,
      email_text: `CASE WHEN contains_api_content OR kind = 'missed_call' THEN NULL ELSE email_text END`,
      redacted_at: `CASE WHEN contains_api_content OR kind = 'missed_call' THEN COALESCE(redacted_at, now()) ELSE redacted_at END`,
      status: `CASE WHEN status = 'queued' THEN 'failed' ELSE status END`,
      error: `CASE WHEN status = 'queued' THEN '${NOT_SENT}' ELSE error END`,
      email_copy_status: `CASE WHEN email_copy_status = 'queued' THEN 'failed' ELSE email_copy_status END`,
    },
  },
  review_drafts: {
    // Replies name reviewers. They are on Google, and a review still waiting for one is found again within hours.
    where: `status NOT IN ('queued', 'awaiting', 'approved', 'posting')`,
    set: { draft_text: `''`, final_text: "NULL", pending_edit: "NULL", star_rating: "NULL", reply_state_reason: "NULL" },
  },
  photos: { set: { source_url: "NULL", status: `CASE WHEN status = 'received' THEN 'failed' ELSE status END`, error: `CASE WHEN status = 'received' THEN '${NOT_SENT}' ELSE error END` } },
  // A notice that was still on its way shows as failed, so the operator can send it from /ops/notices. That asks the email service first whether it went.
  announcement_sends: { set: { status: `CASE WHEN status IN ('queued', 'sending') THEN 'failed' ELSE status END`, error: `CASE WHEN status IN ('queued', 'sending') THEN '${NOT_SENT}' ELSE error END` } },
  hours_requests: { where: `status NOT IN ('checking', 'awaiting', 'approved', 'posting')` },
  calls: { set: { caller_name: "NULL", job: "NULL", summary: "NULL", status: "'processed'" } },
  call_recordings: { set: { transcript: "NULL", provider_url: "NULL" } },
  // An open invite holds the name and number of someone who isn't a customer. It is quicker to make a new one than to keep that.
  invites: { where: "account_id IS NOT NULL" },
  owner_feedback: { set: { held_text: "NULL", held_draft_id: "NULL", held_at: "NULL" } },
  // Only what is scheduled for later and nothing else would schedule again.
  jobs: { where: `status = 'queued' AND type IN ('onboarding.day3', 'billing.trial_ending', 'billing.ended_notice')`, set: { last_error: "NULL" } },
};

export const COPIED_WHOLE: ReadonlySet<string> = new Set(["consent_records", "weekly_summaries", "stripe_events", "trials_used", "billing_disputes", "voice_numbers", "billing_notices", "announcements", "operator_audit"]);

const ROWS_AT_ONCE = 50;
const FORMAT = 1;
const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

type Header = { format: number; made: string; migrations: string[] };
export type Counts = Record<string, number>;

/** The app's tables, each after the ones it refers to. */
async function tablesInOrder(db: Db): Promise<string[]> {
  const all = (await db.query<{ name: string }>(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1`)).rows.map((r) => r.name);
  const refs = (
    await db.query<{ name: string; needs: string }>(
      `SELECT c.relname AS name, p.relname AS needs FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
       WHERE k.contype = 'f' AND k.connamespace = current_schema()::regnamespace AND c.oid <> p.oid`,
    )
  ).rows;
  const out: string[] = [];
  const add = (name: string, above: string[]) => {
    if (out.includes(name)) return;
    if (above.includes(name)) throw new Error(`tables refer to each other in a circle: ${[...above, name].join(", ")}`);
    for (const r of refs) if (r.name === name) add(r.needs, [...above, name]);
    out.push(name);
  };
  for (const name of all) add(name, []);
  return out;
}

/**
 * The copy as lines of JSON: a header, then for each table its columns and its rows, and at the end how many
 * rows each had. Values are Postgres's own JSON, passed through as text, so no number or date is rounded on the way.
 */
async function* copyLines(db: Db, now: Date): AsyncGenerator<string> {
  const applied = (await db.query<{ id: string }>(`SELECT id FROM schema_migrations`)).rows.map((r) => r.id);
  yield `${JSON.stringify({ format: FORMAT, made: now.toISOString(), migrations: applied } satisfies Header)}\n`;
  const counts: Counts = {};
  for (const table of await tablesInOrder(db)) {
    if (table in LEFT_OUT) continue;
    const change = CHANGED[table] ?? {};
    const columns = (await db.query<{ name: string }>(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND is_generated = 'NEVER' ORDER BY ordinal_position`, [table])).rows.map((r) => r.name);
    yield `${JSON.stringify({ table, columns })}\n`;
    counts[table] = 0;
    const select = columns.map((c) => (change.set?.[c] ? `${change.set[c]} AS ${quote(c)}` : quote(c))).join(", ");
    await db.query(`DECLARE copy_rows NO SCROLL CURSOR FOR SELECT row_to_json(x)::text AS row FROM (SELECT ${select} FROM ${quote(table)}${change.where ? ` WHERE ${change.where}` : ""}) x`);
    for (;;) {
      const rows = (await db.query<{ row: string }>(`FETCH ${ROWS_AT_ONCE} FROM copy_rows`)).rows;
      if (!rows.length) break;
      counts[table] += rows.length;
      yield `[${rows.map((r) => r.row).join(",")}]\n`;
    }
    await db.query(`CLOSE copy_rows`);
  }
  yield `${JSON.stringify({ end: counts })}\n`;
}

/** Like readline, which reads up to a thousand lines ahead: here a line can be 100 KB, and that is most of our memory. */
async function* textLines(input: AsyncIterable<Buffer>): AsyncGenerator<string> {
  let held: Buffer[] = [];
  for await (const chunk of input) {
    let from = 0;
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, from)) {
      yield Buffer.concat([...held, chunk.subarray(from, i)]).toString("utf8");
      held = [];
      from = i + 1;
    }
    if (from < chunk.length) held.push(chunk.subarray(from));
  }
  if (held.length) yield Buffer.concat(held).toString("utf8");
}

type Line = { header: Header } | { table: string; columns: string[] } | { rows: string } | { end: Counts };

/** Decrypts and unzips a copy, line by line. Nothing it gives is proven until it has reached the end without an error. */
async function* readCopy(file: Readable, opener: Transform): AsyncGenerator<Line> {
  const plain = new PassThrough();
  const flow = pipeline(file, opener, createGunzip(), plain);
  flow.catch(() => undefined); // reported below, once the reader stops
  let first = true;
  let ended = false;
  try {
    for await (const line of textLines(plain)) {
      if (line.startsWith("[")) {
        yield { rows: line };
        continue;
      }
      const j = JSON.parse(line) as Header & { table?: string; columns?: string[]; end?: Counts };
      if (first) {
        if (j.format !== FORMAT) throw new Error("this copy was made by a version of the app that this one can't read");
        yield { header: j };
      } else if (j.end) {
        ended = true;
        yield { end: j.end };
      } else yield { table: j.table!, columns: j.columns! };
      first = false;
    }
    await flow;
  } catch (e) {
    // Under the wrong key the zip breaks before the end of the file is reached.
    throw (e as { code?: string }).code?.startsWith("Z_") ? new Error(WONT_OPEN) : e;
  } finally {
    plain.destroy();
    file.destroy();
  }
  if (!ended) throw new Error("the copy is cut short");
}

const sameCounts = (a: Counts, b: Counts): boolean => {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].every((n) => a[n] === b[n]);
};
const total = (c: Counts): number => Object.values(c).reduce((t, n) => t + n, 0);

/** Read a whole copy and count what is in it, without a database. */
export async function checkCopy(file: Readable, opener: Transform): Promise<{ made: Date; counts: Counts }> {
  const counts: Counts = {};
  let made = new Date(0);
  let table = "";
  let end: Counts = {};
  for await (const l of readCopy(file, opener)) {
    if ("header" in l) made = new Date(l.header.made);
    else if ("table" in l) counts[(table = l.table)] = 0;
    else if ("rows" in l) counts[table]! += (JSON.parse(l.rows) as unknown[]).length;
    else end = l.end;
  }
  if (!sameCounts(counts, end)) throw new Error("the copy doesn't hold the rows it says it does");
  return { made, counts };
}

/** Names start with the date, so they sort by age, and a restored database can still tell how old each copy is. */
const copyName = (now: Date): string => `${now.toISOString().slice(0, 19).replaceAll(":", "-")}Z-${randomToken(4).replace(/[^A-Za-z0-9]/g, "x")}.ppcopy`;
export function copyDate(name: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z-\w+\.ppcopy$/.exec(name);
  return m ? new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : null;
}

/** Make a copy, upload it, then download it again and check it opens and holds every row. */
export async function runBackup(ctx: AppContext): Promise<{ name: string; counts: Counts } | null> {
  const store = ctx.adapters.backups;
  const publicKey = ctx.config.BACKUP_PUBLIC_KEY;
  if (!store || !publicKey) return null;
  const now = ctx.clock.now();
  const name = copyName(now);
  const id = (await ctx.db.query<{ id: string }>(`INSERT INTO backups (name, started_at) VALUES ($1, $2) RETURNING id`, [name, now])).rows[0]!.id;
  try {
    const sealed = seal(publicKey);
    let bytes = 0;
    await ctx.db.tx(async (t) => {
      await t.query(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
      // Between two reads we may be waiting for an upload.
      await t.query(`SET LOCAL idle_in_transaction_session_timeout = '10min'`);
      await t.query(`SET LOCAL statement_timeout = '5min'`); // and our own limit on waiting for an answer, below
      const out = new PassThrough();
      const flow = pipeline(Readable.from(copyLines(t, now)), createGzip(), sealed.stream, out);
      flow.catch(() => undefined); // ends `out` with the same error, which the upload then throws
      try {
        bytes = await store.put(name, out);
      } finally {
        out.destroy();
        // Wait for the reader to let go of the connection before the transaction ends.
        await flow.catch((e: Error) => {
          if ((e as { code?: string }).code !== "ERR_STREAM_PREMATURE_CLOSE") throw e;
        });
      }
    }, { answerWithinMs: 5 * 60_000 + 10_000 });
    const { counts } = await checkCopy(await store.get(name), open({ fileKey: sealed.key }));
    await ctx.db.query(`UPDATE backups SET finished_at = $2, bytes = $3, row_count = $4 WHERE id = $1`, [id, ctx.clock.now(), bytes, total(counts)]);
    ctx.log.info("database copied", { bytes, rows: total(counts) });
    return { name, counts };
  } catch (e) {
    await ctx.db.query(`UPDATE backups SET finished_at = $2, error = $3 WHERE id = $1`, [id, ctx.clock.now(), redact((e as Error).message).slice(0, 500)]).catch(() => undefined);
    await store.delete(name).catch(() => undefined);
    throw e;
  }
}

const EVERY_DAYS = 7;
/** A week and a day: the weekly copy and the next day's try both failed. */
export const STALE_DAYS = 8;

export type BackupHealth = { on: boolean; last: Date | null; bytes: number | null; stale: boolean; days: number | null };

/** When the last good copy was made. Stale counts from the first try when there never was one. */
export async function backupHealth(ctx: AppContext): Promise<BackupHealth> {
  if (!ctx.config.BACKUP_PUBLIC_KEY) return { on: false, last: null, bytes: null, stale: false, days: null };
  const good = (await ctx.db.query<{ started_at: Date; bytes: string }>(`SELECT started_at, bytes FROM backups WHERE finished_at IS NOT NULL AND error IS NULL ORDER BY started_at DESC LIMIT 1`)).rows[0];
  const first = (await ctx.db.query<{ at: Date | null }>(`SELECT min(started_at) AS at FROM backups`)).rows[0]?.at;
  const since = good?.started_at ?? first ?? null;
  const age = since ? ctx.clock.now().getTime() - new Date(since).getTime() : null;
  return { on: true, last: good?.started_at ?? null, bytes: good ? Number(good.bytes) : null, stale: age !== null && age > STALE_DAYS * DAY, days: age === null ? null : Math.floor(age / DAY) };
}

/** "Dec 26, 1.2 MB, checked", for the console and the Monday email. */
export function copyLine(h: BackupHealth): string {
  if (!h.on) return "not set up";
  if (!h.last) return "none yet";
  const size = h.bytes! >= 1e6 ? `${(h.bytes! / 1e6).toFixed(1)} MB` : `${Math.ceil(h.bytes! / 1000)} KB`;
  return `${shortDate(localParts(h.last, "America/New_York"))}, ${size}, checked`;
}

/** Called by every scheduler tick. A copy that failed is tried again the next day, not the next week. */
export async function queueBackups(ctx: AppContext, day: string): Promise<void> {
  if (!ctx.adapters.backups) return;
  const h = await backupHealth(ctx);
  if (!h.last || ctx.clock.now().getTime() - h.last.getTime() >= EVERY_DAYS * DAY) await enqueue(ctx, "backup.run", {}, { dedupeKey: `backup:${day}`, maxAttempts: 3, reviveFailed: false, lane: "backup" });
  await enqueue(ctx, "backup.tidy", {}, { dedupeKey: `backup_tidy:${day}`, reviveFailed: false, lane: "backup" });
  if (h.stale) await alertOnce(ctx, "backup:stale", 23 * HOUR, { title: "no good copy of the database for more than a week", detail: { "days since the last one": h.last ? h.days : "there has never been one" } });
}

/** Daily: delete copies past their time. By age alone, even when no newer copy worked: that is what was promised to people who left. */
export async function tidyBackups(ctx: AppContext): Promise<number> {
  const store = ctx.adapters.backups;
  if (!store) return 0;
  const now = ctx.clock.now();
  const before = now.getTime() - ctx.config.BACKUP_KEEP_DAYS * DAY;
  let n = 0;
  for (const name of await store.list()) {
    const made = copyDate(name);
    if (!made || made.getTime() >= before) continue;
    await store.delete(name);
    await ctx.db.query(`UPDATE backups SET deleted_at = $2 WHERE name = $1`, [name, now]);
    n++;
  }
  await ctx.db.query(`DELETE FROM backups WHERE started_at < $1`, [new Date(now.getTime() - 400 * DAY)]);
  return n;
}

/**
 * Load a copy into an empty database: its own version of the tables first, then the rows, then the migrations made
 * since. All in one transaction, so a copy that turns out to be damaged at its last byte leaves nothing behind.
 */
export async function restoreCopy(db: Db, file: Readable, opener: Transform, now = new Date()): Promise<{ made: Date; counts: Counts; migrated: string[]; dropped: number }> {
  const there = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema()`);
  if (Number(there.rows[0]?.n)) throw new Error("that database isn't empty. Restore into a new one, so nothing can be overwritten");
  const result = await db.tx(async (t) => {
    await t.query(`SET LOCAL statement_timeout = 0`);
    await t.query(`SET LOCAL idle_in_transaction_session_timeout = 0`);
    const counts: Counts = {};
    let made = now;
    let table = "";
    let columns = "";
    let end: Counts = {};
    for await (const l of readCopy(file, opener)) {
      if ("header" in l) {
        made = new Date(l.header.made);
        const known = new Set(migrations.map((m) => m.id));
        const unknown = l.header.migrations.filter((m) => !known.has(m));
        if (unknown.length) throw new Error(`the copy is from a newer version of the app (${unknown.join(", ")}). Restore it with that version`);
        await migrate(t, migrations.filter((m) => l.header.migrations.includes(m.id)));
      } else if ("table" in l) {
        table = l.table;
        columns = l.columns.map(quote).join(", ");
        counts[table] = 0;
      } else if ("rows" in l) {
        const r = await t.query(`INSERT INTO ${quote(table)} (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::${quote(table)}, $1::json)`, [l.rows]);
        counts[table]! += r.rowCount;
      } else end = l.end;
    }
    if (!sameCounts(counts, end)) throw new Error("not every row went in");
    const serial = await t.query<{ tbl: string; col: string }>(`SELECT table_name AS tbl, column_name AS col FROM information_schema.columns WHERE table_schema = current_schema() AND column_default LIKE 'nextval(%'`);
    for (const s of serial.rows) await t.query(`SELECT setval(pg_get_serial_sequence($1, $2), (SELECT COALESCE(max(${quote(s.col)}), 0) + 1 FROM ${quote(s.tbl)}), false)`, [quote(s.tbl), s.col]);
    const migrated = await migrate(t);
    // Due between the copy and now: they most likely went out before the database was lost.
    const dropped = (await t.query(`DELETE FROM jobs WHERE run_at < $1`, [now])).rowCount;
    return { made, counts, migrated, dropped };
  });
  await db.query(`ANALYZE`);
  return result;
}

/**
 * After a restore, everything Stripe did since the copy is missing here: people who left, trials that turned into
 * paying customers, failed cards. Ask Stripe how every subscription stands now and apply it as if the events had
 * just come in. Someone who left since is closed again. Run it before the worker starts, or people who left get texts.
 */
export async function catchUpWithStripe(ctx: AppContext): Promise<{ looked: number; left: number; strangers: string[]; unfinished: string[] }> {
  const strangers: string[] = [];
  let looked = 0;
  let left = 0;
  const all: Array<Extract<BillingEvent, { type: "subscription_updated" | "subscription_deleted" }>> = [];
  for await (const ev of ctx.adapters.billing.allSubscriptions()) if (ev.type === "subscription_updated" || ev.type === "subscription_deleted") all.push(ev);
  // Someone whose plan ended and who paid again since: the old one only makes room. Taken as it comes (Stripe lists the
  // newest first), the one they pay for would look like a duplicate and be cancelled.
  const paysAgain = new Set(all.flatMap((ev) => (ev.type === "subscription_updated" && ev.status !== "incomplete_expired" && ev.accountId ? [ev.accountId] : [])));
  for (const ev of all) {
    if (ev.type === "subscription_deleted" && ev.accountId && paysAgain.has(ev.accountId)) await ctx.db.query(`UPDATE accounts SET billing_status = 'canceled' WHERE id::text = $1 AND stripe_subscription_id = $2 AND status IN ('pending', 'active')`, [ev.accountId, ev.subscriptionId]);
  }
  for (const ev of all) {
    looked++;
    const ended = ev.type === "subscription_deleted";
    const find = () =>
      ctx.db.query<{ status: string; billing_status: string; stripe_subscription_id: string | null }>(
        `SELECT status, billing_status, stripe_subscription_id FROM accounts WHERE id::text = $1 OR stripe_subscription_id = $2 OR stripe_customer_id = $3 ORDER BY (status = 'deleted'), created_at DESC LIMIT 1`,
        [ev.accountId ?? "", ev.subscriptionId, ev.customerId],
      );
    const a = (await find()).rows[0];
    if (!a || a.status === "deleted") {
      // Signed up after the copy was made, so nobody here knows them, and they are still being charged.
      if (!ended && ev.status !== "incomplete_expired") strangers.push(ev.customerId);
      continue;
    }
    // Known to be over already: saying it again would send them a second notice.
    if (ended && a.billing_status === "canceled") continue;
    await handleBillingEvent(ctx, ev);
    if ((await find()).rows[0]?.status === "cancelled" && a.status !== "cancelled") left++;
  }
  // Here they are half way through setup. By now they may have finished it and be paying for it, so the rule that cancels
  // unfinished setups must leave them alone: a person asks them to go through the last steps again.
  const unsure = await ctx.db.query<{ id: string }>(
    `UPDATE accounts SET setup_unsure_at = COALESCE(setup_unsure_at, $1) WHERE status = 'pending' AND offboard_at IS NULL AND stripe_subscription_id IS NOT NULL AND billing_status IN ('trialing', 'active', 'past_due', 'unpaid', 'paused') RETURNING id`,
    [ctx.clock.now()],
  );
  return { looked, left, strangers, unfinished: unsure.rows.map((r) => r.id) };
}
