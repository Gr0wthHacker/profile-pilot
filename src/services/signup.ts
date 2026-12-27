import type { AppContext } from "../context.js";
import { hmac, randomToken, safeEqual } from "../lib/crypto.js";
import { normalizeUsPhone, pickTextingLine } from "../lib/phone.js";
import { enqueue } from "../queue/queue.js";
import { type Account, findByMobile, firstName, getAccount, ValidationError } from "./accounts.js";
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

export type SignupInput = { ownerName: string; businessName?: string; mobile: string; email: string; timezone?: string };

type CleanSignup = { ownerName: string; businessName: string | null; mobile: string; email: string; timezone: string };

/** One-time sign-in links last an hour. */
export const RESUME_TTL_SECONDS = 3600;
/** Sign-up emails to one account per day, whatever the visitor does. */
export const EMAILS_PER_DAY = 3;

export function validateSignup(input: SignupInput): CleanSignup {
  const ownerName = input.ownerName.trim();
  const email = input.email.trim().toLowerCase();
  const mobile = normalizeUsPhone(input.mobile);
  if (!ownerName) throw new ValidationError("Please enter your name.");
  if (!mobile) throw new ValidationError("Please enter a US mobile number.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError("Please enter a valid email address.");
  const timezone = input.timezone && isValidTimeZone(input.timezone) ? input.timezone : "America/New_York";
  return { ownerName, businessName: input.businessName?.trim() || null, mobile, email, timezone };
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Nothing has been set up on this sign-up: its link was never used and no card was added. */
export function unconfirmedSignup(a: Pick<Account, "status" | "email_confirmed_at" | "billing_status" | "google_sub">): boolean {
  return a.status === "pending" && a.email_confirmed_at === null && a.billing_status === "none" && a.google_sub === null;
}

/** Start or restart a sign-up. Throws ValidationError only for badly formed input, never because an account exists. */
export async function startSignup(ctx: AppContext, input: SignupInput): Promise<void> {
  const v = validateSignup(input);
  let existing = await findByMobile(ctx, v.mobile);
  if (!existing) {
    try {
      const r = await ctx.db.query<{ id: string }>(
        `INSERT INTO accounts (owner_name, business_name, mobile, email, timezone, texting_line, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [v.ownerName, v.businessName, v.mobile, v.email, v.timezone, pickTextingLine(ctx.config.fromNumbers, v.mobile), ctx.clock.now()],
      );
      await enqueue(ctx, "account.signup_email", { accountId: r.rows[0]!.id, kind: "confirm" });
      return;
    } catch (e) {
      // Two sign-ups for one new number at the same moment: the other one won.
      if ((e as { code?: string }).code !== "23505") throw e;
      existing = await findByMobile(ctx, v.mobile);
      if (!existing) throw e;
    }
  }
  if (unconfirmedSignup(existing)) {
    const upd = await ctx.db.query(
      `UPDATE accounts SET owner_name = $2, business_name = $3, email = $4, timezone = $5, resume_nonce = NULL
       WHERE id = $1 AND status = 'pending' AND email_confirmed_at IS NULL AND billing_status = 'none' AND google_sub IS NULL`,
      [existing.id, v.ownerName, v.businessName, v.email, v.timezone],
    );
    if (upd.rowCount) {
      await enqueue(ctx, "account.signup_email", { accountId: existing.id, kind: "confirm" });
      return;
    }
  }
  await enqueue(ctx, "account.signup_email", { accountId: existing.id, kind: "existing" });
}

/** The email a sign-up asked for. Runs as a job, so the sign-up page answers before (and whether or not) any email goes. */
export async function sendSignupEmail(ctx: AppContext, accountId: string, kind: "confirm" | "existing"): Promise<void> {
  const a = await getAccount(ctx, accountId);
  if (!a || a.status === "deleted") return;
  if (await hitRateLimit(ctx, `signup_email:${a.id}`, EMAILS_PER_DAY, 24 * 3600_000)) return;
  const base = ctx.config.PUBLIC_BASE_URL;
  const name = firstName(a.owner_name);
  if (a.status === "cancelled") {
    await ctx.adapters.email.send({
      to: a.email,
      subject: "Profile Pilot: your account is closing",
      text: `Hi ${name},\n\nSomeone (hopefully you) tried to sign up for Profile Pilot with your mobile number ${maskPhone(a.mobile)}. Your account is being closed right now. Once that's done, usually within a day, you can sign up again with the same number.\n\nIf this wasn't you, you can ignore this email.\n\nProfile Pilot`,
    });
    return;
  }
  const link = `${base}/resume?t=${encodeURIComponent(await createResumeToken(ctx, a))}`;
  if (kind === "confirm" && unconfirmedSignup(a)) {
    await ctx.adapters.email.send({
      to: a.email,
      subject: "Profile Pilot: confirm your email",
      text: `Hi ${name},\n\nTap this link to confirm your email and start setting up Profile Pilot. It works once, for one hour.\n\n${link}\n\nIf you didn't sign up, you can ignore this email.\n\nProfile Pilot`,
    });
    return;
  }
  const setupDone = a.status === "active";
  await ctx.adapters.email.send({
    to: a.email,
    subject: setupDone ? "Profile Pilot: sign in to your account" : "Profile Pilot: continue setting up",
    text: setupDone
      ? `Hi ${name},\n\nSomeone (hopefully you) tried to sign up for Profile Pilot with your mobile number ${maskPhone(a.mobile)}, which already has an account. Tap this link to sign in. It works once, for one hour.\n\n${link}\n\nYou can also sign in with Google at ${base}/login. If this wasn't you, you can ignore this email: nothing has changed.\n\nProfile Pilot`
      : `Hi ${name},\n\nTap this link to pick up your Profile Pilot setup where you left off. It works once, for one hour.\n\n${link}\n\nIf you didn't ask for this, you can ignore this email.\n\nProfile Pilot`,
  });
}

/** A one-time sign-in link: the nonce is stored on the account and cleared when the link is used. */
export async function createResumeToken(ctx: AppContext, a: Pick<Account, "id">): Promise<string> {
  const nonce = randomToken();
  await ctx.db.query(`UPDATE accounts SET resume_nonce = $2 WHERE id = $1`, [a.id, nonce]);
  const value = `${a.id}.${nonce}.${Math.floor(ctx.clock.now().getTime() / 1000) + RESUME_TTL_SECONDS}`;
  return `${value}.${hmac(ctx.sessionSecret, `resume:${value}`)}`;
}

export async function checkResumeToken(ctx: AppContext, t: string): Promise<{ a: Account; nonce: string } | null> {
  const [id, nonce, exp, sig] = t.split(".");
  const ok =
    id && nonce && exp && sig && /^[0-9a-f-]{36}$/i.test(id) && safeEqual(sig, hmac(ctx.sessionSecret, `resume:${id}.${nonce}.${exp}`)) && Number(exp) * 1000 > ctx.clock.now().getTime();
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
