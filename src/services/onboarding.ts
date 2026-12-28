import type { GoogleLocation, GoogleTokens } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import { DAY, HOUR, isoDate, localParts, nextSendableTime } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, billingLive, firstName, googleAccessToken, isServiceable, needsCheckout, recordConsent, requireAccount } from "./accounts.js";
import { sendToOwner } from "./messaging.js";
import { formatUsPhone } from "../lib/phone.js";
import { reviewerShortName } from "../lib/text.js";
import { photoJobKey } from "./photos.js";
import { repeatTrial } from "./repeat-trial.js";
import { draftForReview, draftOrEmpty } from "./reviews.js";

/**
 * Setup: sign up → card for the trial → connect Google → pick the profile →
 * consent screen → texting line opt-in (YES) → welcome, sample draft, photo invite.
 */

/** Wording of the consent checkbox, stored verbatim with each consent record (Google third-party policy). */
export const CONSENT_TEXT =
  "I authorize Profile Pilot to post photos and updates to my Google Business Profile and to post review replies on my behalf, " +
  "only after I approve each reply by text, unless I turn on auto-replies below. I can withdraw this at any time by texting STOP or cancelling on the web.";

/** The separate, optional auto-reply box (spec): only 4 and 5 star reviews with no written comment. */
export const AUTO_REPLY_TEXT =
  "Also reply automatically to 4 and 5 star reviews that have no written comment, with a short thank-you in my voice, and text me what was posted. " +
  "Reviews with 1 to 3 stars, or with any written comment, always wait for my approval. I can turn this off any time by texting AUTO OFF.";

export const FREE_NOTICE = "Google Business Profile is a free service from Google. Profile Pilot is an independent service and is not affiliated with or endorsed by Google.";

export const OPT_IN_TEXT =
  "Profile Pilot: Reply YES to get review drafts, photo confirmations, account alerts and your Monday report here. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.";

/**
 * The texting agreement: the label of the optional box on the sign-up form, and the words on the setup page for
 * someone who left it unticked. Stored word for word with each consent record. Carriers check it for the program
 * name, what is sent, how often, rates, HELP, STOP, and that nobody has to agree in order to buy.
 */
export function smsConsentText(calls: boolean): string {
  return `I agree to receive account texts from Profile Pilot: review drafts, photo confirmations and reminders, questions about your hours, alerts about your Google profile, a weekly summary,${calls ? " missed-call alerts," : ""} a question about how it's working for you, and setup and billing notices. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out. Consent is not a condition of purchase.`;
}

/** The text that confirms the opt-in. Carriers want the program name, how often, rates, HELP and STOP in it, in 320 characters or fewer. */
export function welcomeText(name: string): string {
  return `Profile Pilot: you're all set, ${name}. New review? I'll text you a reply to approve. Every Monday you'll get your Google numbers.\n\nFirst win: text me a photo from a recent job and I'll post it to your profile.\n\nMsg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.`;
}

/** What the box is for, said beside it: without texts the service has no way to ask for an approval. */
export const TEXTS_NEEDED = "Profile Pilot works by text. Without texts, there's no way for you to approve a reply or send us a photo.";

/** The instruction on the setup page for someone who didn't tick the box: their text is the opt-in. */
export function startByTextLine(line: string): string {
  return `Text START to ${line} from your phone to turn on texts.`;
}

/** An error whose message is written for the owner and safe to show on a page. */
export class UserFacingError extends Error {}
/** The Google account they signed in with manages no business profile. */
export class NoProfilesError extends UserFacingError {}

const SCOPE_MANAGE = "https://www.googleapis.com/auth/business.manage";

export type OnboardingStep = "billing" | "google" | "location" | "consent" | "texting" | "done";

export function onboardingStep(a: Account, billingRequired: boolean): OnboardingStep {
  // An owner who finished setup and whose subscription lapsed keeps their pages: those say how to restart it.
  if (billingRequired && needsCheckout(a) && a.status !== "active") return "billing";
  if (!a.google_refresh_token_enc) return "google";
  if (!a.google_location_id) return "location";
  if (!a.consent_at) return "consent";
  if (!a.sms_opt_in_at) return "texting";
  return "done";
}

