import { textFailureReason } from "../adapters/telnyx.js";
import type { Plan, TextFailure } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { normalizeUsPhone } from "../lib/phone.js";
import { clip } from "../lib/text.js";
import { addDays, DAY, HOUR, inQuietHours, isoDate, type LocalDate, localParts, localTime, nextSendableTime, shortDate } from "../lib/time.js";
import { enqueue, type JobType } from "../queue/queue.js";
import { type Account, billingLive, firstName, getAccount, isServiceable, onBillingHold, waitingOnGoogle } from "./accounts.js";
import { backupHealth } from "./backup.js";
import { PLAN_PRICE, PLAN_YEARLY_PRICE, TRIAL_TEXT_DAYS_BEFORE } from "./billing.js";
import { businessDaysBetween, REMOVAL_ALERT_BUSINESS_DAYS, REMOVAL_DEADLINE_BUSINESS_DAYS, requestCancellation } from "./offboarding.js";
import { onboardingStep, sendOptInPrompt } from "./onboarding.js";
import { emailIsDead } from "./delivery.js";
import { type AnnouncementInput, checkInput, notSentYet, queueTest, saveAnnouncement, sendToCustomers, unreachedNotices } from "./announcements.js";
import { recentFeedback } from "./feedback.js";
import { OWNER_QUESTION } from "./unanswered.js";
import { hitRateLimit } from "./ratelimit.js";
import { repeatTrial } from "./repeat-trial.js";
import { CANCEL_LEAD_MS, cancelsUnfinished } from "./unfinished.js";
import { createResumeToken, EMAILS_PER_DAY } from "./signup.js";

/**
 * What the person running Profile Pilot needs to see and do, without SQL. The console (src/web/operator.ts),
 * the morning email (ops-digest.ts) and the command line (scripts/ops.ts) all read from here.
 *
 * Two rules hold everywhere: nothing here can text someone who opted out, and there is no way to write
 * a text to an owner. The only texts an action can cause are ones the app already sends.
 */

/** The console and the morning email run on this clock. */
export const OPERATOR_TZ = "America/New_York";

/**
 * What each thing costs us, in dollars. Prices from Dec 2026 (Telnyx, Postmark, Deepgram, Anthropic); check them
 * against a real bill. Stripe's card fees and hosting are not in here.
 */
export const UNIT_COSTS = {
  textOutPerSegment: 0.0085, // Telnyx $0.004 plus the carrier's own fee, about $0.0045
  textIn: 0.004,
  photoIn: 0.005,
  email: 0.0015,
  draft: 0.008, // one AI reply draft or photo caption
  callMinute: 0.012, // inbound leg, recording and transcription
  voiceNumberPerMonth: 1,
} as const;

// ---------- Display helpers ----------

/** A date and time on the operator's clock: "Dec 2, 10:05 AM". */
export function when(d: Date | null | undefined): string {
  return d ? `${shortDate(localParts(d, OPERATOR_TZ))}, ${localTime(d, OPERATOR_TZ)}` : "never";
}

/** The instant a calendar day starts in a time zone. */
export function startOfDay(day: LocalDate, timeZone: string): Date {
  // Midnight is within 14 hours of midnight UTC; step back from the guess by the local clock's offset, twice for daylight saving days.
  let t = Date.UTC(day.year, day.month - 1, day.day);
  for (let i = 0; i < 2; i++) {
    const p = localParts(new Date(t), timeZone);
    const local = Date.UTC(p.year, p.month - 1, p.day, p.hour);
    t += Date.UTC(day.year, day.month - 1, day.day) - local;
  }
  return new Date(t);
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const isUuid = (s: string): boolean => UUID.test(s);

const SECRET_SHAPES: RegExp[] = [
  /\bBearer\s+\S+/gi,
  /\b(?:sk|rk|pk|whsec|xox[abposr]|gh[pousr])[_-][A-Za-z0-9_-]{8,}/g,
  /\bya29\.[\w.-]+/g,
  /\b1\/\/[\w-]{8,}/g,
  /\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?/g,
  /\bAIza[\w-]{20,}/g,
  /\bv1\.[\w-]{12,}\.[\w-]{12,}\.[\w-]*/g, // our own encrypted tokens
  /([?&](?:t|token|key|sig|signature|code|state|X-Amz-[A-Za-z-]+)=)[^&\s"']+/gi,
];
const LONG_OPAQUE = /[A-Za-z0-9_-]{32,}/g;
/** 13 to 19 digits in a row, spaces and dashes allowed: the shape of a card number. Phone numbers are shorter. Our own ids match first, and stay. */
const CARD_SHAPE = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?<![\w+])(?:\d[ -]?){12,18}\d(?!\w)/gi;

/**
 * Free text on its way to an operator's screen or inbox (a text someone sent, a provider's error): anything
 * shaped like a card number, a key or a token comes out. We never store card numbers, but an owner can text one.
 */
export function scrub(text: string | null | undefined): string {
  let out = String(text ?? "");
  for (const re of SECRET_SHAPES) out = out.replace(re, (_m, name) => `${typeof name === "string" ? name : ""}[removed]`);
  out = out.replace(CARD_SHAPE, (m) => (isUuid(m) ? m : "[number removed]"));
  return out.replace(LONG_OPAQUE, (m) => (isUuid(m) || !/\d/.test(m) || !/[A-Za-z]/.test(m) ? m : "[removed]"));
}

/** A provider's error can quote the phone number or email it was about, and an error is read out of context. */
export function scrubError(text: string | null | undefined): string {
  return scrub(text)
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, "[phone]")
    .slice(0, 400);
}

const TEXT_TROUBLE: Record<TextFailure, string> = {
  blocked: "they once sent STOP to our line, so the carrier blocks it. They have to text START to it",
  bad_number: "that number can't get texts. Ask them for their mobile number",
  content: "the carrier refused the wording of this one text",
  sender: "our number, campaign or balance at Telnyx was refused. Look there today",
  carrier: "the phone was off or the carrier dropped it. If it keeps happening, call them",
};

/** Why a text didn't arrive, for someone who doesn't know Telnyx's codes. The code stays, for their support. */
export function whyNotDelivered(error: string | null | undefined): string {
  const e = scrubError(error);
  if (!e) return "no reason given";
  if (/^blocked by the carrier/.test(e)) return TEXT_TROUBLE.blocked;
  if (/^daily text cap/.test(e)) return "they had reached the most texts we send in a day (see the runbook)";
  const code = /\b4\d{4}\b/.exec(e)?.[0];
  if (code) return `${TEXT_TROUBLE[textFailureReason(code)]} (Telnyx ${code})`;
  return /^not delivered/.test(e) ? TEXT_TROUBLE.carrier : e;
}

// ---------- Audit ----------

export type AuditRow = { id: string; at: Date; operator: string; action: string; account_id: string | null; reason: string | null; detail: string | null; result: string };

export async function audit(ctx: AppContext, row: { operator: string; action: string; accountId?: string | null; reason?: string; detail?: string; result?: string }): Promise<string> {
  const r = await ctx.db.query<{ id: string }>(
    `INSERT INTO operator_audit (at, operator, action, account_id, reason, detail, result) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [ctx.clock.now(), row.operator, row.action, row.accountId ?? null, row.reason ?? null, row.detail ?? null, row.result ?? "done"],
  );
  return r.rows[0]!.id;
}

/** Newest first, from before a moment when there is one. */
export async function recentAudit(ctx: AppContext, limit = 200, before?: Date): Promise<Array<AuditRow & { business: string | null }>> {
  const r = await ctx.db.query<AuditRow & { business: string | null }>(
    `SELECT o.*, COALESCE(a.google_location_title, a.business_name, a.owner_name) AS business
     FROM (SELECT * FROM operator_audit WHERE $2::timestamptz IS NULL OR at < $2 ORDER BY at DESC LIMIT $1) o LEFT JOIN accounts a ON a.id = o.account_id ORDER BY o.at DESC`,
    [limit, before ?? null],
  );
  return r.rows;
}

const SAME_PRESS_MS = 60_000;

/** An action's outcome, in words the console shows. */
export type Outcome = { ok: boolean; message: string };

/**
 * Written down before anything happens, then marked with how it ended: an action that dies half way
 * leaves a "started" record rather than none.
 */
async function audited(ctx: AppContext, row: { operator: string; action: string; accountId: string | null; reason: string; detail?: string }, run: () => Promise<Outcome>): Promise<Outcome> {
  const id = await ctx.db.tx(async (t) => {
    const tc = { ...ctx, db: t };
    if (row.accountId) {
      // A button pressed twice. Two sign-in emails, say, would leave the owner with a first link that no longer works.
      await t.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`ops_action:${row.accountId}`]);
      const last = (await t.query<AuditRow>(`SELECT * FROM operator_audit WHERE account_id = $1 AND action <> 'viewed' ORDER BY at DESC, id DESC LIMIT 1`, [row.accountId])).rows[0];
      const same = last && last.action === row.action && last.operator === row.operator && last.reason === row.reason && last.detail === (row.detail ?? null) && !last.result.startsWith("failed");
      if (same && ctx.clock.now().getTime() - last.at.getTime() < SAME_PRESS_MS) return null;
    }
    return audit(tc, { ...row, result: "started" });
  });
  if (!id) return { ok: true, message: "That was already done a moment ago. The second press changed nothing." };
  let outcome: Outcome;
  try {
    outcome = await run();
  } catch (e) {
    ctx.log.error("operator action failed", { action: row.action, accountId: row.accountId, error: (e as Error).message });
    outcome = { ok: false, message: `That didn't work: ${scrubError((e as Error).message)}` };
  }
  await ctx.db.query(`UPDATE operator_audit SET result = $2 WHERE id = $1`, [id, outcome.ok ? "done" : `failed: ${outcome.message}`.slice(0, 500)]);
  return outcome;
}

// ---------- Where each customer stands ----------

export const STATES = {
  setup_email: "Setup: email link not opened",
  setup_card: "Setup: no card yet",
  setup_google: "Setup: Google not connected",
  setup_location: "Setup: profile not picked",
  setup_consent: "Setup: permission not given",
  setup_texting: "Setup: hasn't answered YES",
  trialing: "In trial",
  active: "Paying",
  past_due: "Payment overdue",
  on_hold: "On hold",
  lapsed: "Subscription ended, can restart",
  closing: "Closing",
  closed: "Closed",
  other: "Something else",
} as const;
export type State = keyof typeof STATES;
export const isState = (s: string): s is State => Object.hasOwn(STATES, s);

