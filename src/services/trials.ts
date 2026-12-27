import { createHash } from "node:crypto";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { DEV_SESSION_SECRET } from "../lib/crypto.js";
import type { Account } from "./accounts.js";

/**
 * One free trial per person and per business. When a trial starts, and when an account is
 * closed, keyed hashes of its mobile, email, Google account and profile are kept (not the
 * values themselves, so closing still deletes the data). A new sign-up that matches one of
 * them goes to checkout without a trial. An account that closes without ever finishing setup leaves
 * none: that person got nothing, so the trial is still theirs. While it is open its hashes count, or
 * two sign-ups side by side would both be free.
 */

/**
 * The key for these hashes. TRIAL_HASH_SECRET is its own setting so that SESSION_SECRET can be changed
 * without everyone's trial history being forgotten; without it, retired session secrets are still tried.
 */
function peppers(ctx: AppContext): [string, ...string[]] {
  const c = ctx.config;
  return [c.TRIAL_HASH_SECRET ?? c.SESSION_SECRET ?? DEV_SESSION_SECRET, ...(c.TRIAL_HASH_SECRET && c.SESSION_SECRET ? [c.SESSION_SECRET] : []), ...c.oldSessionSecrets];
}

function keys(a: Pick<Account, "mobile" | "email" | "google_sub" | "google_location_id">, pepper: string): string[] {
  const h = (kind: string, v: string) => createHash("sha256").update(`${pepper}:trial:${kind}:${v.trim().toLowerCase()}`).digest("hex");
  const out: string[] = [];
  if (a.mobile) out.push(h("mobile", a.mobile));
  if (a.email) out.push(h("email", a.email));
  if (a.google_sub) out.push(h("google", a.google_sub));
  if (a.google_location_id) out.push(h("profile", a.google_location_id));
  return out;
}

export async function recordTrialUse(ctx: AppContext, a: Account, db: Db = ctx.db): Promise<void> {
  for (const k of keys(a, peppers(ctx)[0])) {
    await db.query(`INSERT INTO trials_used (hash, account_id, used_at) VALUES ($1, $2, $3) ON CONFLICT (hash) DO NOTHING`, [k, a.id, ctx.clock.now()]);
  }
}

/** They never got any service on this account, so it doesn't use up their trial. Only what this account itself had recorded goes. */
export async function forgetTrialUse(accountId: string, db: Db): Promise<void> {
  await db.query(`DELETE FROM trials_used WHERE account_id = $1`, [accountId]);
}

/** Whether this person or business already had a trial on another account. */
export async function trialUsedBefore(ctx: AppContext, a: Account): Promise<boolean> {
  const k = peppers(ctx).flatMap((p) => keys(a, p));
  if (!k.length) return false;
  const r = await ctx.db.query(`SELECT 1 FROM trials_used WHERE hash = ANY($1::text[]) AND account_id <> $2 LIMIT 1`, [k, a.id]);
  return r.rowCount > 0;
}
