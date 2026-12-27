import type { GoogleHoursPeriod, GoogleProfile, GoogleTimeOfDay, ProfileStanding } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import { timeText } from "../lib/hours-parse.js";
import { formatUsPhone, normalizeUsPhone } from "../lib/phone.js";
import { clip } from "../lib/text.js";
import { DAY, HOUR, inQuietHours, isoDate, localParts, nextSendableTime } from "../lib/time.js";
import { enqueue, enqueueForAccounts, PRIORITY } from "../queue/queue.js";
import { type Account, getAccount, googleAccessToken, isServiceable } from "./accounts.js";
import { askAboutHoliday } from "./hours.js";
import { sendToOwner } from "./messaging.js";

/**
 * PROFILE WATCH: once a day, read the profile and tell the owner about anything that changed.
 *
 * Two different things can be off. The profile's own values changed since yesterday (somebody with access
 * edited it), or Google shows customers something else than the profile says (getGoogleUpdated). And the
 * whole profile can stop being shown (Verifications API). We only tell: Google's policy bars putting its
 * changes back automatically.
 *
 * The last seen values live in api_content (kind "profile"), so the 30-day purge and closing the account
 * already cover them. They are rewritten by every check, so in use they are a day old at most.
 */
const FIELDS = ["title", "phone", "website", "category", "hours", "open"] as const;
type Field = (typeof FIELDS)[number];
/** `key` is what we compare, with formatting taken out. `text` is what the owner reads. */
type Value = { key: string; text: string };
type Values = Record<Field, Value>;
const GOOGLE_FIELD: Record<Field, string> = { title: "title", phone: "phoneNumbers", website: "websiteUri", category: "categories", hours: "regularHours", open: "openInfo" };
const LABEL: Record<Field, string> = { title: "name", phone: "phone", website: "website", category: "main category", hours: "hours", open: "status" };

type Snapshot = {
  values: Values;
  /** Changes seen once and not yet told: a second look an hour later has to agree. */
  unsure?: Partial<Record<Field, string>>;
  /** What Google was showing instead, when we last said so. */
  shown?: Partial<Record<Field, string>>;
  /** Changes told lately, so one that goes back and forth isn't told every time. */
  told?: Array<{ field: Field; from: string; to: string; at: string }>;
  standing: ProfileStanding;
  standingSince: string;
  standingTold?: boolean;
};

const RECHECK_MS = HOUR;
/** A value that keeps switching is told once in this long. Also how long the old value may stay in the snapshot. */
const QUIET_AFTER_TELLING_MS = 14 * DAY;
/** "Google is reviewing it" is normal for a day or so after an edit. */
const REVIEW_WORTH_TELLING_MS = 2 * DAY;

// ---------- Comparing ----------

const DAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
const mins = (t: GoogleTimeOfDay | undefined) => (t?.hours ?? 0) * 60 + (t?.minutes ?? 0);

/** Each day's hours in words, Monday first. Order and the two ways of writing midnight don't matter. */
export function weekHours(periods: GoogleHoursPeriod[]): string[] {
  return DAYS.map((day, i) => {
    const list = periods
      .filter((p) => p.openDay === day)
      .map((p) => {
        const open = mins(p.openTime);
        const days = (DAYS.indexOf(p.closeDay) - i + 7) % 7;
        return [open, mins(p.closeTime) + days * 1440] as const;
      })
      .sort((a, b) => a[0] - b[0]);
    if (!list.length) return "closed";
    return list.map(([o, c]) => (o === 0 && c === 1440 ? "open 24 hours" : `${timeText(o)} to ${timeText(c)}`)).join(" and ");
  });
}

