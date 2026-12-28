import { addDays, compareDate, isoDate, type LocalDate, shortDate } from "./time.js";

/**
 * Reading a texted change to one day's hours: "closed Friday", "closed Dec 24 to 26", "open Dec 24 8-12".
 *
 * Strict on purpose. The whole text has to be a command: "Closed deals fast, thanks!" is an owner's own
 * reply to a review, not an hours change. Anything we'd have to guess at is asked about instead, and
 * nothing here changes anything: the owner always sees the real dates and answers YES first.
 */
export type Today = LocalDate & { weekday: number };

export type HoursChange =
  | { kind: "closed"; dates: LocalDate[] }
  /** Back to the regular hours: any special hours for those days are taken off. */
  | { kind: "usual"; dates: LocalDate[] }
  /** Minutes after midnight. `close` is over 1440 when it is the next morning. */
  | { kind: "open"; dates: LocalDate[]; open: number; close: number };

export type HoursText =
  | { ok: true; change: HoursChange }
  /** Clearly about hours, but needs another word from the owner. */
  | { ok: false; problem: string }
  /** Starts like an hours change and names a day, but we can't read it. Only worth answering when nothing else is waiting. */
  | { ok: false; problem: null };

export const HOURS_HOWTO = "To change one day's hours, text it like: closed Dec 25, closed Dec 24 to 26, or open Dec 24 8am-12pm. I'll check with you before anything changes.";
/** Google Help: special hours are for closures of up to 6 days in a row; longer ones are marked "temporarily closed". */
export const MAX_DAYS_IN_A_ROW = 6;
const MAX_DATES = 12;

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAY = "sun(?:day)?|mon(?:day)?|tues?(?:day)?|wed(?:s|nesday)?|thu(?:rs?)?(?:day)?|fri(?:day)?|sat(?:urday)?";
const MONTH = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const MONTH_KEYS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const HOLIDAY = "new year'?s eve|new year'?s(?: day)?|memorial day|(?:the )?(?:4th|fourth) of july|independence day|labor day|thanksgiving(?: day)?|black friday|christmas eve|christmas(?: day)?|xmas";
const TOMORROW = "tomorrow|tomorow|tommorow|tommorrow|tmrw|tmw|tmr";
const DATE_WORD = new RegExp(`\\b(?:${WEEKDAY}|${MONTH}|${HOLIDAY}|${TOMORROW}|today|tonight|week|weekend|\\d{1,2}/\\d{1,2}|\\d{1,2}(?:st|nd|rd|th))\\b`);

export function weekdayOf(d: LocalDate): number {
  return new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
}
const daysBetween = (a: LocalDate, b: LocalDate) => Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86400_000);

// ---------- The main US holidays ----------

const nth = (year: number, month: number, weekday: number, n: number): LocalDate => {
  const first = weekdayOf({ year, month, day: 1 });
  return { year, month, day: 1 + ((weekday - first + 7) % 7) + (n - 1) * 7 };
};
const lastMondayOfMay = (year: number) => addDays({ year, month: 5, day: 31 }, -((weekdayOf({ year, month: 5, day: 31 }) + 6) % 7));

export const HOLIDAYS: Array<{ key: string; name: string; on: (year: number) => LocalDate }> = [
  { key: "new_year", name: "New Year's Day", on: (year) => ({ year, month: 1, day: 1 }) },
  { key: "memorial_day", name: "Memorial Day", on: lastMondayOfMay },
  { key: "july_4", name: "July 4", on: (year) => ({ year, month: 7, day: 4 }) },
  { key: "labor_day", name: "Labor Day", on: (year) => nth(year, 9, 1, 1) },
  { key: "thanksgiving", name: "Thanksgiving", on: (year) => nth(year, 11, 4, 4) },
  { key: "christmas", name: "Christmas Day", on: (year) => ({ year, month: 12, day: 25 }) },
];

