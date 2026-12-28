import type { DeliveryReceipt, TextFailure } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { randomToken } from "../lib/crypto.js";
import { redact } from "../lib/redact.js";

/**
 * A small job queue in Postgres. Jobs are claimed with FOR UPDATE SKIP LOCKED so
 * several workers can run safely. Times come from the app clock (not SQL now())
 * so tests can move time forward.
 */
export type JobPayloads = {
  "message.deliver": { messageId: string };
  "message.email_copy": { messageId: string };
  "review.notification": { accountId: string; reviewName: string; notificationType: string };
  "review.prompt_next": { accountId: string; updated?: boolean; again?: boolean };
  "review.reconcile": { accountId: string };
  "review.post_reply": { draftId: string };
  "review.check_state": { draftId: string; attempt: number };
  "review.rejected_notice": { draftId: string };
  "review.expire": { draftId: string };
  "review.revise": { draftId: string; request: string };
  "photo.process": { photoId: string };
  "photo.check_post": { photoId: string; attempt: number };
  "summary.send": { accountId: string; weekKey: string };
  "onboarding.after_opt_in": { accountId: string };
  "onboarding.day3": { accountId: string };
  "feedback.ask": { accountId: string };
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
  "call.followup": { callId: string; attempt: number };
  "call.test_timeout": { testId: string };
  "calls.check": { accountId: string };
  "calls.mobile_changed": { accountId: string };
  "google.enable_notifications": { accountId: string };
  "account.signup_email": { accountId: string; kind: "confirm" | "existing" | "sign_in"; next?: "cancel" };
  "account.closed_email": { accountId: string };
  "account.confirm_new_email": { accountId: string };
  "billing.ended_notice": { accountId: string; endedAt: string; paymentFailed: boolean; reminder: boolean };
  "billing.sync_customer": { accountId: string };
  "billing.notice": { accountId: string; key: string };
  "billing.cancel_unfinished": { accountId: string };
  "billing.reconcile": Record<string, never>;
  "announcement.send": { accountId: string; announcementId: string };
  "announcement.test": { announcementId: string; to: string };
  "message.receipt": { receipt: DeliveryReceipt };
  "account.texts_failing": { accountId: string; reason: TextFailure };
  "link.send": { accountId: string };
  "hours.ask": { accountId: string; requestId: string };
  "hours.post": { accountId: string; requestId: string };
  "hours.check": { accountId: string; requestId: string; attempt: number };
  "hours.remind": { accountId: string; attempt: number };
  "profile.watch": { accountId: string; recheck?: boolean };
  "ops.digest": { day: string; to: string };
  "backup.run": Record<string, never>;
  "backup.tidy": Record<string, never>;
  "ops.setup_check": { checkId: string };
};

export type JobType = keyof JobPayloads;

export type Job<T extends JobType = JobType> = {
  id: string;
  type: T;
  payload: JobPayloads[T];
  attempts: number;
  max_attempts: number;
  throttled: number;
  lock_token: string;
};

/** Order among due jobs: higher first. Missed calls are promised within a minute; big batches wait for everything an owner is waiting on. */
export const PRIORITY = { urgent: 10, normal: 0, bulk: -5 } as const;

/**
 * reviveFailed: false leaves a failed job with the same key failed (a once-a-day job enqueued every tick must not retry forever).
 * lane: jobs that share one never run at the same time. It defaults to the account the job is about; urgent jobs have none.
 */
export type EnqueueOptions = { runAt?: Date; dedupeKey?: string; maxAttempts?: number; db?: Db; reviveFailed?: boolean; priority?: number; lane?: string };

/** Payloads that name a row instead of an account: where to find the account. */
const LANE_TABLES: Record<string, string> = { draftId: "review_drafts", photoId: "photos", messageId: "messages" };

/**
 * Enqueue a job. With a dedupe key, a second enqueue of the same key is a no-op while the first
 * job is queued, running or done. A job that *failed* is revived instead, so asking again
 * (e.g. a second STOP after offboarding failed) really retries. Returns the job id or null if deduped.
 */