/** One state per account, the most pressing first. The setup steps are the same ones, in the same order, as onboardingStep. */
export const STATE_SQL = `CASE
  WHEN a.status = 'deleted' THEN 'closed'
  WHEN a.status = 'cancelled' OR (a.offboard_at IS NOT NULL AND (a.billing_ended_at IS NULL OR a.sms_opted_out_at IS NOT NULL)) THEN 'closing'
  WHEN a.disputed_at IS NOT NULL OR a.billing_paused_at IS NOT NULL OR a.operator_hold_at IS NOT NULL THEN 'on_hold'
  WHEN a.billing_ended_at IS NOT NULL THEN 'lapsed'
  WHEN a.status = 'pending' AND a.billing_status = 'none' AND a.email_confirmed_at IS NULL THEN 'setup_email'
  WHEN a.status = 'pending' AND a.billing_status = 'none' THEN 'setup_card'
  WHEN a.status = 'pending' AND a.google_refresh_token_enc IS NULL THEN 'setup_google'
  WHEN a.status = 'pending' AND a.google_location_id IS NULL THEN 'setup_location'
  WHEN a.status = 'pending' AND a.consent_at IS NULL THEN 'setup_consent'
  WHEN a.status = 'pending' THEN 'setup_texting'
  WHEN a.billing_status IN ('past_due', 'unpaid', 'incomplete') THEN 'past_due'
  WHEN a.billing_status = 'trialing' THEN 'trialing'
  WHEN a.billing_status = 'active' THEN 'active'
  ELSE 'other' END`;

export const NAME_SQL = `COALESCE(a.google_location_title, a.business_name, a.owner_name)`;

/** What one account pays us a month: its own price where Stripe told us, else today's list price. */
function monthlyPrice(plan: string, interval: string, cents: number | null): number {
  if (cents !== null) return cents / 100 / (interval === "year" ? 12 : 1);
  const p: Plan = plan === "calls" ? "calls" : "pilot";
  return interval === "year" ? PLAN_YEARLY_PRICE[p] / 12 : PLAN_PRICE[p];
}

export type Overview = {
  at: Date;
  states: Array<{ state: State; n: number; overADay: number }>;
  closedThisMonth: number;
  mrr: number;
  mrrOverdue: number;
  mrrInTrial: number;
  trialsEnding: Array<{ id: string; name: string; trialEndsAt: Date; setupDone: boolean }>;
  newCustomers30d: number;
  lostCustomers30d: number;
  /** unfinished: of those that ended, the ones cancelled because setup was never finished. */
  trials90d: { ended: number; paid: number; unfinished: number };
  textsToday: { sent: number; failed: number };
  queue: { due: number; later: number; oldestDueSeconds: number };
  failedJobs7d: Array<{ type: string; n: number }>;
  lastTick: Date | null;
  drafts: { waitingOnOwner: number; inLine: number };
  minutesToText: { average: number | null; typical: number | null; n: number };
  minutesToPost: { average: number | null; typical: number | null; n: number };
  googleDisconnected: number;
  spend30d: Spend;
};

const num = (v: unknown): number => Number(v ?? 0);
const orNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export async function overview(ctx: AppContext): Promise<Overview> {
  const now = ctx.clock.now();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const today = localParts(now, OPERATOR_TZ);
  const dayStart = startOfDay(today, OPERATOR_TZ);
  const monthStart = startOfDay({ ...today, day: 1 }, OPERATOR_TZ);

  const states = await ctx.db.query<{ state: State; n: number; over: number }>(
    `SELECT ${STATE_SQL} AS state, count(*)::int AS n, count(*) FILTER (WHERE a.created_at < $1)::int AS over FROM accounts a GROUP BY 1`,
    [ago(1)],
  );
  const by = new Map(states.rows.map((r) => [r.state, r]));

  // Money: accounts still open, by what Stripe last said. A paused subscription collects nothing, so it isn't income.
  const money = await ctx.db.query<{ billing_status: string; plan: string; billing_interval: string; price_cents: number | null; n: number }>(
    `SELECT billing_status, plan, billing_interval, price_cents, count(*)::int AS n FROM accounts
     WHERE status IN ('pending', 'active') AND offboard_at IS NULL AND billing_paused_at IS NULL AND billing_status IN ('active', 'past_due', 'unpaid', 'trialing')
     GROUP BY 1, 2, 3, 4`,
  );
  const sum = (statuses: string[]) => money.rows.filter((r) => statuses.includes(r.billing_status)).reduce((t, r) => t + num(r.n) * monthlyPrice(r.plan, r.billing_interval, r.price_cents), 0);

  const people = (
    await ctx.db.query<{ closed_month: number; fresh: number; lost: number; ended: number; paid: number; unfinished: number; disconnected: number }>(
      `SELECT count(*) FILTER (WHERE status = 'deleted' AND deleted_at >= $1)::int AS closed_month,
         count(*) FILTER (WHERE billing_status <> 'none' AND created_at >= $2)::int AS fresh,
         count(*) FILTER (WHERE billing_status <> 'none' AND COALESCE(deletion_requested_at, deleted_at) >= $2 AND COALESCE(deletion_requested_at, deleted_at) <= $5)::int AS lost,
         count(*) FILTER (WHERE trial_ends_at >= $3 AND trial_ends_at < $4)::int AS ended,
         count(*) FILTER (WHERE trial_ends_at >= $3 AND trial_ends_at < $4 AND first_paid_at IS NOT NULL)::int AS paid,
         count(*) FILTER (WHERE trial_ends_at >= $3 AND trial_ends_at < $4 AND setup_cancelled_at IS NOT NULL)::int AS unfinished,
         count(*) FILTER (WHERE status = 'active' AND google_disconnected_at IS NOT NULL AND offboard_at IS NULL)::int AS disconnected
       FROM accounts`,
      [monthStart, ago(30), ago(90), ago(1), now], // a lapsed account's closing is still ahead of it
    )
  ).rows[0]!;

  const trials = await ctx.db.query<{ id: string; name: string; trial_ends_at: Date; done: boolean }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.trial_ends_at, a.status = 'active' AS done FROM accounts a
     WHERE a.status IN ('pending', 'active') AND a.offboard_at IS NULL AND a.billing_status = 'trialing' AND a.trial_ends_at >= $1 AND a.trial_ends_at < $2
     ORDER BY a.trial_ends_at LIMIT 50`,
    [now, new Date(now.getTime() + 7 * DAY)],
  );

  const texts = (
    await ctx.db.query<{ sent: number; failed: number }>(
      `SELECT count(*) FILTER (WHERE m.status = 'sent')::int AS sent, count(*) FILTER (WHERE ${UNDELIVERED})::int AS failed
       FROM messages m WHERE m.direction = 'out' AND m.created_at >= $1`,
      [dayStart],
    )
  ).rows[0]!;

  const queue = (
    await ctx.db.query<{ due: number; later: number; oldest: Date | null }>(
      `SELECT count(*) FILTER (WHERE run_at <= $1)::int AS due, count(*) FILTER (WHERE run_at > $1)::int AS later, min(run_at) FILTER (WHERE run_at <= $1) AS oldest
       FROM jobs WHERE status = 'queued'`,
      [now],
    )
  ).rows[0]!;

  const failed = await ctx.db.query<{ type: string; n: number }>(`SELECT type, count(*)::int AS n FROM jobs WHERE status = 'failed' AND finished_at >= $1 GROUP BY 1 ORDER BY 2 DESC, 1`, [ago(7)]);
  const drafts = (
    await ctx.db.query<{ awaiting: number; queued: number }>(
      `SELECT count(*) FILTER (WHERE status = 'awaiting')::int AS awaiting, count(*) FILTER (WHERE status = 'queued')::int AS queued FROM review_drafts WHERE status IN ('awaiting', 'queued')`,
    )
  ).rows[0]!;
  // Our own timestamps only: from the moment we heard of the review. Google's review data is never added up across customers.
  const speed = (
    await ctx.db.query<{ text_avg: number | null; text_mid: number | null; text_n: number; post_avg: number | null; post_mid: number | null; post_n: number }>(
      `SELECT avg(EXTRACT(EPOCH FROM prompted_at - created_at) / 60)::float AS text_avg,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM prompted_at - created_at) / 60)::float AS text_mid,
         count(prompted_at)::int AS text_n,
         avg(EXTRACT(EPOCH FROM posted_at - created_at) / 60)::float AS post_avg,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM posted_at - created_at) / 60)::float AS post_mid,
         count(posted_at)::int AS post_n
       FROM review_drafts WHERE created_at >= $1 AND NOT onboarding_sample`,
      [ago(30)],
    )
  ).rows[0]!;

  return {
    at: now,
    states: (Object.keys(STATES) as State[]).map((state) => ({ state, n: num(by.get(state)?.n), overADay: num(by.get(state)?.over) })),
    closedThisMonth: num(people.closed_month),
    mrr: sum(["active"]),
    mrrOverdue: sum(["past_due", "unpaid"]),
    mrrInTrial: sum(["trialing"]),
    trialsEnding: trials.rows.map((r) => ({ id: r.id, name: r.name, trialEndsAt: r.trial_ends_at, setupDone: r.done })),
    newCustomers30d: num(people.fresh),
    lostCustomers30d: num(people.lost),
    trials90d: { ended: num(people.ended), paid: num(people.paid), unfinished: num(people.unfinished) },
    textsToday: { sent: num(texts.sent), failed: num(texts.failed) },
    queue: { due: num(queue.due), later: num(queue.later), oldestDueSeconds: queue.oldest ? Math.round((now.getTime() - queue.oldest.getTime()) / 1000) : 0 },
    failedJobs7d: failed.rows.map((r) => ({ type: r.type, n: num(r.n) })),
    lastTick: await lastSchedulerTick(ctx),
    drafts: { waitingOnOwner: num(drafts.awaiting), inLine: num(drafts.queued) },
    minutesToText: { average: orNull(speed.text_avg), typical: orNull(speed.text_mid), n: num(speed.text_n) },
    minutesToPost: { average: orNull(speed.post_avg), typical: orNull(speed.post_mid), n: num(speed.post_n) },
    googleDisconnected: num(people.disconnected),
    spend30d: await spend(ctx, ago(30), now),
  };
}

/** A text the owner should have had and didn't. One held back because they opted out is not a failure. */
const UNDELIVERED = `m.status IN ('failed', 'undelivered') AND COALESCE(m.error, '') NOT LIKE 'owner opted out%'`;

export async function lastSchedulerTick(ctx: AppContext): Promise<Date | null> {
  const r = await ctx.db.query<{ at: Date | null }>(`SELECT max(finished_at) AS at FROM jobs WHERE type = 'scheduler.tick'`);
  return r.rows[0]?.at ?? null;
}

// ---------- Estimated spend ----------

export type Spend = { total: number; customers: number; perCustomer: number; highest: Array<{ id: string; name: string; dollars: number }> };

/** What the texts, emails, drafts and calls between two moments cost, from our own counts and UNIT_COSTS. */
export async function spend(ctx: AppContext, from: Date, to: Date): Promise<Spend> {
  const u = UNIT_COSTS;
  const months = (to.getTime() - from.getTime()) / (30 * DAY);
  const r = await ctx.db.query<{ id: string; name: string; live: boolean; dollars: number }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.status IN ('pending', 'active') AND a.billing_status <> 'none' AS live,
       (COALESCE(m.segments, 0) * ${u.textOutPerSegment} + COALESCE(m.texts_in, 0) * ${u.textIn} + COALESCE(m.photos_in, 0) * ${u.photoIn} + COALESCE(m.emails, 0) * ${u.email}
        + (COALESCE(d.n, 0) + COALESCE(p.n, 0)) * ${u.draft} + COALESCE(c.minutes, 0) * ${u.callMinute}
        + CASE WHEN a.voice_number IS NOT NULL THEN ${u.voiceNumberPerMonth} * $3::float ELSE 0 END)::float AS dollars
     FROM accounts a
     LEFT JOIN (
       SELECT account_id,
         -- A text over 160 characters is billed in parts of 153. Texts are kept to plain characters, so length is enough here.
         sum(CASE WHEN direction = 'out' AND status = 'sent' THEN CASE WHEN length(body) <= 160 THEN 1 ELSE ceil(length(body) / 153.0) END ELSE 0 END) AS segments,
         count(*) FILTER (WHERE direction = 'in' AND media_count = 0) AS texts_in,
         sum(CASE WHEN direction = 'in' THEN media_count ELSE 0 END) AS photos_in,
         count(*) FILTER (WHERE email_copy_status = 'sent') AS emails
       FROM messages WHERE created_at >= $1 AND created_at < $2 GROUP BY account_id
     ) m ON m.account_id = a.id
     LEFT JOIN (SELECT account_id, count(*) AS n FROM review_drafts WHERE created_at >= $1 AND created_at < $2 GROUP BY account_id) d ON d.account_id = a.id
     LEFT JOIN (SELECT account_id, count(*) AS n FROM photos WHERE created_at >= $1 AND created_at < $2 GROUP BY account_id) p ON p.account_id = a.id
     LEFT JOIN (
       SELECT account_id, sum(EXTRACT(EPOCH FROM COALESCE(ended_at, started_at) - started_at) / 60) AS minutes FROM calls WHERE started_at >= $1 AND started_at < $2 GROUP BY account_id
     ) c ON c.account_id = a.id
     WHERE m.account_id IS NOT NULL OR c.account_id IS NOT NULL OR d.account_id IS NOT NULL OR a.voice_number IS NOT NULL OR (a.status IN ('pending', 'active') AND a.billing_status <> 'none')
     ORDER BY dollars DESC, a.id`,
    [from, to, months],
  );
  const total = r.rows.reduce((t, x) => t + num(x.dollars), 0);
  const live = r.rows.filter((x) => x.live);
  return {
    total,
    customers: live.length,
    perCustomer: live.length ? live.reduce((t, x) => t + num(x.dollars), 0) / live.length : 0,
    highest: live.slice(0, 5).filter((x) => num(x.dollars) > 0).map((x) => ({ id: x.id, name: x.name, dollars: num(x.dollars) })),
  };
}

