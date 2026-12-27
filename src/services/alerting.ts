import type { AppContext } from "../context.js";

/** Used only while the database is away: then every request fails, and each would otherwise send its own alert. */
const sentWithoutDb = new WeakMap<object, Map<string, number>>();

/**
 * Alerts that repeat (every job of a kind failing while a provider is down) go out once per `key` per
 * cooldown, across all processes. The next one says how many were held back. Every held one is still in the log.
 */
export async function alertOnce(ctx: AppContext, key: string, cooldownMs: number, alert: { title: string; detail?: Record<string, unknown> }): Promise<boolean> {
  const now = ctx.clock.now();
  let held = 0;
  let recorded = false;
  try {
    const r = await ctx.db.query<{ sending: boolean; held_before: number }>(
      `INSERT INTO alert_log (key, sent_at, sending) VALUES ($1, $2, true)
       ON CONFLICT (key) DO UPDATE SET
         sending = alert_log.sent_at <= $3,
         sent_at = CASE WHEN alert_log.sent_at <= $3 THEN $2 ELSE alert_log.sent_at END,
         held_before = CASE WHEN alert_log.sent_at <= $3 THEN alert_log.held ELSE 0 END,
         held = CASE WHEN alert_log.sent_at <= $3 THEN 0 ELSE alert_log.held + 1 END
       RETURNING sending, held_before`,
      [key, now, new Date(now.getTime() - cooldownMs)],
    );
    recorded = true;
    if (!r.rows[0]?.sending) {
      ctx.log.warn("alert held back: the same one went out recently", { alert: alert.title, ...alert.detail });
      return false;
    }
    held = Number(r.rows[0].held_before);
  } catch {
    // The database may be the very thing that is down. Fall back to what this process remembers.
    const mine = sentWithoutDb.get(ctx.adapters.alerts) ?? new Map<string, number>();
    sentWithoutDb.set(ctx.adapters.alerts, mine);
    if (now.getTime() - (mine.get(key) ?? -Infinity) < cooldownMs) return false;
    mine.set(key, now.getTime());
  }
  try {
    await ctx.adapters.alerts.send({ title: alert.title, detail: held ? { ...alert.detail, "more like this since the last alert": held } : alert.detail });
  } catch (e) {
    ctx.log.error("alert could not be sent", { alert: alert.title, ...alert.detail, error: (e as Error).message });
    if (recorded) await ctx.db.query(`DELETE FROM alert_log WHERE key = $1`, [key]).catch(() => undefined); // let the next one try
    return false;
  }
  return true;
}
