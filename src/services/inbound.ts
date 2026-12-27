import type { InboundSms } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import { normalizeUsPhone } from "../lib/phone.js";
import { isNo, isSkip, isStopPhrase, isTapback, isYes } from "../lib/replies.js";
import { DAY, localParts, shortDate } from "../lib/time.js";
import { completeMobileChange, declineMobileChange, pendingMobileChange } from "./details.js";
import { type Account, findByMobile, isServiceable, recordConsent } from "./accounts.js";
import { logInbound, sendToOwner } from "./messaging.js";
import { hitRateLimit } from "./ratelimit.js";
import { offboardScheduled, requestCancellation, scheduleCancellation, scheduleLapsedClosing, undoScheduledCancellation } from "./offboarding.js";
import { AUTO_REPLY_TEXT, handleOptIn, OPT_IN_TEXT, sendOptInPrompt } from "./onboarding.js";
import { attachCaptionToRecentPhoto, receivePhoto } from "./photos.js";
import { enqueue } from "../queue/queue.js";
import { handleOwnerDecision, yesAfterExpiry } from "./reviews.js";

/**
 * Routes a text that arrived on the shared line. The sender is matched to an account
 * by their own mobile number; texts from anyone else are dropped without a reply,
 * because we only ever text our own customers.
 */
const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]);
const HELP_WORDS = new Set(["HELP", "INFO"]);
/**
 * Exactly the words that lift Telnyx's own block after a STOP. Taking any other word (YES, RESUME) as "keep my
 * account" would leave it open with every text to the owner refused by the carrier.
 */
const RESUBSCRIBE_WORDS = new Set(["START", "UNSTOP"]);

export type InboundOutcome =
  | "ignored_unknown_sender"
  | "ignored_opted_out"
  | "duplicate"
  | "stop"
  | "start"
  | "help"
  | "opt_in"
  | "mobile_change"
  | "awaiting_opt_in"
  | "not_active"
  | "photo"
  | "decision"
  | "other";

export async function handleInboundSms(ctx: AppContext, sms: InboundSms): Promise<InboundOutcome> {
  const mobile = normalizeUsPhone(sms.from);
  // A number an owner is moving their account to answers that question first, even if a half-finished sign-up holds it.
  const moving = mobile ? await pendingMobileChange(ctx, mobile) : null;
  const answer = moving ? mobileChangeAnswer(sms.text) : null;
  const account = moving && answer ? moving : mobile ? await findByMobile(ctx, mobile) : null;
  if (!account) {
    ctx.log.info("inbound text from unknown number dropped");
    return "ignored_unknown_sender";
  }

  const text = sms.text.trim();
  // An MMS can carry a text part (or a contact card) beside the photo; only images go down the photo path.
  const media = sms.media.filter((m) => !m.contentType || m.contentType.startsWith("image/"));
  const otherMedia = sms.media.length - media.length;
  const kind = media.length ? "photo_in" : "owner_text";
  // A tapback quotes our text back, review excerpt and reviewer's name included, so it is Google data too.
  const messageId = await logInbound(ctx, account.id, { providerId: sms.providerId, body: text, mediaCount: media.length, kind, containsApiContent: isTapback(text) });
  if (!messageId && sms.providerId) return "duplicate"; // webhook retry

  try {
    if (moving && answer) {
      if (answer === "yes") await completeMobileChange(ctx, moving, mobile!, messageId);
      else if (answer === "no") await declineMobileChange(ctx, moving, mobile!, messageId);
      else await sendToOwner(ctx, moving, { kind: "help", body: helpText(ctx), to: mobile! });
      return "mobile_change";
    }
    return await routeInbound(ctx, account, { ...sms, media }, text, messageId, otherMedia);
  } catch (e) {
    // Let the carrier's retry through, so a STOP or a YES is never lost to a passing error.
    if (messageId) await ctx.db.query(`UPDATE messages SET provider_id = NULL, kind = 'owner_text_failed' WHERE id = $1`, [messageId]);
    throw e;
  }
}

