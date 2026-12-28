import { SendRejectedError } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { compareDate, DAY, isoDate, type LocalDate, localParts, longDate, shortDate } from "../lib/time.js";
import { enqueue, enqueueForAccounts, type Job, PRIORITY } from "../queue/queue.js";
import { firstName, getAccount } from "./accounts.js";
import { companyLines } from "./billing.js";
import { emailIsDead } from "./delivery.js";

/**
 * The notice our terms promise before a price or the terms change: an operator writes it once, reads a test of
 * it, and sends it to everyone with a running plan (or one plan's customers). Email only, so it reaches people who
 * take no texts, and one each. What went, to whom, where and when is kept in announcement_sends.
 *
 * Never twice: a row says "sending" before the email provider is called. If the answer never came (a crash, a
 * timeout) the next try first asks the provider whether it has that email already.
 */

/** Days between the email and the day the change starts. The terms page promises the same number. */
export const NOTICE_DAYS = 30;
const MAX_DAYS_AHEAD = 730;
const MAX_SUBJECT = 120;
const MAX_BODY = 5000;
/** The operator's own calendar, as everywhere in the console. */
const ZONE = "America/New_York";
/** A few a second: a small server's worth, and the everyday mail keeps moving. */
const SPACING_MS = 250;
const TRIES = 6;
/** A bounce this soon after a notice is about that notice. */
const BOUNCE_WINDOW_MS = 4 * DAY;

export const AUDIENCES = { all: "Everyone with a running plan", pilot: "Pilot customers only", calls: "Pilot + Calls customers only" } as const;
export type Audience = keyof typeof AUDIENCES;
export const isAudience = (s: string): s is Audience => Object.hasOwn(AUDIENCES, s);

export type Announcement = {
  id: string;
  created_at: Date;
  created_by: string;
  subject: string;
  body: string;
  audience: Audience;
  /** YYYY-MM-DD */
  effective_on: string;
  tested_at: Date | null;
  sent_at: Date | null;
  sent_by: string | null;
};
export type AnnouncementInput = { subject: string; body: string; audience: string; effectiveOn: string };

const COLUMNS = `id, created_at, created_by, subject, body, audience, to_char(effective_on, 'YYYY-MM-DD') AS effective_on, tested_at, sent_at, sent_by`;

/** A trial counts: it turns into the plan. Someone whose account is already closing has nothing coming to them. */
const RUNNING = `a.status IN ('pending', 'active') AND a.offboard_at IS NULL AND a.stripe_subscription_id IS NOT NULL AND a.billing_status IN ('trialing', 'active', 'past_due', 'unpaid', 'paused')`;

function parseDay(s: string): LocalDate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const d = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  return isoDate(localParts(new Date(Date.UTC(d.year, d.month - 1, d.day, 12)), "UTC")) === s.trim() ? d : null;
}

const dayNumber = (d: LocalDate) => Date.UTC(d.year, d.month - 1, d.day) / DAY;
const today = (ctx: AppContext) => localParts(ctx.clock.now(), ZONE);

function dateProblem(ctx: AppContext, effectiveOn: string): string | null {
  const day = parseDay(effectiveOn);
  if (!day) return "Give the day it starts, like 2027-03-01.";
  const ahead = dayNumber(day) - dayNumber(today(ctx));
  if (ahead < NOTICE_DAYS) return `It has to start at least ${NOTICE_DAYS} days from today, as our terms promise. The earliest day is ${earliestDay(ctx)}.`;
  return ahead > MAX_DAYS_AHEAD ? "That is more than two years away." : null;
}

/** The first day a change may start if the notice goes today: YYYY-MM-DD. */
export function earliestDay(ctx: AppContext): string {
  const t = today(ctx);
  return isoDate(localParts(new Date(Date.UTC(t.year, t.month - 1, t.day + NOTICE_DAYS, 12)), "UTC"));
}

