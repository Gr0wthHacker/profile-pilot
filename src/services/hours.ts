import type { GoogleProfile, GoogleSpecialHours, GoogleTimeOfDay } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import { RetryAfterError } from "../lib/http.js";
import { changeText, commandDates, dayText, HOLIDAYS, HOURS_HOWTO, type HoursChange, parseHours, type Today, weekdayOf } from "../lib/hours-parse.js";
import { catchUpWord, isNo, isSkip, isSkipAll, isTapback, isYes } from "../lib/replies.js";
import { reviewerShortName, toSmsText } from "../lib/text.js";
import { addDays, compareDate, DAY, HOUR, isoDate, type LocalDate, localParts, nextSendableTime, shortDate } from "../lib/time.js";
import { enqueue, type Job } from "../queue/queue.js";
import { type Account, getAccount, GoogleDisconnectedError, googleAccessToken, isServiceable, recordConsent, requireAccount } from "./accounts.js";
import { sendToOwner } from "./messaging.js";
import { attachCaptionToRecentPhoto } from "./photos.js";
import { hitRateLimit } from "./ratelimit.js";

/**
 * HOURS: "closed Friday" → we read the profile, text back exactly what will change with real dates →
 * YES merges it into the special hours already there → a text says what was posted.
 *
 * An hours question and a review draft can both be waiting. One rule decides what YES means: it answers
 * the last question we texted. The older question can't be answered until we have asked it again, and
 * every confirmation says which thing was done.
 */
type HoursRequest = {
  id: string;
  account_id: string;
  source: "owner" | "holiday";
  change: HoursChange;
  status: "checking" | "awaiting" | "approved" | "posting" | "posted" | "declined" | "superseded" | "expired" | "failed";
  prompt_text: string | null;
  created_at: Date;
  asked_at: Date | null;
  yielded_at: Date | null;
  asks: number;
  expires_at: Date | null;
  finished_at: Date | null;
};
type WaitingDraft = { id: string; review_name: string; prompted_at: Date | null; pending_edit: string | null; yes_confirm_asked_at: Date | null };

/** A YES this soon after a newer question went out may have been typed for the one before it. */
const CROSSED_MS = 90_000;
/** A second YES this soon after a change was posted is most likely the same YES sent twice. */
const REPEAT_MS = 20_000;
/** How long after a review is decided we come back to an hours question it overtook. */
const REMIND_AFTER_MS = 60_000;
/** Another change to the same profile is given this long to finish: both rewrite the whole list. */
const POSTING_LOCK_MS = 2 * 60_000;

export function localToday(ctx: AppContext, account: Pick<Account, "timezone">): Today {
  const p = localParts(ctx.clock.now(), account.timezone);
  return { year: p.year, month: p.month, day: p.day, weekday: p.weekday };
}
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------- Reading what the owner texted ----------

/**
 * Handles a text that is about hours: a new command, or the answer to an hours question that is on top.
 * Returns null when the text is for something else (a review draft, a caption, nothing).
 * `unsure`: their yes or no came straight after a text that wasn't a question, so it may not be about this.
 */