// ---------- What needs a person ----------

export type NeedsYou = {
  kind: "refund" | "question" | "notice" | "setup" | "job" | "post" | "dispute" | "payment" | "text" | "email" | "closing" | "google" | "backup" | "feedback";
  text: string;
  accountId?: string;
  /** A console page about it, for something that isn't one customer's. */
  link?: string;
  /** News since yesterday, or urgent enough to say every day. The morning email goes out only when something is. */
  daily: boolean;
};

/** Failed jobs that show up elsewhere: undelivered texts are counted as texts, a lost Google connection as that. */
const JOB_NOISE = `type NOT IN ('message.deliver', 'message.email_copy', 'scheduler.tick') AND COALESCE(last_error, '') <> 'Google is not connected for this account'`;

/** Not followed by a note from an operator: writing one on the customer's page takes what they asked off the list. */
const NOT_SEEN_TO = (account: string, at: string) => `NOT EXISTS (SELECT 1 FROM operator_audit o WHERE o.account_id = ${account} AND o.action = 'note' AND o.detail IS NULL AND o.at > ${at})`;

async function notedSince(ctx: AppContext, from: Date): Promise<Map<string, Date>> {
  const r = await ctx.db.query<{ account_id: string; at: Date }>(`SELECT account_id, max(at) AS at FROM operator_audit WHERE action = 'note' AND detail IS NULL AND at >= $1 AND account_id IS NOT NULL GROUP BY 1`, [from]);
  return new Map(r.rows.map((x) => [x.account_id, x.at]));
}

/**
 * Everything waiting on a person, most urgent first. Used by the top of the console and the morning email.
 * Long-running items (a customer stuck in setup) are marked daily only on the days they are news, so the
 * email doesn't repeat itself for two weeks.
 */
