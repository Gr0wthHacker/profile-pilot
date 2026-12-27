import { randomInt } from "node:crypto";
import type { AppContext } from "../context.js";
import type { Db } from "../db/db.js";
import { DAY, HOUR, localParts, shortDate } from "../lib/time.js";

/**
 * Personal invites, for the first owners: a single-use link with a longer free trial, which works while sign-up is
 * otherwise closed. The operator sends it from their own phone or mail. We never write to an invited person ourselves:
 * they haven't agreed to anything.
 *
 * An invite is tied to the sign-up it made, but counts as used only once that sign-up's email link was opened. Before
 * that the same person may send the form again (a typo in their number or address) and the new sign-up replaces the
 * old one. A sign-up that is deleted because no card was ever added gives the invite back.
 *
 * What it promised is kept on the account (accounts.trial_days), so it holds whatever happens to the invite.
 */

export type Invite = {
  id: string;
  token: string;
  created_at: Date;
  created_by: string;
  first_name: string | null;
  business_name: string | null;
  mobile: string | null;
  email: string | null;
  note: string | null;
  free_days: number;
  expires_at: Date;
  opened_at: Date | null;
  withdrawn_at: Date | null;
  account_id: string | null;
  signed_up_at: Date | null;
};

export const INVITE_FREE_DAYS = 30;
export const INVITE_MAX_FREE_DAYS = 90;
/** How long the link works. Short, because it holds someone's name and number who isn't a customer yet. */
export const INVITE_OPEN_DAYS = 14;

/** No letters or digits that look alike, and nothing a messaging app could leave off the end of a link. 20 of them is about 99 bits. */
const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const LENGTH = 20;
export const newInviteToken = (): string => Array.from({ length: LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join("");
const SHAPE = new RegExp(`^[${LETTERS}]{${LENGTH}}$`);
export const looksPersonal = (code: string): boolean => SHAPE.test(code.trim().toLowerCase());

/** The message names the last day the link works, so it stops at 6 AM Eastern the morning after: by then that day is over in Hawaii too. */
const EASTERN = "America/New_York";
export function inviteExpiry(now: Date): Date {
  let t = Math.floor((now.getTime() + (INVITE_OPEN_DAYS + 1) * DAY) / HOUR) * HOUR;
  while (localParts(new Date(t), EASTERN).hour !== 6) t -= HOUR;
  return new Date(t);
}
export const inviteLastDay = (i: Pick<Invite, "expires_at">): string => shortDate(localParts(new Date(i.expires_at.getTime() - 7 * HOUR), EASTERN));

/** open: it can be used. used: someone signed up with it. ended: withdrawn or run out. */
export type InviteState = "open" | "used" | "ended";

/** The invite a link or form names, if there is one. Anything that doesn't look like a token isn't looked up. */
export async function findInvite(ctx: AppContext, raw: string | undefined): Promise<{ invite: Invite; state: InviteState } | null> {
  const token = (raw ?? "").trim().toLowerCase();
  if (!SHAPE.test(token)) return null;
  const r = await ctx.db.query<Invite & { taken: boolean }>(
    `SELECT i.*, a.id IS NOT NULL AND NOT (a.status = 'pending' AND a.email_confirmed_at IS NULL AND a.billing_status = 'none' AND a.google_sub IS NULL) AS taken
     FROM invites i LEFT JOIN accounts a ON a.id = i.account_id WHERE i.token = $1`,
    [token],
  );
  const row = r.rows[0];
  if (!row) return null;
  const { taken, ...invite } = row;
  return { invite, state: taken ? "used" : invite.withdrawn_at || invite.expires_at <= ctx.clock.now() ? "ended" : "open" };
}

export async function noteInviteOpened(ctx: AppContext, id: string): Promise<void> {
  await ctx.db.query(`UPDATE invites SET opened_at = $2 WHERE id = $1 AND opened_at IS NULL`, [id, ctx.clock.now()]);
}

export const inviteLink = (ctx: Pick<AppContext, "config">, i: Pick<Invite, "token">): string => `${ctx.config.PUBLIC_BASE_URL}/start?invite=${i.token}`;

const FORGET = `first_name = NULL, business_name = NULL, mobile = NULL, email = NULL, note = NULL`;

export async function withdrawInvite(ctx: AppContext, id: string): Promise<boolean> {
  const r = await ctx.db.query(`UPDATE invites SET withdrawn_at = $2, ${FORGET} WHERE id = $1 AND withdrawn_at IS NULL AND account_id IS NULL AND expires_at > $2`, [id, ctx.clock.now()]);
  return r.rowCount > 0;
}

/** Daily: names, numbers and notes go from invites that ran out unused, and from used ones once the trial has begun (the account has them then). */
export async function purgeInvites(ctx: AppContext, db: Db = ctx.db): Promise<void> {
  const now = ctx.clock.now();
  await db.query(
    `UPDATE invites i SET ${FORGET} WHERE COALESCE(first_name, business_name, mobile, email, note) IS NOT NULL
       AND ((i.account_id IS NULL AND i.expires_at <= $1) OR EXISTS (SELECT 1 FROM accounts a WHERE a.id = i.account_id AND (a.billing_status <> 'none' OR a.status IN ('cancelled', 'deleted'))))`,
    [now],
  );
  await db.query(`DELETE FROM invites WHERE account_id IS NULL AND expires_at < $1`, [new Date(now.getTime() - 90 * DAY)]);
}
