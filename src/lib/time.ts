export const HOUR = 3600_000;
export const DAY = 24 * HOUR;

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock tests can move forward. */
export class ManualClock implements Clock {
  constructor(private t: Date) {}
  now(): Date {
    return new Date(this.t);
  }
  set(t: Date): void {
    this.t = new Date(t);
  }
  advance(ms: number): void {
    this.t = new Date(this.t.getTime() + ms);
  }
}

export type LocalDate = { year: number; month: number; day: number };

/** Local calendar parts for an instant in an IANA time zone. */
export function localParts(at: Date, timeZone: string): LocalDate & { hour: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    hourCycle: "h23",
    weekday: "short",
  });
  const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    weekday: weekdays[parts.weekday as string] ?? 0,
  };
}

export function addDays(d: LocalDate, n: number): LocalDate {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + n));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

export function isoDate(d: LocalDate): string {
  return `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

export function compareDate(a: LocalDate, b: LocalDate): number {
  return isoDate(a).localeCompare(isoDate(b));
}

/** ISO-8601 week key (e.g. 2026-W49) for a local date. */
export function isoWeekKey(d: LocalDate): string {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day));
  const dayNum = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / DAY + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function shortDate(d: LocalDate): string {
  return `${MONTHS[d.month - 1]} ${d.day}`;
}

/** "January 9, 2027": for emails that may be read, or kept, much later. */
export function longDate(d: LocalDate): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" }).format(new Date(Date.UTC(d.year, d.month - 1, d.day)));
}

/** "2:05 PM" in the owner's time zone. */
export function localTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true }).format(at);
}

/** Texts that can wait (review drafts, nudges) go out between 8 a.m. and 9 p.m. the owner's time. */
export const QUIET_START_HOUR = 21;
export const QUIET_END_HOUR = 8;

export function inQuietHours(at: Date, timeZone: string): boolean {
  const h = localParts(at, timeZone).hour;
  return h >= QUIET_START_HOUR || h < QUIET_END_HOUR;
}

/** The next instant at or after `at` that is outside quiet hours (to the quarter hour). */
export function nextSendableTime(at: Date, timeZone: string): Date {
  if (!inQuietHours(at, timeZone)) return at;
  const step = 15 * 60_000;
  let t = new Date(Math.ceil(at.getTime() / step) * step);
  for (let i = 0; i < 4 * 24 && inQuietHours(t, timeZone); i++) t = new Date(t.getTime() + step);
  return t;
}
