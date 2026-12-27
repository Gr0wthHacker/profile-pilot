import type { DailyMetric, MetricSeries } from "../adapters/types.js";
import { type MissedCallsWeek, missedCallsWeek } from "../calls/service.js";
import type { AppContext } from "../context.js";
import { reviewsChangedSince } from "./reviews.js";
import { addDays, compareDate, isoDate, isoWeekKey, type LocalDate, localParts, shortDate } from "../lib/time.js";
import { enqueueForAccounts, PRIORITY } from "../queue/queue.js";
import { type Account, getAccount, googleAccessToken, isServiceable } from "./accounts.js";
import { sendToOwner } from "./messaging.js";

/**
 * Monday summary. Metrics are pulled live from the Performance API every time and
 * compared in memory; Google's policy caps cached data at 30 days and bars
 * aggregating it, so we never store the numbers themselves.
 *
 * Google's daily metrics lag a few days, so the "week" is the 7 days ending
 * DATA_LAG_DAYS before today (the previous Wednesday when sent on a Monday).
 */
export const DATA_LAG_DAYS = 5;

export type WeekNumbers = {
  range: { start: LocalDate; end: LocalDate };
  current: Record<DailyMetric, number>;
  previous: Record<DailyMetric, number>;
  newReviews: number;
  averageRating?: number;
  totalReviews?: number;
  repliesPosted: number;
  photosPosted: number;
  /** Metrics where Google has not reported every day of the latest week yet: shown without a comparison. */
  incomplete?: DailyMetric[];
  /** Google returned nothing at all for these two weeks: a new or just-verified profile. */
  noNumbers?: boolean;
  /** Their first Monday text. */
  first?: boolean;
  /** Counts up by one a week; picks the week's idea. */
  week?: number;
  /** Calls tier only: missed calls we caught over the last 7 days (our own records). */
  missedCalls?: number;
  /** Calls tier only: how many left a message, whether forwarding was ever shown to work, and the list for the email. */
  calls?: Omit<MissedCallsWeek, "total">;
};

export function summaryWindow(today: LocalDate) {
  const end = addDays(today, -DATA_LAG_DAYS);
  return { current: { start: addDays(end, -6), end }, previous: { start: addDays(end, -13), end: addDays(end, -7) } };
}

export function sumRange(series: MetricSeries, start: LocalDate, end: LocalDate): Record<DailyMetric, number> {
  const s = isoDate(start);
  const e = isoDate(end);
  const out = { CALL_CLICKS: 0, WEBSITE_CLICKS: 0, BUSINESS_DIRECTION_REQUESTS: 0 } as Record<DailyMetric, number>;
  for (const k of Object.keys(out) as DailyMetric[]) {
    for (const p of series[k] ?? []) if (p.date >= s && p.date <= e) out[k] += p.value;
  }
  return out;
}

/** Metrics missing at least one day in the range. Google lags; a missing day is "not counted yet", not zero. */
export function incompleteMetrics(series: MetricSeries, start: LocalDate, end: LocalDate): DailyMetric[] {
  const days: string[] = [];
  for (let d = start; compareDate(d, end) <= 0; d = addDays(d, 1)) days.push(isoDate(d));
  const out: DailyMetric[] = [];
  for (const k of ["CALL_CLICKS", "WEBSITE_CLICKS", "BUSINESS_DIRECTION_REQUESTS"] as DailyMetric[]) {
    const have = new Set((series[k] ?? []).map((p) => p.date));
    if (days.some((d) => !have.has(d))) out.push(k);
  }
  return out;
}

