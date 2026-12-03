import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";

/**
 * A small job queue in Postgres. Jobs are claimed with FOR UPDATE SKIP LOCKED so
 * several workers can run safely. Times come from the app clock (not SQL now())
 * so tests can move time forward.
 */
export type JobPayloads = {
  "message.deliver": { messageId: string };
  "review.notification": { accountId: string; reviewName: string; notificationType: string };
  "review.prompt_next": { accountId: string };
  "review.post_reply": { draftId: string };
  "review.check_state": { draftId: string; attempt: number };
  "review.expire": { draftId: string };
  "photo.process": { photoId: string };
  "summary.send": { accountId: string; weekKey: string };
  "onboarding.after_opt_in": { accountId: string };
  "account.offboard": { accountId: string; reason: string };
  "retention.purge": Record<string, never>;
  "scheduler.tick": Record<string, never>;
};

export type JobType = keyof JobPayloads;

export type Job<T extends JobType = JobType> = {
  id: string;
  type: T;
  payload: JobPayloads[T];
  attempts: number;
  max_attempts: number;
};

export type EnqueueOptions = { runAt?: Date; dedupeKey?: string; maxAttempts?: number; db?: Db };

/** Enqueue a job. With a dedupe key, a second enqueue of the same key is a no-op. Returns the job id or null if deduped. */
export async function enqueue<T extends JobType>(ctx: AppContext, type: T, payload: JobPayloads[T], opts: EnqueueOptions = {}): Promise<string | null> {
  const db = opts.db ?? ctx.db;
  const now = ctx.clock.now();
  const r = await db.query<{ id: string }>(
    `INSERT INTO jobs (type, payload, run_at, dedupe_key, max_attempts, created_at)
     VALUES ($1, $2::jsonb, $3, $4, $5, $6)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
     RETURNING id`,
    [type, JSON.stringify(payload), opts.runAt ?? now, opts.dedupeKey ?? null, opts.maxAttempts ?? 5, now],
  );
  return r.rows[0]?.id ?? null;
}

/** Claim the next runnable job, or null. Stale 'running' jobs (worker died) are retried after 10 minutes. */
export async function claim(ctx: AppContext): Promise<Job | null> {
  const now = ctx.clock.now();
  const staleBefore = new Date(now.getTime() - 10 * 60_000);
  const r = await ctx.db.query<Job>(
    `UPDATE jobs SET status = 'running', locked_at = $1, attempts = attempts + 1
     WHERE id = (
       SELECT id FROM jobs
       WHERE (status = 'queued' AND run_at <= $1) OR (status = 'running' AND locked_at < $2)
       ORDER BY run_at, seq
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     RETURNING id, type, payload, attempts, max_attempts`,
    [now, staleBefore],
  );
  return r.rows[0] ?? null;
}

export async function complete(ctx: AppContext, id: string): Promise<void> {
  await ctx.db.query(`UPDATE jobs SET status = 'done', finished_at = $2, locked_at = NULL WHERE id = $1`, [id, ctx.clock.now()]);
}

/** Retry with exponential backoff (30s, 2m, 8m, ...) until max_attempts, then mark failed. */
export async function fail(ctx: AppContext, job: Job, error: unknown): Promise<"retry" | "failed"> {
  const msg = error instanceof Error ? error.message : String(error);
  if (job.attempts >= job.max_attempts) {
    await ctx.db.query(`UPDATE jobs SET status = 'failed', last_error = $2, finished_at = $3, locked_at = NULL WHERE id = $1`, [job.id, msg, ctx.clock.now()]);
    return "failed";
  }
  const delay = 30_000 * 4 ** (job.attempts - 1);
  await ctx.db.query(`UPDATE jobs SET status = 'queued', last_error = $2, run_at = $3, locked_at = NULL WHERE id = $1`, [
    job.id,
    msg,
    new Date(ctx.clock.now().getTime() + delay),
  ]);
  return "retry";
}

/** Thrown by a handler to stop retrying: the job is marked failed immediately. */
export class PermanentJobError extends Error {}
