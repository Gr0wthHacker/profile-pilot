import { type Config, poolSize, readSettings, SETTING_NAMES } from "../config.js";
import { noReports, SentryReporter } from "../lib/error-report.js";
import type { Area, CheckInput } from "./types.js";

/** Every setting that no supplier's own check looks at: values the app can't use, misspelled names, and numbers that would break a promise. */

const AT_HOST = "at the host, on the web service's Environment page";

/** What a setting with a fixed set of answers may be. The reader never sees the name of a type. */
const SHAPES: Record<string, string> = {
  NODE_ENV: "production at the host, development on your own computer",
  DATABASE_SSL: "off, require or verify. On Render it is require",
  PUBLIC_BASE_URL: "the site's whole address, like https://yourdomain.com",
  ALERT_WEBHOOK_URL: "a whole web address that starts with https://",
  LEGAL_EFFECTIVE_DATE: "a date written like 2026-12-26",
  UNFINISHED_SETUP: "cancel or charge",
  CALLS_TIER_ENABLED: "true or false",
  BILLING_AUTOMATIC_TAX: "true or false",
  RUN_WORKER: "true or false",
};

/** Why a value was refused, in words. `why` is the parser's own, which only a programmer can read. */
export function mustBe(name: string, why: string): string {
  if (SHAPES[name]) return SHAPES[name];
  if (/_MODE$/.test(name)) return "live or mock, in small letters";
  const most = /<=\s*(-?\d+)/.exec(why)?.[1];
  const least = />=\s*(-?\d+)/.exec(why)?.[1];
  if (most) return `${most} or less`;
  if (least) return `${least} or more`;
  return /number|int/i.test(why) ? "a whole number, in digits only" : why;
}

export function unusable(i: CheckInput, a: Area): void {
  for (const u of i.unreadable) a.fix(u.name, `Its value can't be read. It has to be ${mustBe(u.name, u.why)}. The app won't start like this.`, `Correct it ${AT_HOST}. .env.example says what it is for.`);
}

const PREFIXES = /^(?:STRIPE|TELNYX|POSTMARK|DEEPGRAM|S3|BACKUP_S3)_/;
/** Opens the database copies. The app never reads it, and at the host it would undo what the lock is for. */
const PRIVATE_KEY = "BACKUP_PRIVATE_KEY";
const letters = (s: string) => s.replace(/[^A-Z0-9]/gi, "").toUpperCase();

/** How many letters have to change to get from one to the other. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

/** Names in the environment that were meant to be one of ours. The app would never say a word about these: to it the real one is just blank. */
export function strangers(env: Record<string, string | undefined>): Array<{ name: string; meant?: string }> {
  const known = new Set<string>(SETTING_NAMES);
  const out: Array<{ name: string; meant?: string }> = [];
  for (const name of Object.keys(env)) {
    if (known.has(name) || !env[name]?.trim()) continue;
    if (name === PRIVATE_KEY) {
      if (env.NODE_ENV === "production") out.push({ name }); // on a laptop it is there to open a copy
      continue;
    }
    const bare = letters(name);
    const meant = SETTING_NAMES.find((k) => letters(k) === bare || (k.length >= 8 && Math.abs(k.length - name.length) <= 2 && distance(k, name) <= 2));
    if (meant || PREFIXES.test(name)) out.push({ name, meant });
  }
  return out;
}

export function misspelled(i: CheckInput, a: Area): void {
  for (const s of i.strangers ?? []) {
    if (s.name === PRIVATE_KEY) a.fix(s.name, "The private key of the database copies is set here, so whoever gets into the host can open every copy.", "Take it out at the host. It belongs in your password manager and nowhere else.");
    else if (s.meant) a.fix(s.name, `The app doesn't know a setting called ${s.name}. It looks like ${s.meant}${i.config[s.meant as keyof Config] ? "" : ", which is blank"}.`, `Rename it to ${s.meant}, or take it out.`);
    else a.look(s.name, "The app doesn't know a setting with this name, so it does nothing.", "Compare it with the names in .env.example, or take it out.");
  }
}

/** Settings this check says nothing about, and why that is all right. test/pass-console-doctor.test.ts keeps every other one covered. */
export const NOT_CHECKED: Partial<Record<(typeof SETTING_NAMES)[number], string>> = {
  PORT: "the host sets it",
  PUBSUB_MOCK_TOKEN: "used only when Google is on mock, which production refuses",
  RUN_WORKER: "each service has its own, in render.yaml",
  SHUTDOWN_GRACE_SECONDS: "each service has its own, in render.yaml",
};

/** Numbers and texts with a usual value. Most can be changed freely; a changed one is worth a second look before opening day. */
const USUAL = [
  "TRIAL_DAYS", "STOP_GRACE_DAYS", "BILLING_GRACE_DAYS", "APPROVAL_WINDOW_HOURS", "UNFINISHED_SETUP", "API_CONTENT_RETENTION_DAYS", "CONSENT_RETENTION_YEARS", "SUMMARY_LOCAL_HOUR", "PHOTO_LINK_TTL_SECONDS",
  "TELNYX_MEDIA_HOSTS", "BACKUP_KEEP_DAYS", "WORKER_CONCURRENCY", "WORKER_POLL_MS", "DATABASE_POOL_MAX", "CALLS_MINUTES_ALERT", "CALLS_MINUTES_MAX", "CALLS_QUIET_DAYS", "CALL_RECORDING_RETENTION_DAYS", "TELNYX_TTS_VOICE",
] as const satisfies ReadonlyArray<keyof Config>;

