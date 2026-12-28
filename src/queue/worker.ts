import { queueBillingNotices, sendBillingNotice } from "../services/billing-notices.js";
import { checkForwarding, followUpCall, forwardingTestTimeout, onOwnerMobileChanged, processCall, provisionNumber, queueForwardingChecks, releaseNumber, sweepCall } from "../calls/service.js";
import { randomUUID } from "node:crypto";
import { SendRejectedError } from "../adapters/types.js";
import { type AppContext, withLogFields } from "../context.js";
import { offboard, purgeExpired, queueDueClosings, sendClosedEmail, sweepOffboarding } from "../services/offboarding.js";
import { queueBackups, runBackup, tidyBackups } from "../services/backup.js";
import { sendAnnouncement, sendTestAnnouncement } from "../services/announcements.js";
import { runSetupCheck } from "../services/setup-check.js";
import { cancelUnfinished, queueUnfinishedSetups } from "../services/unfinished.js";
import { reconcileWithStripe, sendBillingEndedNotice, sendCheckoutReminder, sendTrialEndingText, syncStripeCustomer } from "../services/billing.js";
import { accountsDueForNoPostNudge, afterOptIn, dayThreeCheckIn, enableReviewNotifications, sendNoPostNudge } from "../services/onboarding.js";
import { alertOnce } from "../services/alerting.js";
import { recordReceipt, sendTextsFailingEmail } from "../services/delivery.js";
import { checkIn, WORKER_CHECK_IN_MS } from "../services/health.js";
import { askHours, checkHours, postHours, remindHours } from "../services/hours.js";
import { askHowItsGoing, queueCheckinsHourly } from "../services/feedback.js";
import { queueProfileWatch, watchProfile } from "../services/profile-watch.js";
import { sendReviewLink } from "../services/review-link.js";
import { deliverMessage, sendEmailCopy, sendToOwner } from "../services/messaging.js";
import { checkPostState, processPhoto } from "../services/photos.js";
import { checkReplyState, expireDraft, expireOverdue, handleReviewNotification, postReply, promptNext, reconcileReviews, reviseDraft, sendRejectedNotice } from "../services/reviews.js";
import { looksLikeABug } from "../lib/error-report.js";
import { redact } from "../lib/redact.js";
import { HOUR, nextSendableTime } from "../lib/time.js";
import { queueDueSummaries, sendWeeklySummary } from "../services/summary.js";
import { sendNewEmailLink } from "../services/details.js";
import { sendSignupEmail } from "../services/signup.js";
import { queueOperatorWork, sendDigest } from "../services/ops-digest.js";
import { isOutage, RetryAfterError } from "../lib/http.js";
import { type Account, getAccount, GoogleDisconnectedError, isServiceable } from "../services/accounts.js";
import { claim, complete, enqueue, enqueueForAccounts, fail, HEARTBEAT_MS, heartbeat, type Job, type JobPayloads, type JobType, PermanentJobError, PRIORITY, release } from "./queue.js";

type Handler<T extends JobType> = (ctx: AppContext, payload: JobPayloads[T], job: Job<T>) => Promise<void>;