type Clean = { subject: string; body: string; audience: Audience; effectiveOn: string };
export function checkInput(ctx: AppContext, i: AnnouncementInput): { problem: string } | { clean: Clean } {
  const subject = i.subject.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const body = i.body.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim();
  if (subject.length < 4) return { problem: "Write a subject." };
  if (subject.length > MAX_SUBJECT) return { problem: `Keep the subject under ${MAX_SUBJECT} characters.` };
  if (body.length < 20) return { problem: "Write the message: what changes, and what it means for them." };
  if (body.length > MAX_BODY) return { problem: `Keep the message under ${MAX_BODY} characters.` };
  if (!isAudience(i.audience)) return { problem: "Pick who gets it: all, pilot or calls." };
  const problem = dateProblem(ctx, i.effectiveOn);
  return problem ? { problem } : { clean: { subject, body, audience: i.audience, effectiveOn: i.effectiveOn.trim() } };
}

export async function getAnnouncement(ctx: AppContext, id: string, db: Db = ctx.db): Promise<Announcement | null> {
  return (await db.query<Announcement>(`SELECT ${COLUMNS} FROM announcements WHERE id = $1`, [id])).rows[0] ?? null;
}

export async function listAnnouncements(ctx: AppContext, limit = 50): Promise<Announcement[]> {
  return (await ctx.db.query<Announcement>(`SELECT ${COLUMNS} FROM announcements ORDER BY created_at DESC LIMIT $1`, [limit])).rows;
}

export async function saveAnnouncement(ctx: AppContext, operator: string, c: Clean, id?: string): Promise<string | null> {
  const values = [c.subject, c.body, c.audience, c.effectiveOn];
  // Any change to the words needs a new test before it can go.
  const r = id
    ? await ctx.db.query<{ id: string }>(`UPDATE announcements SET subject = $2, body = $3, audience = $4, effective_on = $5, tested_at = NULL WHERE id = $1 AND sent_at IS NULL RETURNING id`, [id, ...values])
    : await ctx.db.tx(async (t) => {
        // The button pressed twice makes one notice, or half of the pair would sit in the list looking unsent.
        await t.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`ops_notice:${operator}`]);
        const same = await t.query<{ id: string }>(
          `SELECT id FROM announcements WHERE created_by = $1 AND created_at > $2 AND sent_at IS NULL AND subject = $3 AND body = $4 AND audience = $5 AND effective_on = $6::date LIMIT 1`,
          [operator, new Date(ctx.clock.now().getTime() - 60_000), ...values],
        );
        return same.rows[0] ? same : t.query<{ id: string }>(`INSERT INTO announcements (created_at, created_by, subject, body, audience, effective_on) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [ctx.clock.now(), operator, ...values]);
      });
  return r.rows[0]?.id ?? null;
}

/** What one customer reads: the operator's words, then the date, the way out and who to ask, which every notice needs. */
export function announcementEmail(ctx: AppContext, n: Pick<Announcement, "subject" | "body" | "effective_on">, name: string): { subject: string; text: string } {
  const c = ctx.config;
  return {
    subject: n.subject,
    text:
      `Hi ${name},\n\n${n.body}\n\nThis starts on ${longDate(parseDay(n.effective_on)!)}. If you don't agree, you can cancel before then at ${c.PUBLIC_BASE_URL}/account/cancel. If you're signed out, we'll email you a sign-in link first.\n\n` +
      `Questions? Write to ${c.SUPPORT_EMAIL}. ${c.SUPPORT_HOURS_TEXT}\n\nProfile Pilot${companyLines(ctx)}`,
  };
}

type Waiting = { account_id: string; round: number };
const jobKey = (id: string, accountId: string, round: number) => `announcement:${id}:${accountId}:${round}`;

/**
 * Who would get it if it were sent now. The first time that is everyone in the audience. After that it is
 * whoever joined since, was leaving then and stayed, and whoever it didn't reach: gave up on, or bounced and has a
 * working address again.
 */