export async function needsYou(ctx: AppContext): Promise<NeedsYou[]> {
  const now = ctx.clock.now();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const out: NeedsYou[] = [];

  const closings = await ctx.db.query<{ id: string; name: string; deletion_requested_at: Date }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.deletion_requested_at FROM accounts a WHERE a.status <> 'deleted' AND a.deletion_requested_at IS NOT NULL AND a.offboard_at IS NOT NULL AND a.offboard_at <= $1 ORDER BY a.deletion_requested_at`,
    [now],
  );
  for (const c of closings.rows) {
    const days = businessDaysBetween(c.deletion_requested_at, now);
    // One business day before the app's own alert, so it is never a surprise.
    if (days >= REMOVAL_ALERT_BUSINESS_DAYS - 1) {
      out.push({ kind: "closing", accountId: c.id, daily: true, text: `${c.name}: closing isn't finished after ${days} business days. Google allows ${REMOVAL_DEADLINE_BUSINESS_DAYS}. Look for "Closing an account" under Failed jobs, fix the cause and retry it.` });
    }
  }

  const disputes = await ctx.db.query<{ id: string; name: string; disputed_at: Date; open: number }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.disputed_at, (SELECT count(*)::int FROM billing_disputes b WHERE b.account_id = a.id AND b.closed_at IS NULL) AS open
     FROM accounts a WHERE a.disputed_at IS NOT NULL AND a.status IN ('pending', 'active') ORDER BY a.disputed_at`,
  );
  for (const d of disputes.rows) {
    if (num(d.open)) out.push({ kind: "dispute", accountId: d.id, daily: d.disputed_at >= ago(1), text: `${d.name}: card dispute opened ${when(d.disputed_at)}. Answer it in Stripe. Work is paused.` });
    else out.push({ kind: "dispute", accountId: d.id, daily: true, text: `${d.name}: card dispute is over and the account is still on hold. Clear the hold or close the account.` });
  }

  const copy = await backupHealth(ctx);
  if (copy.stale) out.push({ kind: "backup", link: "/ops/jobs", daily: true, text: `No good copy of the database outside the host for ${copy.days} days. Look for "Copying the database to other storage" under Failed jobs. The runbook has the rest.` });

  const jobs = await ctx.db.query<{ type: string; n: number; recent: number }>(
    `SELECT type, count(*)::int AS n, count(*) FILTER (WHERE finished_at >= $2)::int AS recent FROM jobs WHERE status = 'failed' AND finished_at >= $1 AND ${JOB_NOISE} GROUP BY 1 ORDER BY 2 DESC, 1`,
    [ago(7), ago(1)],
  );
  // One failed run of something that comes round again tomorrow isn't worth an email. Several at once is.
  for (const j of jobs.rows) out.push({ kind: "job", daily: num(j.recent) >= (COMES_ROUND.has(j.type) ? 3 : 1), text: `${jobLabel(j.type)}: failed ${times(num(j.n))} in 7 days${num(j.recent) ? `, ${num(j.recent)} since yesterday` : ""}. Open it to see why and whether to retry.` });

  const texts = await ctx.db.query<{ id: string; name: string; n: number; error: string | null }>(
    `SELECT a.id, ${NAME_SQL} AS name, count(*)::int AS n, max(m.error) AS error FROM messages m JOIN accounts a ON a.id = m.account_id
     WHERE m.direction = 'out' AND m.created_at >= $1 AND ${UNDELIVERED} AND a.status <> 'deleted' GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`,
    [ago(1)],
  );
  for (const t of texts.rows) out.push({ kind: "text", accountId: t.id, daily: true, text: `${t.name}: ${num(t.n)} ${num(t.n) === 1 ? "text" : "texts"} not delivered since yesterday: ${whyNotDelivered(t.error).slice(0, 160)}.` });

  // The app has told them by text (unless they marked us as spam). It matters because sign-in links and billing notices go there.
  const emails = await ctx.db.query<{ id: string; name: string; email_failed_at: Date; email_failed_reason: string | null }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.email_failed_at, a.email_failed_reason FROM accounts a
     WHERE a.status IN ('pending', 'active') AND a.email_failed_at IS NOT NULL AND a.email_failed_address = lower(a.email) ORDER BY a.email_failed_at DESC LIMIT 20`,
  );
  for (const e of emails.rows) out.push({ kind: "email", accountId: e.id, daily: e.email_failed_at >= ago(1), text: `${e.name}: ${e.email_failed_reason === "complaint" ? "marked our email as spam" : "emails to them come back"} since ${shortDate(localParts(e.email_failed_at, OPERATOR_TZ))}, so sign-in links and billing notices don't reach them. ${e.email_failed_reason === "complaint" ? "Call them" : "Call or text them for a new address: they can change it on their account page"}.` });

  // A reply or photo Google refused to the end finishes its job normally (the owner is told), so it never shows as a failed job.
  const posts = (
    await ctx.db.query<{ replies: number; photos: number; hours: number }>(
      `SELECT (SELECT count(*)::int FROM messages WHERE direction = 'out' AND kind = 'reply_failed' AND created_at >= $1) AS replies,
         (SELECT count(*)::int FROM photos WHERE status = 'failed' AND created_at >= $1 AND COALESCE(error, '') NOT IN ('account not active', 'profile changed')) AS photos,
         (SELECT count(*)::int FROM hours_requests WHERE status = 'failed' AND decided_at IS NOT NULL AND finished_at >= $1 AND COALESCE(error, '') <> 'account not active') AS hours`,
      [ago(1)],
    )
  ).rows[0]!;
  const notPosted = [num(posts.replies) ? `${num(posts.replies)} review ${num(posts.replies) === 1 ? "reply" : "replies"}` : "", num(posts.photos) ? `${num(posts.photos)} ${num(posts.photos) === 1 ? "photo" : "photos"}` : "", num(posts.hours) ? `${num(posts.hours)} hours ${num(posts.hours) === 1 ? "change" : "changes"}` : ""].filter(Boolean);
  if (notPosted.length) out.push({ kind: "post", link: "/ops/setup", daily: true, text: `${notPosted.join(notPosted.length > 2 ? ", " : " and ")} couldn't be posted to Google since yesterday. The owners were told. More than a few means something is wrong with Google or our access to it: run the setup check.` });

  const unpaid = await ctx.db.query<{ id: string; name: string; billing_event_at: Date | null }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.billing_event_at FROM accounts a WHERE a.status IN ('pending', 'active') AND a.offboard_at IS NULL AND a.billing_status IN ('past_due', 'unpaid') ORDER BY a.billing_event_at NULLS LAST`,
  );
  for (const p of unpaid.rows) out.push({ kind: "payment", accountId: p.id, daily: Boolean(p.billing_event_at && p.billing_event_at >= ago(1)), text: `${p.name}: card payment failed. They have been told and Stripe keeps retrying the card. Nothing to do unless you want to call them.` });

  const lapsed = await ctx.db.query<{ id: string; name: string; billing_ended_at: Date; offboard_at: Date | null }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.billing_ended_at, a.offboard_at FROM accounts a WHERE a.status IN ('pending', 'active') AND a.billing_ended_at IS NOT NULL AND a.sms_opted_out_at IS NULL ORDER BY a.offboard_at NULLS LAST`,
  );
  for (const l of lapsed.rows) {
    const last = l.offboard_at !== null && l.offboard_at.getTime() - now.getTime() < 2 * DAY;
    out.push({ kind: "payment", accountId: l.id, daily: l.billing_ended_at >= ago(1) || last, text: `${l.name}: subscription ended ${shortDate(localParts(l.billing_ended_at, OPERATOR_TZ))}.${l.offboard_at ? ` The account closes ${shortDate(localParts(l.offboard_at, OPERATOR_TZ))} unless they restart it.` : ""} They have been told. A call may bring them back.` });
  }

  // Money someone is waiting for. The app only notices it: refunds are made in Stripe.
  const owed = await ctx.db.query<{ id: string; name: string; setup_cancelled_at: Date; setup_charged_cents: number }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.setup_cancelled_at, a.setup_charged_cents FROM accounts a WHERE a.setup_charged_cents IS NOT NULL AND a.setup_cancelled_at >= $1 AND ${NOT_SEEN_TO("a.id", "a.setup_cancelled_at")} ORDER BY a.setup_cancelled_at`,
    [ago(14)],
  );
  for (const o of owed.rows) out.push({ kind: "refund", accountId: o.id, daily: o.setup_cancelled_at >= ago(3), text: `${o.name}: charged $${(num(o.setup_charged_cents) / 100).toFixed(2)} without ever finishing setup. We told them it is being refunded, so refund it in Stripe if you haven't.` });
  const asked = await ctx.db.query<{ id: string; name: string; at: Date }>(
    `SELECT a.id, ${NAME_SQL} AS name, max(m.created_at) AS at FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.kind = 'refund_request' AND m.created_at >= $1 AND ${NOT_SEEN_TO("a.id", "m.created_at")} GROUP BY a.id ORDER BY 3`,
    [ago(7)],
  );
  for (const r of asked.rows) out.push({ kind: "refund", accountId: r.id, daily: r.at >= ago(1), text: `${r.name}: asked for a refund by text ${when(r.at)}. Answer by email within a business day. Their page says whether the first payment can still be refunded.` });
  const questions = await ctx.db.query<{ id: string; name: string; at: Date; body: string; n: number }>(
    `SELECT a.id, ${NAME_SQL} AS name, max(m.created_at) AS at, (array_agg(m.body ORDER BY m.created_at DESC))[1] AS body, count(*)::int AS n
     FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.kind = '${OWNER_QUESTION}' AND m.created_at >= $1 AND a.status IN ('pending', 'active') AND ${NOT_SEEN_TO("a.id", "m.created_at")} GROUP BY a.id ORDER BY 3`,
    [ago(7)],
  );
  for (const q of questions.rows) out.push({ kind: "question", accountId: q.id, daily: q.at >= ago(1), text: `${q.name} texted ${when(q.at)}: "${clip(scrub(q.body).replace(/\s+/g, " "), 160)}"${num(q.n) > 1 ? `, and ${num(q.n) - 1} more` : ""}. The app had no real answer, so write or call if they need one.` });

  for (const n of await unreachedNotices(ctx)) {
    out.push({ kind: "notice", link: `/ops/notices/${n.id}`, daily: n.sent_at >= ago(3), text: `Your notice "${n.subject}" didn't reach ${n.n} ${n.n === 1 ? "customer" : "customers"}. It starts ${n.starts}: reach them another way before then.` });
  }

  for (const n of await notSentYet(ctx)) {
    out.push({ kind: "notice", link: `/ops/notices/${n.id}`, daily: true, text: `Your notice "${n.subject}" hasn't gone to ${n.n} ${n.n === 1 ? "customer" : "customers"} who joined or came back since you sent it. Send it to them from its page before it starts on ${n.starts}.` });
  }
  const seenTo = await notedSince(ctx, ago(7));
  for (const f of await recentFeedback(ctx, "checkin", ago(7))) if (!(seenTo.get(f.account_id)! > f.at)) out.push({ kind: "feedback", accountId: f.account_id, daily: f.at >= ago(1), text: `${f.name} told us how it's going: "${clip(scrub(f.answer).replace(/\s+/g, " "), 160)}"` });

  // Setups with a card on file: the trial is running and they are getting nothing. Without a card they are only counted.
  const stuck = await ctx.db.query<{ id: string; name: string; state: State; created_at: Date; trial_ends_at: Date | null; setup_unsure_at: Date | null }>(
    `SELECT * FROM (SELECT a.id, ${NAME_SQL} AS name, ${STATE_SQL} AS state, a.created_at, a.trial_ends_at, a.setup_unsure_at FROM accounts a WHERE a.status = 'pending' AND a.billing_status <> 'none' AND a.created_at < $1) s
     WHERE s.state LIKE 'setup%' ORDER BY s.trial_ends_at NULLS LAST, s.created_at LIMIT 50`,
    [ago(1)],
  );
  for (const s of stuck.rows) {
    // Every day from three days before the first charge until the day after it. Later than that, Mondays only.
    const left = s.trial_ends_at ? s.trial_ends_at.getTime() - now.getTime() : null;
    const chargeSoon = left !== null && left < 3 * DAY && left > -DAY;
    const charge = !s.trial_ends_at
      ? ""
      : cancelsUnfinished(ctx) && !s.setup_unsure_at
        ? left! > 0
          ? `. The trial is cancelled ${when(new Date(s.trial_ends_at.getTime() - CANCEL_LEAD_MS))} unless they finish`
          : ", and the trial is over. It should have been cancelled: look at it in Stripe"
        : left! > 0 ? `, and the first charge is ${shortDate(localParts(s.trial_ends_at, OPERATOR_TZ))}` : ", and the trial is over, so they may be paying for nothing";
    out.push({ kind: "setup", accountId: s.id, daily: chargeSoon || s.created_at >= ago(2), text: `${s.name}: ${STATES[s.state].replace("Setup: ", "setup stopped, ")}. Signed up ${shortDate(localParts(s.created_at, OPERATOR_TZ))}${charge}.` });
  }

  const google = await ctx.db.query<{ id: string; name: string; google_disconnected_at: Date }>(
    `SELECT a.id, ${NAME_SQL} AS name, a.google_disconnected_at FROM accounts a WHERE a.status = 'active' AND a.offboard_at IS NULL AND a.google_disconnected_at < $1 ORDER BY a.google_disconnected_at DESC LIMIT 20`,
    [ago(2)],
  );
  for (const g of google.rows) out.push({ kind: "google", accountId: g.id, daily: g.google_disconnected_at >= ago(3), text: `${g.name}: Google has been disconnected since ${shortDate(localParts(g.google_disconnected_at, OPERATOR_TZ))}. Nothing is drafted or posted until they reconnect. We texted them once: call them, or send the link from their page.` });
  return out;
}

/** The first few of each kind, and how many more there are: one kind of trouble can't push the rest off the screen. */
export function shortList(items: NeedsYou[], perKind = 8): NeedsYou[] {
  const out: NeedsYou[] = [];
  for (const kind of new Set(items.map((i) => i.kind))) {
    const mine = items.filter((i) => i.kind === kind);
    out.push(...mine.slice(0, perKind));
    if (mine.length > perKind) out.push({ kind, daily: false, link: "/ops?all=1", text: `and ${mine.length - perKind} more like that` });
  }
  return out;
}

const times = (n: number) => (n === 1 ? "once" : `${n} times`);

/**
 * Remember who has paid. Stripe calls a subscription active for about an hour after a trial before it tries the
 * card, so an account counts only once it is still active a day later. Runs with every scheduler tick.
 */
export async function noteFirstPayments(ctx: AppContext): Promise<number> {
  const now = ctx.clock.now();
  const r = await ctx.db.query(`UPDATE accounts SET first_paid_at = $1 WHERE first_paid_at IS NULL AND billing_status = 'active' AND (trial_ends_at IS NULL OR trial_ends_at < $2)`, [now, new Date(now.getTime() - DAY)]);
  return r.rowCount;
}

// ---------- Finding a customer ----------

export type Found = { id: string; name: string; owner_name: string; mobile: string; email: string; state: State; created_at: Date };
export const FIND_LIMIT = 50;

/** By name, business, mobile (whole or the last few digits) or email. */
export async function findCustomers(ctx: AppContext, query: string, state?: State, o: { googleOff?: boolean; skip?: number; limit?: number } = {}): Promise<Found[]> {
  const q = query.trim().slice(0, 100);
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const digits = q.replace(/\D/g, "");
  // Only a query that is nothing but a phone number is matched against phone numbers.
  const phone = digits.length >= 4 && /^[\d\s().+-]+$/.test(q) ? `%${normalizeUsPhone(q) ?? digits}` : null;
  const r = await ctx.db.query<Found>(
    `SELECT * FROM (
       SELECT a.id, ${NAME_SQL} AS name, a.owner_name, a.mobile, a.email, ${STATE_SQL} AS state, a.created_at FROM accounts a
       WHERE ($1 = '' OR a.owner_name ILIKE $2 OR a.business_name ILIKE $2 OR a.google_location_title ILIKE $2 OR a.email ILIKE $2 OR a.google_email ILIKE $2 OR ($3::text IS NOT NULL AND a.mobile LIKE $3))
         AND (NOT $5::boolean OR (a.status = 'active' AND a.google_disconnected_at IS NOT NULL AND a.offboard_at IS NULL))
     ) f WHERE $4::text IS NULL OR f.state = $4
     ORDER BY (f.state = 'closed'), f.created_at DESC, f.id LIMIT $6 OFFSET $7`,
    [q, like, phone, state ?? null, o.googleOff ?? false, o.limit ?? FIND_LIMIT, o.skip ?? 0],
  );
  return r.rows;
}