export async function computeWeek(ctx: AppContext, account: Account, token: string): Promise<WeekNumbers> {
  const now = ctx.clock.now();
  const lp = localParts(now, account.timezone);
  const today = { year: lp.year, month: lp.month, day: lp.day };
  const w = summaryWindow(today);
  const series = await ctx.adapters.google.fetchDailyMetrics(token, account.google_location_id!, isoDate(w.previous.start), isoDate(w.current.end));
  // A review created in the window was last updated in it or later, so this reaches all of them.
  const { reviews, averageRating, totalReviewCount } = await reviewsChangedSince(ctx, account, token, new Date(now.getTime() - 10 * 24 * 3600_000));
  // Reviews don't lag like the tap counts do, so they're counted over the last 7 days, the same days as
  // our own replies and photos. (Counting them in the older week said "0 new" the Monday after a busy one.)
  const since = new Date(now.getTime() - 7 * 24 * 3600_000);
  const newReviews = reviews.filter((r) => r.createTime >= since && r.createTime <= now).length;
  const replies = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM review_drafts WHERE account_id = $1 AND posted_at >= $2 AND status = 'posted' AND reply_state IS DISTINCT FROM 'REJECTED'`, [account.id, since]);
  const photos = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM photos WHERE account_id = $1 AND posted_at >= $2 AND status = 'posted'`, [account.id, since]);
  const calls = ctx.config.CALLS_TIER_ENABLED && account.plan === "calls" && account.voice_number ? await missedCallsWeek(ctx, account, since, now) : undefined;

  return {
    range: w.current,
    current: sumRange(series, w.current.start, w.current.end),
    previous: sumRange(series, w.previous.start, w.previous.end),
    newReviews,
    // With no reviews yet Google can report a rating of 0. That isn't a rating.
    averageRating: averageRating && totalReviewCount !== 0 ? averageRating : undefined,
    totalReviews: totalReviewCount,
    repliesPosted: Number(replies.rows[0]?.n ?? 0),
    photosPosted: Number(photos.rows[0]?.n ?? 0),
    incomplete: incompleteMetrics(series, w.current.start, w.current.end),
    noNumbers: Object.values(series).every((points) => points.length === 0),
    first: !(await ctx.db.query(`SELECT 1 FROM weekly_summaries WHERE account_id = $1 LIMIT 1`, [account.id])).rowCount,
    week: Math.floor(Date.UTC(today.year, today.month - 1, today.day) / (7 * 24 * 3600_000)),
    missedCalls: calls?.total,
    calls: calls ? { withMessage: calls.withMessage, notSetUp: calls.notSetUp, lines: calls.lines } : undefined,
  };
}