export async function waitingFor(ctx: AppContext, n: Announcement, db: Db = ctx.db): Promise<Waiting[]> {
  const r = await db.query<Waiting>(
    `SELECT a.id AS account_id, CASE WHEN s.status IN ('bounced', 'left') THEN s.round + 1 ELSE COALESCE(s.round, 1) END AS round
     FROM accounts a LEFT JOIN announcement_sends s ON s.announcement_id = $1 AND s.account_id = a.id
     WHERE ${RUNNING} AND ($2 = 'all' OR a.plan = $2)
       AND (s.account_id IS NULL OR s.status IN ('failed', 'left') OR (s.status = 'bounced' AND a.email_failed_address IS DISTINCT FROM lower(a.email))
            -- cut off for good: its job is gone or gave up without saying so here
            OR (s.status IN ('queued', 'sending') AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'announcement:' || s.announcement_id || ':' || s.account_id || ':' || s.round AND j.status IN ('queued', 'running'))))
     ORDER BY a.created_at, a.id`,
    [n.id, n.audience],
  );
  return r.rows;
}

/** What to type to send it to this many. The number makes sure the operator has seen it. */
export const confirmWords = (n: number): string => `SEND ${n}`;

/** Why it can't go right now, or null. A second round to late joiners and mended addresses is allowed until the change starts. */
export function sendProblem(ctx: AppContext, n: Announcement, people: number): string | null {
  if (!n.tested_at) return "Send yourself a test first and read it.";
  const day = parseDay(n.effective_on)!;
  const problem = n.sent_at ? (compareDate(day, today(ctx)) <= 0 ? "The change has already started, so it is too late for this notice." : null) : dateProblem(ctx, n.effective_on);
  return problem ?? (people ? null : n.sent_at ? "Everyone it can reach has it." : "Nobody in that group has a running plan.");
}

/** Queue it, everyone in one transaction: either the whole list is on its way or none of it. */
export async function sendToCustomers(ctx: AppContext, id: string, operator: string, typed: string): Promise<{ ok: boolean; message: string }> {
  const now = ctx.clock.now();
  return ctx.db.tx(async (t) => {
    await t.query(`SELECT id FROM announcements WHERE id = $1 FOR UPDATE`, [id]); // the button pressed twice
    const n = await getAnnouncement(ctx, id, t);
    if (!n) return { ok: false, message: "There is no such notice." };
    const list = await waitingFor(ctx, n, t);
    const problem = sendProblem(ctx, n, list.length);
    if (problem) return { ok: false, message: problem };
    if (typed.trim().replace(/\s+/g, " ").toUpperCase() !== confirmWords(list.length)) return { ok: false, message: `Type ${confirmWords(list.length)} to send it to ${people(list.length)}.` };
    await t.query(
      `INSERT INTO announcement_sends (announcement_id, account_id, status, round, queued_at)
       SELECT $1, x.id, 'queued', x.round, $4 FROM unnest($2::uuid[], $3::int[]) AS x(id, round)
       ON CONFLICT (announcement_id, account_id) DO UPDATE SET round = EXCLUDED.round, queued_at = EXCLUDED.queued_at, error = NULL,
         -- one that was cut off may have gone after all: "sending" has the job ask before it sends again
         status = CASE WHEN announcement_sends.status IN ('failed', 'sending') THEN 'sending' ELSE 'queued' END`,
      [id, list.map((w) => w.account_id), list.map((w) => w.round), now],
    );
    await enqueueForAccounts(
      { ...ctx, db: t },
      "announcement.send",
      list.map((w) => ({ payload: { accountId: w.account_id, announcementId: id }, dedupeKey: jobKey(id, w.account_id, w.round) })),
      { spacingMs: SPACING_MS, priority: PRIORITY.bulk, maxAttempts: TRIES },
    );
    await t.query(`UPDATE announcements SET sent_at = COALESCE(sent_at, $2), sent_by = COALESCE(sent_by, $3) WHERE id = $1`, [id, now, operator]);
    return { ok: true, message: `On its way to ${people(list.length)}. This page shows how it goes.` };
  });
}

export const people = (n: number): string => `${n} ${n === 1 ? "customer" : "customers"}`;

