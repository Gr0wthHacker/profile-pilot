import { type AppContext, inTx } from "../context.js";
import { localParts, longDate } from "../lib/time.js";
import { type Account, getAccount, recordConsent } from "./accounts.js";
import { alertOnce } from "./alerting.js";
import { priceLabel } from "./billing.js";
import { recordTakeover, takeoverUsedBefore, trialUsedBefore } from "./trials.js";

/**
 * One free trial for each business. Mobile and email are checked before checkout, but the Google profile is only known
 * once Google is connected, when a trial is already running. Someone who comes back with a new number and address is
 * found out there.
 *
 * Nobody is charged for that by surprise. Before they give permission to post, one page says what we found and lets them
 * choose: start paying today at a stated price, say that they took the business over since, use another profile, or
 * cancel. Someone who leaves without choosing never finished setup, so they are cancelled before the charge like anyone else.
 *
 * - A business that changed hands is a new customer. Their word is enough, once for each profile, and the operator is told.
 *   It isn't offered when the same Google login had the trial: that is the same person.
 * - A trial that never gave any service leaves no trace (services/unfinished.ts), so it never leads here.
 */
export type RepeatTrial = { mayHaveTakenOver: boolean };

export async function repeatTrial(ctx: AppContext, a: Account): Promise<RepeatTrial | null> {
  if (a.billing_status !== "trialing" || a.repeat_trial || a.consent_at || !a.google_location_id || !a.stripe_subscription_id) return null;
  if (!(await trialUsedBefore(ctx, a, ["google", "profile"]))) return null;
  const samePerson = (await trialUsedBefore(ctx, a, ["google"])) || (await takeoverUsedBefore(ctx, a));
  return { mayHaveTakenOver: !samePerson };
}

/** The button that charges them, and the sentence above it. Kept word for word with their answer. */
export function payTodayWords(ctx: AppContext, a: Account): string {
  const [amount] = priceLabel(a.billing_interval, a.plan).split(" ");
  return `End my free trial and charge my card ${amount}${ctx.config.BILLING_AUTOMATIC_TAX ? " plus any sales tax" : ""} today, then every ${a.billing_interval === "year" ? "year" : "month"} until I cancel.`;
}
export const TOOK_OVER_WORDS = "I took over this business after that, and I haven't had a free trial.";

/** Start paying now. Throws when Stripe can't be reached. "declined": the bank said no, nothing was charged and the trial goes on. */
export async function payInstead(ctx: AppContext, a: Account, source: string): Promise<"paid" | "declined" | "gone"> {
  if (!(await repeatTrial(ctx, a))) return "gone";
  await recordConsent(ctx, a.id, "charge_today", true, payTodayWords(ctx, a), source);
  const r = await ctx.adapters.billing.endTrialNow(a.stripe_subscription_id!);
  if (r === "declined") return r;
  // Stripe's webhook brings the exact dates in a moment. Until then this stops the page from asking again, and the
  // scheduler from taking the old trial's end for a charge that is still to come.
  const now = ctx.clock.now();
  await ctx.db.query(
    `UPDATE accounts SET repeat_trial = 'paid', billing_status = CASE WHEN billing_status = 'trialing' THEN 'active' ELSE billing_status END,
       trial_ends_at = LEAST(trial_ends_at, $2), current_period_ends_at = CASE WHEN billing_status = 'trialing' THEN $2::timestamptz + (CASE WHEN billing_interval = 'year' THEN interval '1 year' ELSE interval '1 month' END) ELSE current_period_ends_at END
     WHERE id = $1`,
    [a.id, now],
  );
  return "paid";
}

export async function tookOver(ctx: AppContext, a: Account, source: string): Promise<boolean> {
  const done = await inTx(ctx, async (tc) => {
    const now = await getAccount(tc, a.id);
    if (!now || !(await repeatTrial(tc, now))?.mayHaveTakenOver) return false;
    await recordConsent(tc, a.id, "took_over", true, TOOK_OVER_WORDS, source);
    await recordTakeover(tc, now, tc.db);
    return (await tc.db.query(`UPDATE accounts SET repeat_trial = 'took_over' WHERE id = $1 AND repeat_trial IS NULL`, [a.id])).rowCount > 0;
  });
  if (done) await alertOnce(ctx, `took_over:${a.id}`, 0, { title: "a business that had a free trial before is having another: the new owner says they took it over", detail: { accountId: a.id } });
  return done;
}

/** The day the running trial ends, for the page. */
export const trialEnd = (a: Account): string | null => (a.trial_ends_at ? longDate(localParts(a.trial_ends_at, a.timezone)) : null);