export async function handleHoursText(ctx: AppContext, account: Account, text: string, messageId: string | null, unsure = false): Promise<"hours" | "photo" | null> {
  const info = async (body: string, containsApiContent = false) => {
    await sendToOwner(ctx, account, { kind: "info", body, containsApiContent });
    return "hours" as const;
  };
  const words = text.toLowerCase().replace(/[^a-z\s]/g, "").replace(/\s+/g, " ").trim();
  const toggle = /^holidays?(?: (?:texts?|questions?|reminders?))? (on|off)$/.exec(words);
  if (toggle || /^(?:stop|no more) holiday (?:texts?|questions?|reminders?)$/.test(words)) return setHolidayPrompts(ctx, account, toggle?.[1] === "on");
  if (/^(?:hours|my hours|holiday hours|(?:change|set|update) (?:my |our )?hours)$/.test(words)) return info(HOURS_HOWTO);

  const today = localToday(ctx, account);
  const draft = await waitingDraft(ctx, account.id);
  const parsed = parseHours(text, today);
  if (parsed?.ok) return startRequest(ctx, account, parsed.change);
  if (parsed?.problem) return info(parsed.problem);
  // Half-readable, like "closed early Friday". With a draft waiting it may be their own reply, which is read back anyway.
  if (parsed && !draft) return explainHours(ctx, account, "I couldn't tell which day or times you mean.");

  // Words that are only ever about reviews, whatever else is waiting.
  if (catchUpWord(text) || (isSkipAll(text) && (await reviewsInLine(ctx, account.id)))) return null;

  const yes = isYes(text);
  const no = isNo(text) || isSkip(text);
  const req = await openRequest(ctx, account.id);
  if (!req) return yes ? repeatedOrLateYes(ctx, account, draft) : null;
  if (req.status === "checking") return yes ? info("One moment, I'm still checking your profile. I'll text you what will change, then you can reply YES.") : null;

  const overtaken = req.yielded_at !== null || (await promptedSince(ctx, account.id, req.asked_at!));
  if (draft && overtaken) {
    const crossed = yes && !req.yielded_at && !draft.pending_edit && !draft.yes_confirm_asked_at && draft.prompted_at && ctx.clock.now().getTime() - draft.prompted_at.getTime() < CROSSED_MS;
    if (crossed) return checkDraftYes(ctx, account, draft);
    // The review takes this one. Once it's settled, come back to the hours.
    if (yes || no) await enqueue(ctx, "hours.remind", { accountId: account.id, attempt: 1 }, { runAt: new Date(ctx.clock.now().getTime() + REMIND_AFTER_MS) });
    return null;
  }

  if (unsure) {
    await askAgain(ctx, account, req);
    return "hours";
  }
  const answer = req.source === "holiday" ? holidayAnswer(words) : null;
  if (yes || answer === "closed") {
    // A YES seconds after a holiday question, with a draft waiting, was most likely typed for the draft.
    const forDraft = yes && draft && req.source === "holiday" && req.asks === 1 && ctx.clock.now().getTime() - req.asked_at!.getTime() < CROSSED_MS;
    if (overtaken || forDraft) {
      await askAgain(ctx, account, req); // they last read about a review: show them what this YES would post
      return "hours";
    }
    return approve(ctx, account, req, messageId);
  }
  if (no || answer === "open") return decline(ctx, account, req);
  if (isTapback(text)) return info("Reactions don't come through as a reply. Text YES to change your hours, or NO to leave them.");
  if (await attachCaptionToRecentPhoto(ctx, account, text)) return "photo";
  if (draft) {
    // Their own wording for the review: that is what we'll be asking about next.
    await ctx.db.query(`UPDATE hours_requests SET yielded_at = $2 WHERE id = $1 AND status = 'awaiting'`, [req.id, ctx.clock.now()]);
    return null;
  }
  return info(`Reply YES to post this to Google: ${changeText(req.change, today)}. Reply NO to leave your hours alone, or text different days.`);
}

/** Nothing was changed, and how to ask. A few times a day at most: a phone's automatic "we're closed today" must not talk to us for ever. */
export async function explainHours(ctx: AppContext, account: Account, lead: string, after = ""): Promise<"hours"> {
  if (!(await hitRateLimit(ctx, `hours_howto:${account.id}`, 5, DAY))) await sendToOwner(ctx, account, { kind: "info", body: `${lead} ${HOURS_HOWTO}${after}` });
  return "hours";
}

/** "Are you closed?" gets answered in words as often as with YES. */
function holidayAnswer(words: string): "closed" | "open" | null {
  if (/^(?:yes |yep |yeah )?(?:we ?(?:re|are|will be|ll be) |im |i am )?(?:closed|closing|off)(?: that day)?$/.test(words)) return "closed";
  if (/^(?:no |nope )?(?:we ?(?:re|are|will be|ll be) |im |i am )?(?:open|working)(?: that day)?$/.test(words)) return "open";
  return null;
}

async function setHolidayPrompts(ctx: AppContext, account: Account, on: boolean): Promise<"hours"> {
  await inTx(ctx, async (tc) => {
    await tc.db.query(`UPDATE accounts SET holiday_prompts_off_at = $2 WHERE id = $1`, [account.id, on ? null : ctx.clock.now()]);
    // Turning them off is also the answer to the one that's waiting.
    if (!on) await tc.db.query(`UPDATE hours_requests SET status = 'declined', decided_at = $2 WHERE account_id = $1 AND source = 'holiday' AND status = 'awaiting'`, [account.id, ctx.clock.now()]);
    await sendToOwner(tc, account, {
      kind: "info",
      body: on ? "Holiday questions are on. I'll ask about 10 days before each main holiday whether you're closed." : "OK, no more holiday questions. You can still text me things like: closed Dec 25. Text HOLIDAYS ON to turn them back on.",
    });
  });
  return "hours";
}

// ---------- What is waiting ----------

async function waitingDraft(ctx: AppContext, accountId: string): Promise<WaitingDraft | null> {
  const r = await ctx.db.query<WaitingDraft>(`SELECT id, review_name, prompted_at, pending_edit, yes_confirm_asked_at FROM review_drafts WHERE account_id = $1 AND status = 'awaiting' LIMIT 1`, [accountId]);
  return r.rows[0] ?? null;
}