function namedDay(name: string, year: number): LocalDate {
  const n = name.replace(/'/g, "");
  if (n.startsWith("new years eve")) return { year, month: 12, day: 31 };
  if (n.startsWith("christmas eve")) return { year, month: 12, day: 24 };
  if (n === "black friday") return addDays(nth(year, 11, 4, 4), 1);
  const key = n.startsWith("new year") ? "new_year" : n.startsWith("memorial") ? "memorial_day" : n.startsWith("labor") ? "labor_day" : n.startsWith("thanks") ? "thanksgiving" : /july|independence/.test(n) ? "july_4" : "christmas";
  return HOLIDAYS.find((h) => h.key === key)!.on(year);
}

// ---------- Saying dates and times ----------

/** "Friday, Jan 2", with the year when it is far enough off to be mistaken. */
export function dayText(d: LocalDate, today: LocalDate, short = false): string {
  const name = DAYS[weekdayOf(d)]!;
  return `${short ? name.slice(0, 3) : name}, ${plainDate(d, today)}`;
}
/** "Jan 2" or "Jan 2 2028": a form this parser reads back as the same day. */
function plainDate(d: LocalDate, today: LocalDate): string {
  return `${shortDate(d)}${daysBetween(today, d) > 180 ? ` ${d.year}` : ""}`;
}

function runs(dates: LocalDate[]): LocalDate[][] {
  const out: LocalDate[][] = [];
  for (const d of dates) {
    const run = out[out.length - 1];
    if (run && daysBetween(run[run.length - 1]!, d) === 1) run.push(d);
    else out.push([d]);
  }
  return out;
}
const joined = (parts: string[]) => (parts.length < 2 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);

export function datesText(dates: LocalDate[], today: LocalDate): string {
  if (dates.length === 1) return dayText(dates[0]!, today);
  // Commas inside "Thu, Dec 24" would blur into the list's own, so listed days go without.
  const one = (d: LocalDate) => dayText(d, today, true).replace(",", "");
  return joined(runs(dates).flatMap((r) => (r.length >= 3 ? [`${one(r[0]!)} to ${one(r[r.length - 1]!)} (${r.length} days)`] : r.map(one))));
}
/** The same days as the owner would text them. */
export function commandDates(dates: LocalDate[], today: LocalDate): string {
  return joined(runs(dates).flatMap((r) => (r.length >= 3 ? [`${plainDate(r[0]!, today)} to ${plainDate(r[r.length - 1]!, today)}`] : r.map((d) => plainDate(d, today)))));
}

export function timeText(minutes: number): string {
  const m = minutes % 1440;
  if (m === 0) return "midnight";
  if (m === 720) return "noon";
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h % 12 || 12}${mm ? `:${String(mm).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
}

/** What will be on Google, in one phrase: "closed Friday, Jan 2". */
export function changeText(c: HoursChange, today: LocalDate): string {
  const when = datesText(c.dates, today);
  if (c.kind === "closed") return `closed ${when}`;
  if (c.kind === "usual") return `back to your usual hours on ${when}`;
  return `open ${when}, ${timeText(c.open)} to ${timeText(c.close)}`;
}

// ---------- Reading ----------

class Problem extends Error {}

function clean(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’`]/g, "'")
    .replace(/[–—−]/g, "-")
    .replace(/&/g, " and ")
    .replace(/\s+/g, " ")
    .replace(/[\s.!]+$/, "")
    .trim();
}

