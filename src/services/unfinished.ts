import { type AppContext, inTx } from "../context.js";
import { addDays, compareDate, HOUR, localParts, localTime, longDate } from "../lib/time.js";
import { enqueue, reopenDone } from "../queue/queue.js";
import type { Account } from "./accounts.js";
import { alertOnce } from "./alerting.js";
import { requestCancellation } from "./offboarding.js";

/**
 * Nobody pays for a setup they never finished (UNFINISHED_SETUP=cancel, the default). "Finished" is what the
 * rest of the app means by an active account: they answered YES or START, so work has begun. Until then a
 * trial, or the next period of a plan started without one, is cancelled in Stripe before the card is charged,
 * and the account is closed the ordinary way. With UNFINISHED_SETUP=charge none of this runs.
 *
 * At the end of a trial Stripe makes an invoice and charges it about an hour later, and cancelling stops the
 * collection of an invoice that is still waiting. So being a little late costs nobody anything, but we never
 * plan on it.
 */

/** How long before the charge we cancel. Long enough to sit out an outage at Stripe, or to notice that our worker is down. */
export const CANCEL_LEAD_MS = 6 * HOUR;
/** Still not cancelled this long before the charge: a person is told, with time left to do it by hand. */
const ALERT_LEAD_MS = 3 * HOUR;
/** The first try goes minutes after the window opens. Only what is still there after that is worth waking anyone for. */
const FIRST_TRY_MS = 4 * 60_000;

export const cancelsUnfinished = (ctx: Pick<AppContext, "config">): boolean => ctx.config.UNFINISHED_SETUP === "cancel";

/**
 * What an unfinished setup leads to for this account. Not a cancellation when the database came back from a copy: they may have
 * finished since it was made, and paid, so a person asks them (services/backup.ts).
 */
export const endsUnfinished = (ctx: Pick<AppContext, "config">, a: Pick<Account, "status" | "setup_unsure_at">): boolean => a.status === "pending" && cancelsUnfinished(ctx) && !a.setup_unsure_at;

/**
 * The last moment to finish, in words that are true whatever the hour: a whole day in their time zone that ends before
 * we cancel, or the hour itself when no whole day is left. Null once it is too late.
 */
export function finishBy(chargeAt: Date, timeZone: string, now: Date): string | null {
  const cancelAt = new Date(chargeAt.getTime() - CANCEL_LEAD_MS);
  if (cancelAt <= now) return null;
  const last = localParts(cancelAt, timeZone);
  const dayBefore = addDays(last, -1);
  return compareDate(dayBefore, localParts(now, timeZone)) >= 0 ? longDate(dayBefore) : `${localTime(cancelAt, timeZone)} on ${longDate(last)}`;
}

/** The next charge on a subscription: the end of the trial, or of the period already paid for. */
const CHARGE_AT = `COALESCE(setup_charge_at, CASE WHEN billing_status = 'trialing' THEN trial_ends_at ELSE current_period_ends_at END)`;

/**
 * Unfinished setups whose charge is due before $1. A charge date that passed while they were unfinished counts, and so
 * does a card Stripe is retrying. Not here: anyone already closing (a STOP closes before the charge by itself), a
 * paused subscription, which charges nothing, and one that ends by itself before the charge.
 */
const DUE = `status = 'pending' AND stripe_subscription_id IS NOT NULL AND offboard_at IS NULL AND billing_paused_at IS NULL AND setup_unsure_at IS NULL
  AND billing_status IN ('trialing', 'active', 'past_due', 'unpaid')
  AND (billing_status IN ('past_due', 'unpaid') OR ${CHARGE_AT} <= $1)
  AND (subscription_ends_at IS NULL OR subscription_ends_at > ${CHARGE_AT} + interval '1 hour')`;

type Due = { id: string; stripe_subscription_id: string; billing_status: string; charge_at: Date | null };