function change(cur: number, prev: number): string {
  if (cur === prev) return "same as the week before";
  return cur > prev ? `up ${cur - prev}` : `down ${prev - cur}`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * One small thing to do, for a week when nothing was posted. A quiet profile gets the same zeros every
 * Monday, so this is what makes the text worth reading. Nothing here promises a result, and none of it
 * asks for reviews in a way Google bars (no rewards, no picking only happy customers).
 */
const IDEAS = [
  "Text me a photo from today's job and I'll post it.",
  "Got a before and after? Text both photos together with a few words and I'll post them.",
  "At your next job, ask the customer if they'd leave you a Google review. Asking in person works better than waiting. Text LINK for your review link.",
  "Closing early or taking a day off soon? Text me something like \"closed Friday\" and I'll change your hours on Google.",
  "Text me a photo of your truck or your team. People like to see who's coming to the house.",
  "Search for your business on Google and check that the phone number and services are right.",
  "What are people calling about this season? Text me a photo of that kind of job.",
  "Finished something you're proud of this week? One photo and a few words is all I need.",
];

export function formatSummary(w: WeekNumbers): { text: string; email: string } {
  const c = w.current;
  const p = w.previous;
  const rating = w.averageRating !== undefined ? [`Your rating: ${w.averageRating.toFixed(1)} stars${w.totalReviews !== undefined ? ` from ${plural(w.totalReviews, "review")}` : ""}`] : [];
  const done = [w.repliesPosted ? plural(w.repliesPosted, "reply", "replies") : "", w.photosPosted ? plural(w.photosPosted, "photo") : ""].filter(Boolean).join(" and ");
  const recent = `Last 7 days: ${plural(w.newReviews, "new review")}${done ? `, ${done} posted` : ""}`;
  const idea = w.photosPosted ? [] : ["", IDEAS[(w.week ?? 0) % IDEAS.length]!];
  const cmp = (k: DailyMetric) => (w.incomplete?.includes(k) ? "Google is still counting" : change(c[k], p[k]));
  const missed = w.missedCalls !== undefined ? [missedCallsLine(w)] : [];
  const lines = w.noNumbers
    ? ["Your Monday Google report:", "Google has no call or click numbers for your profile yet. They usually start a few days after a profile is verified and showing.", ...missed, recent, ...rating, ...idea]
    : [
        `Your Google week, ${shortDate(w.range.start)} to ${shortDate(w.range.end)}:`,
        `Call taps: ${c.CALL_CLICKS} (${cmp("CALL_CLICKS")})`,
        ...missed,
        `Website clicks: ${c.WEBSITE_CLICKS} (${cmp("WEBSITE_CLICKS")})`,
        `Directions: ${c.BUSINESS_DIRECTION_REQUESTS} (${cmp("BUSINESS_DIRECTION_REQUESTS")})`,
        "",
        recent,
        ...rating,
        ...(w.first ? ["", "This is your starting point. You'll get these numbers every Monday."] : []),
        ...idea,
      ];
  const text = lines.join("\n");
  const callList = w.calls?.lines.length ? `\n\nMissed calls we caught:\n${w.calls.lines.join("\n")}` : "";
  const email = `${text}${callList}

Notes:
- Call taps are how many people tapped Call on your Google listing. Google doesn't report whether the call connected.
- Google's numbers run a few days behind, so this covers the week ending ${shortDate(w.range.end)}.

--
To answer, reply to the text, not this email.`;
  return { text, email };
}

function missedCallsLine(w: WeekNumbers): string {
  const n = w.missedCalls ?? 0;
  if (n === 0 && w.calls?.notSetUp) return "Missed calls: none yet, call forwarding isn't set up";
  const left = w.calls && n > 0 ? `, ${w.calls.withMessage} left a message` : "";
  return `Missed calls we caught (last 7 days): ${n}${left}`;
}

export async function sendWeeklySummary(ctx: AppContext, accountId: string, weekKey: string): Promise<void> {
  const account = await getAccount(ctx, accountId);
  if (!account || !isServiceable(account)) return;
  const already = await ctx.db.query(`SELECT 1 FROM weekly_summaries WHERE account_id = $1 AND week_key = $2`, [accountId, weekKey]);
  if (already.rowCount) return;
  const token = await googleAccessToken(ctx, account);
  const week = await computeWeek(ctx, account, token);
  const { text, email } = formatSummary(week);
  await ctx.db.tx(async (t) => {
    const ins = await t.query(`INSERT INTO weekly_summaries (account_id, week_key, sent_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [accountId, weekKey, ctx.clock.now()]);
    if (!ins.rowCount) return;
    await sendToOwner(ctx, account, { kind: "summary", body: text, emailText: email, containsApiContent: true, db: t });
  });
}

/**
 * One summary a second. Each takes about five Google calls (300 a minute allowed for all customers together)
 * and one long text (AT&T takes 75 a minute from a small campaign), so 500 owners in one time zone are done in
 * under ten minutes instead of failing together at 8:00.
 */
export const SUMMARY_SPACING_MS = 1000;

/** Called by the scheduler: queue a summary for every account whose local time is Monday after the send hour. */
export async function queueDueSummaries(ctx: AppContext): Promise<number> {
  const now = ctx.clock.now();
  const zones = await ctx.db.query<{ timezone: string }>(`SELECT DISTINCT timezone FROM accounts WHERE status = 'active'`);
  // By the owner's own week: at one instant it can be Monday in one zone and Sunday in another.
  const byWeek = new Map<string, string[]>();
  for (const { timezone } of zones.rows) {
    try {
      const lp = localParts(now, timezone);
      if (lp.weekday !== 1 || lp.hour < ctx.config.SUMMARY_LOCAL_HOUR) continue;
      const weekKey = isoWeekKey({ year: lp.year, month: lp.month, day: lp.day });
      byWeek.set(weekKey, [...(byWeek.get(weekKey) ?? []), timezone]);
    } catch (e) {
      ctx.log.error("summary scheduling failed", { timezone, error: (e as Error).message });
    }
  }
  let queued = 0;
  for (const [weekKey, timezones] of byWeek) {
    const r = await ctx.db.query<Account>(
      `SELECT a.* FROM accounts a WHERE a.status = 'active' AND a.timezone = ANY($1::text[])
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'summary:' || a.id || ':' || $2 AND j.status <> 'failed')
       ORDER BY a.created_at, a.id`,
      [timezones, weekKey],
    );
    queued += await enqueueForAccounts(
      ctx,
      "summary.send",
      r.rows.filter(isServiceable).map((a) => ({ payload: { accountId: a.id, weekKey }, dedupeKey: `summary:${a.id}:${weekKey}` })),
      { spacingMs: SUMMARY_SPACING_MS, priority: PRIORITY.bulk },
    );
  }
  return queued;
}
