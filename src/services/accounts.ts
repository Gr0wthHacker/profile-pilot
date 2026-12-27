import { GoogleGrantRevokedError } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { normalizeUsPhone, pickTextingLine } from "../lib/phone.js";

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
  checkout_reminder_at: Date | null;
  resume_nonce: string | null;
  email_confirmed_at: Date | null;
  disputed_at: Date | null;
  billing_paused_at: Date | null;
  operator_hold_at: Date | null;
  first_paid_at: Date | null;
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
  const ownerName = input.ownerName.trim();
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
      `INSERT INTO accounts (owner_name, business_name, mobile, email, timezone, texting_line, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [ownerName, input.businessName?.trim() || null, mobile, email, tz, pickTextingLine(ctx.config.fromNumbers, mobile), ctx.clock.now()],
    );
  } catch (e) {
    // The same form sent twice at once: the check above passed for both, the unique index stops the second.
    if ((e as { code?: string }).code === "23505") throw new ValidationError("That mobile number already has an account. Sign in instead.");
    throw e;
  }
  return r.rows[0]!;
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function firstName(full: string): string {
  return full.trim().split(/\s+/)[0] ?? full;
}

export function businessName(a: Account): string {
  return a.google_location_title ?? a.business_name ?? `${firstName(a.owner_name)}'s business`;
}

/**
 * Whether we should do work for this account right now: active, texting opted in,
 * a profile connected, consent given and billing in good standing.
 */
/** A trial or paid subscription is in place: the card step is done. */
export function billingLive(a: Pick<Account, "billing_status">): boolean {
  return a.billing_status === "trialing" || a.billing_status === "active" || a.billing_status === "past_due";
}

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
    return ctx.cipher.decrypt(account.google_access_token_enc, `${account.id}:access`);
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
      body: `Profile Pilot lost access to your Google profile, so new reviews and photos are on hold. Reconnect here: ${ctx.config.PUBLIC_BASE_URL}/onboarding`,
      db: t,
    });
  });
}

export async function recordConsent(ctx: AppContext, accountId: string, kind: string, granted: boolean, textShown: string, source?: string, db: Db = ctx.db): Promise<void> {
  await db.query(`INSERT INTO consent_records (account_id, kind, granted, text_shown, source, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
    accountId,
    kind,
    granted,
    textShown,
    source ?? null,
    ctx.clock.now(),
  ]);
}
