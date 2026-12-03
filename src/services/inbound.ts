import type { InboundSms } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { normalizeUsPhone } from "../lib/phone.js";
import { type Account, findByMobile, isServiceable, recordConsent } from "./accounts.js";
import { logInbound, sendToOwner } from "./messaging.js";
import { requestCancellation } from "./offboarding.js";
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

export type InboundOutcome = "ignored_unknown_sender" | "duplicate" | "stop" | "help" | "opt_in" | "awaiting_opt_in" | "not_active" | "photo" | "decision" | "other";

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
    await handleStop(ctx, account, messageId);
    return "stop";
  }
  if (account.sms_opted_out_at) return "ignored_unknown_sender";
  if (HELP_WORDS.has(keyword)) {
    await sendToOwner(ctx, account, {
      kind: "help",
      body: `Profile Pilot posts your Google review replies and job photos by text. Reply YES to approve a draft, SKIP to skip it, or text a photo to post it. Account and billing: ${ctx.config.PUBLIC_BASE_URL}/history. Reply STOP to cancel.`,
    });
    return "help";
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
    await sendToOwner(ctx, account, { kind: "info", body: `Your Profile Pilot account isn't active right now. Check billing at ${ctx.config.PUBLIC_BASE_URL}/history.` });
    return "not_active";
  }

  if (sms.media.length) {
    await receivePhoto(ctx, account, { media: sms.media, text, inboundMessageId: messageId });
    return "photo";
  }

  if (await handleOwnerDecision(ctx, account, text)) return "decision";

  await sendToOwner(ctx, account, {
    kind: "info",
    body: "Got it. Text me a job photo and I'll post it to Google, and new review drafts will come here. Reply HELP for more.",
  });
  return "other";
}

/** STOP (or CANCEL) means leaving: one confirmation text, then revoke Google access and delete data. */
async function handleStop(ctx: AppContext, account: Account, messageId: string | null): Promise<void> {
  const now = ctx.clock.now();
  await recordConsent(ctx, account.id, "sms_opt_out", false, OPT_IN_TEXT, messageId ? `message:${messageId}` : "sms");
  await ctx.db.query(`UPDATE accounts SET sms_opted_out_at = COALESCE(sms_opted_out_at, $2) WHERE id = $1`, [account.id, now]);
  await sendToOwner(ctx, { ...account, sms_opted_out_at: now }, {
    kind: "stop_confirm",
    body: "Profile Pilot: you're unsubscribed and your account is cancelled. We're removing our access to your Google profile now. No more texts will be sent.",
  });
  await requestCancellation(ctx, account.id, "owner texted STOP");
}
