import type { AppContext } from "../context.js";

/**
 * Sliding-window rate limit kept in Postgres (no Redis to run). Records the hit and returns
 * true when the bucket already had `max` hits inside the window. Old rows are purged daily.
 */
export async function hitRateLimit(ctx: AppContext, bucket: string, max: number, windowMs: number): Promise<boolean> {
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM rate_events WHERE bucket = $1 AND at > $2`, [bucket, new Date(now.getTime() - windowMs)]);
  if (Number(r.rows[0]?.n ?? 0) >= max) return true;
  await ctx.db.query(`INSERT INTO rate_events (bucket, at) VALUES ($1, $2)`, [bucket, now]);
  return false;
}