const handlers: { [T in JobType]: Handler<T> } = {
  "message.deliver": (ctx, p, job) => deliverMessage(ctx, p.messageId, job.attempts),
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
  "feedback.ask": (ctx, p) => askHowItsGoing(ctx, p.accountId),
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
  "call.followup": (ctx, p) => followUpCall(ctx, p.callId, p.attempt),
  "call.test_timeout": (ctx, p) => forwardingTestTimeout(ctx, p.testId),
  "calls.check": async (ctx, p) => {
    await checkForwarding(ctx, p.accountId);
  },
  "calls.mobile_changed": (ctx, p) => onOwnerMobileChanged(ctx, { id: p.accountId }),
  "google.enable_notifications": (ctx, p) => enableReviewNotifications(ctx, p.accountId),
  "link.send": (ctx, p, job) => sendReviewLink(ctx, p.accountId, job),
  "hours.ask": (ctx, p, job) => askHours(ctx, p.requestId, job),
  "hours.post": (ctx, p, job) => postHours(ctx, p.requestId, job),
  "hours.check": (ctx, p) => checkHours(ctx, p.requestId, p.attempt),
  "hours.remind": (ctx, p) => remindHours(ctx, p.accountId, p.attempt),
  "profile.watch": (ctx, p) => watchProfile(ctx, p.accountId, p),
  "account.signup_email": (ctx, p, job) => sendSignupEmail(ctx, p.accountId, p.kind, p.next, job.attempts + job.throttled > 1),
  "message.receipt": async (ctx, p, job) => {
    if (await recordReceipt(ctx, p.receipt)) return;
    // Still no such text after a few minutes: it was sent by hand from the Telnyx portal, or by a test.
    if (job.attempts >= job.max_attempts) return ctx.log.info("receipt for a text we don't know");
    throw new Error("no text with this id yet");
  },
  "account.texts_failing": (ctx, p) => sendTextsFailingEmail(ctx, p.accountId, p.reason),
  "account.confirm_new_email": (ctx, p) => sendNewEmailLink(ctx, p.accountId),
  "account.closed_email": (ctx, p) => sendClosedEmail(ctx, p.accountId),
  "billing.ended_notice": (ctx, p) => sendBillingEndedNotice(ctx, p),
  "billing.sync_customer": (ctx, p) => syncStripeCustomer(ctx, p.accountId),
  "ops.digest": (ctx, p) => sendDigest(ctx, p.to, p.day),
  "billing.notice": (ctx, p) => sendBillingNotice(ctx, p.accountId, p.key),
  "backup.run": async (ctx) => {
    await runBackup(ctx);
  },
  "backup.tidy": async (ctx) => {
    await tidyBackups(ctx);
  },
  "billing.cancel_unfinished": (ctx, p) => cancelUnfinished(ctx, p.accountId),
  "billing.reconcile": async (ctx) => {
    await reconcileWithStripe(ctx);
  },
  "announcement.send": (ctx, p, job) => sendAnnouncement(ctx, p.announcementId, p.accountId, job),
  "ops.setup_check": (ctx, p) => runSetupCheck(ctx, p.checkId),
  "announcement.test": (ctx, p) => sendTestAnnouncement(ctx, p.announcementId, p.to),
};

/** Recurring work, run every few minutes: Monday summaries, expired drafts, daily per-account checks, the daily purge. */
export async function schedulerTick(ctx: AppContext): Promise<void> {
  const day = ctx.clock.now().toISOString().slice(0, 10);
  // Each step on its own, cheapest and most important first, so one failure can't stop the others.
  const steps: Array<[string, () => Promise<unknown>]> = [
    ["expire", () => expireOverdue(ctx)],
    ["purge", () => enqueue(ctx, "retention.purge", {}, { dedupeKey: `purge:${day}`, reviveFailed: false })],
    ["closings", () => enqueue(ctx, "retention.offboard_sweep", {}, { dedupeKey: `offboard_sweep:${day}`, reviveFailed: false })],
    ["closings that would be charged", () => queueDueClosings(ctx)],
    ["unfinished setups", () => queueUnfinishedSetups(ctx)],
    ["billing notices", () => queueBillingNotices(ctx)],
    ["compare with Stripe", () => enqueue(ctx, "billing.reconcile", {}, { dedupeKey: `billing_reconcile:${day}`, reviveFailed: false })],
    ["summaries", () => queueDueSummaries(ctx)],
    ["daily checks", () => queueDailyAccountChecks(ctx, day)],
    ["profile checks", () => queueProfileWatch(ctx)],
    ["check-in questions", () => queueCheckinsHourly(ctx)],
    ["call forwarding checks", () => queueForwardingChecks(ctx)],
    ["database copy", () => queueBackups(ctx, day)],
    ["operator email", () => queueOperatorWork(ctx)],
  ];
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (e) {
      ctx.log.error("scheduler step failed", { step: name, error: (e as Error).message });
      ctx.errors.capture(e, { where: `scheduler: ${name}` });
      await alertOnce(ctx, `scheduler:${name}`, HOUR, { title: `scheduler step ${name} failed`, detail: { error: (e as Error).message } });
    }
  }
}

/** How often each profile is read for reviews and edits Pub/Sub didn't tell us about. */
const RECONCILE_EVERY_HOURS = 3;
/** Four accounts a second: inside Google's 300 calls a minute, with room for everything else going on. */
const CHECK_SPACING_MS = 250;