export async function enqueue<T extends JobType>(ctx: AppContext, type: T, payload: JobPayloads[T], opts: EnqueueOptions = {}): Promise<string | null> {
  const db = opts.db ?? ctx.db;
  const now = ctx.clock.now();
  const priority = opts.priority ?? PRIORITY.normal;
  const p = payload as Record<string, unknown>;
  const rowKey = priority > 0 || opts.lane || p.accountId ? undefined : Object.keys(LANE_TABLES).find((k) => typeof p[k] === "string");
  const lane = priority > 0 ? null : (opts.lane ?? (p.accountId as string | undefined) ?? (rowKey ? (p[rowKey] as string) : null));
  const laneSql = rowKey ? `(SELECT account_id::text FROM ${LANE_TABLES[rowKey]} WHERE id = $9::uuid)` : `$9::text`;
  const r = await db.query<{ id: string }>(
    `INSERT INTO jobs (type, payload, run_at, dedupe_key, max_attempts, created_at, priority, lane)
     VALUES ($1, $2::jsonb, $3, $4, $5, $6, $8, ${laneSql})
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO UPDATE
       SET status = 'queued', attempts = 0, throttled = 0, run_at = EXCLUDED.run_at, payload = EXCLUDED.payload, last_error = NULL, finished_at = NULL, locked_at = NULL, lock_token = NULL
       WHERE jobs.status = 'failed' AND $7::boolean
     RETURNING id`,
    [type, JSON.stringify(payload), opts.runAt ?? now, opts.dedupeKey ?? null, opts.maxAttempts ?? 5, now, opts.reviveFailed ?? true, priority, lane],
  );
  return r.rows[0]?.id ?? null;
}

/**
 * Jobs that ran and rightly did nothing (a STOP had come first, Stripe said paused), and are needed after all. A job
 * that is done stays done for enqueue; from here on it counts as failed, so the next enqueue of its key starts it again.
 */
export async function reopenDone(ctx: AppContext, dedupeKeys: string[]): Promise<void> {
  if (dedupeKeys.length) await ctx.db.query(`UPDATE jobs SET status = 'failed' WHERE dedupe_key = ANY($1::text[]) AND status = 'done'`, [dedupeKeys]);
}

/**
 * Enqueue the same kind of job for many accounts in one statement, `spacingMs` apart. Spacing keeps a
 * Monday morning inside Google's 300 calls a minute and the carriers' texts-per-minute limits.
 */
export async function enqueueForAccounts<T extends JobType>(
  ctx: AppContext,
  type: T,
  rows: Array<{ payload: JobPayloads[T] & { accountId: string }; dedupeKey: string; runAt?: Date }>,
  opts: { spacingMs?: number; maxAttempts?: number; priority?: number; reviveFailed?: boolean } = {},
): Promise<number> {
  if (!rows.length) return 0;
  const now = ctx.clock.now();
  const r = await ctx.db.query(
    `INSERT INTO jobs (type, payload, run_at, dedupe_key, max_attempts, created_at, priority, lane)
     SELECT $1, x.payload::jsonb, x.run_at, x.dedupe_key, $5, $6, $7, x.payload::jsonb->>'accountId'
     FROM unnest($2::text[], $3::timestamptz[], $4::text[]) WITH ORDINALITY AS x(payload, run_at, dedupe_key, n) ORDER BY x.n
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO UPDATE
       SET status = 'queued', attempts = 0, throttled = 0, run_at = EXCLUDED.run_at, payload = EXCLUDED.payload, last_error = NULL, finished_at = NULL, locked_at = NULL, lock_token = NULL
       WHERE jobs.status = 'failed' AND $8::boolean`,
    [
      type,
      rows.map((x) => JSON.stringify(x.payload)),
      rows.map((x, i) => new Date((x.runAt ?? now).getTime() + i * (opts.spacingMs ?? 0)).toISOString()),
      rows.map((x) => x.dedupeKey),
      opts.maxAttempts ?? 5,
      now,
      opts.priority ?? PRIORITY.normal,
      opts.reviveFailed ?? true,
    ],
  );
  return r.rowCount;
}

/** How long a running job may go without a heartbeat before another worker takes it over. */
export const STALE_AFTER_MS = 5 * 60_000;
export const HEARTBEAT_MS = 30_000;
export const MAX_BACKOFF_MS = 3600_000;

