import type { AppContext } from "../context.js";
import { type Account, markGoogleDisconnected } from "./accounts.js";

/**
 * After TOKEN_ENCRYPTION_KEY changes: rewrite every stored Google token under the new key, so the old one can be
 * thrown away. Safe to stop and run again. Returns how many values were rewritten and how many no key opens.
 */
export async function reencryptTokens(ctx: AppContext): Promise<{ rewritten: number; unreadable: number }> {
  let rewritten = 0;
  let unreadable = 0;
  const columns = [
    ["google_refresh_token_enc", "refresh"],
    ["google_access_token_enc", "access"],
  ] as const;
  for (const [column, purpose] of columns) {
    const r = await ctx.db.query<{ id: string; value: string }>(`SELECT id, ${column} AS value FROM accounts WHERE ${column} IS NOT NULL ORDER BY id`);
    for (const { id, value } of r.rows) {
      try {
        const next = ctx.cipher.reencrypt(value, `${id}:${purpose}`);
        if (!next) continue;
        // Only if nothing refreshed it meanwhile: that write already used the new key.
        const u = await ctx.db.query(`UPDATE accounts SET ${column} = $2 WHERE id = $1 AND ${column} = $3`, [id, next, value]);
        rewritten += u.rowCount;
      } catch {
        unreadable++;
        ctx.log.error("no key opens this token: the owner has to reconnect Google", { accountId: id, column });
      }
    }
  }
  return { rewritten, unreadable };
}

/**
 * For the day stored Google tokens may have been stolen: withdraw every one at Google, so a copy is worth nothing,
 * forget ours, and text each owner once to connect again. Also for a new GOOGLE_CLIENT_ID, which can't use tokens
 * made for the old one. Work for an account waits until they have. Safe to stop and run again.
 */
export async function disconnectAllGoogle(ctx: AppContext, opts: { dryRun?: boolean } = {}): Promise<{ accounts: number; notWithdrawn: string[] }> {
  const r = await ctx.db.query<Account>(`SELECT * FROM accounts WHERE google_refresh_token_enc IS NOT NULL ORDER BY id`);
  const notWithdrawn: string[] = [];
  if (opts.dryRun) return { accounts: r.rows.length, notWithdrawn };
  for (const a of r.rows) {
    try {
      await ctx.adapters.google.revoke(ctx.cipher.decrypt(a.google_refresh_token_enc!, `${a.id}:refresh`));
    } catch (e) {
      // Forget ours anyway: the owner can still remove us in their Google account, and the caller lists who.
      notWithdrawn.push(a.id);
      ctx.log.error("could not withdraw a Google token", { accountId: a.id, error: (e as Error).message });
    }
    await markGoogleDisconnected(ctx, a);
  }
  return { accounts: r.rows.length, notWithdrawn };
}