async function reviewsInLine(ctx: AppContext, accountId: string): Promise<boolean> {
  return (await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status IN ('queued', 'awaiting') LIMIT 1`, [accountId])).rowCount > 0;
}

/** The hours question being checked or waiting on the owner. One past its time is closed here, so nothing has to run for it. */
async function openRequest(ctx: AppContext, accountId: string): Promise<HoursRequest | null> {
  const now = ctx.clock.now();
  await ctx.db.query(
    `UPDATE hours_requests SET status = 'expired', decided_at = expires_at WHERE account_id = $1 AND status = 'awaiting' AND expires_at <= $2`,
    [accountId, now],
  );
  // A check whose job died can't hold up the next command forever.
  const r = await ctx.db.query<HoursRequest>(
    `SELECT * FROM hours_requests WHERE account_id = $1 AND (status = 'awaiting' OR (status = 'checking' AND created_at > $2)) LIMIT 1`,
    [accountId, new Date(now.getTime() - 10 * 60_000)],
  );
  return r.rows[0] ?? null;
}

/** The hours question their next YES or NO would answer, in words for "still waiting", or null. */
export async function hoursOnTop(ctx: AppContext, account: Account): Promise<{ what: string; until: Date; again: () => Promise<void> } | null> {
  const req = await openRequest(ctx, account.id);
  if (!req || req.status !== "awaiting" || !req.asked_at || req.yielded_at || (await promptedSince(ctx, account.id, req.asked_at))) return null;
  return { what: changeText(req.change, localToday(ctx, account)), until: req.expires_at!, again: () => askAgain(ctx, account, req) };
}

/** Whether a review draft was texted after this moment: it is then the newer question, or was. */
async function promptedSince(ctx: AppContext, accountId: string, since: Date): Promise<boolean> {
  const r = await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND prompted_at > $2 LIMIT 1`, [accountId, since]);
  return r.rowCount > 0;
}

async function reviewer(ctx: AppContext, accountId: string, reviewName: string): Promise<string> {
  const r = await ctx.db.query<{ name: string | null }>(`SELECT data->>'reviewerName' AS name FROM api_content WHERE account_id = $1 AND kind = 'review' AND ref = $2`, [accountId, reviewName]);
  return reviewerShortName(r.rows[0]?.name ?? "");
}

/** After an hours answer, YES goes back to meaning the review draft: say so in the same text. Not when they have asked for another change since. */
async function draftReminder(ctx: AppContext, accountId: string, requestId: string): Promise<string> {
  const draft = await waitingDraft(ctx, accountId);
  if (!draft) return "";
  if ((await ctx.db.query(`SELECT 1 FROM hours_requests WHERE account_id = $1 AND id <> $2 AND status IN ('checking', 'awaiting') LIMIT 1`, [accountId, requestId])).rowCount) return "";
  return `\n\nThe reply to ${await reviewer(ctx, accountId, draft.review_name)}'s review is still waiting. Reply YES to post that one, or SKIP.`;
}

/** Whether the owner was asked about hours after the draft that is waiting: this change, or one it replaced. */
async function hoursAskedSinceDraft(ctx: AppContext, accountId: string): Promise<boolean> {
  const r = await ctx.db.query(`SELECT 1 FROM review_drafts d JOIN hours_requests h ON h.account_id = d.account_id AND h.asked_at > d.prompted_at WHERE d.account_id = $1 AND d.status = 'awaiting' LIMIT 1`, [accountId]);
  return r.rowCount > 0;
}

async function checkDraftYes(ctx: AppContext, account: Account, draft: WaitingDraft): Promise<"hours"> {
  // Same flag reviews.ts uses for a YES that crossed with a new draft, so the next YES posts it.
  await ctx.db.query(`UPDATE review_drafts SET yes_confirm_asked_at = $2 WHERE id = $1`, [draft.id, ctx.clock.now()]);
  const who = await reviewer(ctx, account.id, draft.review_name);
  await sendToOwner(ctx, account, { kind: "info", body: `Just checking: post the draft reply to ${who}'s review? Reply YES again to post it. Your hours are separate.`, containsApiContent: true });
  return "hours";
}

