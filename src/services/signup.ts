import { type AppContext, inTx, signedByUs } from "../context.js";
import { hmac, randomToken, safeEqual } from "../lib/crypto.js";
import { normalizeUsMobile, normalizeUsPhone, pickTextingLine, timeZoneOfNumber } from "../lib/phone.js";
import { enqueue } from "../queue/queue.js";
import { type Account, cleanEmail, cleanName, deleteUnfinishedSignups, findByMobile, firstName, getAccount, isUsTimeZone, recordConsent, ValidationError } from "./accounts.js";
import type { Invite } from "./invites.js";
import { maskPhone } from "./messaging.js";
import { hitRateLimit } from "./ratelimit.js";

/**
 * Sign-up that never tells the visitor whether a mobile number already has an account.
 *
 * Every well-formed sign-up gets the same answer ("check your email") from the same kind of
 * work: a lookup, at most one row written, and one queued email job. No outside service is
 * called during the request, so the answer takes the same time either way.
 *
 * - A new mobile: the account is created and a confirmation link goes to the email typed.
 *   The link is the only way into setup, so the email is proven before copies of texts go there.
 * - A mobile whose sign-up was never confirmed (no link used, no card): that sign-up is
 *   replaced, and the link goes to the newly typed email. Nothing was set up, so nothing is lost,
 *   and a typo in the first email doesn't lock the owner out for a week.
 * - Any other existing account: the email typed is ignored, and the email already on the
 *   account gets a link back in (or, for an account being closed, a note saying so).
 */

export type SignupInput = {
  ownerName: string;
  businessName?: string;
  mobile: string;
  email: string;
  timezone?: string;
  /** The texting box on the form: its exact words, whether it was ticked, and where the form came from. Kept as the first consent record. */
  consent?: { text: string; source: string; granted: boolean };
};

type CleanSignup = { ownerName: string; businessName: string | null; mobile: string; email: string; timezone: string };

/** One-time sign-in links last an hour. */
export const RESUME_TTL_SECONDS = 3600;
/** Sign-up emails to one account per day, whatever the visitor does. */
export const EMAILS_PER_DAY = 3;
const SIGN_IN_EMAILS_PER_DAY = 10;

export function validateSignup(input: SignupInput): CleanSignup {
  const ownerName = cleanName(input.ownerName, "your name");
  const businessName = cleanName(input.businessName ?? "", "the business name");
  const mobile = normalizeUsMobile(input.mobile);
  if (!ownerName) throw new ValidationError("Please enter your name.");
  if (!mobile) throw new ValidationError("Please enter a US mobile number.");
  const email = cleanEmail(input.email);
  // Without JavaScript the form can't say. They can change it on their account page.
  const timezone = input.timezone && isUsTimeZone(input.timezone) ? input.timezone : timeZoneOfNumber(mobile);
  return { ownerName, businessName: businessName || null, mobile, email, timezone };
}

/** Nothing has been set up on this sign-up: its link was never used and no card was added. */
export function unconfirmedSignup(a: Pick<Account, "status" | "email_confirmed_at" | "billing_status" | "google_sub">): boolean {
  return a.status === "pending" && a.email_confirmed_at === null && a.billing_status === "none" && a.google_sub === null;
}

/**
 * Start or restart a sign-up. Throws ValidationError only for badly formed input, never because an account exists.
 * With an invite, returns false if someone else finished signing up with it at the same moment: then nothing was started.
 */