function keywordOf(text: string): string {
  return text.toUpperCase().replace(/[^A-Z]/g, "");
}

function helpText(ctx: AppContext): string {
  return `Profile Pilot posts your Google review replies and job photos by text. Reply YES to approve a draft, SKIP to skip it, or text a photo to post it. Account and billing: ${ctx.config.PUBLIC_BASE_URL}/history. Help: ${ctx.config.SUPPORT_EMAIL}. Reply STOP to cancel.`;
}

/** What a number being confirmed said. Null: something else, which gets no reply (it isn't a customer's number yet). */
function mobileChangeAnswer(text: string): "yes" | "no" | "help" | null {
  const keyword = keywordOf(text);
  if (STOP_WORDS.has(keyword) || isNo(text) || isStopPhrase(text)) return "no";
  if (HELP_WORDS.has(keyword)) return "help";
  return isYes(text) || RESUBSCRIBE_WORDS.has(keyword) ? "yes" : null;
}

async function routeInbound(ctx: AppContext, account: Account, sms: InboundSms, text: string, messageId: string | null, otherMedia = 0): Promise<InboundOutcome> {
  const keyword = keywordOf(text);
  if (STOP_WORDS.has(keyword) || (!sms.media.length && isStopPhrase(text))) {
    if (!account.sms_opted_out_at) await handleStop(ctx, account, messageId);
    // Already opted out: a STOP that half-failed earlier, or a second STOP after offboarding failed. Make sure it's scheduled.
    else await ensureStopScheduled(ctx, account);
    return "stop";
  }
  // Carriers require HELP to be answered even after STOP.
  if (HELP_WORDS.has(keyword)) {
    await sendToOwner(ctx, account, { kind: "help", body: helpText(ctx) });
    return "help";
  }
  if (account.sms_opted_out_at) {
    if (RESUBSCRIBE_WORDS.has(keyword) && (await handleStart(ctx, account, messageId))) return "start";
    return "ignored_opted_out";
  }

  if (!account.sms_opt_in_at) {
    if (account.consent_at && (isYes(text) || ["START", "UNSTOP"].includes(keyword))) {
      await handleOptIn(ctx, account, messageId);
      return "opt_in";
    }
    if (account.consent_at) {
      const due = !account.opt_in_prompted_at || ctx.clock.now().getTime() - account.opt_in_prompted_at.getTime() >= DAY;
      if (due) await sendOptInPrompt(ctx, account);
      // The prompt itself goes once a day; a short answer means they always hear back.
      else if (!(await hitRateLimit(ctx, `optin_nudge:${account.id}`, 3, DAY))) {
        await sendToOwner(ctx, account, { kind: "info", body: "Profile Pilot: reply YES to finish setting up your texting line, or STOP to cancel." });
      }
    }
    return "awaiting_opt_in";
  }

  if (keyword === "AUTOOFF" || keyword === "AUTOON") {
    await setAutoReply(ctx, account, keyword === "AUTOON", messageId);
    return "other";
  }

  if (!isServiceable(account)) {
    if (await mayAutoReply(ctx, account)) {
      const base = ctx.config.PUBLIC_BASE_URL;
      const body = account.google_disconnected_at
        ? `Profile Pilot lost access to your Google profile. Reconnect here: ${base}/onboarding`
        : account.billing_paused_at && account.billing_status !== "canceled"
          ? `Profile Pilot is paused because your subscription is paused. Resume it under Manage billing at ${base}/history`
          : account.disputed_at
            ? `Profile Pilot is on hold while a card payment on your account is looked into. Questions: ${ctx.config.SUPPORT_EMAIL}`
            : `Your Profile Pilot account isn't active right now. Check billing at ${base}/history.`;
      await sendToOwner(ctx, account, { kind: "info", body });
    }
    return "not_active";
  }

  if (sms.media.length) {
    await receivePhoto(ctx, account, { media: sms.media, text, inboundMessageId: messageId });
    return "photo";
  }
  if (otherMedia && !text) {
    await sendToOwner(ctx, account, { kind: "photo_problem", body: "I can only post photos, not videos or other files. Text a photo of the job and I'll put it on Google." });
    return "photo";
  }
  // A phone often sends a photo and its words as two texts. Words right after an uncaptioned photo describe the photo.
  if (!isYes(text) && !isSkip(text) && !isNo(text) && !isTapback(text) && (await attachCaptionToRecentPhoto(ctx, account, text))) return "photo";

  if (await handleOwnerDecision(ctx, account, text)) return "decision";
  if (isTapback(text)) return "other"; // a reaction to one of our texts, with nothing waiting
  if (isYes(text) && (await yesAfterExpiry(ctx, account))) return "decision";

  if (await mayAutoReply(ctx, account)) {
    await sendToOwner(ctx, account, {
      kind: "info",
      body: "Nothing is waiting on you right now. Text me a job photo and I'll post it to Google, and new review drafts will come here. Reply HELP for more.",
    });
  }
  return "other";
}

