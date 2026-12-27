import { checkForwarding, forwardingTestTimeout, processCall, provisionNumber, queueForwardingChecks, releaseNumber, sweepCall } from "../calls/service.js";
import type { AppContext } from "../context.js";
import { offboard, purgeExpired, sweepOffboarding } from "../services/offboarding.js";
import { sendCheckoutReminder, sendTrialEndingText } from "../services/billing.js";
import { afterOptIn, dayThreeCheckIn, dueForNoPostNudge, enableReviewNotifications, sendNoPostNudge } from "../services/onboarding.js";
import { deliverMessage, sendEmailCopy } from "../services/messaging.js";
import { checkPostState, processPhoto } from "../services/photos.js";
import { checkReplyState, expireDraft, expireOverdue, handleReviewNotification, postReply, promptNext, reconcileReviews, reviseDraft, sendRejectedNotice } from "../services/reviews.js";
import { nextSendableTime } from "../lib/time.js";
import { queueDueSummaries, sendWeeklySummary } from "../services/summary.js";
import { sendSignupEmail } from "../services/signup.js";
import { RetryAfterError } from "../lib/http.js";
import { type Account, GoogleDisconnectedError, isServiceable } from "../services/accounts.js";
import { claim, complete, enqueue, fail, heartbeat, type Job, type JobPayloads, type JobType, PermanentJobError } from "./queue.js";

type Handler<T extends JobType> = (ctx: AppContext, payload: JobPayloads[T], job: Job<T>) => Promise<void>;

const handlers: { [T in JobType]: Handler<T> } = {
  "message.deliver": (ctx, p) => deliverMessage(ctx, p.messageId),
  "message.email_copy": (ctx, p) => sendEmailCopy(ctx, p.messageId),
  "review.notification": (ctx, p) => handleReviewNotification(ctx, p),
  "review.prompt_next": (ctx, p) => promptNext(ctx, p.accountId, { updated: p.updated, again: p.again }),
  "review.reconcile": async (ctx, p) => {
    await reconcileReviews(ctx, p.accountId);
  },
  "review.post_reply": (ctx, p, job) => postReply(ctx, p.draftId, job),
  "review.check_state": (ctx, p) => checkReplyState(ctx, p.draftId, p.attempt),
  "review.rejected_notice": (ctx, p) => sendRejectedNotice(ctx, p.draftId),
  "review.expire": (ctx, p) => expireDraft(ctx, p.draftId),
  "review.revise": (ctx, p, job) => reviseDraft(ctx, p.draftId, p.request, job),
  "photo.check_post": (ctx, p) => checkPostState(ctx, p.photoId, p.attempt),
  "photo.process": (ctx, p, job) => processPhoto(ctx, p.photoId, job),
  "summary.send": (ctx, p) => sendWeeklySummary(ctx, p.accountId, p.weekKey),
  "onboarding.after_opt_in": (ctx, p) => afterOptIn(ctx, p.accountId),
  "onboarding.day3": (ctx, p) => dayThreeCheckIn(ctx, p.accountId),
  "billing.trial_ending": (ctx, p) => sendTrialEndingText(ctx, p.accountId, p.trialEnd ? new Date(p.trialEnd) : null),
  "billing.checkout_reminder": (ctx, p) => sendCheckoutReminder(ctx, p.accountId),
  "nudge.no_post": (ctx, p) => sendNoPostNudge(ctx, p.accountId),
  "account.offboard": (ctx, p) => offboard(ctx, p.accountId),
  "retention.purge": async (ctx) => {
    const r = await purgeExpired(ctx);
    ctx.log.info("retention purge", r);
  },
  "retention.offboard_sweep": async (ctx) => {
    const r = await sweepOffboarding(ctx);
    ctx.log.info("offboarding sweep", r);
  },
  "scheduler.tick": (ctx) => schedulerTick(ctx),
  "calls.provision": (ctx, p) => provisionNumber(ctx, p.accountId),
  "calls.release": (ctx, p) => releaseNumber(ctx, p.accountId),
  "call.process": (ctx, p) => processCall(ctx, p.callId, p.wait),
  "call.sweep": (ctx, p) => sweepCall(ctx, p.callId),
  "call.test_timeout": (ctx, p) => forwardingTestTimeout(ctx, p.testId),
  "calls.check": async (ctx, p) => {
    await checkForwarding(ctx, p.accountId);
  },
  "google.enable_notifications": (ctx, p) => enableReviewNotifications(ctx, p.accountId),
  "account.signup_email": (ctx, p) => sendSignupEmail(ctx, p.accountId, p.kind),
};

/** Recurring work, run every few minutes: Monday summaries, expired drafts, daily per-account checks, the daily purge. */
export async function schedulerTick(ctx: AppContext): Promise<void> {
  const day = ctx.clock.now().toISOString().slice(0, 10);
  // Each step on its own, cheapest and most important first, so one failure can't stop the others.
  const steps: Array<[string, () => Promise<unknown>]> = [
    ["expire", () => expireOverdue(ctx)],
    ["purge", () => enqueue(ctx, "retention.purge", {}, { dedupeKey: `purge:${day}`, reviveFailed: false })],
    ["closings", () => enqueue(ctx, "retention.offboard_sweep", {}, { dedupeKey: `offboard_sweep:${day}`, reviveFailed: false })],
    ["summaries", () => queueDueSummaries(ctx)],
    ["daily checks", () => queueDailyAccountChecks(ctx, day)],
    ["call forwarding checks", () => queueForwardingChecks(ctx)],
  ];
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (e) {
      ctx.log.error("scheduler step failed", { step: name, error: (e as Error).message });
      await ctx.adapters.alerts.send({ title: `scheduler step ${name} failed`, detail: { error: (e as Error).message } }).catch(() => undefined);
    }
  }
}

