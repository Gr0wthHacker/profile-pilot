import type { AppContext } from "../context.js";
import { alertOnce } from "./alerting.js";

/** Due work waiting longer than this means the worker is far behind. */
export const MAX_QUEUE_LAG_S = 15 * 60;
/** A missed-call alert is promised within a minute, so its jobs get far less slack. */
export const MAX_URGENT_LAG_S = 2 * 60;
/** Workers check in every 30 seconds. */
export const MAX_WORKER_SILENCE_S = 3 * 60;
export const WORKER_CHECK_IN_MS = 30_000;
export const WORKER_SILENT = "worker silent";

export type WorkerHealth = { ok: boolean; queueLagSeconds: number; urgentLagSeconds: number; workerSeenSecondsAgo: number | null; waiting: number; problems: string[] };

/**
 * Is background work getting done? Asked by the web process (startWatchdog) and by /workerz: a dead
 * worker can't report itself. Not part of /readyz, because taking the web service out of
 * rotation would only add lost webhooks to a slow queue.
 */
export async function workerHealth(ctx: AppContext): Promise<WorkerHealth> {
  const now = ctx.clock.now();
  const q = await ctx.db.query<{ lag: number | null; urgent: number | null; waiting: number }>(
    `SELECT EXTRACT(EPOCH FROM ($1::timestamptz - min(run_at)))::int AS lag,
            EXTRACT(EPOCH FROM ($1::timestamptz - min(run_at) FILTER (WHERE priority > 0)))::int AS urgent,
            count(*)::int AS waiting
     FROM jobs WHERE status = 'queued' AND run_at <= $1`,
    [now],
  );
  const w = await ctx.db.query<{ seen: Date | null }>(`SELECT max(seen_at) AS seen FROM worker_heartbeats`);
  const queueLagSeconds = Math.max(0, Number(q.rows[0]?.lag ?? 0));
  const urgentLagSeconds = Math.max(0, Number(q.rows[0]?.urgent ?? 0));
  const seen = w.rows[0]?.seen;
  const workerSeenSecondsAgo = seen ? Math.max(0, Math.round((now.getTime() - new Date(seen).getTime()) / 1000)) : null;
  const problems: string[] = [];
  if (workerSeenSecondsAgo === null || workerSeenSecondsAgo > MAX_WORKER_SILENCE_S) problems.push(WORKER_SILENT);
  if (queueLagSeconds > MAX_QUEUE_LAG_S) problems.push("queue far behind");
  if (urgentLagSeconds > MAX_URGENT_LAG_S) problems.push("missed-call alerts late");
  return { ok: problems.length === 0, queueLagSeconds, urgentLagSeconds, workerSeenSecondsAgo, waiting: Number(q.rows[0]?.waiting ?? 0), problems };
}

export async function checkIn(ctx: AppContext, workerId: string, startedAt: Date): Promise<void> {
  const now = ctx.clock.now();
  await ctx.db.query(`INSERT INTO worker_heartbeats (worker_id, started_at, seen_at) VALUES ($1, $2, $3) ON CONFLICT (worker_id) DO UPDATE SET seen_at = EXCLUDED.seen_at`, [workerId, startedAt, now]);
  // Every deploy starts a new worker: forget the ones long gone.
  await ctx.db.query(`DELETE FROM worker_heartbeats WHERE seen_at < $1`, [new Date(now.getTime() - 24 * 3600_000)]);
}

/** One look by the web process; tells a person at most once an hour per problem. */
export async function watchWorker(ctx: AppContext): Promise<WorkerHealth | null> {
  let h: WorkerHealth;
  try {
    h = await workerHealth(ctx);
  } catch (e) {
    await alertOnce(ctx, "watch:database", 3600_000, { title: "database unreachable from the web service", detail: { error: (e as Error).message } });
    return null;
  }
  const detail = { queueLagSeconds: h.queueLagSeconds, urgentLagSeconds: h.urgentLagSeconds, workerSeenSecondsAgo: h.workerSeenSecondsAgo ?? "never", waiting: h.waiting };
  for (const p of h.problems) {
    const title = p === WORKER_SILENT ? "the worker has stopped: no texts, replies or posts are going out" : p;
    await alertOnce(ctx, `watch:${p}`, 3600_000, { title, detail });
  }
  return h;
}

/** Runs in the web process. The first look waits, so a worker that starts alongside has time to check in. */
export function startWatchdog(ctx: AppContext, everyMs = 60_000): { stop: () => void } {
  let looks = 0;
  const timer = setInterval(() => {
    if (++looks * everyMs <= MAX_WORKER_SILENCE_S * 1000) return;
    void watchWorker(ctx).catch((e: Error) => ctx.log.error("watchdog failed", { error: e.message }));
  }, everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