/** Store tokens from the Google connect flow and return the profiles the owner manages. */
export async function connectGoogle(ctx: AppContext, accountId: string, tokens: GoogleTokens): Promise<GoogleLocation[]> {
  if (!tokens.refreshToken) throw new UserFacingError("Google didn't give us lasting access. Please connect again, and allow everything it asks for.");
  // Google's consent screen lets the owner untick a scope. Without business.manage nothing works.
  if (tokens.scope !== undefined && !tokens.scope.split(" ").includes(SCOPE_MANAGE)) {
    throw new UserFacingError("Profile Pilot needs permission to manage your business profile. Google's page has a box for it. Please connect again and make sure that box is ticked.");
  }
  const sub = tokens.idToken?.sub ?? null;
  if (sub) {
    const clash = await ctx.db.query(`SELECT 1 FROM accounts WHERE google_sub = $1 AND id <> $2 AND status <> 'deleted'`, [sub, accountId]);
    if (clash.rowCount) throw new UserFacingError("That Google account is already connected to another Profile Pilot account. Use a different one, or sign in to that account.");
  }
  // Look before saving anything: a Google account that manages no profile is the wrong one.
  const locations = await ctx.adapters.google.listLocations(tokens.accessToken);
  if (locations.length === 0) throw new NoProfilesError("That Google account doesn't manage any business profiles. Sign in with the account that owns your profile.");
  const before = await requireAccount(ctx, accountId);
  try {
    await ctx.db.query(
      `UPDATE accounts SET google_sub = $2, google_email = $3, google_refresh_token_enc = $4, google_access_token_enc = $5, google_token_expires_at = $6,
         google_disconnected_at = NULL, google_reconnect_texted_at = NULL, setup_moved_at = $7
       WHERE id = $1`,
      [accountId, sub, tokens.idToken?.email ?? null, ctx.cipher.encrypt(tokens.refreshToken, `${accountId}:refresh`), ctx.cipher.encrypt(tokens.accessToken, `${accountId}:access`), tokens.expiresAt, ctx.clock.now()],
    );
  } catch (e) {
    // Two accounts connected the same Google login at the same moment: the database lets only one through.
    if ((e as { code?: string }).code === "23505") throw new UserFacingError("That Google account is already connected to another Profile Pilot account. Use a different one, or sign in to that account.");
    throw e;
  }
  // Reconnecting after a lost grant: keep the profile they picked if this Google account still manages it.
  const keep = before.google_location_id && locations.find((l) => l.accountName === before.google_account_name && l.locationId === before.google_location_id);
  if (keep) {
    if (before.consent_at) await enqueue(ctx, "google.enable_notifications", { accountId });
  } else {
    // Their old profile isn't managed by this Google account: don't keep pointing at it. They pick again.
    if (before.google_location_id) await leaveProfile(ctx, accountId);
    if (locations.length === 1) await selectLocation(ctx, accountId, locations[0]!);
  }
  // Drafts that queued while Google was disconnected go out again.
  if (before.sms_opt_in_at) await enqueue(ctx, "review.prompt_next", { accountId });
  if (keep) await resumeWorkHeldForGoogle(ctx, accountId);
  return locations;
}

/**
 * The account moves to another profile (business sold, wrong one picked, a different Google login). Permission to
 * post was given for the old one, so it is asked for again, auto-replies included, and nothing written for the
 * old profile's reviews may go out on the new one.
 */
async function leaveProfile(ctx: AppContext, accountId: string): Promise<void> {
  await ctx.db.tx(async (t) => {
    await t.query(`UPDATE accounts SET google_account_name = NULL, google_location_id = NULL, google_location_title = NULL, consent_at = NULL, auto_reply_at = NULL WHERE id = $1`, [accountId]);
    await t.query(`UPDATE review_drafts SET status = 'failed', error = 'profile changed', pending_edit = NULL WHERE account_id = $1 AND status IN ('queued', 'awaiting', 'approved', 'posting')`, [accountId]);
    await t.query(`UPDATE photos SET status = 'failed', error = 'profile changed' WHERE account_id = $1 AND status = 'received'`, [accountId]);
  });
}

/** Replies the owner approved and photos they sent while Google was disconnected: post them now. */
async function resumeWorkHeldForGoogle(ctx: AppContext, accountId: string): Promise<void> {
  const drafts = await ctx.db.query<{ id: string }>(`SELECT id FROM review_drafts WHERE account_id = $1 AND status IN ('approved', 'posting')`, [accountId]);
  for (const d of drafts.rows) await enqueue(ctx, "review.post_reply", { draftId: d.id });
  const photos = await ctx.db.query<{ id: string }>(`SELECT id FROM photos WHERE account_id = $1 AND status = 'received'`, [accountId]);
  for (const p of photos.rows) await enqueue(ctx, "photo.process", { photoId: p.id }, { maxAttempts: 4, dedupeKey: photoJobKey(p.id) });
}

