import { SendRejectedError } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import { formatUsPhone } from "../lib/phone.js";
import { DAY, HOUR, localParts, longDate } from "../lib/time.js";
import { enqueueForAccounts, PRIORITY } from "../queue/queue.js";
import { type Account, firstName, getAccount } from "./accounts.js";
import { priceLabel } from "./billing.js";
import { emailIsDead, recordAddressEvent } from "./delivery.js";
import { sendToOwner } from "./messaging.js";
import { CANCEL_LEAD_MS, cancelsUnfinished, endsUnfinished, finishBy } from "./unfinished.js";

/**
 * Emails about money that has to be announced before (or right after) it moves.
 *
 * - started: the trial, or the plan itself for someone who has had a trial, has just begun.
 * - trial7: seven days before a trial's first charge. Card networks and several states ask for a notice in that week.
 * - renew35 and renew10: before a yearly plan renews. States ask for windows such as 25 to 40, 30 to 60,
 *   15 to 45 and 5 to 30 days; these two dates fall inside all of them.
 * - year: once a year for a plan paid monthly, before it has run another twelve months.
 *
 * - finish7 and finish2: setup isn't finished, so instead of a charge the next date brings a cancellation (UNFINISHED_SETUP=cancel,
 *   services/unfinished.ts). finish2 goes two days before. Someone in a trial gets the first of the two as their trial7, with the
 *   charge in it as well, because it becomes true the moment they finish. No renewal is announced to anyone unfinished.
 *
 * They go to everyone with a running subscription, whether or not setup is finished and whether or not they take
 * texts. (After a STOP the account is closing and the subscription ends with it, unless they restarted on the web.) A row in billing_notices means a notice went; its key names the subscription or the charge date, so a
 * trial that is extended gets a new notice and nothing is ever said twice.
 */
export type NoticeKind = "started" | "trial7" | "renew35" | "renew10" | "year" | "finish7" | "finish2";

export type DueNotice = { account_id: string; kind: NoticeKind; key: string; charge_at: Date };

/** The last word before an unfinished setup is cancelled. Not in a trial so short that it would follow the first email within a day. */
const FINISH_NOTICE_MS = 2 * DAY + HOUR;
const FINISH_NOTICE_MIN_DAYS = 3;

/** How long after a subscription starts its "has started" email may still go (an outage, or a late webhook). */
const STARTED_WINDOW_DAYS = 3;
/** The scheduler looks every five minutes, so an hour's lead never lets the seven days slip to less. */
const TRIAL_NOTICE_MS = 7 * DAY + HOUR;
/** A shorter trial's first email is notice enough: a second one would land within a day of it. */
const TRIAL_NOTICE_MIN_TRIAL_DAYS = 8;

/**
 * What is due now, for every account or for one. A disputed payment stops the work but not Stripe: what announces the next charge still goes, the rest waits. Someone whose email bounces gets what comes before a charge by text
 * instead, if they take texts. Closed and closing accounts, paused ones, subscriptions set to end before the charge and notices already sent are all left out here.
 */