const COMMAND = /^(?:(?:hi|hey|please|pls),? )?(?:we(?:'re| are|'ll be| will be)? |i'?m |i am )?(?:also )?(closed|closing|close|shut|open|opening)(?= |$)(.*)$/;

/** Reads a whole text as an hours change, or null when it isn't one. */
export function parseHours(text: string, today: Today): HoursText | null {
  const m = COMMAND.exec(clean(text));
  if (!m) return null;
  const opening = m[1]!.startsWith("open");
  const rest = m[2]!
    .trim()
    .replace(/[, ]+(?:all day|please|pls|thanks|thank you|thx)$/, "")
    .replace(/^all day /, "")
    .replace(/^(?:on|for|from) /, "")
    .trim();
  if (!rest) return null;
  try {
    const change = opening ? readOpen(rest, today) : readDates(rest, today, "closed");
    if (change) return { ok: true, change };
  } catch (e) {
    if (e instanceof Problem) return { ok: false, problem: e.message };
    throw e;
  }
  return DATE_WORD.test(rest) && rest.split(" ").length <= 7 ? { ok: false, problem: null } : null;
}

/**
 * Sounds like hours but isn't worded as a command: "we won't be open Friday", "Friday closed", "off tomorrow".
 * Only for a text that nothing else took, so that the owner learns nothing was changed and how to say it.
 */
export function mentionsHours(text: string): boolean {
  const t = clean(text);
  return t.split(" ").length <= 10 && /\b(?:closed?|closing|shut|open|opening|hours|off|not working|no work)\b/.test(t) && (DATE_WORD.test(t) || new RegExp(`\\b(?:${WEEKDAY})s\\b`).test(t));
}

const TIME = "(?:noon|midnight|\\d{1,2}(?::[0-5]\\d)?(?: ?(?:am|pm|a\\.m\\.?|p\\.m\\.?|a|p))?)";
const SPAN = `(?:from )?(${TIME}) ?(?:-|to|until|till) ?(${TIME})`;
const SPAN_LAST = new RegExp(`^(.+?),? (?:at )?${SPAN}$`);
const SPAN_FIRST = new RegExp(`^${SPAN}(?: on)? (.+)$`);
const ALL_DAY = /\b(?:24 ?(?:hours|hrs?)|24\/7|around the clock)\b/;

function readOpen(rest: string, today: Today): HoursChange | null {
  if (ALL_DAY.test(rest) && readDates(rest.replace(ALL_DAY, "").trim(), today, "usual")) {
    throw new Problem("Google doesn't take a full 24 hours as one day's special hours. You can set that day in the Google Maps app instead.");
  }
  const last = SPAN_LAST.exec(rest);
  const first = SPAN_FIRST.exec(rest);
  for (const [dates, a, b] of [last && [last[1]!, last[2]!, last[3]!], first && [first[3]!, first[1]!, first[2]!]].filter((x) => x !== null)) {
    // "open Dec 8-12" is five days, not a day called "Dec" from 8 to 12.
    const days = readDates(dates!, today, "usual");
    const span = days && readSpan(a!, b!);
    if (days && span) return { kind: "open", dates: days.dates, ...span };
  }
  return readDates(rest, today, "usual");
}

type Clock = { hour: number; minute: number; half: "am" | "pm" | null };

function readClock(s: string): Clock | null {
  if (s === "noon") return { hour: 12, minute: 0, half: "pm" };
  if (s === "midnight") return { hour: 12, minute: 0, half: "am" };
  const m = /^(\d{1,2})(?::(\d{2}))? ?([ap])?/.exec(s)!;
  const hour = Number(m[1]);
  if (hour > 24 || (m[3] && (hour < 1 || hour > 12))) return null;
  return { hour, minute: Number(m[2] ?? 0), half: m[3] ? (m[3] === "a" ? "am" : "pm") : null };
}
const at = (c: Clock, half: "am" | "pm") => ((c.hour % 12) + (half === "pm" ? 12 : 0)) * 60 + c.minute;

/** "8-12", "8am-5", "9-5pm", "18:00-22:00", "6pm-2am" as minutes; the read-back spells out AM and PM. */
function readSpan(a: string, b: string): { open: number; close: number } | null {
  const from = readClock(a);
  const to = readClock(b);
  if (!from || !to) return null;
  let open: number;
  let close: number;
  if (!from.half && !to.half && [from.hour, to.hour].some((h) => h === 0 || h > 12)) {
    open = from.hour * 60 + from.minute; // 24-hour clock
    close = to.hour * 60 + to.minute;
  } else if (from.half) {
    open = at(from, from.half);
    close = to.half ? at(to, to.half) : nextAfter(open, to);
  } else if (to.half) {
    // "9-5pm": the latest 9 before 5 PM.
    close = at(to, to.half) || 1440;
    const before = (["am", "pm"] as const).map((h) => at(from, h)).filter((t) => t < close);
    open = before.length ? Math.max(...before) : at(from, "pm");
  } else {
    if (from.hour === 5) throw new Problem("Is that 5 in the morning or the evening? Text it with AM or PM, like 5pm-9pm.");
    // A trade's day starts between 6 AM and 4 PM.
    open = at(from, from.hour >= 6 && from.hour < 12 ? "am" : "pm");
    close = nextAfter(open, to);
  }
  if (open >= 1440) return null;
  if (close <= open) close += 1440;
  if (close - open >= 1440) throw new Problem("Google doesn't take a full 24 hours as one day's special hours. You can set that day in the Google Maps app instead.");
  return { open, close };
}
/** The first time after `open` that a clock reads `to`. */
function nextAfter(open: number, to: Clock): number {
  let t = at(to, "am");
  while (t <= open) t += 720;
  return t;
}

const LIST = /\s*(?:,\s*(?:and )?|\band\b)\s*/;
const RANGE = /^(.+?)\s*(?:-|\bto\b|\bthrough\b|\bthru\b)\s*(.+)$/;

function readDates<K extends "closed" | "usual">(text: string, today: Today, kind: K): { kind: K; dates: LocalDate[] } | null {
  const t = text
    .replace(new RegExp(`\\b(${WEEKDAY}), ?(?=(?:${MONTH})\\b|\\d)`, "g"), "$1 ") // Friday, Jan 2
    .replace(/(\d(?:st|nd|rd|th)?), ?(20\d\d)\b/g, "$1 $2"); // July 4, 2027
  const found = new Map<string, LocalDate>();
  let month: LocalDate | null = null; // "Dec 24 and 26": the month carries over
  for (const item of t.split(LIST)) {
    const single = readDay(item, today, month);
    if (single) {
      found.set(isoDate(single), single);
      month = single;
      continue;
    }
    const r = RANGE.exec(item);
    const from: LocalDate | null = r && readDay(r[1]!, today, month);
    const to: LocalDate | null = from && readDay(r![2]!, today, from, from);
    if (!from || !to || compareDate(to, from) <= 0) return null;
    if (daysBetween(from, to) > 366) return null;
    for (let d = from; compareDate(d, to) <= 0; d = addDays(d, 1)) found.set(isoDate(d), d);
    month = to;
  }
  const dates = [...found.values()].sort(compareDate);
  if (!dates.length) return null;
  if (dates.length > MAX_DATES || runs(dates).some((x) => x.length > MAX_DAYS_IN_A_ROW)) {
    throw new Problem(
      kind === "closed"
        ? `Google takes up to ${MAX_DAYS_IN_A_ROW} closed days in a row this way. For longer, mark your profile temporarily closed in the Google Maps app: Edit profile, then Hours.`
        : `That's more than ${MAX_DAYS_IN_A_ROW} days in a row. Text me fewer days at a time.`,
    );
  }
  return { kind, dates };
}

const IS_TOMORROW = new RegExp(`^(?:${TOMORROW})$`);
const NAMED = new RegExp(`^(?:the )?(${HOLIDAY})$`);
const ON_WEEKDAY = new RegExp(`^(?:(this|next|this coming|coming) )?(${WEEKDAY})$`);
const MONTH_DAY = new RegExp(`^(?:(${WEEKDAY}) )?(?:the )?(${MONTH})\\.? (\\d{1,2})(?:st|nd|rd|th)?(?: (20\\d\\d))?$`);
const NUMERIC = new RegExp(`^(?:(${WEEKDAY}) )?(\\d{1,2})/(\\d{1,2})(?:/(\\d{2}|20\\d\\d))?$`);
const BARE_DAY = new RegExp(`^(?:(${WEEKDAY}) )?(?:the )?(\\d{1,2})(st|nd|rd|th)?$`);
const dayIndex = (s: string) => DAYS.findIndex((d) => d.toLowerCase().startsWith(s.slice(0, 3)));

/** One day. `near` lends its month to a bare number; `after` is the start of a range, whose end must come later. */
function readDay(raw: string, today: Today, near: LocalDate | null, after?: LocalDate): LocalDate | null {
  const s = raw.trim().replace(/^on /, "");
  if (s === "today") return today;
  if (IS_TOMORROW.test(s)) return addDays(today, 1);
  if (near && /^(?:the )?(?:day after|next day|following day)$/.test(s)) return addDays(near, 1); // "Christmas and the day after"
  const beside = /^(?:the )?day (after|before) (.+)$/.exec(s);
  if (beside) {
    const d = readDay(beside[2]!, today, near);
    return d && addDays(d, beside[1] === "after" ? 1 : -1);
  }

  let m = ON_WEEKDAY.exec(s);
  if (m) {
    const w = dayIndex(m[2]!);
    if (after) return addDays(after, (w - weekdayOf(after) + 7) % 7 || 7);
    const ahead = (w - today.weekday + 7) % 7;
    const soon = addDays(today, ahead);
    const later = addDays(soon, 7);
    if (m[1] === "next" && ahead === 0) return later;
    if (m[1]?.startsWith("this") && ahead === 0) return soon;
    if (m[1] === "next" || ahead === 0) {
      const now = ahead === 0 ? "today" : dayText(soon, today);
      throw new Problem(`Do you mean ${now} or ${dayText(later, today)}? Text it again with the date.`);
    }
    return soon;
  }

  m = NAMED.exec(s);
  if (m) return inYear((year) => namedDay(m![1]!, year), today, after);

  let weekday: string | undefined;
  let day: LocalDate | null = null;
  if ((m = MONTH_DAY.exec(s))) {
    weekday = m[1];
    day = calendarDay(MONTH_KEYS.indexOf(m[2]!.slice(0, 3)) + 1, Number(m[3]), m[4], today, after);
  } else if ((m = NUMERIC.exec(s))) {
    weekday = m[1];
    day = calendarDay(Number(m[2]), Number(m[3]), m[4] && (m[4].length === 2 ? `20${m[4]}` : m[4]), today, after);
  } else if ((m = BARE_DAY.exec(s)) && (m[3] || near)) {
    weekday = m[1];
    const n = Number(m[2]);
    if (near) {
      // "Dec 31 to 2" runs into the next month. "Dec 24 and 20" is a slip.
      const wraps = near.day - n > 20;
      if (n <= near.day && !wraps) return null;
      day = realDay({ ...(wraps ? addDays({ ...near, day: 28 }, 7) : near), day: n });
    }
    else {
      day = realDay({ ...today, day: n });
      if (!day || compareDate(day, today) < 0) day = realDay({ ...addDays({ ...today, day: 28 }, 7), day: n });
    }
  }
  if (!day) return null;
  if (compareDate(day, today) < 0) throw passed(day, { ...day, year: today.year + 1 });
  if (daysBetween(today, day) > 366) throw new Problem("That's more than a year away. Text me closer to the day.");
  if (weekday && dayIndex(weekday) !== weekdayOf(day)) {
    throw new Problem(`${shortDate(day)} is a ${DAYS[weekdayOf(day)]}, not a ${DAYS[dayIndex(weekday)]}. Text it again with the right date.`);
  }
  return day;
}

function realDay(d: LocalDate): LocalDate | null {
  if (d.month < 1 || d.month > 12 || d.day < 1) return null;
  const { year, month, day } = d;
  return addDays({ year, month, day }, 0).day === day ? { year, month, day } : null;
}

function calendarDay(month: number, day: number, year: string | undefined, today: Today, after?: LocalDate): LocalDate | null {
  if (year) return realDay({ year: Number(year), month, day });
  if (!realDay({ year: 2028, month, day })) return null; // a leap year, so Feb 29 gets through
  return inYear((y) => realDay({ year: y, month, day }), today, after);
}

/**
 * The next time a yearly date comes round. One that went by in the last couple of months is far more
 * likely a slip than a plan for next year, so that gets asked about.
 */
function inYear(on: (year: number) => LocalDate | null, today: Today, after: LocalDate | undefined): LocalDate | null {
  if (after) {
    const d = on(after.year);
    return d && compareDate(d, after) > 0 ? d : on(after.year + 1);
  }
  const [last, d, next] = [on(today.year - 1), on(today.year), on(today.year + 1)];
  const coming = d && compareDate(d, today) >= 0 ? d : next;
  const gone = coming === d ? last : d; // "Dec 31" texted on Jan 1 was yesterday, not a year off
  if (gone && coming && daysBetween(today, coming) > 300) throw passed(gone, coming);
  return coming;
}

function passed(gone: LocalDate, next: LocalDate): Problem {
  return new Problem(`${shortDate(gone)} has already passed. If you mean next year, text it with the year, like ${shortDate(next)} ${next.year}.`);
}
