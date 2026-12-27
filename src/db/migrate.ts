import type { Db } from "./db.js";
import { type Migration, migrations } from "./migrations.js";

/** Any fixed number: every process that migrates takes the same lock. */
const MIGRATION_LOCK = 4_172_026;

/**
 * Apply pending migrations in one transaction under an advisory lock, so the web service and
 * the worker starting together can't both run the same migration, and a failed migration
 * leaves the schema as it was.
 *
 * A database migrated by a newer build is fine to run on (a rollback) unless one of those
 * migrations was marked breaking, or doesn't say.
 */
export async function migrate(db: Db, list: Migration[] = migrations, lockTimeoutMs = 15_000): Promise<string[]> {
  return db.tx(async (t) => {
    // Building an index can outlast the normal query limit. Waiting for a table lock can't: every
    // other query on that table would queue up behind us, so give up and let the deploy fail instead.
    await t.query(`SET LOCAL statement_timeout = 0`);
    await t.query(`SELECT pg_advisory_xact_lock($1)`, [MIGRATION_LOCK]);
    await t.query(`SET LOCAL lock_timeout = ${Math.round(lockTimeoutMs)}`);
    await t.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const cols = await t.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'schema_migrations' AND column_name = 'breaking'`);
    if (!cols.rows.length) await t.query(`ALTER TABLE schema_migrations ADD COLUMN breaking boolean`);
    const rows = (await t.query<{ id: string; breaking: boolean | null }>(`SELECT id, breaking FROM schema_migrations`)).rows;
    const done = new Set(rows.map((r) => r.id));
    const known = new Set(list.map((m) => m.id));
    const unknown = rows.filter((r) => !known.has(r.id) && r.breaking !== false).map((r) => r.id);
    if (unknown.length) throw new Error(`database has migrations this build doesn't know: ${unknown.join(", ")}`);
    const applied: string[] = [];
    for (const m of list) {
      if (done.has(m.id)) continue;
      for (const stmt of splitStatements(m.sql)) await t.query(stmt);
      await t.query(`INSERT INTO schema_migrations (id, breaking) VALUES ($1, $2)`, [m.id, m.breaking ?? false]);
      applied.push(m.id);
    }
    return applied;
  });
}

/** Strip comments first, then split. Our migrations never put semicolons inside string literals. */
function splitStatements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}