export async function startSignup(ctx: AppContext, input: SignupInput, invite?: Invite): Promise<boolean> {
  const v = validateSignup(input);
  const agreedAt = input.consent?.granted ? ctx.clock.now() : null;
  let existing = await findByMobile(ctx, v.mobile);
  if (!existing) {
    try {
      const r = await ctx.db.query<{ id: string }>(
        `INSERT INTO accounts (owner_name, business_name, mobile, email, timezone, texting_line, created_at, sms_consent_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [v.ownerName, v.businessName, v.mobile, v.email, v.timezone, pickTextingLine(ctx.config.fromNumbers, v.mobile), ctx.clock.now(), agreedAt],
      );
      const id = r.rows[0]!.id;
      if (invite && !(await useInvite(ctx, invite, id))) {
        await deleteUnfinishedSignups(ctx.db, [id]);
        return false;
      }
      await recordSignupConsent(ctx, id, input);
      await enqueue(ctx, "account.signup_email", { accountId: id, kind: "confirm" });
      return true;
    } catch (e) {
      // Two sign-ups for one new number at the same moment: the other one won.
      if ((e as { code?: string }).code !== "23505") throw e;
      existing = await findByMobile(ctx, v.mobile);
      if (!existing) throw e;
    }
  }
  if (invite && !(await useInvite(ctx, invite, existing.id))) return false;
  if (unconfirmedSignup(existing)) {
    // The form sent twice, or filled in again: the link already in their inbox goes on working. One that went to a mistyped address ends.
    const upd = await ctx.db.query(
      `UPDATE accounts SET owner_name = $2, business_name = $3, email = $4, timezone = $5, sms_consent_at = $6, resume_nonce = CASE WHEN email = $4 THEN resume_nonce END
       WHERE id = $1 AND status = 'pending' AND email_confirmed_at IS NULL AND billing_status = 'none' AND google_sub IS NULL`,
      [existing.id, v.ownerName, v.businessName, v.email, v.timezone, agreedAt],
    );
    if (upd.rowCount) {
      await recordSignupConsent(ctx, existing.id, input);
      await enqueue(ctx, "account.signup_email", { accountId: existing.id, kind: "confirm" });
      return true;
    }
  }
  await enqueue(ctx, "account.signup_email", { accountId: existing.id, kind: "existing" });
  return true;
}

/**
 * Tie an invite to a sign-up and give it the free days it promised. An earlier sign-up made with the same invite
 * whose email link was never opened is replaced: it was a typo, or someone who only had a look. An account that already
 * has a plan doesn't use the invite up. Returns false when it has been used by someone else, or ended.
 */
async function useInvite(ctx: AppContext, invite: Invite, accountId: string): Promise<boolean> {
  const now = ctx.clock.now();
  return inTx(ctx, async (tc) => {
    const inv = (await tc.db.query<Invite>(`SELECT * FROM invites WHERE id = $1 FOR UPDATE`, [invite.id])).rows[0];
    if (!inv || inv.withdrawn_at || inv.expires_at <= now) return false;
    if (inv.account_id && inv.account_id !== accountId) {
      const other = (await tc.db.query<Account>(`SELECT * FROM accounts WHERE id = $1 FOR UPDATE`, [inv.account_id])).rows[0];
      if (other && !unconfirmedSignup(other)) return false;
      if (other) await deleteUnfinishedSignups(tc.db, [other.id]);
    }
    const mine = await tc.db.query(`UPDATE accounts SET trial_days = $2 WHERE id = $1 AND status = 'pending' AND billing_status = 'none' AND stripe_subscription_id IS NULL`, [accountId, inv.free_days]);
    if (mine.rowCount) await tc.db.query(`UPDATE invites SET account_id = $2, signed_up_at = $3, opened_at = COALESCE(opened_at, $3) WHERE id = $1`, [inv.id, accountId, now]);
    return true;
  });
}

/** The answer to the form's texting box, with its words. The YES (or START) by text is recorded separately. */
async function recordSignupConsent(ctx: AppContext, accountId: string, input: SignupInput): Promise<void> {
  if (input.consent) await recordConsent(ctx, accountId, "sms_signup", input.consent.granted, input.consent.text, input.consent.source);
}

/** Pages a sign-in link may lead to, by name. Never a path from the address bar: that would let anyone send people elsewhere. */
export const SIGN_IN_NEXT = { cancel: "/account/cancel" } as const;
export type SignInNext = keyof typeof SIGN_IN_NEXT;
export const signInNext = (v: unknown): SignInNext | undefined => (v === "cancel" ? v : undefined);

/** An account id that matches nobody, so asking for a link does the same work whether or not there is an account. */
const NOBODY = "00000000-0000-0000-0000-000000000000";
/** Accounts one email address can have a link sent for (someone who runs two businesses). */
const MAX_LINKS = 5;

/**
 * "Email me a sign-in link", by email address or mobile number. The link only ever goes to the email already on
 * the account, and the page says the same thing whatever was typed.
 */
export async function startSignIn(ctx: AppContext, typed: string, next?: SignInNext): Promise<void> {
  const v = typed.trim();
  const mobile = normalizeUsPhone(v.slice(0, 40));
  const email = v.includes("@") ? cleanEmail(v) : null;
  if (!mobile && !email) throw new ValidationError("Please enter the email address or mobile number on your account.");
  const r = await ctx.db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE status <> 'deleted' AND (${email ? "email" : "mobile"} = $1) ORDER BY created_at DESC LIMIT ${MAX_LINKS}`,
    [email ?? mobile],
  );
  for (const id of r.rows.length ? r.rows.map((x) => x.id) : [NOBODY]) await enqueue(ctx, "account.signup_email", { accountId: id, kind: "sign_in", ...(next ? { next } : {}) });
}

/** The email a sign-up asked for. Runs as a job, so the sign-up page answers before (and whether or not) any email goes. */
export async function sendSignupEmail(ctx: AppContext, accountId: string, kind: "confirm" | "existing" | "sign_in", next?: SignInNext, again = false): Promise<void> {
  const a = await getAccount(ctx, accountId);
  if (!a || a.status === "deleted") return;
  // Sign-in links have their own budget: someone filling in the sign-up form with an owner's number can't use up their way in.
  // One email counts once, however many tries it takes: an outage would otherwise use up the day's budget and the email never go.
  const [bucket, perDay] = kind === "sign_in" ? [`signin_email:${a.id}`, SIGN_IN_EMAILS_PER_DAY] : [`signup_email:${a.id}`, EMAILS_PER_DAY];
  if (!again && (await hitRateLimit(ctx, bucket, perDay, 24 * 3600_000))) return;
  const base = ctx.config.PUBLIC_BASE_URL;
  const name = firstName(a.owner_name);
  if (a.status === "cancelled") {
    await ctx.adapters.email.send({
      to: a.email,
      subject: "Profile Pilot: your account is closing",
      text: `Hi ${name},\n\nSomeone (hopefully you) tried to ${kind === "sign_in" ? "sign in to" : "sign up for"} Profile Pilot with your ${kind === "sign_in" ? "details" : `mobile number ${maskPhone(a.mobile)}`}. Your account is being closed right now. Once that's done, usually within a day, you can sign up again with the same number.\n\nIf this wasn't you, you can ignore this email.\n\nProfile Pilot`,
    });
    return;
  }
  const link = `${base}/resume?t=${encodeURIComponent(await createResumeToken(ctx, a))}${next ? `&next=${next}` : ""}`;
  if (kind !== "existing" && unconfirmedSignup(a)) {
    await ctx.adapters.email.send({
      to: a.email,
      subject: "Profile Pilot: confirm your email",
      text: `Hi ${name},\n\nTap this link to confirm your email and start setting up Profile Pilot. It works once, for one hour.\n\n${link}\n\nIf you didn't sign up, you can ignore this email.\n\nProfile Pilot`,
    });
    return;
  }
  const setupDone = a.status === "active";
  if (kind === "sign_in" && setupDone) {
    const which = a.google_location_title ?? a.business_name;
    await ctx.adapters.email.send({
      to: a.email,
      subject: "Profile Pilot: your sign-in link",
      text: `Hi ${name},\n\nTap this link to sign in to Profile Pilot${which ? ` for ${which}` : ""}. It works once, for one hour.\n\n${link}\n\nIf you didn't ask for this, you can ignore this email: nothing has changed.\n\nProfile Pilot`,
    });
    return;
  }
  await ctx.adapters.email.send({
    to: a.email,
    subject: setupDone ? "Profile Pilot: sign in to your account" : "Profile Pilot: continue setting up",
    text: setupDone
      ? `Hi ${name},\n\nSomeone (hopefully you) tried to sign up for Profile Pilot with your mobile number ${maskPhone(a.mobile)}, which already has an account. Tap this link to sign in. It works once, for one hour.\n\n${link}\n\nYou can also sign in with Google at ${base}/login. If this wasn't you, you can ignore this email: nothing has changed.\n\nProfile Pilot`
      : `Hi ${name},\n\nTap this link to pick up your Profile Pilot setup where you left off. It works once, for one hour.\n\n${link}\n\nIf you didn't ask for this, you can ignore this email.\n\nProfile Pilot`,
  });
}

/**
 * A one-time sign-in link: the nonce is stored on the account and cleared when any link carrying it is used.
 * A second request within the hour reuses it, so it doesn't kill the link already in the owner's inbox
 * (emails arrive out of order, and anyone can ask for a link). The nonce starts with its own expiry.
 */
export async function createResumeToken(ctx: AppContext, a: Pick<Account, "id">): Promise<string> {
  const now = Math.floor(ctx.clock.now().getTime() / 1000);
  const fresh = `${now + 2 * RESUME_TTL_SECONDS}~${randomToken()}`;
  const r = await ctx.db.query<{ resume_nonce: string }>(
    `UPDATE accounts SET resume_nonce = CASE WHEN resume_nonce ~ '^[0-9]{1,12}~' AND split_part(resume_nonce, '~', 1)::bigint >= $3 THEN resume_nonce ELSE $2 END WHERE id = $1 RETURNING resume_nonce`,
    [a.id, fresh, now + RESUME_TTL_SECONDS],
  );
  const nonce = r.rows[0]?.resume_nonce ?? fresh;
  const value = `${a.id}.${nonce}.${now + RESUME_TTL_SECONDS}`;
  return `${value}.${hmac(ctx.sessionSecret, `resume:${value}`)}`;
}

export async function checkResumeToken(ctx: AppContext, t: string): Promise<{ a: Account; nonce: string } | null> {
  const [id, nonce, exp, sig] = t.split(".");
  const ok =
    id && nonce && exp && sig && /^[0-9a-f-]{36}$/i.test(id) && signedByUs(ctx, `resume:${id}.${nonce}.${exp}`, sig) && Number(exp) * 1000 > ctx.clock.now().getTime();
  const a = ok ? await getAccount(ctx, id!) : null;
  if (!a || a.status === "deleted" || !a.resume_nonce || !safeEqual(a.resume_nonce, nonce!)) return null;
  return { a, nonce: nonce! };
}

/** Use a link: it works once, and using it proves the email address. Returns the account, or null if the link was spent or expired. */
export async function useResumeToken(ctx: AppContext, t: string): Promise<Account | null> {
  const found = await checkResumeToken(ctx, t);
  if (!found) return null;
  const used = await ctx.db.query(`UPDATE accounts SET resume_nonce = NULL, email_confirmed_at = COALESCE(email_confirmed_at, $3) WHERE id = $1 AND resume_nonce = $2`, [
    found.a.id,
    found.nonce,
    ctx.clock.now(),
  ]);
  return used.rowCount ? found.a : null;
}