/** The job for one customer. */
export async function sendAnnouncement(ctx: AppContext, announcementId: string, accountId: string, job: Pick<Job, "attempts" | "max_attempts">): Promise<void> {
  const s = (await ctx.db.query<{ status: string; round: number }>(`SELECT status, round FROM announcement_sends WHERE announcement_id = $1 AND account_id = $2`, [announcementId, accountId])).rows[0];
  const n = await getAnnouncement(ctx, announcementId);
  if (!n || !s || !["queued", "sending", "failed"].includes(s.status)) return;
  const mark = (status: string, more: { sentAt?: Date; error?: string; email?: string } = {}) =>
    ctx.db.query(`UPDATE announcement_sends SET status = $3, sent_at = COALESCE($4, sent_at), error = $5, email = COALESCE($6, email) WHERE announcement_id = $1 AND account_id = $2`, [
      announcementId,
      accountId,
      status,
      more.sentAt ?? null,
      more.error ?? null,
      more.email ?? null,
    ]);
  const ref = `${announcementId}:${accountId}:${s.round}`;
  // An earlier try never heard back. Asking costs a second; a second copy of a notice looks like a mistake.
  if (s.status !== "queued" && (await ctx.adapters.email.noticeWasSent(ref))) {
    await mark("sent", { sentAt: ctx.clock.now() });
    return;
  }
  const a = await getAccount(ctx, accountId);
  if (!a || !["pending", "active"].includes(a.status) || a.offboard_at) {
    await mark("left");
    return;
  }
  if (emailIsDead(a)) {
    await mark("bounced", { email: a.email, error: "our emails to this address come back" });
    return;
  }
  await mark("sending", { email: a.email });
  try {
    await ctx.adapters.email.send({ to: a.email, ...announcementEmail(ctx, n, firstName(a.owner_name)), notice: { ref } });
  } catch (e) {
    // Refused on the notices stream only: they may have unsubscribed from it, so the address itself isn't written off.
    if (e instanceof SendRejectedError && e.reason !== "sender") {
      await mark("bounced", { error: "the address bounced before, or they unsubscribed from notices" });
      return;
    }
    if (job.attempts >= job.max_attempts) await mark("failed", { error: "gave up after several tries" });
    throw e;
  }
  await mark("sent", { sentAt: ctx.clock.now() });
}

/** The operator's own copy, by the same road as the real one, so a wrong stream or address shows up here first. */
export async function sendTestAnnouncement(ctx: AppContext, id: string, to: string): Promise<void> {
  const n = await getAnnouncement(ctx, id);
  if (!n || !ctx.config.operatorEmails.includes(to)) return;
  const m = announcementEmail(ctx, n, "Maria");
  await ctx.adapters.email.send({ to, subject: `[Test] ${m.subject}`, text: m.text, notice: { ref: `test:${id}` } });
  await ctx.db.query(`UPDATE announcements SET tested_at = $2 WHERE id = $1 AND sent_at IS NULL AND subject = $3 AND body = $4 AND effective_on = $5`, [id, ctx.clock.now(), n.subject, n.body, n.effective_on]);
}

export async function queueTest(ctx: AppContext, id: string, to: string): Promise<{ ok: boolean; message: string }> {
  const address = to.trim().toLowerCase();
  if (!ctx.config.operatorEmails.includes(address)) return { ok: false, message: "A test goes only to an address in OPERATOR_EMAILS." };
  await enqueue(ctx, "announcement.test", { announcementId: id, to: address }, { maxAttempts: 3 });
  return { ok: true, message: `A test is on its way to ${address}. Read it, then come back here.` };
}

/** An address bounced for good: a notice sent to it in the last days didn't arrive. */
export async function noteBounce(ctx: AppContext, address: string): Promise<void> {
  await ctx.db.query(`UPDATE announcement_sends SET status = 'bounced', error = 'bounced' WHERE status = 'sent' AND lower(email) = $1 AND sent_at > $2`, [address, new Date(ctx.clock.now().getTime() - BOUNCE_WINDOW_MS)]);
}