// ---------- One customer ----------

export async function stateOf(ctx: AppContext, accountId: string): Promise<State | null> {
  const r = await ctx.db.query<{ state: State }>(`SELECT ${STATE_SQL} AS state FROM accounts a WHERE a.id = $1`, [accountId]);
  return r.rows[0]?.state ?? null;
}

/** Why this customer isn't getting the service right now, in plain words. Empty when everything is working. */
export function blockers(a: Account, now: Date, opts: { cancelsUnfinished?: boolean } = {}): string[] {
  const day = (d: Date) => shortDate(localParts(d, OPERATOR_TZ));
  const charged = a.setup_charged_cents ? [`Stripe charged them $${(a.setup_charged_cents / 100).toFixed(2)} before we cancelled. They were told it is being refunded: do it in Stripe if you haven't.`] : [];
  if (a.status === "deleted") return [`Closed ${a.deleted_at ? day(a.deleted_at) : ""}${a.setup_cancelled_at ? " because they never finished setup" : ""}. Their Google access, photos, texts and drafts are gone.`, ...charged];
  const out: string[] = [...charged];
  if (a.status === "cancelled" && a.setup_cancelled_at) out.push("Being closed now: they never finished setup.");
  else if (a.status === "cancelled") out.push(`Being closed now, asked for ${a.deletion_requested_at ? when(a.deletion_requested_at) : "recently"}.`);
  else if (a.offboard_at && a.sms_opted_out_at) out.push(`They texted STOP. The account closes ${when(a.offboard_at)} unless they text START first.`);
  else if (a.billing_ended_at) out.push(`Their subscription ended on ${day(a.billing_ended_at)}.${a.offboard_at ? ` The account closes ${when(a.offboard_at)} unless they restart it on their account page.` : ""}`);
  else if (a.offboard_at) out.push(`The account closes ${when(a.offboard_at)}.`);
  else if (a.sms_opted_out_at) out.push(`They opted out of texts on ${day(a.sms_opted_out_at)}, so nothing can be texted.`);
  if (a.disputed_at) out.push(`A card dispute was opened on ${day(a.disputed_at)}. Drafts and posts are paused until it is won or you clear the hold.`);
  if (a.billing_paused_at) out.push(`Their subscription is paused in Stripe since ${day(a.billing_paused_at)}. Work starts again when it is resumed there.`);
  if (a.operator_hold_at) out.push(`You put this account on hold on ${day(a.operator_hold_at)}.`);
  if (a.status === "pending") {
    const step = onboardingStep(a, true);
    if (step === "billing") out.push(a.email_confirmed_at ? "They haven't added a card, so the trial hasn't started." : "They haven't opened the link in the sign-up email.");
    if (step === "google") out.push("They haven't connected Google.");
    if (step === "location") out.push("They connected Google but haven't picked their business profile.");
    if (step === "consent") out.push("They haven't ticked the permission box.");
    if (a.setup_unsure_at) out.push("They may have finished since the database copy we restored was made, so nothing cancels them by itself. Ask them to finish again, or close the account and refund.");
    if (step === "texting") out.push(a.opt_in_prompted_at ? `They haven't answered YES to the setup text sent ${when(a.opt_in_prompted_at)}.` : "They haven't been sent the setup text.");
    if (step !== "billing" && a.trial_ends_at && a.trial_ends_at > now) {
      out.push(opts.cancelsUnfinished && !a.setup_unsure_at ? `Their trial is running. If they haven't finished by ${when(new Date(a.trial_ends_at.getTime() - CANCEL_LEAD_MS))}, it is cancelled and they aren't charged.` : `Their trial is running and the first charge is ${day(a.trial_ends_at)}.`);
    }
  } else if (a.google_disconnected_at || !a.google_refresh_token_enc) {
    out.push(`We lost access to their Google profile${a.google_disconnected_at ? ` on ${day(a.google_disconnected_at)}` : ""}. They have to reconnect it themselves at the setup page.`);
  } else if (!a.google_location_id) out.push("Google is connected but no business profile is picked.");
  if (a.billing_status === "past_due") out.push("Their last card payment failed. They still get the service while Stripe retries.");
  if (!a.billing_ended_at && ["unpaid", "incomplete", "incomplete_expired", "canceled"].includes(a.billing_status) && a.status === "active") out.push("They have no working subscription, so nothing is drafted or posted.");
  return out;
}

export function headline(a: Account, state: State, now: Date): string {
  if (isServiceable(a) && !a.offboard_at) return a.billing_status === "trialing" && a.trial_ends_at ? `Working. In trial until ${when(a.trial_ends_at)}.` : a.billing_status === "past_due" ? "Working, with a payment overdue." : "Working.";
  if (state === "closed") return "Closed.";
  return blockers(a, now).length ? "Not getting the service right now." : "Set up, but not getting the service.";
}

export type TimelineItem = { at: Date; what: string; body?: string; note?: string; link?: string };
const TIMELINE_LIMIT = 60;

/**
 * Everything that happened, newest first: texts, drafts, photos, calls, disputes, consent and what operators did.
 * Google's words are kept 30 days: anything older is shown as removed even if the nightly purge is running late.
 */
export async function timeline(ctx: AppContext, a: Account, before?: Date): Promise<{ items: TimelineItem[]; more: Date | null }> {
  const until = before ?? new Date(ctx.clock.now().getTime() + DAY);
  const googleCutoff = new Date(ctx.clock.now().getTime() - ctx.config.API_CONTENT_RETENTION_DAYS * DAY);
  const q = <T>(sql: string) => ctx.db.query<T>(sql, [a.id, until]).then((r) => r.rows);
  const items: TimelineItem[] = [];
  let full = false;
  let cut = new Date(0);
  /** A list that came back full stops part way: nothing older than its last row can be shown yet without leaving a gap. */
  const add = (rows: Array<{ at: Date }>, to: TimelineItem[]) => {
    if (rows.length === TIMELINE_LIMIT) {
      full = true;
      const last = rows[rows.length - 1]!.at;
      if (last > cut) cut = last;
    }
    items.push(...to);
  };

  type Msg = { at: Date; direction: string; kind: string; body: string; status: string; error: string | null; contains_api_content: boolean; media_count: number; email_copy_status: string | null };
  const msgs = await q<Msg>(
    `SELECT created_at AS at, direction, kind, body, status, error, contains_api_content, media_count, email_copy_status FROM messages WHERE account_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT ${TIMELINE_LIMIT}`,
  );
  add(msgs, msgs.map((m) => ({
    at: m.at,
    what: m.direction === "out" ? "We texted" : m.media_count ? "They texted a photo" : "They texted",
    body: m.contains_api_content && m.at < googleCutoff ? "[removed after 30 days: contained Google data]" : scrub(m.body),
    note:
      m.direction === "in"
        ? undefined
        : m.status === "sent"
          ? `Sent${m.email_copy_status === "failed" ? ", but the email copy failed" : ""}`
          : m.status === "queued"
            ? "Waiting to go out"
            : `Not delivered: ${whyNotDelivered(m.error)}`,
  })));

  type Draft = { at: Date; status: string; decision: string | null; draft_text: string; final_text: string | null; error: string | null; prompted_at: Date | null; posted_at: Date | null; onboarding_sample: boolean; reply_state: string | null };
  const drafts = await q<Draft>(
    `SELECT created_at AS at, status, decision, draft_text, final_text, error, prompted_at, posted_at, onboarding_sample, reply_state FROM review_drafts WHERE account_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT ${TIMELINE_LIMIT}`,
  );
  add(drafts, drafts.map((d) => ({
    at: d.at,
    what: d.onboarding_sample ? "Sample reply drafted at setup" : "Review reply drafted",
    body: d.at < googleCutoff ? "[removed after 30 days: may name the reviewer]" : scrub(d.final_text ?? d.draft_text) || "(no draft: they were asked to write their own)",
    note: draftWords(d),
  })));

  type Photo = { at: Date; status: string; caption: string | null; error: string | null; post_url: string | null; posted_at: Date | null };
  const photos = await q<Photo>(`SELECT created_at AS at, status, caption, error, post_url, posted_at FROM photos WHERE account_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT ${TIMELINE_LIMIT}`);
  add(photos, photos.map((p) => ({
    at: p.at,
    what: "Job photo",
    body: p.caption ? scrub(p.caption) : undefined,
    note: p.status === "posted" ? `Posted ${when(p.posted_at)}` : p.status === "received" ? "Being posted" : `Not posted: ${scrubError(p.error) || "no reason given"}`,
    link: p.post_url && /^https:\/\//.test(p.post_url) ? p.post_url : undefined,
  })));

  type Hours = { at: Date; source: string; prompt_text: string | null; status: string; error: string | null; finished_at: Date | null };
  const hours = await q<Hours>(`SELECT created_at AS at, source, prompt_text, status, error, finished_at FROM hours_requests WHERE account_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT ${TIMELINE_LIMIT}`);
  add(hours, hours.map((h) => ({ at: h.at, what: h.source === "holiday" ? "Asked about holiday hours" : "Hours change asked for", body: h.prompt_text ? scrub(h.prompt_text) : undefined, note: hoursWords(h) })));

  // Callers aren't our customers: enough to match a call to what the owner is asking about, and no more.
  type Call = { at: Date; status: string; caller: string; ended_at: Date | null; alerted_at: Date | null; answers: number };
  const calls = await q<Call>(
    `SELECT c.started_at AS at, c.status, c.caller, c.ended_at, c.alerted_at, (SELECT count(*)::int FROM call_recordings r WHERE r.call_id = c.id) AS answers FROM calls c WHERE c.account_id = $1 AND c.started_at < $2 ORDER BY c.started_at DESC LIMIT ${TIMELINE_LIMIT}`,
  );
  add(calls, calls.map((c) => ({
    at: c.at,
    what: `Missed call caught${c.caller ? `, from a number ending ${c.caller.slice(-4)}` : ""}`,
    note: `${c.ended_at ? `${Math.max(1, Math.round((c.ended_at.getTime() - c.at.getTime()) / 1000))} seconds` : "Not ended"}, ${num(c.answers) ? "left a message" : "no message"}, ${c.alerted_at ? `owner told ${when(c.alerted_at)}` : "owner not told"}`,
  })));

  type Dispute = { at: Date; status: string; reason: string | null; amount: number | null; currency: string | null; closed_at: Date | null; cleared_at: Date | null };
  const disputes = await q<Dispute>(`SELECT created_at AS at, status, reason, amount, currency, closed_at, cleared_at FROM billing_disputes WHERE account_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT ${TIMELINE_LIMIT}`);
  add(disputes, disputes.map((d) => ({
    at: d.at,
    what: "Card dispute opened",
    note: `${d.amount === null ? "" : `${(d.amount / 100).toFixed(2)} ${(d.currency ?? "").toUpperCase()}, `}${(d.reason ?? "no reason given").replace(/_/g, " ")}. ${d.closed_at ? `Ended ${when(d.closed_at)}: ${d.status.replace(/_/g, " ")}` : `Open: ${d.status.replace(/_/g, " ")}`}${d.cleared_at ? `. Hold cleared ${when(d.cleared_at)}` : ""}`,
  })));

  type Consent = { at: Date; kind: string; granted: boolean; source: string | null };
  const consents = await q<Consent>(`SELECT created_at AS at, kind, granted, source FROM consent_records WHERE account_id = $1 AND created_at < $2 ORDER BY created_at DESC LIMIT ${TIMELINE_LIMIT}`);
  add(consents, consents.map((c) => ({ at: c.at, what: `Consent record: ${CONSENT_WORDS[c.kind] ?? c.kind.replace(/_/g, " ")}`, note: `${c.granted ? "Yes" : "No"}, ${c.source?.startsWith("ip:") ? "on the web" : "by text"}` })));

  const acts = await q<AuditRow>(`SELECT * FROM operator_audit WHERE account_id = $1 AND at < $2 AND action NOT IN ('viewed') ORDER BY at DESC LIMIT ${TIMELINE_LIMIT}`);
  add(acts, acts.map((o) => ({ at: o.at, what: `Operator: ${ACTION_NAMES[o.action] ?? o.action}`, body: o.reason ? scrub(o.reason) : undefined, note: [o.operator, o.detail, o.result].filter(Boolean).join(", ") })));

  const notices = await q<{ at: Date; subject: string; status: string }>(
    `SELECT COALESCE(s.sent_at, s.queued_at) AS at, n.subject, s.status FROM announcement_sends s JOIN announcements n ON n.id = s.announcement_id WHERE s.account_id = $1 AND COALESCE(s.sent_at, s.queued_at) < $2 ORDER BY 1 DESC LIMIT ${TIMELINE_LIMIT}`,
  );
  add(notices, notices.map((n) => ({ at: n.at, what: "Notice emailed", body: n.subject, note: n.status === "sent" ? "Sent" : n.status === "queued" || n.status === "sending" ? "Waiting to go out" : n.status === "left" ? "Not sent: they were leaving" : "Didn't reach them" })));

  items.push({ at: a.created_at, what: "Signed up" });
  if (a.first_paid_at) items.push({ at: a.first_paid_at, what: "First seen paying" });
  if (a.trial_ends_at && a.trial_ends_at <= ctx.clock.now()) items.push({ at: a.trial_ends_at, what: "Trial ended" });
  if (a.billing_ended_at) items.push({ at: a.billing_ended_at, what: "Subscription ended" });
  // A lapsed account carries its closing date here, which nobody asked for.
  if (a.deletion_requested_at && !(a.billing_ended_at && !a.sms_opted_out_at)) items.push({ at: a.deletion_requested_at, what: a.setup_cancelled_at ? "Cancelled by us: setup was never finished" : "Asked to close the account" });
  if (a.deleted_at) items.push({ at: a.deleted_at, what: "Account closed and data deleted" });
  const shown = items.filter((i) => i.at >= cut && i.at < until).sort((x, y) => y.at.getTime() - x.at.getTime());
  return { items: shown, more: full ? cut : null };
}