export async function dueNotices(ctx: AppContext, accountId: string | null = null): Promise<DueNotice[]> {
  const now = ctx.clock.now();
  const at = (days: number) => new Date(now.getTime() + days * DAY);
  const r = await ctx.db.query<DueNotice>(
    `WITH a AS (
       SELECT id, stripe_subscription_id AS sub, billing_status, billing_interval, trial_ends_at, current_period_ends_at, subscription_ends_at, subscription_started_at AS started,
              status = 'pending' AND $10::boolean AND setup_unsure_at IS NULL AS unfinished, -- cancelled, not charged, unless they finish
              email_failed_address IS NOT DISTINCT FROM lower(email) AS by_text,
              -- the next twelve-month mark at least 15 days away
              ((subscription_started_at AT TIME ZONE 'UTC') + make_interval(years => 1 + GREATEST(0, extract(year FROM age($6::timestamptz AT TIME ZONE 'UTC', subscription_started_at AT TIME ZONE 'UTC'))::int))) AT TIME ZONE 'UTC' AS mark
       FROM accounts
       WHERE status IN ('pending', 'active') AND stripe_subscription_id IS NOT NULL AND billing_status IN ('trialing', 'active')
         AND offboard_at IS NULL AND billing_paused_at IS NULL
         AND (email_failed_address IS DISTINCT FROM lower(email) OR (sms_opt_in_at IS NOT NULL AND sms_opted_out_at IS NULL)) AND ($2::uuid IS NULL OR id = $2::uuid)
     ), due AS (
       SELECT id, 'started' AS kind, 'started:' || sub AS key, CASE WHEN billing_status = 'trialing' THEN trial_ends_at ELSE started END AS charge_at, subscription_ends_at
         FROM a WHERE NOT by_text AND started > $3 AND (billing_status = 'active' OR trial_ends_at IS NOT NULL)
       UNION ALL
       SELECT id, 'trial7', 'trial7:' || to_char(trial_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), trial_ends_at, subscription_ends_at
         FROM a WHERE billing_status = 'trialing' AND trial_ends_at > $1 AND trial_ends_at <= $4 AND trial_ends_at - COALESCE(started, trial_ends_at - interval '14 days') >= make_interval(days => $9)
          AND (NOT unfinished OR trial_ends_at > $11)
       UNION ALL
       SELECT id, 'finish7', 'finish7:' || to_char(current_period_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), current_period_ends_at, subscription_ends_at
         FROM a WHERE unfinished AND billing_status = 'active' AND current_period_ends_at > $11 AND current_period_ends_at <= $4
       UNION ALL
       SELECT id, 'finish2', 'finish2:' || to_char(next_charge AT TIME ZONE 'UTC', 'YYYY-MM-DD'), next_charge, subscription_ends_at
         FROM (SELECT a.*, CASE WHEN billing_status = 'trialing' THEN trial_ends_at ELSE current_period_ends_at END AS next_charge FROM a WHERE unfinished) u
         WHERE next_charge > $11 AND next_charge <= $12 AND next_charge - COALESCE(started, next_charge - interval '14 days') >= make_interval(days => $13)
       UNION ALL
       SELECT id, CASE WHEN current_period_ends_at <= $5 THEN 'renew10' ELSE 'renew35' END,
              CASE WHEN current_period_ends_at <= $5 THEN 'renew10:' ELSE 'renew35:' END || to_char(current_period_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), current_period_ends_at, subscription_ends_at
         FROM a WHERE billing_status = 'active' AND NOT unfinished AND billing_interval = 'year' AND current_period_ends_at > $1
          AND (current_period_ends_at <= $5 OR (current_period_ends_at > $6 AND current_period_ends_at <= $7))
       UNION ALL
       SELECT id, 'year', 'year:' || to_char(mark AT TIME ZONE 'UTC', 'YYYY-MM-DD'), mark, subscription_ends_at
         FROM a WHERE billing_status = 'active' AND NOT unfinished AND billing_interval = 'month' AND started IS NOT NULL AND mark <= $7
     )
     SELECT id AS account_id, kind, key, charge_at FROM due
     WHERE (subscription_ends_at IS NULL OR subscription_ends_at > charge_at + $8 * interval '1 hour')
       AND (kind NOT IN ('started', 'year') OR NOT EXISTS (SELECT 1 FROM accounts d WHERE d.id = due.id AND d.disputed_at IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM billing_notices n WHERE n.account_id = due.id AND n.key = due.key)
     ORDER BY charge_at, id`,
    [now, accountId, at(-STARTED_WINDOW_DAYS), new Date(now.getTime() + TRIAL_NOTICE_MS), at(10), at(15), at(35), 1, TRIAL_NOTICE_MIN_TRIAL_DAYS,
      cancelsUnfinished(ctx), new Date(now.getTime() + CANCEL_LEAD_MS), new Date(now.getTime() + FINISH_NOTICE_MS), FINISH_NOTICE_MIN_DAYS],
  );
  return r.rows;
}

/** One scheduler step: a job for each notice due. A job that failed for good is tried again the next day. */
export async function queueBillingNotices(ctx: AppContext): Promise<number> {
  const due = await dueNotices(ctx);
  const day = ctx.clock.now().toISOString().slice(0, 10);
  return enqueueForAccounts(
    ctx,
    "billing.notice",
    due.map((n) => ({ payload: { accountId: n.account_id, key: n.key }, dedupeKey: `billing_notice:${n.account_id}:${n.key}:${day}` })),
    { spacingMs: 100, priority: PRIORITY.bulk, reviveFailed: false },
  );
}