/** AUTO ON / AUTO OFF: the auto-reply choice from the consent screen, changed by text. */
async function setAutoReply(ctx: AppContext, account: Account, on: boolean, messageId: string | null): Promise<void> {
  await inTx(ctx, async (tc) => {
    await recordConsent(tc, account.id, "auto_reply", on, AUTO_REPLY_TEXT, messageId ? `message:${messageId}` : "sms");
    await tc.db.query(`UPDATE accounts SET auto_reply_at = $2 WHERE id = $1`, [account.id, on ? ctx.clock.now() : null]);
    await sendToOwner(tc, account, {
    kind: "info",
    body: on
      ? "Auto-replies are on: 4 and 5 star reviews with no written comment get a short thank-you straight away, and I'll text you what was posted. Everything else still waits for your YES. Text AUTO OFF to stop."
      : "Auto-replies are off. Every review reply will wait for your YES. Text AUTO ON to turn them back on.",
    });
  });
}

/** Automatic "got it" style replies go out at most once a day, so a chatty owner (or a loop with another bot) isn't answered every time. */
async function mayAutoReply(ctx: AppContext, account: Account): Promise<boolean> {
  const now = ctx.clock.now();
  const r = await ctx.db.query(
    `UPDATE accounts SET last_info_reply_at = $2 WHERE id = $1 AND (last_info_reply_at IS NULL OR last_info_reply_at < $3) RETURNING id`,
    [account.id, now, new Date(now.getTime() - DAY)],
  );
  return r.rowCount > 0;
}

/**
 * STOP (or CANCEL) means leaving. Texts stop at once and nothing more is posted; one
 * confirmation goes out; the account is closed (Google access revoked, data deleted)
 * after STOP_GRACE_DAYS unless they reply START first.
 */
function stopDeadline(ctx: AppContext, account: Account): Date {
  const now = ctx.clock.now();
  let at = new Date(now.getTime() + ctx.config.STOP_GRACE_DAYS * DAY);
  // The trial-ending text says "reply CANCEL": the grace period must not run past the first charge.
  if (account.billing_status === "trialing" && account.trial_ends_at && account.trial_ends_at.getTime() - 2 * 3600_000 < at.getTime()) {
    at = new Date(Math.max(now.getTime(), account.trial_ends_at.getTime() - 2 * 3600_000));
  }
  return at;
}

/** A STOP from someone already opted out: no second confirmation, but the closing must really be on the schedule. */
async function ensureStopScheduled(ctx: AppContext, account: Account): Promise<void> {
  if (account.status === "deleted" || (await offboardScheduled(ctx, account.id))) return;
  if (account.status === "cancelled") return requestCancellation(ctx, account.id, "owner texted STOP again");
  const now = ctx.clock.now();
  const at = account.offboard_at ? new Date(Math.max(now.getTime(), account.offboard_at.getTime())) : stopDeadline(ctx, account);
  await scheduleCancellation(ctx, account.id, "owner texted STOP", at);
}

