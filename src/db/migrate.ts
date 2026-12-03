import type { Db } from "./db.js";
import { migrations } from "./migrations.js";

/** Any fixed number: every process that migrates takes the same lock. */
const MIGRATION_LOCK = 4_172_026;

/**
 * Apply pending migrations in one transaction under an advisory lock, so the web service and
 * the worker starting together can't both run the same migration, and a failed migration
 * leaves the schema as it was.
 */
export async function migrate(db: Db): Promise<string[]> {
  return db.tx(async (t) => {
    await t.query(`SELECT pg_advisory_xact_lock($1)`, [MIGRATION_LOCK]);
    await t.query(`CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await t.query<{ id: string }>(`SELECT id FROM schema_migrations`)).rows.map((r) => r.id));
    const known = new Set(migrations.map((m) => m.id));
    const unknown = [...done].filter((id) => !known.has(id));
    // A database migrated by a newer build: refuse to run old code against it.
    if (unknown.length) throw new Error(`database has migrations this build doesn't know: ${unknown.join(", ")}`);
    const applied: string[] = [];
    for (const m of migrations) {
      if (done.has(m.id)) continue;
      for (const stmt of splitStatements(m.sql)) await t.query(stmt);
      await t.query(`INSERT INTO schema_migrations (id) VALUES ($1)`, [m.id]);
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