/** A YES with no hours question open: a repeat of one we're acting on, or one that came too late. */
async function repeatedOrLateYes(ctx: AppContext, account: Account, draft: WaitingDraft | null): Promise<"hours" | null> {
  const now = ctx.clock.now().getTime();
  const r = await ctx.db.query<HoursRequest & { decided_at: Date }>(`SELECT * FROM hours_requests WHERE account_id = $1 AND decided_at IS NOT NULL ORDER BY decided_at DESC LIMIT 1`, [account.id]);
  const last = r.rows[0];
  if (!last) return null;
  if (last.status === "approved" || last.status === "posting") {
    await sendToOwner(ctx, account, { kind: "info", body: `Got it, I'm posting this now: ${changeText(last.change, localToday(ctx, account))}. I'll text you when it's done.` });
    return "hours";
  }
  if (draft) return last.status === "posted" && now - last.finished_at!.getTime() < REPEAT_MS && !draft.yes_confirm_asked_at ? checkDraftYes(ctx, account, draft) : null;
  if (last.status === "expired" && now - last.decided_at.getTime() < DAY) {
    // A review draft that ran out later than this is what the YES is about: it gets asked again.
    if ((await ctx.db.query(`SELECT 1 FROM review_drafts WHERE account_id = $1 AND status = 'expired' AND decision = 'timeout' AND decided_at > $2 LIMIT 1`, [account.id, last.decided_at])).rowCount) return null;
    await sendToOwner(ctx, account, { kind: "info", body: `That question about your hours ran out, so nothing was changed. Text me the days again if you still want it.` });
    // Said once: the next YES is about something else.
    await ctx.db.query(`UPDATE hours_requests SET status = 'superseded' WHERE id = $1`, [last.id]);
    return "hours";
  }
  return null;
}

// ---------- Asking ----------

