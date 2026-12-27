import { AsyncLocalStorage } from "node:async_hooks";
import type { Adapters } from "./adapters/types.js";
import type { Config } from "./config.js";
import type { Db } from "./db/db.js";
import { DEV_SESSION_SECRET, DEV_TOKEN_KEY, hmac, safeEqual, TokenCipher } from "./lib/crypto.js";
import { type ErrorReporter, noReports } from "./lib/error-report.js";
import { redactFields } from "./lib/redact.js";
import type { Clock } from "./lib/time.js";
import { retryOn401 } from "./services/google-retry.js";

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
  /** Signs new cookies and links. */
  sessionSecret: string;
  /** Still accepted when checking a signature, while a secret is being replaced. */
  oldSessionSecrets: string[];
  log: Logger;
  /** Where unexpected errors go besides the log. Does nothing unless SENTRY_DSN is set. */
  errors: ErrorReporter;
};

/** Fields added to every line logged while `fn` runs: which request or job it belongs to. */
const logScope = new AsyncLocalStorage<Record<string, unknown>>();
export function withLogFields<T>(fields: Record<string, unknown>, fn: () => T): T {
  return logScope.run({ ...logScope.getStore(), ...fields }, fn);
}

/** One JSON object per line, with a time, the request or job it came from, and personal details masked. */
export function formatLogLine(level: string, msg: string, extra?: Record<string, unknown>): string {
  return JSON.stringify({ time: new Date().toISOString(), level, msg, ...logScope.getStore(), ...redactFields(extra ?? {}) });
}

export const consoleLogger: Logger = {
  info: (msg, extra) => console.log(formatLogLine("info", msg, extra)),
  warn: (msg, extra) => console.warn(formatLogLine("warn", msg, extra)),
  error: (msg, extra) => console.error(formatLogLine("error", msg, extra)),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export function createContext(parts: { config: Config; db: Db; adapters: Adapters; clock: Clock; log?: Logger; errors?: ErrorReporter }): AppContext {
  const ctx: AppContext = {
    ...parts,
    adapters: { ...parts.adapters, google: retryOn401(() => ctx, parts.adapters.google) },
    cipher: new TokenCipher(parts.config.TOKEN_ENCRYPTION_KEY ?? DEV_TOKEN_KEY, parts.config.oldTokenKeys),
    sessionSecret: parts.config.SESSION_SECRET ?? DEV_SESSION_SECRET,
    oldSessionSecrets: parts.config.oldSessionSecrets,
    log: parts.log ?? consoleLogger,
    errors: parts.errors ?? noReports,
  };
  return ctx;
}

/** Whether `sig` is ours for `value`, under the current session secret or one being retired. */
export function signedByUs(ctx: Pick<AppContext, "sessionSecret" | "oldSessionSecrets">, value: string, sig: string): boolean {
  return [ctx.sessionSecret, ...ctx.oldSessionSecrets].some((secret) => safeEqual(sig, hmac(secret, value)));
}

/**
 * Run `fn` in one database transaction, with a context whose `db` is that transaction, so every
 * service function it calls (state changes, queued texts, queued jobs) commits or rolls back together.
 * Don't call outside services inside it: a rollback can't take those back.
 *
 * To make two transactions about one account take turns, lock its row first, with FOR NO KEY UPDATE. A plain FOR
 * UPDATE also blocks every insert that points at the account (each queued text), which is how two of them deadlock.
 */
export function inTx<T>(ctx: AppContext, fn: (tctx: AppContext) => Promise<T>): Promise<T> {
  return ctx.db.tx((t) => fn({ ...ctx, db: t }));
}