async function dueNow(ctx: AppContext, accountId: string | null = null): Promise<Due[]> {
  const r = await ctx.db.query<Due>(`SELECT id, stripe_subscription_id, billing_status, ${CHARGE_AT} AS charge_at FROM accounts WHERE ($2::uuid IS NULL OR id = $2::uuid) AND ${DUE} ORDER BY charge_at NULLS FIRST, id`, [
    new Date(ctx.clock.now().getTime() + CANCEL_LEAD_MS),
    accountId,
  ]);
  return r.rows;
}

const jobKey = (d: Due) => `cancel_unfinished:${d.id}:${d.charge_at?.toISOString() ?? "overdue"}`;

/** One scheduler step. A job that used up its tries is started again every five minutes until the account is dealt with. */
export async function queueUnfinishedSetups(ctx: AppContext): Promise<void> {
  if (!cancelsUnfinished(ctx)) return;
  const due = await dueNow(ctx);
  // Still due after its job ran: something stood in the way then (a STOP they took back, a pause that ended).
  await reopenDone(ctx, due.map(jobKey));
  for (const d of due) await enqueue(ctx, "billing.cancel_unfinished", { accountId: d.id }, { dedupeKey: jobKey(d), maxAttempts: 5 });
  await alertIfLate(ctx, due);
}

/** Whoever would be charged in the next hours, or just was, although we have tried to cancel. Closings that are stuck at Stripe count too. */
async function alertIfLate(ctx: AppContext, due: Due[]): Promise<void> {
  const now = ctx.clock.now();
  const soon = new Date(now.getTime() + ALERT_LEAD_MS);
  const tried = new Date(now.getTime() - FIRST_TRY_MS);
  const keys = due.filter((d) => !d.charge_at || d.charge_at <= soon).map(jobKey);
  const late = await ctx.db.query<{ id: string; stripe_subscription_id: string; charge_at: Date | null }>(
    `SELECT id, stripe_subscription_id, ${CHARGE_AT} AS charge_at FROM accounts a
     WHERE EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = ANY($1::text[]) AND j.payload->>'accountId' = a.id::text AND j.created_at <= $2)
        OR (setup_cancelled_at <= $2 AND status = 'cancelled' AND billing_status <> 'canceled' AND setup_charge_at <= $3)`,
    [keys, tried, soon],
  );
  for (const a of late.rows) {
    await alertOnce(ctx, `unfinished:${a.id}`, CANCEL_LEAD_MS, {
      title: "a setup that was never finished isn't cancelled yet: the card may be charged",
      detail: { accountId: a.id, subscriptionId: a.stripe_subscription_id, chargeAt: a.charge_at?.toISOString() },
    });
  }
}

/**
 * Cancel one unfinished setup. Stripe is read first: it knows of an extended trial before its event reaches us, and while
 * it doesn't answer nothing is decided here, so they can still finish. Then the account is claimed in one update
 * that only an unfinished one passes. A YES that lands first wins, and one that lands after is told the account is closing.
 * The closing itself cancels the subscription before anything else, and keeps trying.
 */
export async function cancelUnfinished(ctx: AppContext, accountId: string): Promise<void> {
  if (!cancelsUnfinished(ctx)) return;
  const [due] = await dueNow(ctx, accountId);
  if (!due) return;
  const live = await ctx.adapters.billing.subscriptionNow(due.stripe_subscription_id);
  if (live?.status === "paused") return;
  if (live?.status === "trialing" && live.trialEnd && due.charge_at && live.trialEnd.getTime() > due.charge_at.getTime() + HOUR) {
    await ctx.db.query(`UPDATE accounts SET trial_ends_at = $2 WHERE id = $1 AND stripe_subscription_id = $3 AND billing_status = 'trialing'`, [accountId, live.trialEnd, due.stripe_subscription_id]);
    return;
  }
  const now = ctx.clock.now();
  await inTx(ctx, async (tc) => {
    const mine = await tc.db.query(`UPDATE accounts SET setup_cancelled_at = $3, setup_charge_at = ${CHARGE_AT} WHERE id = $2 AND ${DUE} RETURNING id`, [new Date(now.getTime() + CANCEL_LEAD_MS), accountId, now]);
    if (mine.rowCount) await requestCancellation(tc, accountId, "setup never finished");
  });
}
