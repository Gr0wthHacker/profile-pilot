import pg from "pg";

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

/** Minimal database surface used across the app. Backed by `pg` in production and PGlite in tests. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** `answerWithinMs`: a longer wait than usual for each answer in this transaction (PgOptions). */
  tx<T>(fn: (db: Db) => Promise<T>, opts?: { answerWithinMs?: number }): Promise<T>;
  close(): Promise<void>;
}

export type PgOptions = {
  max?: number;
  /** off: as the URL says. require: encrypted, any certificate (Render's internal one is self-signed). verify: encrypted and checked. */
  ssl?: "off" | "require" | "verify";
  /** Shown in pg_stat_activity, to tell the web service's connections from the worker's. */
  name?: string;
  /**
   * Give up on an answer after this long. The server's own limit (below) can't help when the server is what vanished:
   * a failover or a cut network leaves the connection open and silent, and TCP takes a quarter of an hour to notice.
   * Off for migrations and restores, whose statements may take longer than this.
   */
  answerWithinMs?: number;
};

/** For the running app: longer than any query may take, so it only ends waits for a server that is gone. */
export const ANSWER_WITHIN_MS = 40_000;

/** A query running longer than this is stuck, not slow: end it so it can't hold a connection and its locks. */
const STATEMENT_TIMEOUT_MS = 30_000;

export function createPgDb(connectionString: string, opts: PgOptions = {}): Db {
  const ssl = opts.ssl && opts.ssl !== "off" ? { rejectUnauthorized: opts.ssl === "verify" } : undefined;
  const pool = new pg.Pool({
    // An sslmode in the URL would win over the ssl option.
    connectionString: ssl ? withoutSslMode(connectionString) : connectionString,
    ...(ssl ? { ssl } : {}),
    max: opts.max ?? 10,
    application_name: opts.name,
    // With no limit here, a full pool or an unreachable server leaves every request hanging instead of failing.
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: 60_000,
    ...(opts.answerWithinMs ? { query_timeout: opts.answerWithinMs } : {}),
  });
  // An idle connection the server drops (restart, failover, idle timeout) emits 'error' on the pool;
  // with no listener that is an uncaught exception that kills the process. The pool replaces the client.
  pool.on("error", (e) => console.error(JSON.stringify({ level: "error", msg: "idle database connection lost", error: e.message })));
  const wrap = (client: pg.Pool | pg.PoolClient, answerWithinMs?: number): Pick<Db, "query"> => ({
    async query<T>(sql: string, params: unknown[] = []) {
      // pg reads query_timeout off the query itself too, though its types don't say so.
      const r = await (answerWithinMs ? client.query({ text: sql, values: params as unknown[], query_timeout: answerWithinMs } as pg.QueryConfig) : client.query(sql, params as unknown[]));
      return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
    },
  });
  const db: Db = {
    ...wrap(pool),
    async tx(fn, txOpts) {
      const client = await pool.connect();
      let broken: Error | undefined;
      // A connection lost while checked out emits 'error' on the client itself; unheard, that ends the process.
      const lost = (e: Error) => void (broken = e);
      client.on("error", lost);
      try {
        await client.query("BEGIN");
        const inner: Db = { ...wrap(client, opts.answerWithinMs && txOpts?.answerWithinMs), tx: (f) => f(inner), close: async () => {} };
        const out = await fn(inner);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        // On a dead connection the rollback fails too. Keep the first error, and don't put the connection back.
        // One that never answered won't answer that either: drop it, and the server rolls back by itself.
        if ((e as Error).message === "Query read timeout") broken = e as Error;
        else await client.query("ROLLBACK").catch((r: Error) => void (broken = r));
        throw e;
      } finally {
        client.off("error", lost);
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
  return db;
}

function withoutSslMode(url: string): string {
  const u = new URL(url);
  u.searchParams.delete("sslmode");
  return u.toString();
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