function hoursWords(h: { status: string; error: string | null; finished_at: Date | null }): string {
  const words: Record<string, string> = {
    checking: "Reading their profile first",
    awaiting: "Waiting for their answer",
    approved: "Approved, being sent to Google",
    posting: "Approved, being sent to Google",
    posted: `Sent to Google ${when(h.finished_at)}`,
    declined: "They said no",
    expired: "Dropped: no answer in time",
    superseded: "Replaced by a newer one, or dropped",
  };
  return words[h.status] ?? `Not changed: ${scrubError(h.error) || h.status}`;
}

const CONSENT_WORDS: Record<string, string> = { post_and_reply: "post and reply for them", hours_edit: "change their hours", sms_signup: "texts, on the sign-up form", auto_reply: "automatic replies", sms_opt_in: "texts", sms_opt_out: "texts (they opted out)", auto_renewal: "a plan that renews until they cancel, on the way to checkout", charge_today: "end the free trial and charge the card that day", took_over: "took over a business that had a free trial before" };

function draftWords(d: { status: string; decision: string | null; error: string | null; prompted_at: Date | null; posted_at: Date | null; reply_state: string | null }): string {
  switch (d.status) {
    case "queued":
      return d.reply_state === "REJECTED" ? "Google rejected it. Waiting in line to ask for new wording" : "Waiting in line behind another draft or for the morning";
    case "awaiting":
      return `Waiting for their answer since ${when(d.prompted_at)}`;
    case "approved":
    case "posting":
      return "Approved, being posted";
    case "posted":
      return `Posted ${when(d.posted_at)}${d.decision === "auto" ? " automatically" : ""}${d.reply_state === "REJECTED" ? ", then rejected by Google" : ""}`;
    case "skipped":
      return d.decision === "replied_elsewhere" || d.error === "already replied on Google" ? "Not posted: already answered on Google" : d.error === "review removed" ? "Not posted: the review was removed" : "Skipped";
    case "expired":
      return "Dropped: no answer in time";
    default:
      return `Not posted: ${scrubError(d.error) || d.status}`;
  }
}

// ---------- Actions ----------

export const ACTIONS = ["note", "resend-setup", "sign-in-email", "clear-dispute", "extend-trial", "allow-trial", "hold", "unhold", "close"] as const;
export type Action = (typeof ACTIONS)[number];
export const isAction = (s: string): s is Action => (ACTIONS as readonly string[]).includes(s);

export const ACTION_NAMES: Record<string, string> = {
  note: "Write a note",
  "resend-setup": "Send the setup text again",
  "sign-in-email": "Email them a sign-in link",
  "clear-dispute": "Clear the dispute hold",
  "extend-trial": "Extend the trial",
  "allow-trial": "Let them keep the free trial",
  hold: "Put on hold",
  unhold: "Take off hold",
  close: "Close the account",
  "retry-job": "Retry a failed job",
  signed_in: "Signed in",
  signed_out: "Signed out",
  "notice-write": "Wrote a notice",
  "notice-test": "Tested a notice",
  "notice-send": "Sent a notice",
  "setup-check": "Ran the setup check",
  viewed: "Viewed a customer",
  searched: "Searched customers",
  invite: "Made an invite",
  "invite-withdraw": "Withdrew an invite",
};

export const MAX_TRIAL_EXTENSION_DAYS = 30;
export const MIN_REASON = 4;
export const MAX_REASON = 300;

/** Why an action can't be used on this account right now, or null when it can. Checked for the button, the confirm page and the action itself. */
export function unavailable(ctx: AppContext, a: Account, action: Action): string | null {
  const now = ctx.clock.now();
  const closing = a.status === "cancelled" || a.offboard_at !== null;
  if (action === "note") return null; // also after closing: a refund can still be on its way
  if (a.status === "deleted") return "This account is closed.";
  switch (action) {
    case "resend-setup": {
      if (a.sms_opted_out_at) return "They opted out of texts.";
      if (closing) return "This account is closing.";
      if (a.sms_opt_in_at) return "They already answered YES.";
      if (!a.sms_consent_at) return "They left the texting box unticked, so we can't text first. Their setup page asks them to text START.";
      if (onboardingStep(a, true) !== "texting") return "They haven't reached that step. The setup text goes out once they tick the permission box.";
      if (!billingLive(a) || onBillingHold(a)) return "Billing isn't in order, so nothing can be texted.";
      if (a.opt_in_prompted_at && now.getTime() - a.opt_in_prompted_at.getTime() < 2 * 60_000) return "It was sent less than two minutes ago.";
      if (inQuietHours(now, a.timezone)) return `It's ${localTime(now, a.timezone)} for them. Texts go between 8 AM and 9 PM their time.`;
      return null;
    }
    case "sign-in-email":
      if (a.status === "cancelled") return "This account is being closed.";
      return emailIsDead(a) ? "Our emails to that address come back. They can sign in with Google at /login and change it on their account page." : null;
    case "clear-dispute":
      return a.disputed_at ? null : "There is no dispute hold on this account.";
    case "extend-trial":
      if (closing) return "This account is closing.";
      if (a.billing_status !== "trialing" || !a.stripe_subscription_id || !a.trial_ends_at) return "They aren't in a trial.";
      if (a.trial_ends_at <= now) return "The trial has already ended.";
      return null;
    case "allow-trial":
      if (closing) return "This account is closing.";
      return a.billing_status === "trialing" && a.google_location_id && !a.consent_at && !a.repeat_trial ? null : "Nothing is holding up their free trial.";
    case "hold":
      return a.operator_hold_at ? "It's already on hold." : closing ? "This account is closing." : null;
    case "unhold":
      return a.operator_hold_at ? null : "You haven't put this account on hold.";
    case "close":
      return a.status === "cancelled" ? "It's already being closed." : null;
  }
}

export type ActionInput = { operator: string; reason: string; days?: number; /** extend-trial: the trial end the operator was looking at. */ from?: string; /** note: something is still to be done, so what they asked stays on the list. */ stillOpen?: boolean };

export function reasonProblem(reason: string): string | null {
  const n = reason.trim().length;
  return n < MIN_REASON ? "Say why in a few words." : n > MAX_REASON ? `Keep the reason under ${MAX_REASON} characters.` : null;
}