/** Every few hours per account: look for reviews Pub/Sub missed. Once a day: check whether the 30-day photo nudge is due. */
async function queueDailyAccountChecks(ctx: AppContext, day: string): Promise<void> {
  const slot = `${day}:${Math.floor(ctx.clock.now().getUTCHours() / RECONCILE_EVERY_HOURS)}`;
  const r = await ctx.db.query<Account>(
    `SELECT a.* FROM accounts a WHERE a.status = 'active' AND a.sms_opted_out_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'reconcile:' || a.id || ':' || $1)
     ORDER BY a.created_at, a.id`,
    [slot],
  );
  const due = r.rows.filter(isServiceable);
  const nudges = await accountsDueForNoPostNudge(ctx, due);
  // Nudges first: once an account has its reconcile job for these hours, this doesn't look at it again.
  const opts = { spacingMs: CHECK_SPACING_MS, priority: PRIORITY.bulk, reviveFailed: false };
  await enqueueForAccounts(ctx, "nudge.no_post", nudges.map((a) => ({ payload: { accountId: a.id }, dedupeKey: `nudge:${a.id}:${day}`, runAt: nextSendableTime(ctx.clock.now(), a.timezone) })), opts);
  await enqueueForAccounts(ctx, "review.reconcile", due.map((a) => ({ payload: { accountId: a.id }, dedupeKey: `reconcile:${a.id}:${slot}` })), { ...opts, maxAttempts: 3 });
}

/** Job types whose final failure leaves a customer worse off than a missed text: page a person. */
export const ALERT_ON_FAILURE: ReadonlySet<JobType> = new Set<JobType>([
  "account.offboard",
  "billing.notice", // announces a charge: the law and the card networks expect it
  "announcement.send", // a price or terms change someone has to hear about first
  "billing.ended_notice", // the one warning before a lapsed account's data is deleted
  "review.post_reply",
  "photo.process",
  "hours.post",
  "retention.purge",
  "message.deliver",
  "call.process",
  "call.sweep",
  "calls.provision",
  "calls.release",
  // Without these an owner can't sign in, or gets no copies: a wrong Postmark token fails every one of them.
  "account.signup_email",
  "message.email_copy",
  "backup.run",
  "ops.digest", // no email means "all clear" to its reader, so a lost one must not look like that
  "backup.tidy", // copies kept too long hold people who left
]);
/** Each of these is one customer's own emergency, so every one is reported, not one per quarter hour. */
const ALERT_EACH: ReadonlySet<JobType> = new Set<JobType>(["account.offboard", "calls.release"]);

/**
 * How long one run of a job may take. Every call to a service has its own limit, so this only ends a run that hangs
 * for a reason nobody thought of: its heartbeat would otherwise hold a slot, and everything else for that customer, until the next deploy.
 */
const MAX_RUN_MS = 10 * 60_000;
const LONG_RUNS: Partial<Record<JobType, number>> = { "backup.run": 2 * HOUR, "backup.tidy": HOUR, "retention.purge": HOUR, "retention.offboard_sweep": HOUR };

/**
 * What an owner approved or sent us, which can go up just as well an hour later. While Google, the photo store or the model is
 * away these wait without using up their tries. Each looks for what an earlier try left on Google first, so a late try can't double it.
 */
const WAITS_OUT_OUTAGES: ReadonlySet<JobType> = new Set<JobType>(["review.post_reply", "photo.process", "hours.post", "review.notification"]);
/** Emails wait it out the same way, unless we only got no answer in time: then it may have gone, and a dozen more would follow. */
const EMAILS: ReadonlySet<JobType> = new Set<JobType>(["message.email_copy", "account.signup_email", "account.confirm_new_email", "account.closed_email", "billing.notice", "billing.ended_notice"]);
const waitsOut = (type: JobType, e: unknown): boolean => isOutage(e) && (WAITS_OUT_OUTAGES.has(type) || (EMAILS.has(type) && (e as Error).name !== "TimeoutError"));
/** Half a minute, then twice as long each time up to ten minutes: about an hour and a half in all. After that the usual tries count, and the owner hears it didn't work. */
const OUTAGE_WAITS = 13;
export const outageWaitMs = (waited: number): number => Math.min(30_000 * 2 ** waited, 10 * 60_000);
/** About 15 minutes of waiting, in outage waits or in "slow down" answers a minute apart: the owner has been wondering for long enough. */
const TELL_AFTER = { outage: 5, slowDown: 15 };

/** Once per outage: what they sent isn't lost, and there's nothing for them to do. And a person hears that a service is away. */
async function tellAboutOutage(ctx: AppContext, job: Job, error: string): Promise<void> {
  try {
    await alertOnce(ctx, `outage:${job.type}`, 3 * HOUR, { title: `${job.type} is waiting for a service that isn't answering`, detail: { jobId: job.id, error: redact(error) } });
    if (job.type === "review.notification" || EMAILS.has(job.type)) return; // nothing they are waiting to see on Google
    // Nor about a thank-you that goes up by itself.
    if (job.type === "review.post_reply" && (await ctx.db.query(`SELECT 1 FROM review_drafts WHERE id = $1 AND decision = 'auto'`, [(job.payload as { draftId: string }).draftId])).rowCount) return;
    const lane = (await ctx.db.query<{ lane: string | null }>(`SELECT lane FROM jobs WHERE id = $1`, [job.id])).rows[0]?.lane;
    const account = lane ? await getAccount(ctx, lane) : null;
    if (!account || !isServiceable(account)) return;
    const recent = await ctx.db.query(`SELECT 1 FROM messages WHERE account_id = $1 AND dedupe_key LIKE 'outage:%' AND created_at > $2 LIMIT 1`, [account.id, new Date(ctx.clock.now().getTime() - 3 * HOUR)]);
    if (recent.rowCount) return;
    await sendToOwner(ctx, account, { kind: "info", body: "Posting to Google isn't working right now, so what you sent isn't up yet. I'll keep trying and text you when it's done. No need to send it again.", once: `outage:${job.id}` });
  } catch (e) {
    ctx.log.error("could not tell the owner about an outage", { error: (e as Error).message });
  }
}