async function startRequest(ctx: AppContext, account: Account, change: HoursChange): Promise<"hours"> {
  await inTx(ctx, async (tc) => {
    await tc.db.query(`SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [account.id]); // two commands at once: the second replaces the first
    await tc.db.query(`UPDATE hours_requests SET status = 'superseded', finished_at = $2 WHERE account_id = $1 AND status IN ('checking', 'awaiting')`, [account.id, ctx.clock.now()]);
    const r = await tc.db.query<{ id: string }>(`INSERT INTO hours_requests (account_id, source, change, status, created_at) VALUES ($1, 'owner', $2::jsonb, 'checking', $3) RETURNING id`, [account.id, JSON.stringify(change), ctx.clock.now()]);
    await enqueue(tc, "hours.ask", { accountId: account.id, requestId: r.rows[0]!.id }, { maxAttempts: 3 });
  });
  return "hours";
}

async function loadRequest(ctx: AppContext, id: string): Promise<HoursRequest | null> {
  const r = await ctx.db.query<HoursRequest>(`SELECT * FROM hours_requests WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

const minutes = (t: GoogleTimeOfDay | undefined) => (t?.hours ?? 0) * 60 + (t?.minutes ?? 0);
const NO_REGULAR = "Your Google profile has no regular hours yet, and Google needs those before one day can be different. Add them in the Google Maps app, then text me this again.";
const conflictText = (night: LocalDate) => {
  const next = addDays(night, 1);
  return `The hours for ${shortDate(night)} run past midnight into ${shortDate(next)}, and Google won't take both. Set ${shortDate(night)} to end by midnight first, like: open ${shortDate(night)} 5pm-12am.`;
};

/** Read the profile, check the change makes sense there, and text the question. */
export async function askHours(ctx: AppContext, requestId: string, job: Job): Promise<void> {
  const req = await loadRequest(ctx, requestId);
  if (!req || req.status !== "checking") return;
  const account = await requireAccount(ctx, req.account_id);
  const today = localToday(ctx, account);
  if (!isServiceable(account)) return finish(ctx, account, req, "failed", null, "account not active");
  let profile: GoogleProfile;
  try {
    profile = await ctx.adapters.google.getProfile(await googleAccessToken(ctx, account), account.google_location_id!);
  } catch (e) {
    if (e instanceof GoogleDisconnectedError) return finish(ctx, account, req, "failed", null, e.message); // they've just been texted how to reconnect
    if (job.attempts < job.max_attempts) throw e;
    return finish(ctx, account, req, "failed", "I couldn't reach Google just now, so I haven't changed your hours. Text me the days again in a little while.", (e as Error).message);
  }
  const plan = planChange(profile, req.change, today);
  if ("problem" in plan) return finish(ctx, account, req, "failed", plan.problem, "not asked");

  const waiting = await waitingDraft(ctx, account.id);
  const replaces = plan.replaces ? ` This replaces the special hours set for ${req.change.dates.length > 1 ? "those days" : "that day"}.` : "";
  const body = `${capital(changeText(req.change, today))}.${req.change.kind === "usual" ? "" : replaces} Post this to Google? Reply YES, or NO to leave your hours as they are.${waiting ? " We'll come back to your review draft after." : ""}`;
  await ask(ctx, account, req.id, body, "checking");
}

async function ask(ctx: AppContext, account: Account, requestId: string, body: string, from: "checking" | "awaiting"): Promise<void> {
  const now = ctx.clock.now();
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query(
      `UPDATE hours_requests SET status = 'awaiting', prompt_text = $2, asked_at = $3, yielded_at = NULL, asks = asks + 1, expires_at = COALESCE(expires_at, $4) WHERE id = $1 AND status = $5`,
      [requestId, toSmsText(body), now, new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR), from],
    );
    if (upd.rowCount) await sendToOwner(tc, account, { kind: "hours_question", body });
  });
}

const askAgain = (ctx: AppContext, account: Account, req: HoursRequest) =>
  ask(ctx, account, req.id, `Back to your hours: ${changeText(req.change, localToday(ctx, account))}. Post this to Google? Reply YES or NO.`, "awaiting");

/** An hours question that a review draft overtook: ask it again once the reviews are out of the way. */
export async function remindHours(ctx: AppContext, accountId: string, attempt: number): Promise<void> {
  const account = await getAccount(ctx, accountId);
  if (!account || !isServiceable(account)) return;
  const req = await openRequest(ctx, accountId);
  if (!req || req.status !== "awaiting" || req.asks >= 3) return;
  if (!req.yielded_at && !(await promptedSince(ctx, accountId, req.asked_at!))) return; // already asked again
  const busy = await ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts WHERE account_id = $1 AND (status IN ('awaiting', 'approved', 'posting') OR (status = 'queued' AND NOT catch_up))`, [accountId]);
  if (busy.rows.some((d) => d.status === "queued" || d.status === "awaiting")) return; // the answer to that one brings us back here
  if (busy.rowCount && attempt < 5) {
    await enqueue(ctx, "hours.remind", { accountId, attempt: attempt + 1 }, { runAt: new Date(ctx.clock.now().getTime() + REMIND_AFTER_MS) });
    return;
  }
  await askAgain(ctx, account, req);
}

/** Close a request and, when there is something to say, tell the owner. Commits together. */
async function finish(ctx: AppContext, account: Account, req: HoursRequest, status: "failed" | "expired", body: string | null, error: string): Promise<void> {
  const reminder = body && status === "failed" && (await hoursAskedSinceDraft(ctx, account.id)) ? await draftReminder(ctx, account.id, req.id) : "";
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query(
      `UPDATE hours_requests SET status = $2, error = $3, finished_at = $4 WHERE id = $1 AND status IN ('checking', 'awaiting', 'approved', 'posting')`,
      [req.id, status, error.slice(0, 500), ctx.clock.now()],
    );
    if (!upd.rowCount) return;
    if (body) await sendToOwner(tc, account, { kind: "hours_problem", body: body + reminder, containsApiContent: Boolean(reminder) });
    await enqueue(tc, "review.prompt_next", { accountId: account.id });
  });
}

// ---------- Deciding ----------

async function approve(ctx: AppContext, account: Account, req: HoursRequest, messageId: string | null): Promise<"hours"> {
  const today = localToday(ctx, account);
  if (compareDate(req.change.dates[req.change.dates.length - 1]!, today) < 0) {
    await finish(ctx, account, req, "expired", "That day has already passed, so I left your hours as they are.", "dates passed before the YES");
    return "hours";
  }
  // The approval, the record of exactly what they agreed to and the job that posts it commit together.
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query(`UPDATE hours_requests SET status = 'approved', decided_at = $2 WHERE id = $1 AND status = 'awaiting'`, [req.id, ctx.clock.now()]);
    if (!upd.rowCount) return;
    await recordConsent(tc, account.id, "hours_edit", true, req.prompt_text ?? "", messageId ? `message:${messageId}` : "sms");
    await enqueue(tc, "hours.post", { accountId: account.id, requestId: req.id });
  });
  return "hours";
}

async function decline(ctx: AppContext, account: Account, req: HoursRequest): Promise<"hours"> {
  const reminder = await draftReminder(ctx, account.id, req.id);
  const short = req.source === "holiday" ? ` If you're working short hours that day, text them like: open ${commandDates(req.change.dates, localToday(ctx, account))} 8am-12pm.` : "";
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query(`UPDATE hours_requests SET status = 'declined', decided_at = $2, finished_at = $2 WHERE id = $1 AND status = 'awaiting'`, [req.id, ctx.clock.now()]);
    if (!upd.rowCount) return;
    await sendToOwner(tc, account, { kind: "info", body: `OK, your hours on Google stay as they are.${short}${reminder}`, containsApiContent: Boolean(reminder) });
    await enqueue(tc, "review.prompt_next", { accountId: account.id });
  });
  return "hours";
}

// ---------- Working out the change ----------

const DAY_NAMES = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];
/** Whether the regular hours open on that day (or run right through it, when a week is written as one long period). */
export const opensOn = (p: GoogleProfile, d: LocalDate) =>
  p.regularHours.some((h) => {
    const from = DAY_NAMES.indexOf(h.openDay);
    const day = (weekdayOf(d) - from + 7) % 7;
    const end = ((DAY_NAMES.indexOf(h.closeDay) - from + 7) % 7) * 1440 + minutes(h.closeTime);
    return day === 0 || end >= (day + 1) * 1440;
  });

