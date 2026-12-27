import type { AppContext } from "../context.js";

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