async function withinTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  // The work can't be stopped, only no longer waited for: like after a crash, the next try takes over from what is saved.
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`still running after ${Math.round(ms / 60_000)} minutes: given up on`)), ms)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run one job if one is due. Returns false when the queue had nothing runnable. */
export async function runOnce(ctx: AppContext, opts: { heartbeatMs?: number; maxRunMs?: number } = {}): Promise<boolean> {
  const job = await claim(ctx);
  if (!job) return false;
  await runJob(ctx, job, opts);
  return true;
}

function runJob(ctx: AppContext, job: Job, opts: { heartbeatMs?: number; maxRunMs?: number } = {}): Promise<void> {
  const accountId = (job.payload as { accountId?: string }).accountId;
  return withLogFields({ jobId: job.id, job: job.type, ...(accountId ? { accountId } : {}) }, () => runClaimed(ctx, job, opts));
}

async function runClaimed(ctx: AppContext, job: Job, opts: { heartbeatMs?: number; maxRunMs?: number }): Promise<void> {
  const handler = handlers[job.type] as Handler<JobType> | undefined;
  // Keep the lock fresh while the handler runs, so a slow job isn't taken over by a second worker.
  const beat = opts.heartbeatMs ? setInterval(() => void heartbeat(ctx, job).catch(() => {}), opts.heartbeatMs) : null;
  try {
    // A job taken over from dead workers more times than it is allowed to run is not run again.
    if (job.attempts > job.max_attempts) throw new PermanentJobError("gave up after repeated worker crashes");
    // During a deploy the new web service can queue a kind of job that this, older worker has never heard of. Leave it for the new one.
    if (!handler) throw new RetryAfterError(`No handler for job type ${job.type}`, 60_000);
    await withinTime(handler(ctx, job.payload, job), opts.maxRunMs ?? LONG_RUNS[job.type] ?? MAX_RUN_MS);
    if (!(await complete(ctx, job))) ctx.log.warn("job finished after another worker took it over");
  } catch (e) {
    // No Google connection: retrying can't help, and the owner has already been told to reconnect.
    const disconnected = e instanceof GoogleDisconnectedError;
    // A dead email address or phone number: the same answer every time, and nothing for us to fix.
    const refused = e instanceof SendRejectedError && e.reason !== "sender";
    const outage = !(e instanceof RetryAfterError) && job.throttled < OUTAGE_WAITS && waitsOut(job.type, e);
    const wait = e instanceof RetryAfterError ? e.retryAfterMs : outage ? outageWaitMs(job.throttled) : undefined;
    if (e instanceof PermanentJobError || disconnected || refused) job.attempts = job.max_attempts;
    const outcome = await fail(ctx, job, e, wait);
    const error = (e as Error).message;
    ctx.log[outcome === "retry" ? "warn" : "error"]("job failed", { attempt: job.attempts, outcome, error, ...(wait ? { waitMs: wait } : {}) });
    // A service that is down sorts itself out on a retry: report it once we give up. A bug won't, so report it the first time.
    if (!disconnected && !refused && (outcome === "failed" || (outcome === "retry" && looksLikeABug(e)))) ctx.errors.capture(e, { where: job.type, tags: { jobId: job.id, attempt: String(job.attempts) } });
    if (wait && outcome === "retry" && (WAITS_OUT_OUTAGES.has(job.type) || EMAILS.has(job.type)) && job.throttled + 1 >= TELL_AFTER[outage ? "outage" : "slowDown"]) await tellAboutOutage(ctx, job, error);
    if (outcome === "failed") await onFinalFailure(ctx, job, error, ALERT_ON_FAILURE.has(job.type) && !disconnected && (!refused || job.type === "ops.digest")); // our own inbox refused is ours to fix
  } finally {
    if (beat) clearInterval(beat);
  }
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
      await ctx.db.query(`UPDATE messages SET status = 'failed', error = $2 WHERE id = $1 AND status = 'queued'`, [messageId, redact(error).slice(0, 500)]);
      // The email copy is the fallback: send it even though the text didn't go.
      const m = await ctx.db.query(`SELECT 1 FROM messages WHERE id = $1 AND email_copy_status = 'queued'`, [messageId]);
      if (m.rowCount) await enqueue(ctx, "message.email_copy", { messageId }, { dedupeKey: `email:${messageId}`, maxAttempts: 5 });
    }
    // An outage fails hundreds of jobs of one kind: one message with a count, not a flood that hides everything else.
    if (alert) await alertOnce(ctx, `job:${job.type}${ALERT_EACH.has(job.type) ? `:${job.id}` : ""}`, 15 * 60_000, { title: `job ${job.type} gave up`, detail: { jobId: job.id, attempts: job.attempts, error: redact(error) } });
  } catch (e) {
    ctx.log.error("clean-up after a failed job failed", { error: (e as Error).message });
  }
}