const tod = (m: number): GoogleTimeOfDay => ({ ...(m >= 60 ? { hours: Math.floor(m / 60) } : {}), ...(m % 60 ? { minutes: m % 60 } : {}) });

function periodFor(c: HoursChange, d: LocalDate): GoogleSpecialHours | null {
  const startDate = { year: d.year, month: d.month, day: d.day };
  if (c.kind === "usual") return null;
  if (c.kind === "closed") return { startDate, closed: true };
  const overnight = c.close > 1440;
  return { startDate, endDate: overnight ? addDays(d, 1) : startDate, openTime: tod(c.open), closeTime: tod(overnight ? c.close - 1440 : c.close) };
}

/** Start and end of a special period, in minutes since a fixed day. */
function span(p: GoogleSpecialHours): [number, number] {
  const day = (d: LocalDate) => (Date.UTC(d.year, d.month - 1, d.day) / DAY) * 1440;
  if (p.closed) return [day(p.startDate), day(p.startDate) + 1440];
  return [day(p.startDate) + minutes(p.openTime), day(p.endDate ?? p.startDate) + minutes(p.closeTime)];
}
const same = (a: GoogleSpecialHours[], b: GoogleSpecialHours[]) => {
  const key = (l: GoogleSpecialHours[]) => l.map((p) => `${Boolean(p.closed)}:${span(p).join("-")}`).sort().join("|");
  return key(a) === key(b);
};
const on = (d: LocalDate) => (p: GoogleSpecialHours) => isoDate(p.startDate) === isoDate(d);

/**
 * The full list of special hours to send. Google replaces the whole list on an update, so everything
 * already there for other days goes back exactly as Google gave it to us.
 */
export function mergeSpecialHours(existing: GoogleSpecialHours[], change: HoursChange, today: LocalDate): GoogleSpecialHours[] {
  const dates = change.dates.filter((d) => compareDate(d, today) >= 0);
  const kept = existing.filter((p) => !dates.some((d) => on(d)(p)));
  return [...kept, ...dates.map((d) => periodFor(change, d)).filter((p) => p !== null)];
}

function planChange(profile: GoogleProfile, change: HoursChange, today: LocalDate): { problem: string } | { periods: GoogleSpecialHours[]; replaces: boolean } {
  if (!profile.regularHours.length) return { problem: NO_REGULAR };
  if (profile.openStatus?.startsWith("CLOSED_")) {
    const how = profile.openStatus === "CLOSED_PERMANENTLY" ? "permanently" : "temporarily";
    return { problem: `Google has your profile marked ${how} closed, so single days don't show. Reopen it in the Google Maps app (Edit profile, then Hours), then text me again.` };
  }
  const existing = profile.specialHours;
  const had = change.dates.filter((d) => existing.some(on(d)));
  const periods = mergeSpecialHours(existing, change, today);
  if (change.kind === "usual") {
    const shut = change.dates[0]!;
    if (change.dates.every((d) => !opensOn(profile, d))) return { problem: `${dayText(shut, today)} is a day you're normally closed, so tell me the hours too, like: open ${shortDate(shut)} 8am-12pm.` };
    if (!had.length) return { problem: `You're already on your usual hours ${change.dates.length > 1 ? "those days" : `on ${dayText(change.dates[0]!, today)}`}, so there's nothing to change. For different hours, text them like: open ${shortDate(change.dates[0]!)} 8am-12pm.` };
  } else if (same(existing, periods)) {
    return { problem: `Google already has you ${changeText(change, today)}, so there's nothing to change.` };
  }
  // Late hours running into a day with hours of its own: Google refuses overlapping special hours.
  const sorted = periods.filter((p) => compareDate(p.startDate, addDays(today, -1)) >= 0).sort((a, b) => span(a)[0] - span(b)[0]);
  for (let i = 1; i < sorted.length; i++) {
    const [a, b] = [sorted[i - 1]!, sorted[i]!];
    const ours = change.dates.some((d) => on(d)(a) || on(d)(b));
    if (ours && !on(a.startDate)(b) && span(a)[1] > span(b)[0]) return { problem: conflictText(a.startDate) };
  }
  return { periods, replaces: had.length > 0 };
}

// ---------- Posting ----------

/** Google's error for a refused change, in the owner's words. Null for one worth retrying. */
function refusal(e: unknown): string | null {
  const { status, body = "" } = e as { status?: number; body?: string };
  if (!status || status < 400 || status >= 500 || [401, 408, 409, 429].includes(status)) return null;
  if (body.includes("SPECIAL_HOURS_SET_WITHOUT_REGULAR_HOURS")) return NO_REGULAR;
  if (body.includes("OVERLAPPED_SPECIAL_HOURS")) return "Google says those hours overlap with others on your profile, so nothing was changed. You can sort it out in the Google Maps app: Edit profile, then Hours.";
  if (body.includes("THROTTLED")) return "Google isn't taking changes to your hours right now, so nothing was changed. Text me the days again tomorrow.";
  return "Google didn't accept that change, so your hours are as they were. You can set it in the Google Maps app: Edit profile, then Hours.";
}