export async function listLocationsFor(ctx: AppContext, account: Account): Promise<GoogleLocation[]> {
  return ctx.adapters.google.listLocations(await googleAccessToken(ctx, account));
}

export async function selectLocation(ctx: AppContext, accountId: string, loc: GoogleLocation): Promise<void> {
  // Two accounts on one profile would both draft and post replies to the same reviews.
  const taken = await ctx.db.query(`SELECT 1 FROM accounts WHERE google_location_id = $1 AND id <> $2 AND status <> 'deleted'`, [loc.locationId, accountId]);
  const takenMsg = `That business profile is already connected to another Profile Pilot account. Sign in to that account, or write to ${ctx.config.SUPPORT_EMAIL} if it isn't yours.`;
  if (taken.rowCount) throw new UserFacingError(takenMsg);
  const before = await requireAccount(ctx, accountId);
  if (before.google_location_id && before.google_location_id !== loc.locationId) await leaveProfile(ctx, accountId);
  let r;
  try {
    r = await ctx.db.query<{ consent_at: Date | null }>(
      `UPDATE accounts SET google_account_name = $2, google_location_id = $3, google_location_title = $4, setup_moved_at = $5 WHERE id = $1 RETURNING consent_at`,
      [accountId, loc.accountName, loc.locationId, loc.title, ctx.clock.now()],
    );
  } catch (e) {
    // Two sign-ups picked the same profile at the same moment: the database lets only one through.
    if ((e as { code?: string }).code === "23505") throw new UserFacingError(takenMsg);
    throw e;
  }
  if (r.rows[0]?.consent_at) await enqueue(ctx, "google.enable_notifications", { accountId });
}

/** Turn on Google's live review notifications. A job of its own, so a Google error is retried and never blocks setup. */
export async function enableReviewNotifications(ctx: AppContext, accountId: string): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  if (a.status === "deleted" || a.status === "cancelled" || !a.google_account_name || !a.google_refresh_token_enc || !a.consent_at) return;
  await ctx.adapters.google.enableNotifications(await googleAccessToken(ctx, a), a.google_account_name);
}

/** The owner ticked the consent box: record it, turn on review notifications, and send the opt-in text. */
export async function giveConsent(ctx: AppContext, accountId: string, source: string, opts: { autoReply?: boolean } = {}): Promise<void> {
  const account = await requireAccount(ctx, accountId);
  if (!account.google_account_name) throw new Error("Connect a Google profile first.");
  // Without a card on file nothing may be texted: otherwise anyone could make us text any number.
  if (!billingLive(account)) throw new UserFacingError("Start your trial first.");
  // The business had its free trial before: they choose how to go on first (the page at /onboarding/trial).
  if (await repeatTrial(ctx, account)) throw new UserFacingError("One question about your free trial first. Go back to your setup page.");
  const now = ctx.clock.now();
  await recordConsent(ctx, accountId, "post_and_reply", true, `${CONSENT_TEXT}\n\n${FREE_NOTICE}`, source);
  await recordConsent(ctx, accountId, "auto_reply", Boolean(opts.autoReply), AUTO_REPLY_TEXT, source);
  await ctx.db.query(`UPDATE accounts SET consent_at = $2, auto_reply_at = $3 WHERE id = $1`, [accountId, now, opts.autoReply ? now : null]);
  // The opt-in text first: a Google hiccup must not leave the owner waiting for a text that never comes.
  await sendOptInPrompt(ctx, { ...account, consent_at: now });
  await enqueue(ctx, "google.enable_notifications", { accountId }, { maxAttempts: 8 });
}

export async function sendOptInPrompt(ctx: AppContext, account: Account): Promise<void> {
  if (!billingLive(account)) return;
  if (account.sms_opt_in_at) return; // already said YES (they are giving permission again for a new profile)
  // The texting box wasn't ticked: we never text first. Their setup page asks them to text START instead.
  if (!account.sms_consent_at) return;
  const now = ctx.clock.now();
  // At most one opt-in prompt a day, so a confused owner isn't spammed.
  if (account.opt_in_prompted_at && now.getTime() - account.opt_in_prompted_at.getTime() < 24 * HOUR) return;
  await inTx(ctx, async (tc) => {
    await tc.db.query(`UPDATE accounts SET opt_in_prompted_at = $2 WHERE id = $1`, [account.id, now]);
    await sendToOwner(tc, account, { kind: "opt_in_prompt", body: OPT_IN_TEXT });
  });
}