export async function runAction(ctx: AppContext, accountId: string, action: Action, input: ActionInput): Promise<Outcome> {
  const a = await getAccount(ctx, accountId);
  if (!a) return { ok: false, message: "That account doesn't exist." };
  const problem = reasonProblem(input.reason) ?? unavailable(ctx, a, action);
  if (problem) return { ok: false, message: problem };
  let detail: string | undefined;
  let newEnd: Date | undefined;
  if (action === "note" && input.stillOpen) detail = "still open";
  if (action === "extend-trial") {
    const days = input.days ?? NaN;
    if (!Number.isInteger(days) || days < 1 || days > MAX_TRIAL_EXTENSION_DAYS) return { ok: false, message: `Pick a number of days from 1 to ${MAX_TRIAL_EXTENSION_DAYS}.` };
    // A form sent twice (or from an old tab) would otherwise add the days twice.
    if (input.from !== a.trial_ends_at!.toISOString()) return { ok: false, message: `The trial end has changed since you opened that page: it is now ${when(a.trial_ends_at)}.` };
    newEnd = new Date(Math.floor(a.trial_ends_at!.getTime() / 1000) * 1000 + days * DAY);
    detail = `${days} ${days === 1 ? "day" : "days"}, to ${when(newEnd)}`;
  }
  return audited(ctx, { operator: input.operator, action, accountId: a.id, reason: input.reason.trim(), detail }, async () => {
    switch (action) {
      case "note":
        return { ok: true, message: input.stillOpen ? "Noted on their page. What they asked stays on the \"Needs you\" list." : "Noted on their page. What they asked before now is off the \"Needs you\" list." };
      case "resend-setup":
        return resendSetup(ctx, a);
      case "sign-in-email":
        return emailSignInLink(ctx, a);
      case "clear-dispute":
        return clearDispute(ctx, a);
      case "extend-trial":
        return extendTrial(ctx, a, newEnd!);
      case "allow-trial": {
        if (!(await repeatTrial(ctx, a))) return { ok: false, message: "Nothing is holding up their free trial." };
        await ctx.db.query(`UPDATE accounts SET repeat_trial = 'allowed' WHERE id = $1 AND repeat_trial IS NULL`, [a.id]);
        return { ok: true, message: "They keep the free trial and can carry on with setup. They aren't told, so let them know." };
      }
      case "hold": {
        const r = await ctx.db.query(`UPDATE accounts SET operator_hold_at = $2 WHERE id = $1 AND operator_hold_at IS NULL AND status IN ('pending', 'active')`, [a.id, ctx.clock.now()]);
        return r.rowCount ? { ok: true, message: "On hold. Nothing more is drafted or posted until you take it off." } : { ok: false, message: "The account changed meanwhile. Look again." };
      }
      case "unhold": {
        const r = await ctx.db.query(`UPDATE accounts SET operator_hold_at = NULL WHERE id = $1 AND operator_hold_at IS NOT NULL`, [a.id]);
        if (!r.rowCount) return { ok: false, message: "It was already off hold." };
        await pickUpWork(ctx, a);
        return { ok: true, message: "Off hold. Reviews that came in meanwhile are being picked up." };
      }
      case "close":
        await requestCancellation(ctx, a.id, "closed by an operator");
        // As when the owner cancels on the web: every signed-in browser is signed out.
        await ctx.db.query(`UPDATE accounts SET session_version = session_version + 1 WHERE id = $1`, [a.id]);
        return { ok: true, message: "Closing now. Google access, the subscription and their data go in the next few minutes." };
    }
  });
}

/** Queued drafts go out and missed reviews are picked up, if nothing else is holding the account. */
async function pickUpWork(ctx: AppContext, a: Account): Promise<void> {
  if (!a.sms_opt_in_at || a.sms_opted_out_at) return;
  await enqueue(ctx, "review.prompt_next", { accountId: a.id });
  await enqueue(ctx, "review.reconcile", { accountId: a.id }, { maxAttempts: 3 });
}

/** The same text, the same daily limit and the same checks as the owner's own "Text me again" button. */
async function resendSetup(ctx: AppContext, a: Account): Promise<Outcome> {
  if (await hitRateLimit(ctx, `optin_resend:${a.id}`, 3, DAY)) return { ok: false, message: "It has already been sent again three times today." };
  const r = await ctx.db.query(`UPDATE accounts SET opt_in_prompted_at = NULL WHERE id = $1 AND sms_opted_out_at IS NULL AND sms_opt_in_at IS NULL AND status IN ('pending', 'active') AND offboard_at IS NULL`, [a.id]);
  if (!r.rowCount) return { ok: false, message: "The account changed meanwhile. Look again." };
  await sendOptInPrompt(ctx, { ...a, opt_in_prompted_at: null });
  return { ok: true, message: "The setup text is on its way." };
}

/** Sent straight away rather than by a job, so the operator sees whether it went. The link itself is never shown to them. */
async function emailSignInLink(ctx: AppContext, a: Account): Promise<Outcome> {
  // Shares its limit with the sign-up form's emails.
  if (await hitRateLimit(ctx, `signup_email:${a.id}`, EMAILS_PER_DAY, DAY)) return { ok: false, message: `They have had ${EMAILS_PER_DAY} sign-in emails in the last day. Try again tomorrow.` };
  const link = `${ctx.config.PUBLIC_BASE_URL}/resume?t=${encodeURIComponent(await createResumeToken(ctx, a))}`;
  const setUp = a.status === "active";
  await ctx.adapters.email.send({
    to: a.email,
    subject: setUp ? "Profile Pilot: your sign-in link" : "Profile Pilot: finish setting up",
    text: `Hi ${firstName(a.owner_name)},\n\nHere is a link ${setUp ? "to sign in to your Profile Pilot account" : "to pick up your Profile Pilot setup where you left off"}. It works once, for one hour.\n\n${link}\n\nOur support team sent you this. If you weren't expecting it, you can ignore it, or write to ${ctx.config.SUPPORT_EMAIL}.\n\nProfile Pilot`,
  });
  return { ok: true, message: "Sent to the email on the account. The link works once, for one hour." };
}