/** Send one notice, if it is still due: they may have cancelled, or been told, since it was queued. */
export async function sendBillingNotice(ctx: AppContext, accountId: string, key: string): Promise<void> {
  const n = (await dueNotices(ctx, accountId)).find((x) => x.key === key);
  const a = n && (await getAccount(ctx, accountId));
  if (!n || !a) return;
  if (emailIsDead(a)) return textNotice(ctx, a, n); // never an unfinished setup: nobody has agreed to texts yet
  // The row goes in once the email is accepted. A worker stopped in between sends it a second time, which is better
  // than never: these announce a charge. One account's jobs never run side by side, so nothing else sends it twice.
  try {
    await ctx.adapters.email.send({ to: a.email, ...noticeEmail(ctx, a, n) });
  } catch (e) {
    if (e instanceof SendRejectedError && e.reason !== "sender") await recordAddressEvent(ctx, { address: a.email, dead: true, reason: "bounce" });
    throw e;
  }
  await ctx.db.query(`INSERT INTO billing_notices (account_id, key, sent_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [accountId, key, ctx.clock.now()]);
}

/** The same news in one text, for someone our emails don't reach. The text and the row that says it went commit together. */
async function textNotice(ctx: AppContext, a: Account, n: DueNotice): Promise<void> {
  const on = longDate(localParts(n.charge_at, a.timezone));
  const [amount, , every] = priceLabel(a.billing_interval, a.plan).split(" "); // "$24 a month"
  const tax = ctx.config.BILLING_AUTOMATIC_TAX ? " plus any sales tax" : "";
  const what =
    n.kind === "trial7"
      ? `your free trial ends on ${on}. That day your card is charged ${amount}${tax}, then every ${every} until you cancel.`
      : n.kind === "year"
        ? `your plan keeps renewing at ${amount}${tax} every ${every} until you cancel.`
        : `your yearly plan renews on ${on}, and your card is charged ${amount}${tax} that day.`;
  await inTx(ctx, async (tc) => {
    const mine = await tc.db.query(`INSERT INTO billing_notices (account_id, key, sent_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING key`, [a.id, n.key, tc.clock.now()]);
    if (mine.rowCount) await sendToOwner(tc, a, { kind: "billing_notice", body: `Profile Pilot: ${what} To cancel, reply CANCEL. We're texting this because our emails to you are bouncing.`, once: n.key });
  });
}