/** The owner texted YES to the opt-in prompt, or START from the setup page. That text is the campaign's opt-in record, with the words they had in front of them. */
export async function handleOptIn(ctx: AppContext, account: Account, inboundMessageId: string | null): Promise<void> {
  const now = ctx.clock.now();
  // The opt-in and the welcome it triggers commit together.
  await inTx(ctx, async (tc) => {
    // Under the row's lock: an unfinished setup may be closing at this very moment (services/unfinished.ts), and whichever came first stands.
    const open = await tc.db.query<{ status: string }>(`SELECT status FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [account.id]);
    if (!["pending", "active"].includes(open.rows[0]?.status ?? "deleted")) {
      await sendToOwner(tc, account, { kind: "info", body: `Profile Pilot: this account is being closed, so there's nothing left to set up. You can sign up again in a few minutes at ${tc.config.PUBLIC_BASE_URL}`, once: `too_late:${account.id}` });
      return;
    }
    const seen = account.sms_consent_at ? OPT_IN_TEXT : `${smsConsentText(tc.config.CALLS_TIER_ENABLED)}\n\n${startByTextLine(formatUsPhone(account.texting_line))}`;
    await recordConsent(tc, account.id, "sms_opt_in", true, seen, inboundMessageId ? `message:${inboundMessageId}` : "sms");
    await tc.db.query(`UPDATE accounts SET sms_opt_in_at = $2, sms_consent_at = COALESCE(sms_consent_at, $2), status = CASE WHEN status = 'pending' THEN 'active' ELSE status END WHERE id = $1`, [account.id, now]);
    await enqueue(tc, "onboarding.after_opt_in", { accountId: account.id }, { dedupeKey: `after_opt_in:${account.id}` });
    await enqueue(tc, "onboarding.day3", { accountId: account.id }, { dedupeKey: `day3:${account.id}`, runAt: nextSendableTime(new Date(now.getTime() + 3 * DAY), account.timezone) });
  });
}

/** Welcome text, then a sample draft for the newest unanswered review (the tone check), then the first-win nudge. */
export async function afterOptIn(ctx: AppContext, accountId: string): Promise<void> {
  const account = await requireAccount(ctx, accountId);
  const name = firstName(account.owner_name);
  if (!isServiceable(account)) {
    // Their YES came after the subscription ended (or during a hold): "you're all set" would be untrue.
    await sendToOwner(ctx, account, {
      kind: "welcome",
      once: `welcome:${accountId}`,
      body: `Profile Pilot: texts to this phone are on, ${name}, but your account isn't active right now, so nothing gets posted yet. See why and fix it at ${ctx.config.PUBLIC_BASE_URL}/history\n\nReply HELP for help, STOP to cancel.`,
    });
    return;
  }
  // This job retries if Google hiccups below; the welcome goes once.
  const welcomed = await ctx.db.query(`SELECT 1 FROM messages WHERE account_id = $1 AND kind = 'welcome' LIMIT 1`, [accountId]);
  if (!welcomed.rowCount) await sendToOwner(ctx, account, {
    kind: "welcome",
    once: `welcome:${accountId}`,
    body: welcomeText(name),
  });
  if (account.plan === "calls" && ctx.config.CALLS_TIER_ENABLED) await enqueue(ctx, "calls.provision", { accountId });
  // Tone check: one sample draft, written in the voice of the owner's last 10 replies on the profile.
  const token = await googleAccessToken(ctx, account);
  const { reviews } = await ctx.adapters.google.listReviews(token, account.google_account_name!, account.google_location_id!, 50);
  const newestFirst = [...reviews].sort((a, b) => b.createTime.getTime() - a.createTime.getTime());
  const newestUnanswered = newestFirst.find((r) => !r.reply);
  if (newestUnanswered) {
    // A review still waiting for a reply: the sample is a real draft they can post with YES.
    const draft = await draftForReview(ctx, account, newestUnanswered, token, { sample: true });
    if (draft) await enqueue(ctx, "review.prompt_next", { accountId });
    return;
  }
  // Every review already has a reply: show the voice on the newest one anyway, and say nothing will be posted.
  const newest = newestFirst[0];
  if (!newest) return; // no reviews yet; the welcome says drafts will come when they do
  const sample = await draftOrEmpty(ctx, account, newest, token);
  if (!sample) return;
  const who = reviewerShortName(newest.reviewerName);
  await sendToOwner(ctx, account, {
    kind: "info",
    body: `Here's the voice I'll use, from your past replies. For ${who}'s ${newest.starRating}-star review I'd have written: "${sample}"\n\nYou already replied to that one, so nothing will be posted. New reviews will come to you like this.`,
    containsApiContent: true,
    once: `tone_sample:${accountId}`,
  });
}

