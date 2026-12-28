import type { AppContext } from "../context.js";
import { DAY, localParts, longDate } from "../lib/time.js";
import type { Account } from "./accounts.js";
import { OPERATOR_TZ } from "./operator.js";

/** The promise in REFUND_POLICY_TEXT, when it is still the one we wrote. */
const REFUND_DAYS = 30;

/**
 * About when they first paid, from what we keep. We hear of a payment a day after it (noteFirstPayments), so one that
 * was seen right after a trial is dated to the trial's end. Null while nothing has been paid.
 */
export function firstPayment(a: Account, now: Date): Date | null {
  const trialEnd = a.trial_ends_at && a.trial_ends_at <= now ? a.trial_ends_at : null;
  if (a.first_paid_at) return trialEnd && a.first_paid_at.getTime() - trialEnd.getTime() < 2 * DAY ? trialEnd : a.first_paid_at;
  if (a.billing_status !== "active") return null;
  return a.trial_ends_at ? trialEnd : a.subscription_started_at;
}

/** What to tell someone who asks for their money back. A person gives the refund, in Stripe. */
export function refundWords(ctx: Pick<AppContext, "config">, a: Account, now: Date): string {
  const paid = firstPayment(a, now)!;
  const day = (d: Date) => longDate(localParts(d, OPERATOR_TZ));
  if (a.disputed_at) return `About ${day(paid)}. There is a card dispute: answer that in Stripe and don't refund as well, or they get the money twice`;
  if (!ctx.config.REFUND_POLICY_TEXT.includes(`${REFUND_DAYS} days`)) return `About ${day(paid)}`;
  const until = new Date(paid.getTime() + REFUND_DAYS * DAY);
  return `About ${day(paid)}. ${until > now ? `Refundable in full if they ask by ${day(until)}: do it in Stripe` : `The ${REFUND_DAYS} days for a refund are over`}. Stripe has the exact date.`;
}
