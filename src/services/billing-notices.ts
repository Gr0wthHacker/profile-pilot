import { SendRejectedError } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import { formatUsPhone } from "../lib/phone.js";
import { clip, stripContactsAndLinks } from "../lib/text.js";
import { DAY, HOUR, localParts, longDate } from "../lib/time.js";
import { enqueueForAccounts, PRIORITY } from "../queue/queue.js";
import { type Account, firstName, getAccount } from "./accounts.js";
import { announcementEmail, getAnnouncement } from "./announcements.js";
import { nextAmount, ownPrice } from "./billing.js";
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
 * - switched: another plan, monthly to yearly, or the same plan at a new price. What it costs from now on, and when. Queued by the change itself (services/billing.ts).
 * - lost: Google has been disconnected for a while, so nothing gets done, and the plan goes on being charged. Once after a week, and again
 *   before each charge. The text on the day it happened (services/accounts.ts) is easily missed.
 * - change: a second word about a price or terms change whose notice (services/announcements.ts) went a month or more ahead. California
 *   wants a new price announced no more than 30 and no less than 7 days before it starts, and our terms promise at least 30.
 *
 * They go to everyone with a running subscription, whether or not setup is finished and whether or not they take
 * texts. (After a STOP the account is closing and the subscription ends with it, unless they restarted on the web.) A row in billing_notices means a notice went; its key names the subscription or the charge date, so a
 * trial that is extended gets a new notice and nothing is ever said twice.
 */
export type NoticeKind = "started" | "trial7" | "renew35" | "renew10" | "year" | "finish7" | "finish2" | "switched" | "lost" | "change";

export type DueNotice = { account_id: string; kind: NoticeKind; key: string; charge_at: Date };

/** The last word before an unfinished setup is cancelled. Not in a trial so short that it would follow the first email within a day. */
const FINISH_NOTICE_MS = 2 * DAY + HOUR;
const FINISH_NOTICE_MIN_DAYS = 3;

/** Google away this long: they missed our text. Told then, and three days before each charge. With a charge coming up sooner than that, only the second. */
const LOST_AFTER_DAYS = 7;
const LOST_BEFORE_CHARGE_DAYS = 3;
const LOST_NO_CHARGE_DAYS = 10;
/** The second word about a change goes from three weeks before it starts, and not in the last seven days. */
const CHANGE_FROM_DAYS = 21;
const CHANGE_UNTIL_DAYS = 8;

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
              google_disconnected_at AS lost, disputed_at IS NULL AND operator_hold_at IS NULL AND sms_opted_out_at IS NULL AND status = 'active' AS works,
              CASE WHEN billing_status = 'trialing' THEN trial_ends_at ELSE current_period_ends_at END AS next_charge,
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
         FROM a WHERE unfinished AND next_charge > $11 AND next_charge <= $12 AND next_charge - COALESCE(started, next_charge - interval '14 days') >= make_interval(days => $13)
       UNION ALL
       SELECT id, CASE WHEN current_period_ends_at <= $5 THEN 'renew10' ELSE 'renew35' END,
              CASE WHEN current_period_ends_at <= $5 THEN 'renew10:' ELSE 'renew35:' END || to_char(current_period_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'), current_period_ends_at, subscription_ends_at
         FROM a WHERE billing_status = 'active' AND NOT unfinished AND billing_interval = 'year' AND current_period_ends_at > $1
          AND (current_period_ends_at <= $5 OR (current_period_ends_at > $6 AND current_period_ends_at <= $7))
       UNION ALL
       SELECT id, 'year', 'year:' || to_char(mark AT TIME ZONE 'UTC', 'YYYY-MM-DD'), mark, subscription_ends_at
         FROM a WHERE billing_status = 'active' AND NOT unfinished AND billing_interval = 'month' AND started IS NOT NULL AND mark <= $7
       UNION ALL
       SELECT id, 'lost', 'lost:' || to_char(lost AT TIME ZONE 'UTC', 'YYYY-MM-DD'), next_charge, subscription_ends_at
         FROM a WHERE works AND NOT by_text AND lost <= $14 AND next_charge > $16
       UNION ALL
       SELECT id, 'lost', 'lost_charge:' || to_char(next_charge AT TIME ZONE 'UTC', 'YYYY-MM-DD'), next_charge, subscription_ends_at
         FROM a WHERE works AND NOT by_text AND lost <= $14 AND next_charge > $1 AND next_charge <= $15
       UNION ALL
       SELECT a.id, 'change', 'change:' || n.id, n.effective_on::timestamp AT TIME ZONE 'UTC', a.subscription_ends_at
         FROM a JOIN announcement_sends s ON s.account_id = a.id AND s.status = 'sent' JOIN announcements n ON n.id = s.announcement_id
         WHERE NOT by_text AND n.effective_on >= $17::date AND n.effective_on <= $18::date AND s.sent_at < $14
     )
     SELECT id AS account_id, kind, key, charge_at FROM due
     WHERE (subscription_ends_at IS NULL OR subscription_ends_at > charge_at + $8 * interval '1 hour')
       AND (kind NOT IN ('started', 'year') OR NOT EXISTS (SELECT 1 FROM accounts d WHERE d.id = due.id AND d.disputed_at IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM billing_notices n WHERE n.account_id = due.id AND n.key = due.key)
     ORDER BY charge_at, id`,
    [now, accountId, at(-STARTED_WINDOW_DAYS), new Date(now.getTime() + TRIAL_NOTICE_MS), at(10), at(15), at(35), 1, TRIAL_NOTICE_MIN_TRIAL_DAYS,
      cancelsUnfinished(ctx), new Date(now.getTime() + CANCEL_LEAD_MS), new Date(now.getTime() + FINISH_NOTICE_MS), FINISH_NOTICE_MIN_DAYS,
      at(-LOST_AFTER_DAYS), at(LOST_BEFORE_CHARGE_DAYS), at(LOST_NO_CHARGE_DAYS), at(CHANGE_UNTIL_DAYS), at(CHANGE_FROM_DAYS)],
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
  const n = key.startsWith("switched:") ? await switchNotice(ctx, accountId, key) : (await dueNotices(ctx, accountId)).find((x) => x.key === key);
  const a = n && (await getAccount(ctx, accountId));
  if (!n || !a) return;
  // A notice of a change repeats the operator's words. Everything else has the amount of the next charge in it, as Stripe has it now.
  const change = n.kind === "change" ? await getAnnouncement(ctx, key.slice("change:".length)) : null;
  if (n.kind === "change" && !change) return;
  const first = change ? "" : await nextAmount(ctx, a);
  if (emailIsDead(a)) return a.sms_opt_in_at && !a.sms_opted_out_at ? textNotice(ctx, a, n, first) : undefined; // never an unfinished setup: nobody has agreed to texts yet
  // The row goes in once the email is accepted. A worker stopped in between sends it a second time, which is better
  // than never: these announce a charge. One account's jobs never run side by side, so nothing else sends it twice.
  try {
    const mail = change ? announcementEmail(ctx, { ...change, subject: `Reminder: ${change.subject}` }, firstName(a.owner_name)) : noticeEmail(ctx, a, n, first);
    await ctx.adapters.email.send({ to: a.email, ...mail });
  } catch (e) {
    if (e instanceof SendRejectedError && e.reason !== "sender") await recordAddressEvent(ctx, { address: a.email, dead: true, reason: "bounce" });
    throw e;
  }
  await ctx.db.query(`INSERT INTO billing_notices (account_id, key, sent_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [accountId, key, ctx.clock.now()]);
}