/** The words of each notice. Plain text, the date and the amount first, and a cancel link that works signed out. */
export function noticeEmail(ctx: AppContext, a: Account, n: Pick<DueNotice, "kind" | "charge_at">): { subject: string; text: string } {
  const { PUBLIC_BASE_URL: base, SUPPORT_EMAIL: support, BILLING_AUTOMATIC_TAX: tax } = ctx.config;
  const day = (d: Date) => longDate(localParts(d, a.timezone));
  const name = a.plan === "calls" ? "Pilot + Calls" : "Pilot";
  const label = priceLabel(a.billing_interval, a.plan); // "$24 a month"
  const amount = `${label.split(" ")[0]}${tax ? " plus any sales tax" : ""}`;
  const every = a.billing_interval === "year" ? "every year" : "every month";
  const on = day(n.charge_at);
  // Texting CANCEL closes the account, and only means something once our texts have started.
  const texts = a.sms_opt_in_at !== null && a.sms_opted_out_at === null;
  const cancel = texts ? `text CANCEL to ${formatUsPhone(a.texting_line)}, or open ${base}/account/cancel` : `open ${base}/account/cancel`;
  const signIn = "If you're signed out, we'll email you a sign-in link first.";
  // Google asks everyone who manages profiles for others to pass this on at the start and at each renewal.
  const google = `Google Business Profile itself is free from Google. What you pay is for Profile Pilot's own service. Google's notice about working with companies like ours: https://support.google.com/business/answer/7163406`;
  const wrap = (body: string) => `Hi ${firstName(a.owner_name)},\n\n${body}\n\nQuestions? Write to ${support}.\n\nProfile Pilot`;

  // Setup unfinished: that date brings a cancellation instead of the charge, until the moment they finish.
  const unfinished = endsUnfinished(ctx, a);
  const plan = a.billing_status === "trialing" ? "trial" : "subscription";
  const by = unfinished ? finishBy(n.charge_at, a.timezone, ctx.clock.now()) : null;
  const orCancelled = by ? `Finish by ${by}. If you don't, we'll cancel your ${plan} and you won't be charged${plan === "trial" ? "" : " again"}.` : "";

  const finishEmail = () => ({
    subject: `Profile Pilot: finish setting up${by ? ` by ${by}` : ""}, or we'll cancel your ${plan}`,
    text: wrap(
      `You haven't finished setting up Profile Pilot, so it isn't doing anything for you yet. Pick it up at ${base}/onboarding. ${signIn}\n\n${orCancelled}\n\n` +
        `If you do finish, ${plan === "trial" ? `your free trial ends on ${on}. That day` : `your plan carries on. On ${on}`} your card is charged ${amount} for ${name}, and then ${amount} ${every} until you cancel.\n\n` +
        `Don't want it? There's nothing to do. To cancel now, ${cancel}.`,
    ),
  });

  switch (n.kind) {
    case "started":
      return a.billing_status === "trialing"
        ? {
            subject: "Profile Pilot: your free trial has started",
            text: wrap(
              `Your free trial of Profile Pilot has started. You haven't been charged anything.\n\n` +
                `Plan: ${name}, ${label}\nFirst charge: ${amount} on ${on}${by ? ", if you've finished setting up" : ""}\nAfter that: ${amount} ${every}, until you cancel\n\n` +
                `${by ? `Haven't finished setting up yet? Pick it up at ${base}/onboarding. ${orCancelled}\n\n` : ""}` +
                `To cancel, ${cancel}. Cancel before ${on} and you pay nothing. ${signIn}\n\n${google}`,
            ),
          }
        : {
            subject: "Profile Pilot: your subscription has started",
            text: wrap(
              `Your Profile Pilot subscription has started.\n\n` +
                `Plan: ${name}, ${label}\nCharged on ${on}: ${amount}\nAfter that: ${amount} ${every}, until you cancel${a.current_period_ends_at && a.current_period_ends_at > n.charge_at ? `\nNext charge: ${day(a.current_period_ends_at)}` : ""}\n\n` +
                `${unfinished ? `Haven't finished setting up yet? Pick it up at ${base}/onboarding. If setup still isn't finished shortly before your next payment, we'll cancel your subscription and you won't be charged again.\n\n` : ""}` +
                `To cancel, ${cancel}. ${signIn}\n\n${google}`,
            ),
          };
    case "finish7":
    case "finish2":
      return finishEmail();
    case "trial7":
      if (by) return finishEmail();
      return {
        subject: `Profile Pilot: your free trial ends on ${on}`,
        text: wrap(
          `Your free trial of Profile Pilot ends on ${on}. That day your card is charged ${amount} for ${name}, and then ${amount} ${every} until you cancel.\n\n` +
            `${a.sms_opt_in_at ? "" : `You haven't finished setting up yet. You can pick it up at ${base}/onboarding, and the charge goes ahead either way unless you cancel.\n\n`}` +
            `Want to keep it? There's nothing to do. To cancel and pay nothing, ${cancel} before ${on}. ${signIn}`,
        ),
      };
    case "renew35":
    case "renew10":
      return {
        subject: `Profile Pilot: your yearly plan renews on ${on}`,
        text: wrap(
          `Your yearly Profile Pilot plan (${name}) renews on ${on}. That day your card is charged ${amount} for another year, and it renews every year until you cancel.\n\n` +
            `Want to keep it? There's nothing to do. To stop it, ${cancel} before ${on}. ${signIn}\n\n${google}`,
        ),
      };
    case "year":
      return {
        subject: "Profile Pilot: your yearly reminder about your plan",
        text: wrap(
          `On ${on} you'll have had Profile Pilot for ${yearsBetween(a.subscription_started_at, n.charge_at)}. Your plan (${name}) keeps renewing at ${amount} ${every} until you cancel.` +
            `${a.current_period_ends_at && a.current_period_ends_at > ctx.clock.now() ? ` The next charge is on ${day(a.current_period_ends_at)}.` : ""}\n\n` +
            `Want to keep it? There's nothing to do. To cancel, ${cancel}. ${signIn}\n\n${google}`,
        ),
      };
  }
}

function yearsBetween(from: Date | null, to: Date): string {
  const n = from ? Math.max(1, to.getUTCFullYear() - from.getUTCFullYear()) : 1;
  return n === 1 ? "a year" : `${n} years`;
}