export function numbers(i: CheckInput, a: Area): void {
  const c = i.config;
  const wrong = new Set<string>();
  const fix = (name: (typeof USUAL)[number], text: string, act: string) => {
    wrong.add(name);
    a.fix(name, text, `${act}, ${AT_HOST}.`);
  };
  if (c.API_CONTENT_RETENTION_DAYS > 30 || c.API_CONTENT_RETENTION_DAYS < 7) fix("API_CONTENT_RETENTION_DAYS", `It is ${c.API_CONTENT_RETENTION_DAYS}. ${c.API_CONTENT_RETENTION_DAYS > 30 ? "Google lets us keep what it sends for 30 days at most" : "The Monday summary and the reviews need at least a week"}.`, "Set it to 30");
  if (c.CALL_RECORDING_RETENTION_DAYS > 30 || c.CALL_RECORDING_RETENTION_DAYS < 1) fix("CALL_RECORDING_RETENTION_DAYS", `It is ${c.CALL_RECORDING_RETENTION_DAYS}. What callers said is deleted after 30 days at most.`, "Set it to 30");
  if (c.TRIAL_DAYS < 0 || c.TRIAL_DAYS > 730) fix("TRIAL_DAYS", `It is ${c.TRIAL_DAYS}. Stripe takes a trial of 0 to 730 days, so nobody could check out.`, "Set it to 14");
  if (c.STOP_GRACE_DAYS !== 3) fix("STOP_GRACE_DAYS", `It is ${c.STOP_GRACE_DAYS}, but the reply to STOP that is registered with Telnyx and the carriers says "up to 3 days".`, "Set it to 3");
  if (c.APPROVAL_WINDOW_HOURS < 1) fix("APPROVAL_WINDOW_HOURS", `It is ${c.APPROVAL_WINDOW_HOURS}, so a draft would be dropped before anyone could answer it.`, "Set it to 48");
  if (c.SUMMARY_LOCAL_HOUR < 8 || c.SUMMARY_LOCAL_HOUR > 20) fix("SUMMARY_LOCAL_HOUR", `It is ${c.SUMMARY_LOCAL_HOUR}. No text may go out before 8 in the morning or after 9 at night, the owner's time.`, "Set it to 8");
  if (c.PHOTO_LINK_TTL_SECONDS < 300 || c.PHOTO_LINK_TTL_SECONDS > 7 * 86400) fix("PHOTO_LINK_TTL_SECONDS", `It is ${c.PHOTO_LINK_TTL_SECONDS}. Google needs a few minutes to fetch a photo, and a link can't live longer than a week.`, "Set it to 1200");
  if (!c.TELNYX_MEDIA_HOSTS.split(",").some((h) => h.trim() === ".telnyx.com")) fix("TELNYX_MEDIA_HOSTS", "It leaves out .telnyx.com, so photos that owners text would be refused.", "Set it to .telnyx.com,.amazonaws.com");
  if (c.CALLS_MINUTES_MAX < c.CALLS_MINUTES_ALERT) fix("CALLS_MINUTES_MAX", `It is ${c.CALLS_MINUTES_MAX}, below CALLS_MINUTES_ALERT (${c.CALLS_MINUTES_ALERT}), so a line would stop taking messages before we hear about it.`, "Set it to 1500");
  if (c.DATABASE_POOL_MAX !== undefined && c.DATABASE_POOL_MAX < c.WORKER_CONCURRENCY + 2) fix("DATABASE_POOL_MAX", `It is ${c.DATABASE_POOL_MAX}, too few for ${c.WORKER_CONCURRENCY} jobs at once: they would wait for each other.`, `Leave it blank (${poolSize({ ...c, DATABASE_POOL_MAX: undefined }, true, false)} is what the worker then takes)`);

  if (c.SENTRY_DSN) {
    let reads = true;
    try {
      reads = new SentryReporter(c.SENTRY_DSN, { environment: "setup-check", service: "setup-check" }) !== noReports;
    } catch {
      reads = false;
    }
    if (reads) a.look("Error tracking", "SENTRY_DSN has the right shape. This check never sends an error.", "In Sentry: the project's page shows the first error once one happens.");
    else a.fix("Error tracking", "SENTRY_DSN isn't a Sentry address, so errors are only logged.", "In Sentry: the project's Settings > Client Keys, copy the DSN. It looks like https://...@...ingest.sentry.io/... Or leave it blank.");
  }

  const usual = readSettings({}).config;
  const changed = USUAL.filter((n) => !wrong.has(n) && c[n] !== usual[n]);
  if (changed.length) a.look("Changed settings", `${changed.map((n) => `${n} is ${String(c[n])}${usual[n] === undefined ? "" : ` (usually ${String(usual[n])})`}`).join(", ")}.`, "Right if you meant to. If not, take it out and the usual value comes back.");
}