/**
 * Claim the next runnable job, or null. A 'running' job whose worker stopped heartbeating
 * is taken over after STALE_AFTER_MS; the takeover counts as an attempt, so a job that
 * keeps killing its worker ends up failed instead of looping forever. Each claim gets a
 * fresh lock token, and only the holder of the current token can finish the job.
 *
 * A job whose lane already has a running job is passed over. Two workers can still pick two jobs of one
 * lane at the same instant; the unique index lets one through and the other picks again.
 */
export async function claim(ctx: AppContext, opts: { minPriority?: number } = {}): Promise<Job | null> {
  for (let i = 0; i < 20; i++) {
    const now = ctx.clock.now();
    const staleBefore = new Date(now.getTime() - STALE_AFTER_MS);
    try {
      const r = await ctx.db.query<Job>(
        `UPDATE jobs SET status = 'running', locked_at = $1, attempts = attempts + 1, lock_token = $3
         WHERE id = COALESCE(
           (SELECT s.id FROM jobs s WHERE s.status = 'running' AND s.locked_at < $2 AND s.priority >= $4
            ORDER BY s.locked_at LIMIT 1 FOR UPDATE SKIP LOCKED),
           (SELECT q.id FROM jobs q WHERE q.status = 'queued' AND q.run_at <= $1 AND q.priority >= $4
              AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.status = 'running' AND r.lane = q.lane)
            ORDER BY q.priority DESC, q.run_at, q.seq LIMIT 1 FOR UPDATE OF q SKIP LOCKED)
         )
         RETURNING id, type, payload, attempts, max_attempts, throttled, lock_token`,
        [now, staleBefore, randomToken(12), opts.minPriority ?? -32768],
      );
      return r.rows[0] ?? null;
    } catch (e) {
      if ((e as { code?: string }).code !== "23505") throw e;
    }
  }
  return null;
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

/** Times a provider may ask us to slow down before it counts against the job's attempts (about an hour at a minute each). */
export const MAX_THROTTLED = 60;

/** Put a job back untouched, for the next worker: this one is shutting down. */
export async function release(ctx: AppContext, job: Pick<Job, "id" | "lock_token">): Promise<void> {
  await ctx.db.query(`UPDATE jobs SET status = 'queued', attempts = GREATEST(attempts - 1, 0), run_at = $3, locked_at = NULL, lock_token = NULL WHERE id = $1 AND lock_token = $2 AND status = 'running'`, [
    job.id,
    job.lock_token,
    ctx.clock.now(),
  ]);
}

/**
 * Retry with backoff until max_attempts, then mark failed. "lost" means another worker owns the job now.
 * With `retryAfter` the provider only asked us to wait: that isn't a failed attempt, or a busy Monday
 * would use up every summary's retries in five minutes.
 */
export async function fail(ctx: AppContext, job: Job, error: unknown, retryAfter?: number): Promise<"retry" | "failed" | "lost"> {
  const msg = redact(error instanceof Error ? error.message : String(error));
  const now = ctx.clock.now();
  const throttled = retryAfter !== undefined && job.throttled < MAX_THROTTLED;
  if (job.attempts >= job.max_attempts && !throttled) {
    const r = await ctx.db.query(
      `UPDATE jobs SET status = 'failed', last_error = $3, finished_at = $4, locked_at = NULL WHERE id = $1 AND lock_token = $2 AND status = 'running'`,
      [job.id, job.lock_token, msg.slice(0, 2000), now],
    );
    return r.rowCount ? "failed" : "lost";
  }
  const delay = retryAfter ?? backoffMs(job.attempts);
  const r = await ctx.db.query(`UPDATE jobs SET status = 'queued', last_error = $3, run_at = $4, locked_at = NULL, attempts = attempts - $5::int, throttled = throttled + $5::int WHERE id = $1 AND lock_token = $2 AND status = 'running'`, [
    job.id,
    job.lock_token,
    msg.slice(0, 2000),
    new Date(now.getTime() + delay),
    throttled ? 1 : 0,
  ]);
  return r.rowCount ? "retry" : "lost";
}

/** Thrown by a handler to stop retrying: the job is marked failed immediately. */
export class PermanentJobError extends Error {}
