import pg from "pg";

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

/** Minimal database surface used across the app. Backed by `pg` in production and PGlite in tests. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createPgDb(connectionString: string, opts: { max?: number } = {}): Db {
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10 });
  // An idle connection the server drops (restart, failover, idle timeout) emits 'error' on the pool;
  // with no listener that is an uncaught exception that kills the process. The pool replaces the client.
  pool.on("error", (e) => console.error(JSON.stringify({ level: "error", msg: "idle database connection lost", error: e.message })));
  const wrap = (client: pg.Pool | pg.PoolClient): Pick<Db, "query"> => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await client.query(sql, params as unknown[]);
      return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
    },
  });
  const db: Db = {
    ...wrap(pool),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const inner: Db = { ...wrap(client), tx: (f) => f(inner), close: async () => {} };
        const out = await fn(inner);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
  return db;
}

/** PGlite (in-process Postgres) — used by tests and the local simulator; no server needed. */
export async function createPgliteDb(): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const lite = new PGlite();
  type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> };
  const wrap = (q: Q): Pick<Db, "query"> => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await q.query(sql, params);
      return { rows: r.rows as T[], rowCount: r.affectedRows || r.rows.length };
    },
  });
  const db: Db = {
    ...wrap(lite as unknown as Q),
    async tx(fn) {
      return lite.transaction(async (t) => {
        const inner: Db = { ...wrap(t as unknown as Q), tx: (f) => f(inner), close: async () => {} };
        return fn(inner);
      });
    },
    close: () => lite.close(),
  };
  return db;
}