/** How to take a change back. "open Saturday" means the usual hours, so on days they never open the way back is "closed". */
function undoLine(profile: GoogleProfile, c: HoursChange, today: LocalDate): string {
  const neverOpen = c.dates.every((d) => !opensOn(profile, d));
  if (c.kind === "usual" || (neverOpen && c.kind === "closed")) return "";
  // We don't keep what was there before, so "undo" would promise too much where this replaced other special hours.
  if (!neverOpen && c.dates.some((d) => profile.specialHours.some(on(d)))) return ` To go back to your usual hours, text: open ${commandDates(c.dates, today)}.`;
  return ` To undo it, text: ${neverOpen ? "closed" : "open"} ${commandDates(c.dates, today)}.`;
}

export async function postHours(ctx: AppContext, requestId: string, job: Job): Promise<void> {
  const req = await loadRequest(ctx, requestId);
  if (!req || !["approved", "posting"].includes(req.status)) return;
  const account = await requireAccount(ctx, req.account_id);
  const today = localToday(ctx, account);
  const lost = "I've lost access to your Google profile, so your hours weren't changed. Once you've reconnected, text me the days again.";
  // Unlike an approved reply, a change of hours isn't kept for later: by then it may no longer be true.
  if (!isServiceable(account)) return finish(ctx, account, req, "failed", account.google_disconnected_at ? lost : null, "account not active");
  if (compareDate(req.change.dates[req.change.dates.length - 1]!, today) < 0) return finish(ctx, account, req, "expired", "That day has already passed, so I left your hours as they are.", "dates passed");

  // Each change rewrites the whole list, so two at once would undo each other.
  const claimed = await inTx(ctx, async (tc) => {
    await tc.db.query(`SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [account.id]);
    const other = await tc.db.query(`SELECT 1 FROM hours_requests WHERE account_id = $1 AND id <> $2 AND status = 'posting' AND posting_at > $3`, [account.id, req.id, new Date(ctx.clock.now().getTime() - POSTING_LOCK_MS)]);
    if (other.rowCount) return false;
    await tc.db.query(`UPDATE hours_requests SET status = 'posting', posting_at = $2 WHERE id = $1 AND status IN ('approved', 'posting')`, [req.id, ctx.clock.now()]);
    return true;
  });
  if (!claimed) throw new RetryAfterError("another hours change is being posted", job.attempts === 1 ? 10_000 : 60_000);

  let undo: string;
  try {
    const token = await googleAccessToken(ctx, account);
    const profile = await ctx.adapters.google.getProfile(token, account.google_location_id!);
    if (!profile.regularHours.length) return await finish(ctx, account, req, "failed", NO_REGULAR, "no regular hours");
    const periods = mergeSpecialHours(profile.specialHours, req.change, today);
    undo = undoLine(profile, req.change, today);
    // Already so: an earlier attempt got through and we lost the answer. Nothing to send twice.
    if (!same(profile.specialHours, periods)) await ctx.adapters.google.updateSpecialHours(token, account.google_location_id!, periods);
  } catch (e) {
    if (e instanceof GoogleDisconnectedError) return finish(ctx, account, req, "failed", lost, e.message);
    const refused = refusal(e);
    if (!refused && job.attempts < job.max_attempts) {
      await ctx.db.query(`UPDATE hours_requests SET status = 'approved' WHERE id = $1 AND status = 'posting'`, [req.id]); // let another change go first
      throw e;
    }
    return finish(ctx, account, req, "failed", refused ?? "Google kept returning an error, so I couldn't change your hours. You can set them in the Google Maps app: Edit profile, then Hours.", (e as Error).message);
  }

  const reminder = await draftReminder(ctx, account.id, req.id);
  const now = ctx.clock.now();
  await inTx(ctx, async (tc) => {
    const upd = await tc.db.query(`UPDATE hours_requests SET status = 'posted', finished_at = $2, error = NULL WHERE id = $1 AND status = 'posting'`, [req.id, now]);
    if (!upd.rowCount) return;
    // Google policy: every change gets its own notice.
    await sendToOwner(tc, account, { kind: "hours_changed", body: `Sent to Google: ${changeText(req.change, today)}. It usually shows within 10 minutes.${undo}${reminder}`, containsApiContent: Boolean(reminder) });
    await enqueue(tc, "review.prompt_next", { accountId: account.id });
    await enqueue(tc, "hours.check", { accountId: account.id, requestId: req.id, attempt: 1 }, { runAt: nextSendableTime(new Date(now.getTime() + HOUR), account.timezone), maxAttempts: 3 });
  });
}

/** Google reviews edits and can turn one down without telling us. Look an hour later, and once more the next day. */
export async function checkHours(ctx: AppContext, requestId: string, attempt: number): Promise<void> {
  const req = await loadRequest(ctx, requestId);
  if (!req || req.status !== "posted") return;
  const account = await requireAccount(ctx, req.account_id);
  if (!isServiceable(account)) return;
  const today = localToday(ctx, account);
  const dates = req.change.dates.filter((d) => compareDate(d, today) >= 0);
  const newer = await ctx.db.query(`SELECT 1 FROM hours_requests WHERE account_id = $1 AND status IN ('approved', 'posting', 'posted') AND decided_at > (SELECT decided_at FROM hours_requests WHERE id = $2) LIMIT 1`, [account.id, req.id]);
  if (!dates.length || newer.rowCount) return;
  const g = await ctx.adapters.google.getGoogleUpdated(await googleAccessToken(ctx, account), account.google_location_id!);
  if (g.pending.includes("specialHours")) {
    if (attempt < 2) await enqueue(ctx, "hours.check", { accountId: account.id, requestId, attempt: attempt + 1 }, { runAt: nextSendableTime(new Date(ctx.clock.now().getTime() + DAY), account.timezone), maxAttempts: 3 });
    return;
  }
  if (!g.differs.includes("specialHours")) return;
  const shown = g.profile.specialHours;
  if (dates.every((d) => same(shown.filter(on(d)), [periodFor(req.change, d)].filter((p) => p !== null)))) return; // some other day differs
  await sendToOwner(ctx, account, {
    kind: "hours_problem",
    body: `Google isn't showing the hours change you made (${changeText(req.change, today)}). Please check it in the Google Maps app: Edit profile, then Hours.`,
    once: `hours_not_shown:${req.id}`,
  });
}

// ---------- Holidays ----------

const ASK_FROM_DAYS = 10;
/** Later than this it's too late to be useful. */
const ASK_UNTIL_DAYS = 2;
/** With a review draft waiting we hold off, until this close to the day. */
const ASK_REGARDLESS_DAYS = 5;

/** Called from the daily profile check with the profile it has just read. Returns true if the owner was asked. */
export async function askAboutHoliday(ctx: AppContext, account: Account, profile: GoogleProfile): Promise<boolean> {
  if (account.holiday_prompts_off_at || !profile.regularHours.length || profile.openStatus?.startsWith("CLOSED_")) return false;
  const today = localToday(ctx, account);
  for (let days = ASK_UNTIL_DAYS; days <= ASK_FROM_DAYS; days++) {
    const date = addDays(today, days);
    const holiday = HOLIDAYS.find((h) => isoDate(h.on(date.year)) === isoDate(date));
    if (!holiday || !opensOn(profile, date) || profile.specialHours.some(on(date))) continue;
    const once = `holiday:${holiday.key}:${date.year}`;
    if ((await ctx.db.query(`SELECT 1 FROM messages WHERE account_id = $1 AND dedupe_key = $2`, [account.id, once])).rowCount) continue;
    if (await openRequest(ctx, account.id)) return false; // never talk over a question they started
    if (days > ASK_REGARDLESS_DAYS && (await waitingDraft(ctx, account.id))) return false;
    const change: HoursChange = { kind: "closed", dates: [date] };
    const which = holiday.key === "july_4" ? `July 4 is a ${dayText(date, today).split(",")[0]}` : `${holiday.name} is ${dayText(date, today)}`;
    const body = `${which}. Are you closed? Reply YES and I'll show you closed on Google that day, or NO if you're open. Text HOLIDAYS OFF to stop these.`;
    const now = ctx.clock.now();
    return inTx(ctx, async (tc) => {
      await tc.db.query(`SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [account.id]);
      if (await openRequest(tc, account.id)) return false;
      if (!(await sendToOwner(tc, account, { kind: "hours_question", body, once }))) return false;
      await tc.db.query(`UPDATE hours_requests SET status = 'superseded' WHERE account_id = $1 AND status = 'checking'`, [account.id]); // one whose job died
      await tc.db.query(
        `INSERT INTO hours_requests (account_id, source, change, status, prompt_text, created_at, asked_at, asks, expires_at) VALUES ($1, 'holiday', $2::jsonb, 'awaiting', $3, $4, $4, 1, $5)`,
        [account.id, JSON.stringify(change), toSmsText(body), now, new Date(now.getTime() + ctx.config.APPROVAL_WINDOW_HOURS * HOUR)],
      );
      return true;
    });
  }
  return false;
}
