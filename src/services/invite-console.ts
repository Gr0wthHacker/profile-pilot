import type { AppContext } from "../context.js";
import { normalizeUsMobile } from "../lib/phone.js";
import { cleanEmail, cleanName, ValidationError } from "./accounts.js";
import { type Invite, INVITE_FREE_DAYS, INVITE_MAX_FREE_DAYS, inviteExpiry, inviteLastDay, inviteLink, newInviteToken, withdrawInvite } from "./invites.js";
import { audit, NAME_SQL, type Outcome, type State, STATE_SQL, STATES } from "./operator.js";

/** The operator's side of invites: making one, seeing how each is going, and the words to send. Used by /ops/invites and scripts/ops.ts. */

export type InviteInput = { firstName: string; businessName: string; mobile?: string; email?: string; days?: string; note?: string };
export const MAX_NOTE = 300;

/** An invite is never shorter than the trial everyone else gets. */
export const minFreeDays = (ctx: Pick<AppContext, "config">): number => Math.max(1, ctx.config.TRIAL_DAYS);
export const defaultFreeDays = (ctx: Pick<AppContext, "config">): number => Math.max(INVITE_FREE_DAYS, minFreeDays(ctx));

export async function createInvite(ctx: AppContext, operator: string, input: InviteInput): Promise<Outcome & { id?: string }> {
  let first: string, business: string, email: string | null;
  try {
    first = cleanName(input.firstName, "your name");
    business = cleanName(input.businessName, "the business name");
    email = input.email?.trim() ? cleanEmail(input.email) : null;
  } catch (e) {
    if (e instanceof ValidationError) return { ok: false, message: e.message.replace("your name", "their first name") };
    throw e;
  }
  if (!first || !business) return { ok: false, message: "Enter their first name and the business name." };
  const mobile = input.mobile?.trim() ? normalizeUsMobile(input.mobile) : null;
  if (input.mobile?.trim() && !mobile) return { ok: false, message: "That isn't a US mobile number. Leave it empty if you're not sure." };
  const days = input.days?.trim() ? Number(input.days) : defaultFreeDays(ctx);
  if (!Number.isInteger(days) || days < minFreeDays(ctx) || days > INVITE_MAX_FREE_DAYS) return { ok: false, message: `Pick a number of free days from ${minFreeDays(ctx)} to ${INVITE_MAX_FREE_DAYS}.` };
  const note = input.note?.trim() || null;
  if (note && note.length > MAX_NOTE) return { ok: false, message: `Keep the note under ${MAX_NOTE} characters.` };
  const now = ctx.clock.now();
  const made = await ctx.db.tx(async (t) => {
    // The button pressed twice: the invite just made is the one they want, not a second link for the same person.
    await t.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`ops_invite:${operator}`]);
    const same = await t.query<{ id: string }>(
      `SELECT id FROM invites WHERE created_by = $1 AND created_at > $2 AND withdrawn_at IS NULL AND first_name = $3 AND business_name = $4 AND mobile IS NOT DISTINCT FROM $5 AND email IS NOT DISTINCT FROM $6 AND note IS NOT DISTINCT FROM $7 AND free_days = $8 LIMIT 1`,
      [operator, new Date(now.getTime() - 60_000), first, business, mobile, email, note, days],
    );
    if (same.rows[0]) return { id: same.rows[0].id, again: true };
    const r = await t.query<{ id: string }>(
      `INSERT INTO invites (token, created_at, created_by, first_name, business_name, mobile, email, note, free_days, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [newInviteToken(), now, operator, first, business, mobile, email, note, days, inviteExpiry(now)],
    );
    return { id: r.rows[0]!.id, again: false };
  });
  const { id } = made;
  if (made.again) return { ok: true, message: "The invite is ready.", id };
  // The log keeps no name: the invite's own details are deleted when it runs out, and this record isn't.
  await audit(ctx, { operator, action: "invite", detail: `${days} free days (${id})` });
  return { ok: true, message: "The invite is ready. Copy the message below and send it yourself: we never write to someone who hasn't signed up.", id };
}

export async function cancelInvite(ctx: AppContext, operator: string, id: string): Promise<Outcome> {
  if (!(await withdrawInvite(ctx, id))) return { ok: false, message: "It has been used, or had already ended." };
  await audit(ctx, { operator, action: "invite-withdraw", detail: id });
  return { ok: true, message: "Withdrawn. The link has stopped working and their details are deleted." };
}

/** What to paste into your own phone or mail. */
export function inviteMessage(ctx: AppContext, i: Invite): string {
  return (
    `Hi ${i.first_name ?? "there"}, here's your invite to try Profile Pilot${i.business_name ? ` for ${i.business_name}` : ""}. It writes a reply to each new Google review and texts it to you. You text back YES and it's posted.\n\n` +
    `Your first ${i.free_days} days are free. You need a card to start, and you'll get an email before it's ever charged. You can do it all on your phone.\n\n` +
    `The link is only for you and works until ${inviteLastDay(i)}: ${inviteLink(ctx, i)}`
  );
}

export type InviteRow = Invite & {
  /** Where it stands, in the words the list shows. */
  status: string;
  phase: "not_opened" | "opened" | "signed_up" | "live" | "over";
  /** The business as it is called now, once there is an account. */
  account_name: string | null;
  account_state: State | null;
};

export async function listInvites(ctx: AppContext, id?: string): Promise<InviteRow[]> {
  const now = ctx.clock.now();
  const r = await ctx.db.query<Invite & { account_name: string | null; account_state: State | null }>(
    `SELECT i.*, ${NAME_SQL} AS account_name, CASE WHEN a.id IS NOT NULL THEN ${STATE_SQL} END AS account_state
     FROM invites i LEFT JOIN accounts a ON a.id = i.account_id WHERE $1::uuid IS NULL OR i.id = $1::uuid ORDER BY i.created_at DESC LIMIT 200`,
    [id ?? null],
  );
  return r.rows.map((i) => {
    const s = i.account_state;
    if (s?.startsWith("setup")) return { ...i, phase: "signed_up", status: `Signed up. ${STATES[s]}` };
    if (s === "closed" || s === "closing") return { ...i, phase: "over", status: STATES[s] };
    if (s) return { ...i, phase: "live", status: `Live. ${STATES[s]}` };
    if (i.withdrawn_at) return { ...i, phase: "over", status: "Withdrawn" };
    if (i.expires_at <= now) return { ...i, phase: "over", status: `Ran out ${inviteLastDay(i)}${i.opened_at ? ", opened but not used" : ", never opened"}` };
    return i.opened_at ? { ...i, phase: "opened", status: "Opened, not signed up" } : { ...i, phase: "not_opened", status: "Not opened" };
  });
}

/** Things to know before sending it. Read again each time, because someone may have signed up since. */
export async function inviteWarnings(ctx: AppContext, i: Invite): Promise<string[]> {
  if (i.account_id || (!i.mobile && !i.email)) return [];
  const out: string[] = [];
  const known = (
    await ctx.db.query<{ open: number; served: number }>(
      `SELECT count(*) FILTER (WHERE status <> 'deleted' AND billing_status <> 'none')::int AS open, count(*) FILTER (WHERE status = 'deleted' AND sms_opt_in_at IS NOT NULL AND stripe_subscription_id IS NOT NULL)::int AS served
       FROM accounts WHERE mobile = $1 OR email = $2`,
      [i.mobile, i.email],
    )
  ).rows[0]!;
  if (Number(known.open)) out.push("Someone with that mobile or email already has an account, so this link would only send them a sign-in email.");
  else if (Number(known.served)) out.push("Someone with that mobile or email has had a free trial before. There is one each, so they would be told their card is charged right away.");
  const twice = await ctx.db.query(`SELECT 1 FROM invites WHERE id <> $1 AND account_id IS NULL AND withdrawn_at IS NULL AND expires_at > $4 AND (mobile = $2 OR email = $3) LIMIT 1`, [i.id, i.mobile, i.email, ctx.clock.now()]);
  if (twice.rowCount) out.push("They have another open invite. Withdraw the one you don't send.");
  return out;
}

/** "2 not opened, 1 opened, 3 in setup, 4 live", or null when there are none. */
export function inviteCounts(rows: InviteRow[]): string | null {
  const n = (phase: InviteRow["phase"]) => rows.filter((r) => r.phase === phase).length;
  return rows.length ? `${n("not_opened")} not opened, ${n("opened")} opened, ${n("signed_up")} in setup, ${n("live")} live${n("over") ? `, ${n("over")} over` : ""}` : null;
}
