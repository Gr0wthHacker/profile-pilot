import { GoogleGrantRevokedError } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { normalizeUsPhone, pickTextingLine } from "../lib/phone.js";
import { stripContactsAndLinks } from "../lib/text.js";
import { rememberTokenOwner } from "./google-retry.js";

export type Account = {
  id: string;
  created_at: Date;
  owner_name: string;
  business_name: string | null;
  mobile: string;
  email: string;
  timezone: string;
  status: "pending" | "active" | "cancelled" | "deleted";
  texting_line: string;
  sms_opt_in_at: Date | null;
  /** The texting box on the form was ticked, or they texted START. Until then we never text first. */
  sms_consent_at: Date | null;
  sms_opted_out_at: Date | null;
  opt_in_prompted_at: Date | null;
  consent_at: Date | null;
  google_sub: string | null;
  google_email: string | null;
  google_account_name: string | null;
  google_location_id: string | null;
  google_location_title: string | null;
  google_refresh_token_enc: string | null;
  google_access_token_enc: string | null;
  google_token_expires_at: Date | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  billing_status: string;
  trial_ends_at: Date | null;
  current_period_ends_at: Date | null;
  deletion_requested_at: Date | null;
  deleted_at: Date | null;
  plan: "pilot" | "calls";
  voice_number: string | null;
  carrier: string | null;
  forwarding_verified_at: Date | null;
  session_version: number;
  billing_event_at: Date | null;
  google_disconnected_at: Date | null;
  google_reconnect_texted_at: Date | null;
  offboard_at: Date | null;
  last_info_reply_at: Date | null;
  auto_reply_at: Date | null;
  billing_interval: string;
  /** The price on their subscription each period, as Stripe has it. Null: our price list. */
  price_cents: number | null;
  checkout_reminder_at: Date | null;
  resume_nonce: string | null;
  email_confirmed_at: Date | null;
  disputed_at: Date | null;
  billing_paused_at: Date | null;
  billing_ended_at: Date | null;
  subscription_ends_at: Date | null;
  /** When Stripe says the current subscription started. */
  subscription_started_at: Date | null;
  payment_action_url: string | null;
  pending_mobile: string | null;
  pending_mobile_at: Date | null;
  pending_email: string | null;
  holiday_prompts_off_at: Date | null;
  link_mentioned_at: Date | null;
  operator_hold_at: Date | null;
  first_paid_at: Date | null;
  /** We cancelled because setup was never finished. */
  setup_cancelled_at: Date | null;
  /** The charge that was cancelled for, or one whose date passed while setup was unfinished. */
  setup_charge_at: Date | null;
  /** What Stripe took before we got to cancel. A person refunds it. */
  setup_charged_cents: number | null;
  /** Unfinished in a database copy that was restored: they may have finished since. */
  setup_unsure_at: Date | null;
  /** Free days promised by a personal invite. Null: TRIAL_DAYS. */
  trial_days: number | null;
  /** When they last connected Google or picked a profile, for telling who is stuck in setup. */
  setup_moved_at: Date | null;
  /** The business had its free trial before, and this is what was decided about the one now running (services/repeat-trial.ts). */
  repeat_trial: "paid" | "took_over" | "allowed" | null;
};

export class ValidationError extends Error {}

