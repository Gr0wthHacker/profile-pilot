import type { GoogleBusinessAdapter } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { getAccount, googleAccessToken } from "./accounts.js";

/**
 * Google can stop accepting an access token before its hour is up: the owner changed their password, or took
 * our access away and gave it back. Without this, every job for the account would be refused until the stored
 * token's time ran out.
 *
 * So the first 401 throws the stored token away, gets a new one and asks once more. Only once: a second 401
 * goes to the caller as before, and the job queue decides when to try again. If the owner really revoked us,
 * getting the new token says so (invalid_grant), and they are told to reconnect at once.
 *
 * Asking again is safe even for a post or a photo: a 401 means Google did nothing with the first one.
 */
export function retryOn401(ctx: () => AppContext, google: GoogleBusinessAdapter): GoogleBusinessAdapter {
  return new Proxy(google, {
    get(target, name) {
      const method = Reflect.get(target, name, target) as unknown;
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => {
        const out = method.apply(target, args) as unknown;
        const token = args[0];
        const accountId = typeof token === "string" ? owners.get(token) : undefined;
        if (!(out instanceof Promise) || !accountId) return out;
        return out.catch(async (e: { status?: number }) => {
          if (e?.status !== 401) throw e;
          return method.apply(target, [await replaceToken(ctx(), accountId, token as string, e), ...args.slice(1)]);
        });
      };
    },
  });
}

/** Whose token is whose, for tokens this process handed out. They live an hour, so the oldest can go. */
const owners = new Map<string, string>();
const MAX_OWNERS = 5000;

export function rememberTokenOwner(token: string, accountId: string): void {
  owners.delete(token);
  owners.set(token, accountId);
  if (owners.size > MAX_OWNERS) owners.delete(owners.keys().next().value!);
}

async function replaceToken(ctx: AppContext, accountId: string, refused: string, error: unknown): Promise<string> {
  const a = await getAccount(ctx, accountId);
  if (!a?.google_refresh_token_enc) throw error;
  const stored = a.google_access_token_enc;
  // Another job may have replaced it already: then its token is the one to use.
  if (stored && ctx.cipher.decrypt(stored, `${a.id}:access`) === refused) {
    await ctx.db.query(`UPDATE accounts SET google_access_token_enc = NULL, google_token_expires_at = NULL WHERE id = $1 AND google_access_token_enc = $2`, [a.id, stored]);
    a.google_access_token_enc = null;
    a.google_token_expires_at = null;
  }
  ctx.log.info("Google refused a token before its time: getting a new one", { accountId });
  return googleAccessToken(ctx, a);
}