/** The plan was changed a minute ago: due once, while there is still a charge ahead on it. */
async function switchNotice(ctx: AppContext, accountId: string, key: string): Promise<DueNotice | undefined> {
  const a = await getAccount(ctx, accountId);
  const at = a && (a.billing_status === "trialing" ? a.trial_ends_at : a.current_period_ends_at);
  if (!a || !at || !["pending", "active"].includes(a.status) || a.offboard_at || !["trialing", "active", "past_due"].includes(a.billing_status)) return undefined;
  if (a.subscription_ends_at && a.subscription_ends_at.getTime() <= at.getTime() + HOUR) return undefined; // it ends first: no charge to announce
  const sent = await ctx.db.query(`SELECT 1 FROM billing_notices WHERE account_id = $1 AND key = $2`, [accountId, key]);
  return sent.rowCount ? undefined : { account_id: accountId, kind: "switched", key, charge_at: at };
}

const planName = (a: Account): string => (a.plan === "calls" ? "Pilot + Calls" : "Pilot");

/** The same news in one text, for someone our emails don't reach. The text and the row that says it went commit together. */
async function textNotice(ctx: AppContext, a: Account, n: DueNotice, first: string): Promise<void> {
  const on = longDate(localParts(n.charge_at, a.timezone));
  const [amount, , every] = ownPrice(a).split(" "); // "$39 a month"
  const tax = ctx.config.BILLING_AUTOMATIC_TAX ? " plus any sales tax" : "";
  const then = first === amount ? "then" : `then ${amount}${tax}`;
  const what =
    n.kind === "trial7"
      ? `your free trial ends on ${on}. That day your card is charged ${first}${tax}, ${then} every ${every} until you cancel.`
      : n.kind === "switched"
      ? `your plan is now ${planName(a)}. On ${on} your card is charged ${first}${tax}, ${then} every ${every} until you cancel.`
      : n.kind === "year"
        ? `your plan keeps renewing at ${amount}${tax} every ${every} until you cancel.`
        : `your yearly plan renews on ${on}, and your card is charged ${first}${tax} that day.`;
  await inTx(ctx, async (tc) => {
    const mine = await tc.db.query(`INSERT INTO billing_notices (account_id, key, sent_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING key`, [a.id, n.key, tc.clock.now()]);
    if (mine.rowCount) await sendToOwner(tc, a, { kind: "billing_notice", body: `Profile Pilot: ${what} To cancel, reply CANCEL. We're texting this because our emails to you are bouncing.`, once: n.key });
  });
}