/** Run every job that is due now (tests and the simulator use this). */
export async function drain(ctx: AppContext, limit = 1000): Promise<number> {
  let n = 0;
  while (n < limit && (await runOnce(ctx))) n++;
  return n;
}

/**
 * The long-running worker: up to WORKER_CONCURRENCY jobs at once. With two or more slots the last one only
 * takes urgent jobs, so a Monday full of slow summaries can't make a missed call wait. Enqueues a scheduler
 * tick every 5 minutes and checks in, so the web process can tell when no worker is alive.
 *
 * One loop does all the claiming: an idle worker asks the database once a second, not once per slot.
 */
export function startWorker(ctx: AppContext, opts: { concurrency?: number } = {}): { stop: (graceMs?: number) => Promise<void> } {
  const slots = opts.concurrency ?? ctx.config.WORKER_CONCURRENCY;
  const general = slots > 1 ? slots - 1 : 1;
  const active = new Map<string, { job: Job; done: Promise<void> }>();
  const id = randomUUID();
  const startedAt = ctx.clock.now();
  let running = true;
  let lastTick = -1;
  let lastCheckIn = -Infinity;
  let wake: () => void = () => {};
  /** Until something changes (a job finished, we are stopping) or it's time to look again. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const start = (job: Job) => {
    const done = runJob(ctx, job, { heartbeatMs: HEARTBEAT_MS })
      // Only the bookkeeping after a job can throw here (the database went away): the lock runs out and it is retried.
      .catch((e: Error) => ctx.log.error("job bookkeeping failed", { jobId: job.id, error: e.message }))
      .finally(() => {
        active.delete(job.id + job.lock_token);
        wake();
      });
    active.set(job.id + job.lock_token, { job, done });
  };

  const loop = (async () => {
    while (running) {
      try {
        if (Date.now() - lastCheckIn >= WORKER_CHECK_IN_MS) {
          lastCheckIn = Date.now();
          await checkIn(ctx, id, startedAt);
        }
        const bucket = Math.floor(ctx.clock.now().getTime() / (5 * 60_000));
        if (bucket !== lastTick) {
          await enqueue(ctx, "scheduler.tick", {}, { dedupeKey: `tick:${bucket}`, maxAttempts: 1, priority: 1 });
          lastTick = bucket;
        }
        const job = active.size >= slots ? null : await claim(ctx, active.size >= general ? { minPriority: 1 } : {});
        if (job && !running) await release(ctx, job); // told to stop while we were asking
        else if (job) start(job);
        else await pause(ctx.config.WORKER_POLL_MS);
      } catch (e) {
        ctx.log.error("worker loop error", { error: (e as Error).message });
        ctx.errors.capture(e, { where: "worker loop" });
        await pause(ctx.config.WORKER_POLL_MS * 5);
      }
    }
  })();

  return {
    /** Take no new jobs, let the running ones finish, and hand back any that don't make it in time. */
    stop: async (graceMs = Infinity) => {
      running = false;
      wake();
      await loop;
      const all = Promise.all([...active.values()].map((x) => x.done));
      if (Number.isFinite(graceMs)) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([all, new Promise((r) => (timer = setTimeout(r, graceMs)))]);
        clearTimeout(timer);
      } else await all;
      for (const { job } of active.values()) {
        ctx.log.warn("still running at shutdown: handed back to the queue", { jobId: job.id, job: job.type });
        await release(ctx, job).catch((e: Error) => ctx.log.error("could not hand a job back", { jobId: job.id, error: e.message }));
      }
    },
  };
}