export type Progress = {
  sent: number;
  waiting: number;
  left: number;
  /** Bounced, refused or given up on: someone has to reach them another way. */
  unreached: Array<{ account_id: string; name: string; email: string; why: string }>;
  rows: Array<{ account_id: string; name: string; email: string; status: string; sent_at: Date | null }>;
};

export async function progress(ctx: AppContext, id: string): Promise<Progress> {
  const r = await ctx.db.query<{ account_id: string; name: string | null; email: string | null; now_email: string | null; status: string; error: string | null; sent_at: Date | null; gone: boolean }>(
    `SELECT s.account_id, COALESCE(a.google_location_title, a.business_name, a.owner_name) AS name, s.email, a.email AS now_email, s.status, s.error, s.sent_at, COALESCE(a.status = 'deleted' OR a.offboard_at IS NOT NULL, true) AS gone
     FROM announcement_sends s LEFT JOIN accounts a ON a.id = s.account_id WHERE s.announcement_id = $1 ORDER BY s.sent_at NULLS FIRST, s.account_id`,
    [id],
  );
  const row = (x: (typeof r.rows)[number]) => ({ account_id: x.account_id, name: x.name ?? "a closed account", email: x.email ?? x.now_email ?? "" });
  // Someone who has left since doesn't need reaching.
  const lost = r.rows.filter((x) => ["bounced", "failed"].includes(x.status) && !x.gone);
  return {
    sent: r.rows.filter((x) => x.status === "sent").length,
    waiting: r.rows.filter((x) => ["queued", "sending"].includes(x.status)).length,
    left: r.rows.filter((x) => x.status === "left" || (["bounced", "failed"].includes(x.status) && x.gone)).length,
    unreached: lost.map((x) => ({ ...row(x), why: x.error ?? x.status })),
    rows: r.rows.map((x) => ({ ...row(x), status: x.status, sent_at: x.sent_at })),
  };
}

/** Notices still ahead of their date that people who joined or came back since have never been sent, for "Needs you". They signed up at the old price. */
export async function notSentYet(ctx: AppContext): Promise<Array<{ id: string; subject: string; n: number; starts: string }>> {
  const r = await ctx.db.query<Announcement>(`SELECT ${COLUMNS} FROM announcements WHERE sent_at IS NOT NULL AND effective_on > $1::date ORDER BY announcements.effective_on`, [isoDate(today(ctx))]);
  const out = [];
  for (const n of r.rows) {
    const waiting = (await waitingFor(ctx, n)).map((w) => w.account_id);
    if (!waiting.length) continue;
    const known = await ctx.db.query(`SELECT 1 FROM announcement_sends WHERE announcement_id = $1 AND account_id = ANY($2::uuid[]) AND status <> 'left'`, [n.id, waiting]); // those are in unreachedNotices, or on their way
    if (waiting.length > known.rowCount) out.push({ id: n.id, subject: n.subject, n: waiting.length - known.rowCount, starts: shortDate(parseDay(n.effective_on)!) });
  }
  return out;
}

/** Notices still ahead of their date that didn't reach someone, for "Needs you". */
export async function unreachedNotices(ctx: AppContext): Promise<Array<{ id: string; subject: string; n: number; sent_at: Date; starts: string }>> {
  const r = await ctx.db.query<{ id: string; subject: string; n: number; sent_at: Date; effective_on: string }>(
    `SELECT n.id, n.subject, count(*)::int AS n, n.sent_at, to_char(n.effective_on, 'YYYY-MM-DD') AS effective_on
     FROM announcements n JOIN announcement_sends s ON s.announcement_id = n.id JOIN accounts a ON a.id = s.account_id
     WHERE n.sent_at IS NOT NULL AND n.effective_on >= $1::date AND s.status IN ('bounced', 'failed') AND a.status IN ('pending', 'active') AND a.offboard_at IS NULL
     GROUP BY n.id ORDER BY n.effective_on`,
    [isoDate(today(ctx))],
  );
  return r.rows.map((x) => ({ id: x.id, subject: x.subject, n: Number(x.n), sent_at: x.sent_at, starts: shortDate(parseDay(x.effective_on)!) }));
}