/**
 * Day 3 (spec): if new reviews came in since setup, say what happened with them (their drafts went
 * out as they arrived); if not, nudge for a first photo post, unless one is already up.
 */
export async function dayThreeCheckIn(ctx: AppContext, accountId: string): Promise<void> {
  const account = await requireAccount(ctx, accountId);
  if (!isServiceable(account) || !account.sms_opt_in_at) return;
  const since = account.sms_opt_in_at;
  const d = await ctx.db.query<{ total: number; posted: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'posted')::int AS posted
     FROM review_drafts WHERE account_id = $1 AND NOT onboarding_sample AND NOT catch_up AND created_at >= $2`,
    [accountId, since],
  );
  const p = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM photos WHERE account_id = $1 AND status = 'posted'`, [accountId]);
  const reviews = Number(d.rows[0]?.total ?? 0);
  const replies = Number(d.rows[0]?.posted ?? 0);
  const photos = Number(p.rows[0]?.n ?? 0);
  let body: string;
  let kind: "checkin" | "nudge" = "nudge";
  if (reviews) {
    kind = "checkin";
    const tail = photos ? ` and ${plural(photos, "photo")} posted` : ". Text a job photo any time and I'll post it too";
    body = `Day 3 check-in: ${plural(reviews, "new review")} came in since you set up, and I drafted a reply to ${reviews === 1 ? "it" : "each"}. So far ${plural(replies, "reply", "replies")} posted${tail}.`;
  } else if (!photos) {
    body = "No new reviews yet, so here's an easy win: text me a photo from today's job with a few words about it, and I'll post it to your Google profile.";
  } else {
    return; // no reviews yet, and they've already had their first win
  }
  await sendToOwner(ctx, account, { kind, body, once: `day3:${accountId}` });
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export const NO_POST_DAYS = 30;

/** Monthly nudge (spec) when the profile goes 30 days without a post, ours or the owner's. Checked again at send time. */
export async function sendNoPostNudge(ctx: AppContext, accountId: string): Promise<void> {
  const account = await requireAccount(ctx, accountId);
  if (!isServiceable(account) || !(await dueForNoPostNudge(ctx, account))) return;
  // The owner may post from Google's own app; any post on the profile in the window counts.
  const cutoff = ctx.clock.now().getTime() - NO_POST_DAYS * DAY;
  const posts = await ctx.adapters.google.listLocalPosts(await googleAccessToken(ctx, account), account.google_account_name!, account.google_location_id!, 5);
  if (posts.some((p) => p.createTime.getTime() > cutoff)) return;
  await sendToOwner(ctx, account, {
    kind: "nudge",
    body: `Your Google profile hasn't had a new post in ${NO_POST_DAYS} days. Text me a picture from a recent job and I'll post it for you.`,
    once: `no_post:${accountId}:${isoDate(localParts(ctx.clock.now(), account.timezone))}`,
  });
}

export async function dueForNoPostNudge(ctx: AppContext, account: Account): Promise<boolean> {
  const cutoff = new Date(ctx.clock.now().getTime() - NO_POST_DAYS * DAY);
  if (!account.sms_opt_in_at || account.sms_opt_in_at > cutoff) return false;
  const recentPost = await ctx.db.query(`SELECT 1 FROM photos WHERE account_id = $1 AND status = 'posted' AND posted_at > $2 LIMIT 1`, [account.id, cutoff]);
  if (recentPost.rowCount) return false;
  const recentNudge = await ctx.db.query(`SELECT 1 FROM messages WHERE account_id = $1 AND kind = 'nudge' AND created_at > $2 LIMIT 1`, [account.id, cutoff]);
  return recentNudge.rowCount === 0;
}

/** dueForNoPostNudge for many accounts in one query (the daily check looks at every customer). */
export async function accountsDueForNoPostNudge(ctx: AppContext, accounts: Account[]): Promise<Account[]> {
  const cutoff = new Date(ctx.clock.now().getTime() - NO_POST_DAYS * DAY);
  const old = accounts.filter((a) => a.sms_opt_in_at && a.sms_opt_in_at <= cutoff);
  if (!old.length) return [];
  const recent = await ctx.db.query<{ account_id: string }>(
    `SELECT account_id FROM photos WHERE account_id = ANY($1::uuid[]) AND status = 'posted' AND posted_at > $2
     UNION SELECT account_id FROM messages WHERE account_id = ANY($1::uuid[]) AND kind = 'nudge' AND created_at > $2`,
    [old.map((a) => a.id), cutoff],
  );
  const skip = new Set(recent.rows.map((r) => r.account_id));
  return old.filter((a) => !skip.has(a.id));
}
