import type { Adapters } from "./adapters/types.js";
import type { Config } from "./config.js";
import type { Db } from "./db/db.js";
import { DEV_SESSION_SECRET, DEV_TOKEN_KEY, TokenCipher } from "./lib/crypto.js";
import type { Clock } from "./lib/time.js";

export type Logger = {
  info: (msg: string, extra?: Record<string, unknown>) => void;
  warn: (msg: string, extra?: Record<string, unknown>) => void;
  error: (msg: string, extra?: Record<string, unknown>) => void;
};

/** Everything a service or job handler needs, passed explicitly so tests can swap any piece. */
export type AppContext = {
  config: Config;
  db: Db;
  adapters: Adapters;
  clock: Clock;
  cipher: TokenCipher;
  sessionSecret: string;
  log: Logger;
};

export const consoleLogger: Logger = {
  info: (msg, extra) => console.log(JSON.stringify({ level: "info", msg, ...extra })),
  warn: (msg, extra) => console.warn(JSON.stringify({ level: "warn", msg, ...extra })),
  error: (msg, extra) => console.error(JSON.stringify({ level: "error", msg, ...extra })),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export function createContext(parts: { config: Config; db: Db; adapters: Adapters; clock: Clock; log?: Logger }): AppContext {
  return {
    ...parts,
    cipher: new TokenCipher(parts.config.TOKEN_ENCRYPTION_KEY ?? DEV_TOKEN_KEY),
    sessionSecret: parts.config.SESSION_SECRET ?? DEV_SESSION_SECRET,
    log: parts.log ?? consoleLogger,
  };
}

/**
 * Run `fn` in one database transaction, with a context whose `db` is that transaction, so every
 * service function it calls (state changes, queued texts, queued jobs) commits or rolls back together.
 * Don't call outside services inside it: a rollback can't take those back.
 */
export function inTx<T>(ctx: AppContext, fn: (tctx: AppContext) => Promise<T>): Promise<T> {
  return ctx.db.tx((t) => fn({ ...ctx, db: t }));
}
