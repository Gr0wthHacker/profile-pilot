import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { randomToken } from "../lib/crypto.js";

/**
 * A small job queue in Postgres. Jobs are claimed with FOR UPDATE SKIP LOCKED so
 * several workers can run safely. Times come from the app clock (not SQL now())
 * so tests can move time forward.
 */
export type JobPayloads = {
  "message.deliver": { messageId: string };
  "message.email_copy": { messageId: string };
  "review.notification": { accountId: string; reviewName: string; notificationType: string };
  "review.prompt_next": { accountId: string; updated?: boolean };
  "review.reconcile": { accountId: string };
  "review.post_reply": { draftId: string };
  "review.check_state": { draftId: string; attempt: number };
  "review.rejected_notice": { draftId: string };
  "review.expire": { draftId: string };
  "photo.process": { photoId: string };
  "summary.send": { accountId: string; weekKey: string };
  "onboarding.after_opt_in": { accountId: string };
  "onboarding.day3": { accountId: string };
  "billing.trial_ending": { accountId: string; trialEnd: string | null };
  "billing.checkout_reminder": { accountId: string };
  "nudge.no_post": { accountId: string };
  "account.offboard": { accountId: string; reason: string };
  "retention.purge": Record<string, never>;
  "retention.offboard_sweep": Record<string, never>;
  "scheduler.tick": Record<string, never>;
  "calls.provision": { accountId: string };
  "calls.release": { accountId: string };
  "call.process": { callId: string; wait: number };
  "call.sweep": { callId: string };
  "call.test_timeout": { testId: string };
  "calls.check": { accountId: string };
  "google.enable_notifications": { accountId: string };
  "link.send": { accountId: string };
  "hours.ask": { accountId: string; requestId: string };
  "hours.post": { accountId: string; requestId: string };
  "hours.check": { accountId: string; requestId: string; attempt: number };
  "hours.remind": { accountId: string; attempt: number };
  "profile.watch": { accountId: string; recheck?: boolean };
  "account.signup_email": { accountId: string; kind: "confirm" | "existing" };
};

export type JobType = keyof JobPayloads;

export type Job<T extends JobType = JobType> = {
  id: string;
  type: T;
  payload: JobPayloads[T];
  attempts: number;
  max_attempts: number;
  lock_token: string;
};

/** reviveFailed: false leaves a failed job with the same key failed (a once-a-day job enqueued every tick must not retry forever). */
/** priority: higher runs first among due jobs (missed-call alerts use it); default 0. */
export type EnqueueOptions = { runAt?: Date; dedupeKey?: string; maxAttempts?: number; db?: Db; reviveFailed?: boolean; priority?: number };

/**
 * Enqueue a job. With a dedupe key, a second enqueue of the same key is a no-op while the first
 * job is queued, running or done. A job that *failed* is revived instead, so asking again
 * (e.g. a second STOP after offboarding failed) really retries. Returns the job id or null if deduped.
 */
export async function enqueue<T extends JobType>(ctx: AppContext, type: T, payload: JobPayloads[T], opts: EnqueueOptions = {}): Promise<string | null> {
  const db = opts.db ?? ctx.db;
  const now = ctx.clock.now();
  const r = await db.query<{ id: string }>(
    `INSERT INTO jobs (type, payload, run_at, dedupe_key, max_attempts, created_at, priority)
     VALUES ($1, $2::jsonb, $3, $4, $5, $6, $8)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO UPDATE
       SET status = 'queued', attempts = 0, run_at = EXCLUDED.run_at, payload = EXCLUDED.payload, last_error = NULL, finished_at = NULL, locked_at = NULL, lock_token = NULL
       WHERE jobs.status = 'failed' AND $7::boolean
     RETURNING id`,
    [type, JSON.stringify(payload), opts.runAt ?? now, opts.dedupeKey ?? null, opts.maxAttempts ?? 5, now, opts.reviveFailed ?? true, opts.priority ?? 0],
  );
  return r.rows[0]?.id ?? null;
}

/** How long a running job may go without a heartbeat before another worker takes it over. */
export const STALE_AFTER_MS = 10 * 60_000;
export const MAX_BACKOFF_MS = 3600_000;

/**
 * Claim the next runnable job, or null. A 'running' job whose worker stopped heartbeating
 * is taken over after STALE_AFTER_MS; the takeover counts as an attempt, so a job that
 * keeps killing its worker ends up failed instead of looping forever. Each claim gets a
 * fresh lock token, and only the holder of the current token can finish the job.
 */
export async function claim(ctx: AppContext): Promise<Job | null> {
  const now = ctx.clock.now();
  const staleBefore = new Date(now.getTime() - STALE_AFTER_MS);
  const r = await ctx.db.query<Job>(
    `UPDATE jobs SET status = 'running', locked_at = $1, attempts = attempts + 1, lock_token = $3
     WHERE id = (
       SELECT id FROM jobs
       WHERE (status = 'queued' AND run_at <= $1) OR (status = 'running' AND locked_at < $2)
       ORDER BY priority DESC, run_at, seq
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     RETURNING id, type, payload, attempts, max_attempts, lock_token`,
    [now, staleBefore, randomToken(12)],
  );
  return r.rows[0] ?? null;
}

/** Keep a long job's lock fresh. Returns false if another worker has taken the job over. */
export async function heartbeat(ctx: AppContext, job: Job): Promise<boolean> {
  const r = await ctx.db.query(`UPDATE jobs SET locked_at = $3 WHERE id = $1 AND lock_token = $2 AND status = 'running'`, [job.id, job.lock_token, ctx.clock.now()]);
  return r.rowCount > 0;
}

export async function complete(ctx: AppContext, job: Pick<Job, "id" | "lock_token">): Promise<boolean> {
  const r = await ctx.db.query(`UPDATE jobs SET status = 'done', finished_at = $3, locked_at = NULL WHERE id = $1 AND lock_token = $2 AND status = 'running'`, [
    job.id,
    job.lock_token,
    ctx.clock.now(),
  ]);
  return r.rowCount > 0;
}

/** Backoff: 30s, 2m, 8m, 32m, then hourly. A RetryAfterError's own delay wins when it is given. */
export function backoffMs(attempts: number): number {
  return Math.min(30_000 * 4 ** Math.max(attempts - 1, 0), MAX_BACKOFF_MS);
}

/** Retry with backoff until max_attempts, then mark failed. "lost" means another worker owns the job now. */
export async function fail(ctx: AppContext, job: Job, error: unknown, retryAfter?: number): Promise<"retry" | "failed" | "lost"> {
  const msg = error instanceof Error ? error.message : String(error);
  const now = ctx.clock.now();
  if (job.attempts >= job.max_attempts) {
    const r = await ctx.db.query(
      `UPDATE jobs SET status = 'failed', last_error = $3, finished_at = $4, locked_at = NULL WHERE id = $1 AND lock_token = $2 AND status = 'running'`,
      [job.id, job.lock_token, msg.slice(0, 2000), now],
    );
    return r.rowCount ? "failed" : "lost";
  }
  const delay = retryAfter ?? backoffMs(job.attempts);
  const r = await ctx.db.query(`UPDATE jobs SET status = 'queued', last_error = $3, run_at = $4, locked_at = NULL WHERE id = $1 AND lock_token = $2 AND status = 'running'`, [
    job.id,
    job.lock_token,
    msg.slice(0, 2000),
    new Date(now.getTime() + delay),
  ]);
  return r.rowCount ? "retry" : "lost";
}

/** Thrown by a handler to stop retrying: the job is marked failed immediately. */
export class PermanentJobError extends Error {}