/** How often each profile is read for reviews and edits Pub/Sub didn't tell us about. */
const RECONCILE_EVERY_HOURS = 3;
/** Accounts whose check may start at once; the rest follow in steps, to stay well under Google's 300 calls a minute. */
const RECONCILE_BATCH = 50;

/** Every few hours per account: look for reviews Pub/Sub missed. Once a day: check whether the 30-day photo nudge is due. */
async function queueDailyAccountChecks(ctx: AppContext, day: string): Promise<void> {
  const r = await ctx.db.query<Account>(`SELECT * FROM accounts WHERE status = 'active' AND sms_opted_out_at IS NULL`);
  const now = ctx.clock.now();
  const slot = `${day}:${Math.floor(now.getUTCHours() / RECONCILE_EVERY_HOURS)}`;
  let i = 0;
  for (const a of r.rows) {
    if (!isServiceable(a)) continue;
    try {
      const runAt = new Date(now.getTime() + Math.floor(i++ / RECONCILE_BATCH) * 15_000);
      // Below everything else in the queue: a check that finds nothing must never hold up a text.
      await enqueue(ctx, "review.reconcile", { accountId: a.id }, { dedupeKey: `reconcile:${a.id}:${slot}`, maxAttempts: 3, reviveFailed: false, priority: -10, runAt });
      if (await dueForNoPostNudge(ctx, a)) await enqueue(ctx, "nudge.no_post", { accountId: a.id }, { dedupeKey: `nudge:${a.id}:${day}`, reviveFailed: false, runAt: nextSendableTime(ctx.clock.now(), a.timezone) });
    } catch (e) {
      ctx.log.error("daily check failed", { accountId: a.id, error: (e as Error).message });
    }
  }
}

/** Job types whose final failure leaves a customer worse off than a missed text: page a person. */
const ALERT_ON_FAILURE: ReadonlySet<JobType> = new Set<JobType>([
  "account.offboard",
  "review.post_reply",
  "photo.process",
  "retention.purge",
  "message.deliver",
  "call.process",
  "call.sweep",
  "calls.provision",
  "calls.release",
]);

/** Run one job if one is due. Returns false when the queue had nothing runnable. */
export async function runOnce(ctx: AppContext, opts: { heartbeatMs?: number } = {}): Promise<boolean> {
  const job = await claim(ctx);
  if (!job) return false;
  const handler = handlers[job.type] as Handler<JobType> | undefined;
  // Keep the lock fresh while the handler runs, so a slow job isn't taken over by a second worker.
  const beat = opts.heartbeatMs ? setInterval(() => void heartbeat(ctx, job).catch(() => {}), opts.heartbeatMs) : null;
  try {
    // A job taken over from dead workers more times than it is allowed to run is not run again.
    if (job.attempts > job.max_attempts) throw new PermanentJobError("gave up after repeated worker crashes");
    if (!handler) throw new PermanentJobError(`No handler for job type ${job.type}`);
    await handler(ctx, job.payload, job);
    if (!(await complete(ctx, job))) ctx.log.warn("job finished after another worker took it over", { jobId: job.id, type: job.type });
  } catch (e) {
    // No Google connection: retrying can't help, and the owner has already been told to reconnect.
    const disconnected = e instanceof GoogleDisconnectedError;
    if (e instanceof PermanentJobError || disconnected) job.attempts = job.max_attempts;
    const outcome = await fail(ctx, job, e, e instanceof RetryAfterError ? e.retryAfterMs : undefined);
    const error = (e as Error).message;
    ctx.log.error("job failed", { jobId: job.id, type: job.type, attempt: job.attempts, outcome, error });
    if (outcome === "failed") await onFinalFailure(ctx, job, error, ALERT_ON_FAILURE.has(job.type) && !disconnected);
  } finally {
    if (beat) clearInterval(beat);
  }
  return true;
}

async function onFinalFailure(ctx: AppContext, job: Job, error: string, alert: boolean): Promise<void> {
  try {
    if (job.type === "message.email_copy") {
      const { messageId } = job.payload as JobPayloads["message.email_copy"];
      await ctx.db.query(`UPDATE messages SET email_copy_status = 'failed' WHERE id = $1 AND email_copy_status = 'queued'`, [messageId]);
    }
    if (job.type === "message.deliver") {
      // The owner never got this text: show it as not delivered in their history.
      const { messageId } = job.payload as JobPayloads["message.deliver"];
      await ctx.db.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1 AND status = 'queued'`, [messageId, error.slice(0, 500)]);
      // The email copy is the fallback: send it even though the text didn't go.
      const m = await ctx.db.query(`SELECT 1 FROM messages WHERE id = $1 AND email_copy_status = 'queued'`, [messageId]);
      if (m.rowCount) await enqueue(ctx, "message.email_copy", { messageId }, { dedupeKey: `email:${messageId}`, maxAttempts: 5 });
    }
    if (alert) await ctx.adapters.alerts.send({ title: `job ${job.type} gave up`, detail: { jobId: job.id, attempts: job.attempts, error } });
  } catch (e) {
    ctx.log.error("alert failed", { jobId: job.id, error: (e as Error).message });
  }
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
        const didWork = await runOnce(ctx, { heartbeatMs: 60_000 });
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
