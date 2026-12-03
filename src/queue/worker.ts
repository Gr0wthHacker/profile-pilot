import type { AppContext } from "../context.js";
import { offboard, purgeExpired } from "../services/offboarding.js";
import { afterOptIn } from "../services/onboarding.js";
import { deliverMessage } from "../services/messaging.js";
import { processPhoto } from "../services/photos.js";
import { checkReplyState, expireDraft, expireOverdue, handleReviewNotification, postReply, promptNext } from "../services/reviews.js";
import { queueDueSummaries, sendWeeklySummary } from "../services/summary.js";
import { claim, complete, enqueue, fail, type Job, type JobPayloads, type JobType, PermanentJobError } from "./queue.js";

type Handler<T extends JobType> = (ctx: AppContext, payload: JobPayloads[T], job: Job<T>) => Promise<void>;

const handlers: { [T in JobType]: Handler<T> } = {
  "message.deliver": (ctx, p) => deliverMessage(ctx, p.messageId),
  "review.notification": (ctx, p) => handleReviewNotification(ctx, p),
  "review.prompt_next": (ctx, p) => promptNext(ctx, p.accountId),
  "review.post_reply": (ctx, p, job) => postReply(ctx, p.draftId, job),
  "review.check_state": (ctx, p) => checkReplyState(ctx, p.draftId, p.attempt),
  "review.expire": (ctx, p) => expireDraft(ctx, p.draftId),
  "photo.process": (ctx, p, job) => processPhoto(ctx, p.photoId, job),
  "summary.send": (ctx, p) => sendWeeklySummary(ctx, p.accountId, p.weekKey),
  "onboarding.after_opt_in": (ctx, p) => afterOptIn(ctx, p.accountId),
  "account.offboard": (ctx, p) => offboard(ctx, p.accountId),
  "retention.purge": async (ctx) => {
    const r = await purgeExpired(ctx);
    ctx.log.info("retention purge", r);
  },
  "scheduler.tick": (ctx) => schedulerTick(ctx),
};

/** Recurring work, run every few minutes: Monday summaries, expired drafts, the daily purge. */
export async function schedulerTick(ctx: AppContext): Promise<void> {
  await queueDueSummaries(ctx);
  await expireOverdue(ctx);
  const day = ctx.clock.now().toISOString().slice(0, 10);
  await enqueue(ctx, "retention.purge", {}, { dedupeKey: `purge:${day}` });
}

/** Run one job if one is due. Returns false when the queue had nothing runnable. */
export async function runOnce(ctx: AppContext): Promise<boolean> {
  const job = await claim(ctx);
  if (!job) return false;
  const handler = handlers[job.type] as Handler<JobType> | undefined;
  try {
    if (!handler) throw new PermanentJobError(`No handler for job type ${job.type}`);
    await handler(ctx, job.payload, job);
    await complete(ctx, job.id);
  } catch (e) {
    if (e instanceof PermanentJobError) job.attempts = job.max_attempts;
    const outcome = await fail(ctx, job, e);
    ctx.log.error("job failed", { jobId: job.id, type: job.type, attempt: job.attempts, outcome, error: (e as Error).message });
  }
  return true;
}

/** Run every job that is due now (tests and the simulator use this). */
export async function drain(ctx: AppContext, limit = 1000): Promise<number> {
  let n = 0;
  while (n < limit && (await runOnce(ctx))) n++;
  return n;
}

/** Long-running worker loop. Enqueues a scheduler tick every 5 minutes. */
export function startWorker(ctx: AppContext): { stop: () => Promise<void> } {
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        const bucket = Math.floor(ctx.clock.now().getTime() / (5 * 60_000));
        await enqueue(ctx, "scheduler.tick", {}, { dedupeKey: `tick:${bucket}`, maxAttempts: 1 });
        const didWork = await runOnce(ctx);
        if (!didWork) await new Promise((r) => setTimeout(r, ctx.config.WORKER_POLL_MS));
      } catch (e) {
        ctx.log.error("worker loop error", { error: (e as Error).message });
        await new Promise((r) => setTimeout(r, ctx.config.WORKER_POLL_MS * 5));
      }
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
    },
  };
}
