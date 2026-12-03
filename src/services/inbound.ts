import type { InboundSms } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { normalizeUsPhone } from "../lib/phone.js";
import { DAY, localParts, shortDate } from "../lib/time.js";
import { type Account, findByMobile, isServiceable, recordConsent } from "./accounts.js";
import { logInbound, sendToOwner } from "./messaging.js";
import { scheduleCancellation, undoScheduledCancellation } from "./offboarding.js";
import { handleOptIn, OPT_IN_TEXT, sendOptInPrompt } from "./onboarding.js";
import { receivePhoto } from "./photos.js";
import { handleOwnerDecision } from "./reviews.js";

/**
 * Routes a text that arrived on the shared line. The sender is matched to an account
 * by their own mobile number; texts from anyone else are dropped without a reply,
 * because we only ever text our own customers.
 */
const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]);
const HELP_WORDS = new Set(["HELP", "INFO"]);
const OPT_IN_YES = /^(y|yes|yep|yeah|ok|okay|start|unstop)[.!]*$/i;
const RESUBSCRIBE_WORDS = new Set(["START", "UNSTOP", "YES", "RESUME"]);

export type InboundOutcome =
  | "ignored_unknown_sender"
  | "ignored_opted_out"
  | "duplicate"
  | "stop"
  | "start"
  | "help"
  | "opt_in"
  | "awaiting_opt_in"
  | "not_active"
  | "photo"
  | "decision"
  | "other";

export async function handleInboundSms(ctx: AppContext, sms: InboundSms): Promise<InboundOutcome> {
  const mobile = normalizeUsPhone(sms.from);
  const account = mobile ? await findByMobile(ctx, mobile) : null;
  if (!account) {
    ctx.log.info("inbound text from unknown number dropped");
    return "ignored_unknown_sender";
  }

  const text = sms.text.trim();
  const keyword = text.toUpperCase().replace(/[^A-Z]/g, "");
  const kind = sms.media.length ? "photo_in" : "owner_text";
  const messageId = await logInbound(ctx, account.id, { providerId: sms.providerId, body: text, mediaCount: sms.media.length, kind });
  if (!messageId && sms.providerId) return "duplicate"; // webhook retry

  if (STOP_WORDS.has(keyword)) {
    if (!account.sms_opted_out_at) await handleStop(ctx, account, messageId);
    return "stop";
  }
  // Carriers require HELP to be answered even after STOP.
  if (HELP_WORDS.has(keyword)) {
    await sendToOwner(ctx, account, {
      kind: "help",
      body: `Profile Pilot posts your Google review replies and job photos by text. Reply YES to approve a draft, SKIP to skip it, or text a photo to post it. Account and billing: ${ctx.config.PUBLIC_BASE_URL}/history. Help: ${ctx.config.SUPPORT_EMAIL}. Reply STOP to cancel.`,
    });
    return "help";
  }
  if (account.sms_opted_out_at) {
    if (RESUBSCRIBE_WORDS.has(keyword) && (await handleStart(ctx, account, messageId))) return "start";
    return "ignored_opted_out";
  }

  if (!account.sms_opt_in_at) {
    if (account.consent_at && OPT_IN_YES.test(text)) {
      await handleOptIn(ctx, account, messageId);
      return "opt_in";
    }
    if (account.consent_at) await sendOptInPrompt(ctx, account);
    return "awaiting_opt_in";
  }

  if (!isServiceable(account)) {
    if (await mayAutoReply(ctx, account)) {
      const body = account.google_disconnected_at
        ? `Profile Pilot lost access to your Google profile. Reconnect here: ${ctx.config.PUBLIC_BASE_URL}/onboarding`
        : `Your Profile Pilot account isn't active right now. Check billing at ${ctx.config.PUBLIC_BASE_URL}/history.`;
      await sendToOwner(ctx, account, { kind: "info", body });
    }
    return "not_active";
  }

  if (sms.media.length) {
    await receivePhoto(ctx, account, { media: sms.media, text, inboundMessageId: messageId });
    return "photo";
  }

  if (await handleOwnerDecision(ctx, account, text)) return "decision";

  if (await mayAutoReply(ctx, account)) {
    await sendToOwner(ctx, account, {
      kind: "info",
      body: "Got it. Text me a job photo and I'll post it to Google, and new review drafts will come here. Reply HELP for more.",
    });
  }
  return "other";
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
async function handleStop(ctx: AppContext, account: Account, messageId: string | null): Promise<void> {
  const now = ctx.clock.now();
  const at = new Date(now.getTime() + ctx.config.STOP_GRACE_DAYS * DAY);
  await recordConsent(ctx, account.id, "sms_opt_out", false, OPT_IN_TEXT, messageId ? `message:${messageId}` : "sms");
  await ctx.db.query(`UPDATE accounts SET sms_opted_out_at = COALESCE(sms_opted_out_at, $2) WHERE id = $1`, [account.id, now]);
  const when = ctx.config.STOP_GRACE_DAYS > 0 ? ` on ${shortDate(localParts(at, account.timezone))}` : " now";
  const undo = ctx.config.STOP_GRACE_DAYS > 0 ? " Changed your mind? Reply START before then." : "";
  await sendToOwner(ctx, { ...account, sms_opted_out_at: now }, {
    kind: "stop_confirm",
    body: `Profile Pilot: you're unsubscribed and won't get more texts. Your account will be cancelled and our access to your Google profile removed${when}.${undo}`,
  });
  await scheduleCancellation(ctx, account.id, "owner texted STOP", at);
}

/** START during the STOP grace period: opted back in, nothing deleted. */
async function handleStart(ctx: AppContext, account: Account, messageId: string | null): Promise<boolean> {
  if (account.status !== "active" || !account.offboard_at) return false;
  if (!(await undoScheduledCancellation(ctx, account.id))) return false;
  await recordConsent(ctx, account.id, "sms_opt_in", true, "START", messageId ? `message:${messageId}` : "sms");
  await ctx.db.query(`UPDATE accounts SET sms_opted_out_at = NULL WHERE id = $1`, [account.id]);
  await sendToOwner(ctx, { ...account, sms_opted_out_at: null }, {
    kind: "start_confirm",
    body: "Profile Pilot: you're back on. Your account stays open and review drafts will come here again. Reply HELP for help, STOP to cancel.",
  });
  return true;
}