async function handleStop(ctx: AppContext, account: Account, messageId: string | null): Promise<void> {
  const now = ctx.clock.now();
  const at = stopDeadline(ctx, account);
  // Opt-out, confirmation and the scheduled closing commit together: a crash can't leave someone
  // opted out with no confirmation (a second STOP would send none) or with no closing on the schedule.
  await inTx(ctx, async (tc) => {
    await recordConsent(tc, account.id, "sms_opt_out", false, OPT_IN_TEXT, messageId ? `message:${messageId}` : "sms");
    const first = await tc.db.query(`UPDATE accounts SET sms_opted_out_at = $2 WHERE id = $1 AND sms_opted_out_at IS NULL RETURNING id`, [account.id, now]);
    // Another STOP sent at the same moment got there first: it sends the one confirmation and schedules the closing.
    if (!first.rowCount) return;
    if (account.status === "cancelled") {
      // Already closing (cancelled on the web): confirm, and make sure it finishes now rather than pushing it back.
      await sendToOwner(tc, { ...account, sms_opted_out_at: now }, {
        kind: "stop_confirm",
        body: "Profile Pilot: you're unsubscribed and won't get more texts. Your account is already being closed.",
      });
      await requestCancellation(tc, account.id, "owner texted STOP after cancelling");
      return;
    }
    const graceLeft = at.getTime() - now.getTime() > 3600_000;
    const when = graceLeft ? ` on ${shortDate(localParts(at, account.timezone))}` : " now";
    const undo = graceLeft ? " Changed your mind? Reply START before then." : "";
    await sendToOwner(tc, { ...account, sms_opted_out_at: now }, {
      kind: "stop_confirm",
      body: `Profile Pilot: you're unsubscribed and won't get more texts. Your account will be cancelled and our access to your Google profile removed${when}.${undo}`,
    });
    await scheduleCancellation(tc, account.id, "owner texted STOP", at);
  });
}

/** START during the STOP grace period: opted back in, nothing deleted. */
async function handleStart(ctx: AppContext, account: Account, messageId: string | null): Promise<boolean> {
  if (account.status !== "active" && account.status !== "pending") return false;
  return inTx(ctx, async (tc) => {
    if (account.offboard_at && !(await undoScheduledCancellation(tc, account.id))) return false;
    // Undoing the STOP doesn't pay the bill: a subscription that lapsed still has its closing date, a day away at least.
    if (account.billing_ended_at) {
      const now = tc.clock.now().getTime();
      await scheduleLapsedClosing(tc, account.id, new Date(Math.max(now + DAY, account.billing_ended_at.getTime() + tc.config.BILLING_GRACE_DAYS * DAY)));
    }
    // STOP before setup was finished: START is their yes to the texts, so setup carries on from here.
    if (!account.sms_opt_in_at && account.consent_at) {
      await tc.db.query(`UPDATE accounts SET sms_opted_out_at = NULL WHERE id = $1`, [account.id]);
      await handleOptIn(tc, { ...account, sms_opted_out_at: null }, messageId);
      return true;
    }
    await recordConsent(tc, account.id, "sms_opt_in", true, "START", messageId ? `message:${messageId}` : "sms");
    await tc.db.query(`UPDATE accounts SET sms_opted_out_at = NULL WHERE id = $1`, [account.id]);
    await sendToOwner(tc, { ...account, sms_opted_out_at: null }, {
      kind: "start_confirm",
      body: "Profile Pilot: you're back on. Your account stays open and review drafts will come here again. Reply HELP for help, STOP to cancel.",
    });
    // Drafts that queued up meanwhile go out again.
    await enqueue(tc, "review.prompt_next", { accountId: account.id });
    return true;
  });
}