function siteKey(u: string | undefined): string {
  return (u ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/#.*$/, "").replace(/\/+(?=\?|$)/, "");
}

const OPEN_TEXT: Record<string, string> = { OPEN: "open", CLOSED_TEMPORARILY: "temporarily closed", CLOSED_PERMANENTLY: "permanently closed" };

export function profileValues(p: GoogleProfile): Values {
  const phone = p.primaryPhone ? (normalizeUsPhone(p.primaryPhone) ?? p.primaryPhone.replace(/\D/g, "")) : "";
  const site = siteKey(p.websiteUri);
  const week = weekHours(p.regularHours);
  const open = p.openStatus && OPEN_TEXT[p.openStatus] ? p.openStatus : "OPEN"; // "All locations are open by default"
  return {
    title: { key: p.title.replace(/\s+/g, " ").trim(), text: clip(p.title, 60) || "blank" },
    phone: { key: phone, text: phone ? formatUsPhone(phone) : "blank" },
    website: { key: site, text: site ? clip(site, 60) : "blank" },
    category: { key: p.category?.name ?? "", text: clip(p.category?.displayName || p.category?.name.replace(/^.*gcid:/, "").replace(/_/g, " ") || "blank", 40) },
    hours: { key: p.regularHours.length ? week.join("|") : "", text: "" },
    open: { key: open, text: OPEN_TEXT[open]! },
  };
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "phone is now X, it was Y". Hours name the first day that differs and how many more. */
function difference(f: Field, from: Value, to: Value, link: "is now" | "as"): string {
  const was = link === "is now" ? "it was" : "your profile has";
  if (f === "open") return link === "is now" ? `it's now marked ${to.text}, it was ${from.text}` : `you as ${to.text}, your profile says ${from.text}`;
  if (f !== "hours") return link === "is now" ? `${LABEL[f]} is now ${to.text}, ${was} ${from.text}` : `your ${LABEL[f]} as ${to.text}, ${was} ${from.text}`;
  if (!to.key || !from.key) return link === "is now" ? `hours are ${to.key ? "now filled in" : "now blank"}` : `${to.key ? "hours your profile doesn't have" : "no hours"}`;
  const [a, b] = [from.key.split("|"), to.key.split("|")];
  const changed = DAYS.map((_d, i) => i).filter((i) => a[i] !== b[i]);
  const i = changed[0]!;
  const day = capital(DAYS[i]!.toLowerCase());
  const more = changed.length > 1 ? ` (and ${changed.length - 1} more ${changed.length === 2 ? "day" : "days"})` : "";
  return link === "is now" ? `${day} hours are now ${b[i]}, they were ${a[i]}${more}` : `your ${day} hours as ${b[i]}, ${was} ${a[i]}${more}`;
}

// ---------- The daily check ----------

export async function watchProfile(ctx: AppContext, accountId: string, opts: { recheck?: boolean } = {}): Promise<void> {
  const account = await getAccount(ctx, accountId);
  if (!account || !isServiceable(account)) return;
  const now = ctx.clock.now();
  if (inQuietHours(now, account.timezone)) {
    // A notification from Google in the night: nothing here can be fixed before morning.
    const at = nextSendableTime(now, account.timezone);
    await enqueue(ctx, "profile.watch", { accountId, recheck: opts.recheck }, { runAt: new Date(at.getTime() + slot(accountId, 60) * 60_000), dedupeKey: `watch_morning:${accountId}:${at.toISOString()}` });
    return;
  }
  const google = ctx.adapters.google;
  const token = await googleAccessToken(ctx, account);
  const profile = await google.getProfile(token, account.google_location_id!);
  // Google leaves a false out of its answers, so only a plain true skips the second question.
  const standing = profile.hasVoiceOfMerchant ? "ok" : await google.getStanding(token, account.google_location_id!);
  const live = profile.hasGoogleUpdated ? await google.getGoogleUpdated(token, account.google_location_id!) : null;

  const stored = await ctx.db.query<{ data: Snapshot; fetched_at: Date }>(`SELECT data, fetched_at FROM api_content WHERE account_id = $1 AND kind = 'profile' AND ref = $2`, [accountId, account.google_location_id]);
  const last = stored.rows[0]?.data ?? null;
  const values = profileValues(profile);
  const next: Snapshot = { values, standing: last?.standing ?? "ok", standingSince: last?.standingSince ?? now.toISOString(), standingTold: last?.standingTold };
  next.told = (last?.told ?? []).filter((t) => now.getTime() - Date.parse(t.at) < QUIET_AFTER_TELLING_MS);

  const lines: string[] = [];
  let recheck = false;

  // 1. The profile's own values against the last ones we saw. The first check only remembers them.
  if (last) {
    for (const f of FIELDS) {
      const [from, to] = [last.values[f], values[f]];
      if (from.key === to.key) continue;
      const again = next.told.some((t) => t.field === f && ((t.from === to.key && t.to === from.key) || (t.from === from.key && t.to === to.key)));
      const accepted = last.shown?.[f] === to.key; // they took the value we'd told them Google was showing
      if (again || accepted) continue;
      // Being marked closed can't wait an hour. Anything else has to look the same twice, so a passing glitch at Google isn't news.
      // Two notifications from Google seconds apart are one look, not two.
      const secondLook = last.unsure?.[f] === to.key && (opts.recheck || now.getTime() - stored.rows[0]!.fetched_at.getTime() >= RECHECK_MS / 2);
      if (f !== "open" && !secondLook) {
        next.values = { ...next.values, [f]: from };
        next.unsure = { ...next.unsure, [f]: to.key };
        recheck = true;
        continue;
      }
      lines.push(capital(difference(f, from, to, "is now")));
      next.told.push({ field: f, from: from.key, to: to.key, at: now.toISOString() });
    }
  }

  // 2. What Google shows customers instead of what the profile says. Edits still being published aren't differences.
  const shownLines: string[] = [];
  if (live) {
    const shown = profileValues(live.profile);
    for (const f of FIELDS) {
      const g = GOOGLE_FIELD[f];
      if (!live.differs.includes(g) || live.pending.includes(g) || shown[f].key === values[f].key) continue;
      next.shown = { ...next.shown, [f]: shown[f].key };
      if (last?.shown?.[f] !== shown[f].key) shownLines.push(difference(f, values[f], shown[f], "as"));
    }
  }

  const notices: Array<{ kind: "profile_changed" | "profile_standing"; body: string }> = [];
  const standingText = standingNotice(next, standing, now);
  if (standingText) notices.push({ kind: "profile_standing", body: standingText });
  if (lines.length) {
    notices.push({ kind: "profile_changed", body: `Your Google profile changed. ${lines.join(". ")}. If that was you, all good. If not, open your profile in the Google Maps app, put it back under Edit profile, and check who has access.` });
  }
  if (shownLines.length) {
    notices.push({ kind: "profile_changed", body: `Google now shows customers ${shownLines.join("; and ")}. If that's wrong, open your profile in the Google Maps app and correct it under Edit profile. I can't change it back for you.` });
  }

  // The new snapshot and the texts about it commit together, so nothing is told twice or missed.
  await inTx(ctx, async (tc) => {
    // Another check of this profile that ran meanwhile has already told them.
    const same = await tc.db.query<{ fetched_at: Date }>(`SELECT fetched_at FROM api_content WHERE account_id = $1 AND kind = 'profile' FOR UPDATE`, [accountId]);
    if (last && same.rows[0]?.fetched_at.getTime() !== stored.rows[0]!.fetched_at.getTime()) return;
    await tc.db.query(`DELETE FROM api_content WHERE account_id = $1 AND kind = 'profile' AND ref <> $2`, [accountId, account.google_location_id]); // they switched profiles
    await tc.db.query(
      `INSERT INTO api_content (account_id, kind, ref, data, fetched_at) VALUES ($1, 'profile', $2, $3::jsonb, $4)
       ON CONFLICT (account_id, kind, ref) DO UPDATE SET data = EXCLUDED.data, fetched_at = EXCLUDED.fetched_at`,
      [accountId, account.google_location_id, JSON.stringify(next), now],
    );
    for (const n of notices) await sendToOwner(tc, account, { ...n, containsApiContent: true });
    // Drafts and pages use the business name: keep up with the profile's.
    if (values.title.key && next.values.title.key === values.title.key && account.google_location_title !== profile.title) {
      await tc.db.query(`UPDATE accounts SET google_location_title = $2 WHERE id = $1`, [accountId, profile.title]);
    }
    if (recheck) await enqueue(tc, "profile.watch", { accountId, recheck: true }, { runAt: new Date(now.getTime() + RECHECK_MS), maxAttempts: 3 });
  });

  // The profile is already in hand, so this costs no extra call to Google. Not on top of other news.
  if (!notices.length && standing === "ok") await askAboutHoliday(ctx, account, profile);
}

const APPEAL = "Check it against Google's rules first, since you can only appeal once. Then sign in with the Google account that runs the profile and appeal at https://support.google.com/business/answer/4569145";
const NOT_SHOWN = new Set<ProfileStanding>(["suspended", "disabled", "unverified", "duplicate"]);

/** What to say about whether Google shows the profile, if anything. Updates `s`. */
function standingNotice(s: Snapshot, standing: ProfileStanding, now: Date): string | null {
  if (standing === "unknown") return null; // Google named no reason: not enough to worry anyone with
  if (standing !== s.standing) {
    const worse = !(NOT_SHOWN.has(s.standing) && standing === "verifying"); // they've started the fix we told them about
    s.standing = standing;
    s.standingSince = now.toISOString();
    if (standing === "ok") {
      const told = s.standingTold;
      s.standingTold = false;
      return told ? "Good news: your profile is back in good standing with Google. Review replies, posts and hours changes will show as usual." : null;
    }
    if (worse) s.standingTold = s.standingTold && !NOT_SHOWN.has(standing);
  }
  if (standing === "ok" || s.standingTold) return null;
  const say = (text: string) => {
    s.standingTold = true;
    return text;
  };
  switch (standing) {
    case "suspended":
      return say(`Google has suspended your business profile, so customers may not find it. ${APPEAL}`);
    case "disabled":
      return say(`Google has disabled your business profile, so customers can't find it. ${APPEAL}`);
    case "unverified":
      return say("Google needs you to verify your business profile. Until then, changes won't show to customers. Open it in the Google Maps app and tap Get verified.");
    case "duplicate":
      return say("Google thinks your business profile is a duplicate of another one, so changes to it won't show. Open your profile in the Google Maps app to see the other profile and request access to it.");
    default:
      // Being reviewed, or a verification under way: normal for a day or two.
      if (now.getTime() - Date.parse(s.standingSince) < REVIEW_WORTH_TELLING_MS) return null;
      return say(
        standing === "verifying"
          ? "Your business profile still isn't verified, so changes won't show to customers yet. Open it in the Google Maps app to finish verifying."
          : "Google has been reviewing your business profile for a couple of days, so changes may not show yet. Nothing for you to do. I'll tell you when it clears.",
      );
  }
}

// ---------- When ----------

/** Checks run between 8:30 a.m. and 8 p.m. the owner's time, each account at its own minute. */
const FIRST_MINUTE = 8 * 60 + 30;
const SPREAD_MINUTES = 690;
/** And this far apart after an outage, when a whole day's worth is due at once. Each is up to 3 calls; Google's limit is 300 a minute per API. */
const WATCH_SPACING_MS = 1000;

/** A steady number from 0 to n-1 for an account. */
export function slot(accountId: string, n: number): number {
  let h = 2166136261;
  for (const ch of accountId) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h % n;
}

/** Accounts whose check for today isn't queued yet and whose minute has come. Runs every few minutes, so it is one read and one write however many customers there are. */
export async function queueProfileWatch(ctx: AppContext): Promise<number> {
  const now = ctx.clock.now();
  const r = await ctx.db.query<Account>(
    `SELECT a.* FROM accounts a WHERE a.status = 'active' AND a.sms_opted_out_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'watch:' || a.id || ':' || to_char($1::timestamptz AT TIME ZONE a.timezone, 'YYYY-MM-DD'))
     ORDER BY a.created_at, a.id`,
    [now],
  );
  // Working out the local time is the slow part, and most customers share a handful of time zones.
  const zones = new Map<string, { day: string; minute: number }>();
  const due = r.rows.filter((a) => {
    let z = zones.get(a.timezone);
    if (!z) {
      const p = localParts(now, a.timezone);
      z = { day: isoDate(p), minute: inQuietHours(now, a.timezone) ? -1 : p.hour * 60 + now.getUTCMinutes() }; // whole-hour offsets, as every US time zone has
      zones.set(a.timezone, z);
    }
    return z.minute >= FIRST_MINUTE + slot(a.id, SPREAD_MINUTES) && isServiceable(a);
  });
  return enqueueForAccounts(
    ctx,
    "profile.watch",
    due.map((a) => ({ payload: { accountId: a.id }, dedupeKey: `watch:${a.id}:${zones.get(a.timezone)!.day}` })),
    { spacingMs: WATCH_SPACING_MS, maxAttempts: 4, priority: PRIORITY.bulk, reviveFailed: false },
  );
}

/** Google told us something changed at a location (accounts/a/locations/l or locations/l). */
export async function queueWatchFor(ctx: AppContext, locationName: string, messageId: string): Promise<void> {
  const locationId = /(?:^|\/)locations\/([^/]+)/.exec(locationName)?.[1];
  if (!locationId) return;
  const r = await ctx.db.query<{ id: string }>(`SELECT id FROM accounts WHERE google_location_id = $1 AND status = 'active'`, [locationId]);
  for (const a of r.rows) await enqueue(ctx, "profile.watch", { accountId: a.id }, { dedupeKey: messageId ? `watch_push:${messageId}:${a.id}` : undefined, maxAttempts: 4, priority: PRIORITY.bulk });
}