/** The words of each notice. Plain text, the date and the amount first, and a cancel link that works signed out. `first` is the next charge, when it isn't the plan's price. */
export function noticeEmail(ctx: AppContext, a: Account, n: Pick<DueNotice, "kind" | "charge_at">, first?: string): { subject: string; text: string } {
  const { PUBLIC_BASE_URL: base, SUPPORT_EMAIL: support, BILLING_AUTOMATIC_TAX: tax } = ctx.config;
  const day = (d: Date) => longDate(localParts(d, a.timezone));
  const name = planName(a);
  const label = ownPrice(a); // "$39 a month"
  const amount = `${label.split(" ")[0]}${tax ? " plus any sales tax" : ""}`;
  const next = first ? `${first}${tax ? " plus any sales tax" : ""}` : amount;
  const every = a.billing_interval === "year" ? "every year" : "every month";
  const on = day(n.charge_at);
  // Texting CANCEL closes the account, and only means something once our texts have started.
  const texts = a.sms_opt_in_at !== null && a.sms_opted_out_at === null;
  const cancel = texts ? `text CANCEL to ${formatUsPhone(a.texting_line)}, or open ${base}/account/cancel` : `open ${base}/account/cancel`;
  const signIn = "If you're signed out, we'll email you a sign-in link first.";
  // Google asks everyone who manages profiles for others to pass this on at the start and at each renewal.
  const google = `Google Business Profile itself is free from Google. What you pay is for Profile Pilot's own service. Google's notice about working with companies like ours: https://support.google.com/business/answer/7163406`;
  // Someone who runs two businesses gets these for each, at the same address.
  const business = clip(stripContactsAndLinks(a.google_location_title ?? a.business_name ?? ""), 60);
  const wrap = (body: string) => `Hi ${firstName(a.owner_name)},\n\n${body}\n\n${business ? `This is about your account for ${business}. ` : ""}Questions? Write to ${support}.\n\nProfile Pilot`;

  // Setup unfinished: that date brings a cancellation instead of the charge, until the moment they finish.
  const unfinished = endsUnfinished(ctx, a);
  const plan = a.billing_status === "trialing" ? "trial" : "subscription";
  const by = unfinished ? finishBy(n.charge_at, a.timezone, ctx.clock.now()) : null;
  const orCancelled = by ? `Finish by ${by}. If you don't, we'll cancel your ${plan} and you won't be charged${plan === "trial" ? "" : " again"}.` : "";

  const finishEmail = () => ({
    subject: `Profile Pilot: finish setting up${by ? ` by ${by}` : ""}, or we'll cancel your ${plan}`,
    text: wrap(
      `You haven't finished setting up Profile Pilot, so it isn't doing anything for you yet. Pick it up at ${base}/onboarding. ${signIn}\n\n${orCancelled}\n\n` +
        `If you do finish, ${plan === "trial" ? `your free trial ends on ${on}. That day` : `your plan carries on. On ${on}`} your card is charged ${next} for ${name}, and then ${amount} ${every} until you cancel.\n\n` +
        `Don't want it? There's nothing to do. To cancel now, ${cancel}.`,
    ),
  });

  switch (n.kind) {
    case "switched":
      return {
        subject: "Profile Pilot: your plan has changed",
        text: wrap(
          `Your Profile Pilot plan has changed.\n\n` +
            `Plan: ${name}, ${label}\n${a.billing_status === "trialing" ? "First" : "Next"} charge: ${next} on ${on}\nAfter that: ${amount} ${every}, until you cancel\n\n` +
            `${orCancelled ? `${orCancelled}\n\n` : ""}Didn't ask for this? Write to ${support}. To cancel, ${cancel}. ${signIn}`,
        ),
      };
    case "lost":
      return {
        subject: "Profile Pilot: we still can't reach your Google profile",
        text: wrap(
          `We lost access to your Google profile on ${day(a.google_disconnected_at ?? ctx.clock.now())}, so we can't reply to reviews or post photos for you until you reconnect it.\n\n` +
            `Reconnect it at ${base}/onboarding. It takes a minute. ${signIn}\n\n` +
            `Your plan (${name}) is still running, and your card is charged ${next} on ${on}. If you don't want it any more, ${cancel}.`,
        ),
      };
    case "change":
      throw new Error("a change repeats the operator's own notice"); // sendBillingNotice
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
          `Your free trial of Profile Pilot ends on ${on}. That day your card is charged ${next} for ${name}, and then ${amount} ${every} until you cancel.\n\n` +
            `${a.sms_opt_in_at ? "" : `You haven't finished setting up yet. You can pick it up at ${base}/onboarding, and the charge goes ahead either way unless you cancel.\n\n`}` +
            `Want to keep it? There's nothing to do. To cancel and pay nothing, ${cancel} before ${on}. ${signIn}`,
        ),
      };
    case "renew35":
    case "renew10":
      return {
        subject: `Profile Pilot: your yearly plan renews on ${on}`,
        text: wrap(
          `Your yearly Profile Pilot plan (${name}) renews on ${on}. That day your card is charged ${next} for another year, and it renews every year${next === amount ? "" : ` at ${amount}`} until you cancel.\n\n` +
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