async function clearDispute(ctx: AppContext, a: Account): Promise<Outcome> {
  const now = ctx.clock.now();
  const cleared = await ctx.db.tx(async (t) => {
    await t.query(`SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [a.id]);
    const r = await t.query(`UPDATE accounts SET disputed_at = NULL WHERE id = $1 AND disputed_at IS NOT NULL`, [a.id]);
    // Remembered per dispute: a later dispute that we win must be able to lift its own hold, whatever happened to this one.
    if (r.rowCount) await t.query(`UPDATE billing_disputes SET cleared_at = $2 WHERE account_id = $1 AND cleared_at IS NULL`, [a.id, now]);
    return r.rowCount > 0;
  });
  if (!cleared) return { ok: false, message: "The hold was already cleared." };
  await pickUpWork(ctx, a);
  return { ok: true, message: "Hold cleared. Reviews that came in meanwhile are being picked up." };
}

async function extendTrial(ctx: AppContext, a: Account, end: Date): Promise<Outcome> {
  await ctx.adapters.billing.extendTrial(a.stripe_subscription_id!, end);
  // Stripe's webhook says the same a moment later; this keeps the console right meanwhile.
  await ctx.db.query(`UPDATE accounts SET trial_ends_at = $2 WHERE id = $1 AND billing_status = 'trialing' AND stripe_subscription_id = $3`, [a.id, end, a.stripe_subscription_id]);
  // The owner is always told before a first charge. Stripe sends its own reminder event for the new date; when the
  // trial now ends within three days it may not, so ours is scheduled too. The same key means one text either way.
  if (a.status === "active" && !a.sms_opted_out_at) {
    const due = new Date(Math.max(ctx.clock.now().getTime(), end.getTime() - TRIAL_TEXT_DAYS_BEFORE * DAY));
    await enqueue(ctx, "billing.trial_ending", { accountId: a.id, trialEnd: end.toISOString() }, { dedupeKey: `trial_ending:${a.id}:${isoDate(localParts(end, a.timezone))}`, runAt: nextSendableTime(due, a.timezone) });
  }
  return { ok: true, message: `The trial now ends ${when(end)}.` };
}

// ---------- Notices to customers ----------
// The three steps, each written to the log. The rules (30 days, a test first, one each) are in announcements.ts.

export async function writeNotice(ctx: AppContext, operator: string, input: AnnouncementInput, id?: string): Promise<Outcome & { id?: string }> {
  const c = checkInput(ctx, input);
  if ("problem" in c) return { ok: false, message: c.problem };
  const saved = await saveAnnouncement(ctx, operator, c.clean, id);
  if (!saved) return { ok: false, message: "It has been sent, so its words can't change. Write a new one." };
  await audit(ctx, { operator, action: "notice-write", detail: `${c.clean.subject} (${saved})` });
  return { ok: true, message: "Saved. Read it below, then send yourself a test.", id: saved };
}

export async function testNotice(ctx: AppContext, id: string, operator: string, to: string): Promise<Outcome> {
  const r = await queueTest(ctx, id, to);
  if (r.ok) await audit(ctx, { operator, action: "notice-test", detail: id });
  return r;
}

export async function sendNotice(ctx: AppContext, id: string, operator: string, typed: string): Promise<Outcome> {
  const r = await sendToCustomers(ctx, id, operator, typed);
  if (r.ok) await audit(ctx, { operator, action: "notice-send", detail: `${typed.trim()} (${id})` });
  return r;
}

// ---------- Failed jobs ----------

export type FailedJob = { id: string; type: string; payload: Record<string, unknown>; last_error: string | null; attempts: number; created_at: Date; finished_at: Date | null; priority: number };

/** What each job does, for someone who doesn't read the code. */
const JOB_LABELS: Record<JobType, string> = {
  "message.deliver": "Sending a text",
  "message.email_copy": "Emailing a copy of a text",
  "review.notification": "Reading a new review",
  "review.prompt_next": "Texting the next draft",
  "review.reconcile": "Daily check for missed reviews",
  "review.post_reply": "Posting a review reply",
  "review.check_state": "Checking a posted reply",
  "review.rejected_notice": "Telling an owner Google rejected a reply",
  "review.expire": "Dropping an unanswered draft",
  "review.revise": "Rewording a draft they asked to change",
  "photo.process": "Posting a job photo",
  "photo.check_post": "Checking a posted photo",
  "summary.send": "Monday summary",
  "onboarding.after_opt_in": "Welcome text and sample draft",
  "onboarding.day3": "Day 3 check-in",
  "feedback.ask": "Asking an owner how it's going",
  "billing.trial_ending": "Trial ending text",
  "billing.notice": "Emailing a trial or renewal notice",
  "billing.checkout_reminder": "Unfinished checkout email",
  "billing.cancel_unfinished": "Cancelling a trial nobody finished setting up",
  "billing.reconcile": "Daily comparison with Stripe",
  "announcement.send": "Emailing a notice to a customer",
  "announcement.test": "Emailing you a test of a notice",
  "nudge.no_post": "Photo reminder",
  "account.offboard": "Closing an account",
  "retention.purge": "Daily deletion of old data",
  "retention.offboard_sweep": "Daily check on closings",
  "scheduler.tick": "The 5 minute scheduler",
  "calls.provision": "Setting up a call line",
  "calls.release": "Giving back a call line",
  "call.process": "Telling an owner about a missed call",
  "call.sweep": "Ending a call whose hang-up never arrived",
  "call.test_timeout": "Forwarding test result",
  "call.followup": "Finishing a missed call's summary",
  "calls.check": "Weekly call forwarding check",
  "calls.mobile_changed": "Forwarding code for a new phone",
  "google.enable_notifications": "Turning on review notifications",
  "account.signup_email": "Sign-up or sign-in email",
  "account.closed_email": "Email that an account is closed",
  "account.confirm_new_email": "Link to confirm a new email address",
  "account.texts_failing": "Email that our texts don't arrive",
  "billing.ended_notice": "Notice that a subscription ended",
  "billing.sync_customer": "Updating an owner's details in Stripe",
  "message.receipt": "Reading a delivery receipt",
  "link.send": "Texting a review link",
  "hours.ask": "Asking about an hours change",
  "hours.post": "Sending an hours change to Google",
  "hours.check": "Checking an hours change on Google",
  "hours.remind": "Asking about hours again",
  "profile.watch": "Daily look at a Google profile",
  "ops.digest": "This console's morning email",
  "backup.run": "Copying the database to other storage",
  "backup.tidy": "Deleting old copies of the database",
  "ops.setup_check": "Checking the setup",
};
export const jobLabel = (type: string): string => JOB_LABELS[type as JobType] ?? type;

export async function failedJobs(ctx: AppContext, days = 7, limit = 50): Promise<FailedJob[]> {
  const r = await ctx.db.query<FailedJob>(
    `SELECT id, type, payload, last_error, attempts, created_at, finished_at, priority FROM jobs WHERE status = 'failed' AND finished_at >= $1 ORDER BY finished_at DESC LIMIT $2`,
    [new Date(ctx.clock.now().getTime() - days * DAY), limit],
  );
  return r.rows;
}

export async function getJob(ctx: AppContext, id: string): Promise<(FailedJob & { status: string }) | null> {
  if (!isUuid(id)) return null;
  const r = await ctx.db.query<FailedJob & { status: string }>(`SELECT id, type, payload, last_error, attempts, created_at, finished_at, priority, status FROM jobs WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

/** The customer a job was for, through whatever its payload points at. */
export async function jobAccount(ctx: AppContext, job: Pick<FailedJob, "payload">): Promise<Account | null> {
  const p = job.payload;
  const via: Array<[string, string]> = [
    ["messageId", "messages"],
    ["draftId", "review_drafts"],
    ["photoId", "photos"],
    ["callId", "calls"],
    ["testId", "forwarding_tests"],
    ["requestId", "hours_requests"],
  ];
  if (typeof p.accountId === "string" && isUuid(p.accountId)) return getAccount(ctx, p.accountId);
  for (const [key, table] of via) {
    const id = p[key];
    if (typeof id !== "string" || !isUuid(id)) continue;
    const r = await ctx.db.query<{ account_id: string }>(`SELECT account_id FROM ${table} WHERE id = $1`, [id]);
    return r.rows[0] ? getAccount(ctx, r.rows[0].account_id) : null;
  }
  return null;
}

/** Jobs that text the owner at a set time: a retry at night waits for the morning. */
const TEXTS_THE_OWNER = new Set(["message.deliver", "summary.send", "onboarding.after_opt_in", "onboarding.day3", "billing.trial_ending", "billing.ended_notice", "review.rejected_notice", "link.send", "hours.ask", "hours.remind", "calls.mobile_changed"]);
/** Jobs that come round again by themselves, so a retry adds nothing. */
const COMES_ROUND = new Set(["scheduler.tick", "feedback.ask", "billing.cancel_unfinished", "billing.reconcile", "review.reconcile", "calls.check", "call.test_timeout", "nudge.no_post", "ops.digest", "billing.checkout_reminder", "review.expire", "profile.watch", "photo.check_post", "message.receipt", "account.texts_failing", "hours.remind", "backup.tidy", "ops.setup_check"]);
/** Carrier-required answers, which go even after STOP. */
const REQUIRED_TEXTS = new Set(["stop_confirm", "help"]);

/**
 * Why retrying this job would do nothing or do harm, or null when it is worth it. When a job gives up the app
 * has usually told the owner and moved on, so running it again would either be skipped silently or repeat old news.
 */
export async function retryProblem(ctx: AppContext, job: FailedJob & { status?: string }, a: Account | null): Promise<string | null> {
  const now = ctx.clock.now();
  const age = now.getTime() - job.created_at.getTime();
  const id = (k: string) => String(job.payload[k] ?? "");
  if (job.status && job.status !== "failed") return job.status === "done" ? "It has finished since." : "It is already waiting to run or running.";
  if (COMES_ROUND.has(job.type)) return "It comes round again by itself, or it is too late to matter.";
  if (a?.status === "deleted" && job.type !== "message.deliver") return "The account is closed.";
  if (a?.sms_opted_out_at && TEXTS_THE_OWNER.has(job.type) && job.type !== "message.deliver") return "They opted out of texts.";
  if (a && waitingOnGoogle(a) && /^(review|photo)\./.test(job.type)) return "Google is disconnected. It is picked up by itself once they reconnect.";
  switch (job.type) {
    case "message.deliver": {
      const m = (await ctx.db.query<{ kind: string; status: string; created_at: Date }>(`SELECT kind, status, created_at FROM messages WHERE id = $1`, [id("messageId")])).rows[0];
      if (!m || !a) return "The text is gone.";
      if (m.status === "sent") return "It went out after all.";
      if (a.status === "deleted" && !["stop_confirm", "calls_released"].includes(m.kind)) return "The account is closed.";
      if (a.sms_opted_out_at && !REQUIRED_TEXTS.has(m.kind)) return "They opted out of texts.";
      if (now.getTime() - m.created_at.getTime() > DAY) return "The text is more than a day old and would confuse them. The email copy went instead.";
      if (m.kind === "opt_in_prompt" && a.sms_opt_in_at) return "They have answered YES since.";
      if (m.kind === "review_prompt") {
        const r = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' AND prompted_at BETWEEN $2::timestamptz - interval '1 minute' AND $2::timestamptz + interval '1 minute'`, [a.id, m.created_at]);
        if (!r.rowCount) return "That draft isn't waiting for an answer any more.";
      }
      return null;
    }
    case "message.email_copy": {
      const m = (await ctx.db.query<{ email_copy_status: string | null }>(`SELECT email_copy_status FROM messages WHERE id = $1`, [id("messageId")])).rows[0];
      if (!m) return "The text is gone.";
      return m.email_copy_status !== "failed" ? "The email went after all." : age > 7 * DAY ? "It is more than a week old." : null;
    }
    case "review.post_reply": {
      const d = (await ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts WHERE id = $1`, [id("draftId")])).rows[0];
      if (d && ["approved", "posting"].includes(d.status)) return a && !isServiceable(a) ? "The account isn't getting the service right now, so nothing can be posted." : null;
      return "It was settled: the owner was told it didn't post and to reply in the Google Maps app.";
    }
    case "photo.process": {
      const p = (await ctx.db.query<{ status: string }>(`SELECT status FROM photos WHERE id = $1`, [id("photoId")])).rows[0];
      if (p?.status === "received") return a && !isServiceable(a) ? "The account isn't getting the service right now, so nothing can be posted." : null;
      return "It was settled: the owner was told and asked to send the photo again.";
    }
    case "link.send":
      return age > HOUR ? "They can text LINK again, and an answer this late would confuse them." : null;
    case "hours.ask":
    case "hours.post":
    case "hours.check": {
      const h = (await ctx.db.query<{ status: string }>(`SELECT status FROM hours_requests WHERE id = $1`, [id("requestId")])).rows[0];
      if (job.type === "hours.check") return h?.status === "posted" ? null : "That change isn't on Google.";
      if (!h || !(job.type === "hours.ask" ? ["checking"] : ["approved", "posting"]).includes(h.status)) return "It was settled: the owner was told, or has asked for something else since.";
      return a && !isServiceable(a) ? "The account isn't getting the service right now, so nothing can be changed." : null;
    }
    case "review.revise":
      return age > HOUR ? "The draft they had is still waiting for their answer." : null;
    case "account.confirm_new_email":
      return age > HOUR ? "The link would have expired. They can ask for it again on their account page." : null;
    case "account.signup_email":
      return "Use Email them a sign-in link on the customer's page instead. This one is worded for someone who just filled in the sign-up form.";
    case "summary.send":
      return age > 1.5 * DAY ? "That Monday has passed." : null;
    case "onboarding.after_opt_in":
    case "onboarding.day3":
      return age > (job.type === "onboarding.day3" ? 5 : 2) * DAY ? "It is too late for that text to make sense." : null;
    case "billing.trial_ending":
      return a?.trial_ends_at && a.trial_ends_at > now ? null : "The trial has already ended.";
    case "call.process":
    case "call.sweep":
      return age > 3 * DAY ? "The call is more than three days old." : null;
    default:
      return null;
  }
}

export async function retryJob(ctx: AppContext, jobId: string, who: { operator: string; reason: string }): Promise<Outcome> {
  const job = await getJob(ctx, jobId);
  if (!job) return { ok: false, message: "There is no job with that id." };
  const a = await jobAccount(ctx, job);
  const problem = reasonProblem(who.reason) ?? (await retryProblem(ctx, job, a));
  if (problem) return { ok: false, message: problem };
  return audited(ctx, { operator: who.operator, action: "retry-job", accountId: a?.id ?? null, reason: who.reason.trim(), detail: `${jobLabel(job.type)} (${job.id})` }, async () => {
    const now = ctx.clock.now();
    const runAt = a && TEXTS_THE_OWNER.has(job.type) ? nextSendableTime(now, a.timezone) : now;
    const queued = await ctx.db.tx(async (t) => {
      const r = await t.query(`UPDATE jobs SET status = 'queued', attempts = 0, run_at = $2, finished_at = NULL, locked_at = NULL, lock_token = NULL WHERE id = $1 AND status = 'failed'`, [job.id, runAt]);
      if (!r.rowCount) return false;
      // Giving up marked the text (or its email copy) as failed, and the job skips anything that isn't queued.
      if (job.type === "message.deliver") await t.query(`UPDATE messages SET status = 'queued', error = NULL WHERE id = $1 AND status = 'failed'`, [job.payload.messageId]);
      if (job.type === "message.email_copy") await t.query(`UPDATE messages SET email_copy_status = 'queued' WHERE id = $1 AND email_copy_status = 'failed'`, [job.payload.messageId]);
      return true;
    });
    if (!queued) return { ok: false, message: "It is already waiting to run or running." };
    return { ok: true, message: runAt > now ? `It will run at ${localTime(runAt, a!.timezone)} their time.` : "It will run in a moment. Look again in a minute." };
  });
}

/** The day before the one given, in the operator's zone, as two instants. */
export function yesterday(now: Date): { from: Date; to: Date } {
  const today = localParts(now, OPERATOR_TZ);
  return { from: startOfDay(addDays(today, -1), OPERATOR_TZ), to: startOfDay(today, OPERATOR_TZ) };
}

export const operatorDay = (now: Date): string => isoDate(localParts(now, OPERATOR_TZ));
