import type { AppContext } from "../context.js";

/**
 * Sliding-window rate limit kept in Postgres (no Redis to run). Records the hit and returns
 * true when the bucket already had `max` hits inside the window. Old rows are purged daily.
 */
export async function hitRateLimit(ctx: AppContext, bucket: string, max: number, windowMs: number): Promise<boolean> {
  const now = ctx.clock.now();
  // Count and record under a lock on the bucket, so requests arriving together can't all see room for one more.
  return ctx.db.tx(async (t) => {
    await t.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`rate:${bucket}`]);
    const r = await t.query<{ n: number }>(`SELECT count(*)::int AS n FROM rate_events WHERE bucket = $1 AND at > $2`, [bucket, new Date(now.getTime() - windowMs)]);
    if (Number(r.rows[0]?.n ?? 0) >= max) return true;
    await t.query(`INSERT INTO rate_events (bucket, at) VALUES ($1, $2)`, [bucket, now]);
    return false;
  });
}