export async function getAccount(ctx: AppContext, id: string, db: Db = ctx.db): Promise<Account | null> {
  const r = await db.query<Account>(`SELECT * FROM accounts WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

export async function requireAccount(ctx: AppContext, id: string, db: Db = ctx.db): Promise<Account> {
  const a = await getAccount(ctx, id, db);
  if (!a) throw new Error(`Account not found: ${id}`);
  return a;
}

export async function findByMobile(ctx: AppContext, mobile: string): Promise<Account | null> {
  const r = await ctx.db.query<Account>(`SELECT * FROM accounts WHERE mobile = $1 AND status <> 'deleted'`, [mobile]);
  return r.rows[0] ?? null;
}

export async function createAccount(ctx: AppContext, input: { ownerName: string; businessName?: string; mobile: string; email: string; timezone?: string }): Promise<Account> {
  const ownerName = cleanName(input.ownerName, "your name");
  const email = input.email.trim().toLowerCase();
  const mobile = normalizeUsPhone(input.mobile);
  if (!ownerName) throw new ValidationError("Please enter your name.");
  if (!mobile) throw new ValidationError("Please enter a US mobile number.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError("Please enter a valid email address.");
  if (await findByMobile(ctx, mobile)) throw new ValidationError("That mobile number already has an account. Sign in instead.");
  const tz = input.timezone && isValidTimeZone(input.timezone) ? input.timezone : "America/New_York";
  let r;
  try {
    r = await ctx.db.query<Account>(
      `INSERT INTO accounts (owner_name, business_name, mobile, email, timezone, texting_line, created_at, sms_consent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING *`,
      [ownerName, input.businessName?.trim() || null, mobile, email, tz, pickTextingLine(ctx.config.fromNumbers, mobile), ctx.clock.now()],
    );
  } catch (e) {
    // The same form sent twice at once: the check above passed for both, the unique index stops the second.
    if ((e as { code?: string }).code === "23505") throw new ValidationError("That mobile number already has an account. Sign in instead.");
    throw e;
  }
  return r.rows[0]!;
}

export function firstName(full: string): string {
  return full.trim().split(/\s+/)[0] ?? full;
}

/** Longest name, business name and email we keep. Far past anything real, and short enough to go in a text. */
const MAX_NAME = 80;
const MAX_EMAIL = 254;

/**
 * A person's or business's name as typed. Names go into emails and texts we send, some of them to an address
 * nobody has confirmed yet, so a name that carries a link would make us deliver someone's phishing.
 */
export function cleanName(raw: string, what: "your name" | "the business name"): string {
  const v = raw.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  if (v.length > MAX_NAME) throw new ValidationError(`Please shorten ${what} to ${MAX_NAME} characters or fewer.`);
  // "evil.com" becomes a link in most mail apps. A business may really be called that; a person isn't.
  const linkish = what === "your name" && stripContactsAndLinks(v).includes("[link removed]");
  if (linkish || /[<>@\\]|:\/\/|\bwww\.|\.[a-z]{2,}\//i.test(v)) throw new ValidationError(`Please enter ${what} without links or symbols like @ and <.`);
  return v;
}

export function cleanEmail(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (v.length > MAX_EMAIL || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(v)) throw new ValidationError("Please enter a valid email address.");
  return v;
}

export function isValidTimeZone(tz: string): boolean {
  if (tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const US_ZONE =
  /^(?:US\/.+|America\/(?:New_York|Detroit|Indiana\/.+|Indianapolis|Fort_Wayne|Kentucky\/.+|Louisville|Chicago|Menominee|North_Dakota\/.+|Denver|Boise|Shiprock|Phoenix|Los_Angeles|Anchorage|Juneau|Sitka|Metlakatla|Yakutat|Nome|Adak|Atka|Puerto_Rico|Virgin|St_Thomas)|Pacific\/(?:Honolulu|Johnston|Guam|Saipan|Pago_Pago|Samoa|Midway))$/;

/**
 * The time zone a browser gave at sign-up, if it can be a US trade's. A browser that hides it says UTC, and someone signing up
 * on holiday gives another country's: either would have us text them in the middle of the night at home.
 */
export function isUsTimeZone(tz: string): boolean {
  return US_ZONE.test(tz) && isValidTimeZone(tz);
}

/** A sign-up with no card and nothing connected: it holds its mobile number for nobody. */
export function unfinishedSignup(a: Pick<Account, "status" | "billing_status" | "google_refresh_token_enc">): boolean {
  return a.status === "pending" && a.billing_status === "none" && a.google_refresh_token_enc === null;
}

/** Delete unfinished sign-ups and what hangs off them. Callers pick the ids; run it in a transaction. */
export async function deleteUnfinishedSignups(db: Db, ids: string[]): Promise<void> {
  if (!ids.length) return;
  for (const table of ["messages", "consent_records", "oauth_states"]) await db.query(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [ids]);
  await db.query(`DELETE FROM accounts WHERE id = ANY($1::uuid[]) AND status = 'pending'`, [ids]);
}

/** Free a mobile number held only by an unfinished sign-up, for an owner moving their account to it. Returns false if a real account has it. */
export async function releaseMobile(ctx: AppContext, mobile: string, keepId: string): Promise<boolean> {
  return ctx.db.tx(async (t) => {
    const r = await t.query<Account>(`SELECT * FROM accounts WHERE mobile = $1 AND status <> 'deleted' AND id <> $2 FOR UPDATE`, [mobile, keepId]);
    const other = r.rows[0];
    if (!other) return true;
    if (!unfinishedSignup(other)) return false;
    await deleteUnfinishedSignups(t, [other.id]);
    return true;
  });
}

export function businessName(a: Account): string {
  return a.google_location_title ?? a.business_name ?? `${firstName(a.owner_name)}'s business`;
}

/** A trial or paid subscription is in place: the card step is done. */
export function billingLive(a: Pick<Account, "billing_status">): boolean {
  return a.billing_status === "trialing" || a.billing_status === "active" || a.billing_status === "past_due";
}

/** No subscription Stripe could still charge: the way forward is Checkout, not the billing portal. */
export function needsCheckout(a: Pick<Account, "billing_status">): boolean {
  return ["none", "incomplete", "incomplete_expired", "canceled"].includes(a.billing_status);
}

/**
 * Whether we should do work for this account right now: active, texting opted in,
 * a profile connected, consent given and billing in good standing.
 */
export function isServiceable(a: Account): boolean {
  return (
    a.status === "active" &&
    a.sms_opt_in_at !== null &&
    a.sms_opted_out_at === null &&
    a.consent_at !== null &&
    a.google_location_id !== null &&
    a.google_refresh_token_enc !== null &&
    a.google_disconnected_at === null &&
    ["trialing", "active", "past_due"].includes(a.billing_status) &&
    !onBillingHold(a)
  );
}

/** A card dispute is open, collection is paused in Stripe, or we put the account on hold: no drafting or posting, as for an unpaid account. */
export function onBillingHold(a: Pick<Account, "disputed_at" | "billing_paused_at"> & Partial<Pick<Account, "operator_hold_at">>): boolean {
  return a.disputed_at !== null || a.billing_paused_at !== null || Boolean(a.operator_hold_at);
}

/** Everything but the Google connection is in order: work should wait for a reconnect, not be dropped. */
export function waitingOnGoogle(a: Account): boolean {
  return !isServiceable(a) && isServiceable({ ...a, google_disconnected_at: null, google_refresh_token_enc: a.google_refresh_token_enc ?? "pending-reconnect" });
}

/** A fresh Google access token for the account, refreshing (and re-encrypting) when needed. */
export async function googleAccessToken(ctx: AppContext, account: Account): Promise<string> {
  const now = ctx.clock.now();
  if (account.google_access_token_enc && account.google_token_expires_at && account.google_token_expires_at.getTime() > now.getTime() + 60_000) {
    const token = ctx.cipher.decrypt(account.google_access_token_enc, `${account.id}:access`);
    rememberTokenOwner(token, account.id);
    return token;
  }
  if (!account.google_refresh_token_enc) throw new GoogleDisconnectedError();
  let tokens;
  try {
    tokens = await ctx.adapters.google.refresh(ctx.cipher.decrypt(account.google_refresh_token_enc, `${account.id}:refresh`));
  } catch (e) {
    if (e instanceof GoogleGrantRevokedError) {
      await markGoogleDisconnected(ctx, account);
      throw new GoogleDisconnectedError();
    }
    throw e;
  }
  await ctx.db.query(
    `UPDATE accounts SET google_access_token_enc = $2, google_token_expires_at = $3,
       google_refresh_token_enc = COALESCE($4, google_refresh_token_enc) WHERE id = $1`,
    [account.id, ctx.cipher.encrypt(tokens.accessToken, `${account.id}:access`), tokens.expiresAt, tokens.refreshToken ? ctx.cipher.encrypt(tokens.refreshToken, `${account.id}:refresh`) : null],
  );
  rememberTokenOwner(tokens.accessToken, account.id);
  return tokens.accessToken;
}

/** Thrown when an account has no working Google connection. Job handlers treat it as permanent. */
export class GoogleDisconnectedError extends Error {
  constructor() {
    super("Google is not connected for this account");
  }
}

/**
 * The owner revoked our access in their Google account (or the grant lapsed). Forget the dead
 * tokens, stop work for the account, and text them once with where to reconnect.
 */
export async function markGoogleDisconnected(ctx: AppContext, account: Account): Promise<void> {
  const now = ctx.clock.now();
  const { sendToOwner } = await import("./messaging.js");
  // "Texted" is recorded in the same transaction as the text, so a crash can't mark it sent without sending it.
  await ctx.db.tx(async (t) => {
    const r = await t.query<{ id: string }>(
      `UPDATE accounts SET google_disconnected_at = COALESCE(google_disconnected_at, $2), google_refresh_token_enc = NULL, google_access_token_enc = NULL,
         google_token_expires_at = NULL, google_reconnect_texted_at = COALESCE(google_reconnect_texted_at, $2)
       WHERE id = $1 AND google_reconnect_texted_at IS NULL RETURNING id`,
      [account.id, now],
    );
    if (!r.rowCount || account.status !== "active" || account.sms_opted_out_at) return;
    await sendToOwner(ctx, account, {
      kind: "google_disconnected",
      body: googleLostText(ctx.config.PUBLIC_BASE_URL),
      db: t,
    });
  });
}

export const googleLostText = (base: string): string => `Profile Pilot lost access to your Google profile, so new reviews and photos are on hold. Reconnect here: ${base}/onboarding`;

export async function recordConsent(ctx: AppContext, accountId: string, kind: string, granted: boolean, textShown: string, source?: string, db: Db = ctx.db, phone?: string): Promise<void> {
  // The number is stored with the record: consent is for that number, and the account's can change.
  await db.query(
    `INSERT INTO consent_records (account_id, kind, granted, text_shown, source, created_at, phone)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, (SELECT mobile FROM accounts WHERE id = $1)))`,
    [accountId, kind, granted, textShown, source ?? null, ctx.clock.now(), phone ?? null],
  );
}

/** Whether this number's last word to this account was STOP. It holds for the number until that phone opts in again. */
export async function saidStop(ctx: AppContext, accountId: string, phone: string): Promise<boolean> {
  const r = await ctx.db.query<{ kind: string }>(
    `SELECT kind FROM consent_records WHERE account_id = $1 AND phone = $2 AND kind IN ('sms_opt_in', 'sms_opt_out') ORDER BY created_at DESC, (kind = 'sms_opt_out') DESC LIMIT 1`,
    [accountId, phone],
  );
  return r.rows[0]?.kind === "sms_opt_out";
}
