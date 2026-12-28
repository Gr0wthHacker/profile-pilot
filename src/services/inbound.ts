import type { InboundSms } from "../adapters/types.js";
import { type AppContext, inTx } from "../context.js";
import { normalizeUsPhone } from "../lib/phone.js";
import { mentionsHours, parseHours } from "../lib/hours-parse.js";
import { asideOf, holdsPhoto, isAutoReply, looksLikeLateReply, namesPhoto, pausesPhoto, soundsLikeAReply, takesPhotoBack } from "../lib/owner-talk.js";
import { catchUpWord, changeRequest, isLooseYes, isMaybeYes, isNo, isRefundRequest, isSkip, isStopPhrase, isTapback, isWrongNumber, isYes, mentionsOptOut, noticeAnswer, saysPost } from "../lib/replies.js";
import { DAY, localParts, shortDate } from "../lib/time.js";
import { catchUpTrialReminder, paidUntil } from "./billing.js";
import { alertOnce } from "./alerting.js";
import { completeMobileChange, declineMobileChange, pendingMobileChange } from "./details.js";
import { type Account, findByMobile, isServiceable, recordConsent } from "./accounts.js";
import { answerAside, followsMissedCall, notToTheCaller, OR_YOUR_REPLY } from "./asides.js";
import { logInbound, newestText, newestTextIfNotAQuestion, toldOfProfileChange, OPT_OUT_CHECK, sendHeldQuestion, sendToOwner } from "./messaging.js";
import { noteFeedback, takeFeedback } from "./feedback.js";
import { hitRateLimit } from "./ratelimit.js";
import { offboardScheduled, requestCancellation, scheduleCancellation, scheduleLapsedClosing, undoScheduledCancellation } from "./offboarding.js";
import { AUTO_REPLY_TEXT, handleOptIn, OPT_IN_TEXT, sendOptInPrompt } from "./onboarding.js";
import { attachCaptionToRecentPhoto, postAnywayWithoutPhoto, receivePhoto, takeBackPhoto } from "./photos.js";
import { enqueue } from "../queue/queue.js";
import { handleOwnerDecision, hasAwaitingDraft, lateReply, replyOnItsWay, yesAfterExpiry } from "./reviews.js";
import { explainHours, handleHoursText, hoursOnTop, localToday } from "./hours.js";
import { handleLinkText, isLinkText } from "./review-link.js";
import { noteQuestion } from "./unanswered.js";

/**
 * Routes a text that arrived on the shared line. The sender is matched to an account
 * by their own mobile number; texts from anyone else are dropped without a reply,
 * because we only ever text our own customers.
 */
export const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]);
export const HELP_WORDS = new Set(["HELP", "INFO"]);
/**
 * Exactly the words that lift Telnyx's own block after a STOP. Taking any other word (YES, RESUME) as "keep my
 * account" would leave it open with every text to the owner refused by the carrier.
 */
export const RESUBSCRIBE_WORDS = new Set(["START", "UNSTOP"]);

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
  | "link"
  | "hours"
  | "refund"
  | "feedback"
  | "aside"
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
  // A text part, a contact card or an MMS layout file isn't something they expected us to post.
  const otherMedia = sms.media.length - media.length;
  const video = sms.media.some((m) => /^(?:video|audio)\/|^application\/(?!smil)/.test(m.contentType ?? ""));
  const kind = media.length ? "photo_in" : "owner_text";
  // A tapback quotes our text back, review excerpt and reviewer's name included, so it is Google data too.
  const messageId = await logInbound(ctx, account.id, { providerId: sms.providerId, body: text, mediaCount: media.length, kind, containsApiContent: isTapback(text) });
  if (!messageId && sms.providerId) return "duplicate"; // webhook retry

  try {
    if (moving && answer) {
      if (answer === "yes") await completeMobileChange(ctx, moving, mobile!, messageId);
      else if (answer === "no") {
        await declineMobileChange(ctx, moving, mobile!, messageId);
        // The same phone has an account of its own (set up since the move was asked for): STOP covers those texts as well.
        const own = isNo(text) ? null : await findByMobile(ctx, mobile!);
        if (own) return await routeInbound(ctx, own, { ...sms, media }, text, messageId, otherMedia, video);
      }
      else await sendToOwner(ctx, moving, { kind: "help", body: helpText(ctx), to: mobile! });
      return "mobile_change";
    }
    return await routeInbound(ctx, account, { ...sms, media }, text, messageId, otherMedia, video);
  } catch (e) {
    // Let the carrier's retry through, so a STOP or a YES is never lost to a passing error.
    if (messageId) {
      await forgetInbound(ctx, messageId).catch(() => {
        // The database is down, so the row still looks handled: the caller has to clear it before trying again.
        if (e instanceof Error) Object.assign(e, { loggedAs: messageId });
      });
    }
    throw e;
  }
}

/** Let a text that failed halfway be handled again: without this its next delivery looks like a duplicate. */
export async function forgetInbound(ctx: AppContext, messageId: string): Promise<void> {
  await ctx.db.query(`UPDATE messages SET provider_id = NULL, kind = 'owner_text_failed' WHERE id = $1`, [messageId]);
}

function keywordOf(text: string): string {
  return text.toUpperCase().replace(/[^A-Z]/g, "");
}

export function helpText(ctx: { config: Pick<AppContext["config"], "PUBLIC_BASE_URL" | "SUPPORT_EMAIL"> }): string {
  return `Profile Pilot posts your Google review replies and job photos. Reply YES to approve a draft, SKIP to skip it. Text a photo to post it, "closed Dec 25" to change hours, or LINK for your review link. Account: ${ctx.config.PUBLIC_BASE_URL}/history. Help: ${ctx.config.SUPPORT_EMAIL}. Reply STOP to cancel.`;
}

/** For someone who left the texting box unticked and texts us anything else at the last setup step. */
export const START_TO_OPT_IN_TEXT =
  "Profile Pilot: reply START to get review drafts, photo confirmations and account notices here. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.";

/** What a number being confirmed said. Null: something else, which gets no reply (it isn't a customer's number yet). */
function mobileChangeAnswer(text: string): "yes" | "no" | "help" | null {
  const keyword = keywordOf(text);
  if (STOP_WORDS.has(keyword) || isNo(text) || isStopPhrase(text) || isWrongNumber(text)) return "no";
  if (HELP_WORDS.has(keyword)) return "help";
  return isYes(text) || RESUBSCRIBE_WORDS.has(keyword) ? "yes" : null;
}

/** Whether a yes or no would answer something. */
async function somethingWaits(ctx: AppContext, account: Account): Promise<boolean> {
  return (await hasAwaitingDraft(ctx, account.id)) || (await hoursOnTop(ctx, account)) !== null;
}

/**
 * "Yes", "my account" or "the review" straight after we asked what "cancel it" meant. A yes there must not put the waiting
 * draft on Google, nor be told that nothing is waiting, and then be charged.
 */
async function answersWhichOne(ctx: AppContext, account: Account, text: string, messageId: string | null): Promise<boolean> {
  if (text.length > 40 || !(isYes(text) || /\b(?:accounts?|subscription|plan|profile pilot|service|texts?|both|all|everything|review|reply|draft|hours)\b/i.test(text))) return false;
  const last = await newestText(ctx, account.id);
  if (!last || !ASKED_WHICH.test(last.body) || ctx.clock.now().getTime() - last.at.getTime() > DAY) return false;
  if (/\b(?:review|reply|draft|hours)\b/i.test(text) && !/\b(?:both|all|everything|account|not|don'?t)\b/i.test(text)) {
    if (!(await somethingWaits(ctx, account))) return false;
    await routeInbound(ctx, account, { providerId: "", from: "", to: "", text, media: [] }, last.body.includes("reply NO.") ? "NO" : "SKIP", messageId);
    return true;
  }
  await sendToOwner(ctx, account, { kind: "info", body: `${last.body.startsWith("Which one?") ? "I haven't cancelled or posted anything. " : ""}To cancel Profile Pilot, reply with just the word CANCEL.` });
  return true;
}
const ASKED_WHICH = /^Which one\? To |do you want to cancel your account\?/;

/** Stop a photo they don't want up, and say how far it got. False when there is none left to stop. */
async function photoTakenBack(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  const how = await takeBackPhoto(ctx, account, namesPhoto(text));
  if (!how) return false;
  const body =
    how === "stopped"
      ? pausesPhoto(text)
        ? NOT_FOR_LATER
        : "OK, I haven't posted that photo. Send the right one any time."
      : how === "maybe_up"
        ? "OK, I've stopped that photo. Google wasn't answering when I tried it, so if it does show up on your profile, delete it in the Google Maps app."
        : "I've stopped the rest of those photos, but at least one is already on your Google profile and I can't take it down from here. Open your profile in the Google Maps app and delete it there.";
  await sendToOwner(ctx, account, { kind: "photo_problem", body });
  return true;
}

const NOT_FOR_LATER = "I can't keep a photo for later, so I haven't posted it. Send it again when you want it on Google.";

/** A photo, with or without words. The words are its caption's raw material unless they plainly say something else. */
async function takePhoto(ctx: AppContext, account: Account, media: InboundSms["media"], text: string, messageId: string | null, video: boolean): Promise<InboundOutcome> {
  const hold = holdsPhoto(text);
  if (hold) {
    const body = hold === "later" ? NOT_FOR_LATER : "OK, I haven't posted that photo. Send it again without those words if you do want it on Google.";
    await sendToOwner(ctx, account, { kind: "photo_problem", body });
    return "photo";
  }
  const answer = isYes(text) || isNo(text) || isSkip(text);
  const command = parseHours(text, localToday(ctx, account))?.ok === true || isLinkText(text);
  // Whether the answer was for the draft or about the photo can't be told, and a caption that says "YES" is no use to anyone.
  const unclear = answer && (await somethingWaits(ctx, account));
  await receivePhoto(ctx, account, { media, text: answer || command ? "" : text, inboundMessageId: messageId, wordsCame: text !== "" });
  if (video) await sendToOwner(ctx, account, { kind: "info", body: "I can only post photos, so the video with it isn't going up." });
  if (unclear) await sendToOwner(ctx, account, { kind: "info", body: `Got your photo and I'll post it. If "${text}" was your answer to my last question, text it again on its own.` });
  if (command) await routeInbound(ctx, account, { providerId: "", from: "", to: "", text, media: [] }, text, messageId);
  return "photo";
}

/**
 * Two things in one text: "YES. closed Friday", "yes and send my link", "SKIP. Skip the next one too". Null for anything
 * else. Without a full stop, a new line or an "and" the first word is only a lead-in ("Yes, closed Friday"), so nothing
 * is approved on the strength of it.
 */
function twoInOne(text: string, isCommand: (t: string) => boolean): { answer: string | null; command: string | null } | null {
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const word = (t: string) => isYes(t) || isNo(t) || isSkip(t);
  if (lines.length === 2) {
    if (word(lines[0]!) && isCommand(lines[1]!)) return { answer: lines[0]!, command: lines[1]! };
    if (word(lines[1]!) && isCommand(lines[0]!)) return { answer: lines[1]!, command: lines[0]! };
  }
  const m = /^(yes|yep|yeah|yea|yup|ok|okay|sure|perfect|great|good|cool|thanks|no|nope|skip(?: it)?|post it|send it)(?: please| thanks)?(\s*[.!;]+\s*|,?\s+(?:and|also|then)\s+|,\s*|\s+)(?:(?:and|also|then|please|we'?re|we are) )*(.+)$/i.exec(text.trim());
  if (!m) return null;
  const plainly = /[.!;]|and|also|then/i.test(m[2]!) && /^(?:y|no|skip|post|send)/i.test(m[1]!);
  if (isCommand(m[3]!)) return { answer: plainly ? m[1]! : null, command: m[3]! };
  if (plainly && /^(?:(?:skip|post|yes to|no to|do) )(?:the )?(?:next|other|rest|second|last)\b[\w\s]*[.!]*$/i.test(m[3]!)) return { answer: m[1]!, command: null }; // the next one comes with a question of its own
  return null;
}

async function routeInbound(ctx: AppContext, account: Account, sms: InboundSms, text: string, messageId: string | null, otherMedia = 0, video = false): Promise<InboundOutcome> {
  const keyword = keywordOf(text);
  // Before they've opted in there is nothing else a "stop sending" could be about, so any mention counts.
  const optOut = isStopPhrase(text) || (!account.sms_opt_in_at && (mentionsOptOut(text) || isWrongNumber(text)));
  if (STOP_WORDS.has(keyword) || (!sms.media.length && optOut)) {
    // "Stop texting me so late" can be what they think of the service as well. It is still a STOP.
    await noteFeedback(ctx, account, text);
    if (!account.sms_opted_out_at) await handleStop(ctx, account, messageId);
    // Already opted out: a STOP that half-failed earlier, or a second STOP after offboarding failed. Make sure it's scheduled.
    else await ensureStopScheduled(ctx, account);
    return "stop";
  }
  // The phone answering by itself while they drive. It says nothing about what is waiting.
  if (isAutoReply(text)) return "other";
  // Carriers require HELP to be answered even after STOP.
  if (HELP_WORDS.has(keyword)) {
    await sendToOwner(ctx, account, { kind: "help", body: helpText(ctx) });
    return "help";
  }
  if (account.sms_opted_out_at) {
    if (RESUBSCRIBE_WORDS.has(keyword) && (await handleStart(ctx, account, messageId))) return "start";
    // They left and want their money back: no text may go out, but someone here still has to answer.
    if (!sms.media.length && isRefundRequest(text)) await handleRefundRequest(ctx, account, messageId);
    return "ignored_opted_out";
  }

  // Before anything that could take it for a caption or their reply to a review.
  if (!sms.media.length && isRefundRequest(text)) {
    await noteFeedback(ctx, account, text);
    await handleRefundRequest(ctx, account, messageId);
    return "refund";
  }

  // Opted in and never opted out, as far as we know: the carrier is blocking our texts and our email said START
  // lifts that. It is never their reply to a review.
  if (RESUBSCRIBE_WORDS.has(keyword) && account.sms_opt_in_at) {
    await confirmTextsOn(ctx, account);
    return "start";
  }

  if (!account.sms_opt_in_at) {
    if (account.consent_at && (isYes(text) || ["START", "UNSTOP"].includes(keyword))) {
      await handleOptIn(ctx, account, messageId);
      return "opt_in";
    }
    if (account.consent_at && (isNo(text) || isSkip(text) || /^(?:i'?m |im |we'?re )?not interested\b.{0,20}$/i.test(text))) {
      // A no is an answer: asking for a YES again would be nagging. STOP is what closes the account, so say so once.
      if (!(await hitRateLimit(ctx, `optin_no:${account.id}`, 1, DAY))) {
        await sendToOwner(ctx, account, { kind: "info", body: "Profile Pilot: OK, no texts then. If you change your mind, reply YES. To close your account as well, reply STOP." });
      }
    } else if (account.consent_at && !account.sms_consent_at) {
      // They wrote first, so an answer is fine, but the texts themselves still wait for their START.
      if (!(await hitRateLimit(ctx, `optin_nudge:${account.id}`, 3, DAY))) await sendToOwner(ctx, account, { kind: "info", body: START_TO_OPT_IN_TEXT });
    } else if (account.consent_at) {
      const due = !account.opt_in_prompted_at || ctx.clock.now().getTime() - account.opt_in_prompted_at.getTime() >= DAY;
      if (due) await sendOptInPrompt(ctx, account);
      // The prompt itself goes once a day; a short answer means they always hear back.
      else if (!(await hitRateLimit(ctx, `optin_nudge:${account.id}`, 3, DAY))) {
        await sendToOwner(ctx, account, { kind: "info", body: "Profile Pilot: reply YES to finish setting up your texting line, or STOP to cancel." });
      }
    }
    await noteQuestion(ctx, messageId, text);
    return "awaiting_opt_in";
  }

  // Said to us, not to a customer: "who is this", "not now", "how do I cancel". The ones about the account itself are
  // answered whatever is going on, before anything can take them for feedback, a caption or a public reply.
  const plainText = !sms.media.length && !otherMedia && !saysPost(text) && !isYes(text) && !isNo(text) && !isSkip(text);
  // A heart or a "." with an hours question on top would otherwise be answered as if it were about the review.
  const wordless = plainText && text !== "" && !/[\p{L}\p{N}]/u.test(text) && (await hoursOnTop(ctx, account)) !== null;
  const aside = plainText ? (asideOf(text) ?? (wordless ? "confused" : null)) : null;
  if (!sms.media.length && (await answersWhichOne(ctx, account, text, messageId))) return "aside";
  const other = /\b(?:review|reply|draft|hours|closed|open)\b/i.test(text); // named something else than the photo
  if (aside === "cancel_which" && !other && (await photoTakenBack(ctx, account, text))) return "photo";
  if (aside && ["cancel_how", "cancel_which", "who", "person", "how", "account"].includes(aside) && (await answerAside(ctx, account, aside, text, helpText(ctx)))) return "aside";

  if (keyword === "AUTOOFF" || keyword === "AUTOON") {
    await setAutoReply(ctx, account, keyword === "AUTOON", messageId);
    return "other";
  }

  // Their answer to "How is Profile Pilot working for you?". Before drafts, hours and captions, so praise is never read back as a reply to a customer.
  let mayBeAnswer = false;
  if (!sms.media.length && mentionsOptOut(text)) await noteFeedback(ctx, account, text);
  else if (!sms.media.length) {
    const said = await takeFeedback(ctx, account, text, messageId);
    if (said === "taken") return "feedback";
    if (said === "photo" || said === "decision") return said;
    mayBeAnswer = said === "unsure";
  }

  // "Stop sending" inside a longer text: with a draft waiting it is most likely their own reply, which is read
  // back before anything is posted (and says how to cancel). Otherwise ask, rather than close the account on a guess.
  if (!sms.media.length && mentionsOptOut(text) && !(isServiceable(account) && (await hasAwaitingDraft(ctx, account.id)))) {
    if (!(await hitRateLimit(ctx, `opt_out_check:${account.id}`, 5, DAY))) {
      await sendToOwner(ctx, account, { kind: "info", body: OPT_OUT_CHECK });
    }
    return "other";
  }

  if (!isServiceable(account)) {
    await noteQuestion(ctx, messageId, text);
    // A photo we can't post isn't kept, so whoever sends one is told each time (within reason), not only on the day's first text.
    const photo = sms.media.length > 0;
    if ((await mayAutoReply(ctx, account)) || (photo && !(await hitRateLimit(ctx, `photo_on_hold:${account.id}`, 3, DAY)))) {
      const base = ctx.config.PUBLIC_BASE_URL;
      const body = account.google_disconnected_at
        ? `Profile Pilot lost access to your Google profile. Reconnect here: ${base}/onboarding`
        : account.billing_paused_at && account.billing_status !== "canceled"
          ? `Profile Pilot is paused because your subscription is paused. Resume it under Manage billing at ${base}/history`
          : account.disputed_at
            ? `Profile Pilot is on hold while a card payment on your account is looked into. Questions: ${ctx.config.SUPPORT_EMAIL}`
            : account.operator_hold_at
              ? `Your Profile Pilot account is on hold right now. Questions: ${ctx.config.SUPPORT_EMAIL}`
              : `Your Profile Pilot account isn't active right now. Check billing at ${base}/history.`;
      await sendToOwner(ctx, account, { kind: "info", body: photo ? `${body}\n\nThe photo you just sent wasn't posted. Send it again once that's sorted.` : body });
    }
    return "not_active";
  }

  if (sms.media.length) return takePhoto(ctx, account, sms.media, text, messageId, video);
  if (video || (otherMedia && !text)) {
    await sendToOwner(ctx, account, { kind: "photo_problem", body: "I can only post photos, not videos or other files. Text a photo of the job and I'll put it on Google." });
    // The words that came with it were about the video, unless they are an answer.
    if (!isYes(text) && !isNo(text) && !isSkip(text)) return "photo";
  }
  // "Wrong photo", "don't post that" about one they've just sent. A bare no is for the question that is waiting, if there is one.
  const idleNo = (isNo(text) || isSkip(text)) && !(await somethingWaits(ctx, account));
  const pause = pausesPhoto(text) && (holdsPhoto(text) === "later" || !(await somethingWaits(ctx, account)));
  if ((takesPhotoBack(text) || idleNo || pause) && (await photoTakenBack(ctx, account, text))) return "photo";
  // "Don't post that" about the reply they said YES to, while Google isn't answering: it would still go up later.
  if (idleNo && (await replyOnItsWay(ctx, account)) && (await answerAside(ctx, account, "undo", "my reply", helpText(ctx)))) return "aside";
  if (takesPhotoBack(text) && namesPhoto(text) && (await answerAside(ctx, account, "undo", text, helpText(ctx)))) return "aside";
  if (await postAnywayWithoutPhoto(ctx, account, text)) return "photo";
  // "Thanks. We're open Saturday if you need us" is one reply to a customer, not a thanks and a change of hours.
  const two = twoInOne(text, (t) => {
    const h = parseHours(t, localToday(ctx, account));
    return h?.ok || (h !== null && !soundsLikeAReply(t, "")) || isLinkText(t);
  });
  if (two) {
    // "YES. closed Friday": the answer first, since it is for the question they've read, then the command.
    const hoursOpen = await hoursOnTop(ctx, account);
    const first = two.answer && !(hoursOpen && two.command && !isLinkText(two.command)) ? await routeInbound(ctx, account, sms, two.answer, messageId) : null;
    return two.command ? routeInbound(ctx, account, sms, two.command, messageId) : first!;
  }
  if (aside === "person") await noteQuestion(ctx, messageId, text);
  if (aside && (await answerAside(ctx, account, aside, text, helpText(ctx)))) return "aside";
  if (isMaybeYes(text)) {
    // "Cool", "fine": with a question waiting we ask what they mean, and otherwise it needs no answer.
    if (!(await somethingWaits(ctx, account))) return "other";
    text = "ok";
    mayBeAnswer = true;
  }
  if ((isYes(text) || isNo(text) || isSkip(text)) && (await sendHeldQuestion(ctx, account.id))) {
    // An hours question they had seen may be what this was for: come back to it once the new one is settled.
    await enqueue(ctx, "hours.remind", { accountId: account.id, attempt: 1 }, { runAt: new Date(ctx.clock.now().getTime() + 60_000) });
    return "other";
  }
  // A yes or no straight after a text that wasn't a question may be about that text. Then we ask before acting on what is waiting.
  const after = isYes(text) || isNo(text) ? await newestTextIfNotAQuestion(ctx, account.id) : null;
  if (after === "opt_out_check" && isYes(text)) {
    await sendToOwner(ctx, account, { kind: "info", body: "To stop these texts, reply STOP. That cancels your account too." });
    return "other";
  }
  const unsure = mayBeAnswer || (after === "news" ? isLooseYes(text) : after !== null);
  // "That was me" answers the notice that the profile changed. With a draft waiting it would be read back as their reply to a customer.
  const whose = noticeAnswer(text);
  if (whose && (await toldOfProfileChange(ctx, account.id))) {
    // Straight after a draft, "we didn't do that" may be about the review.
    const orReply = (await newestText(ctx, account.id))?.kind === "review_prompt" && (await hasAwaitingDraft(ctx, account.id)) ? OR_YOUR_REPLY : "";
    await sendToOwner(ctx, account, {
      kind: "info",
      body: (whose === "mine" ? "Good, then there's nothing to do." : "Then open your profile in the Google Maps app, put it back under Edit profile, and check who has access to it. I can't change it back for you.") + orReply,
    });
    return "other";
  }
  // Owner tools come before captions and drafts: LINK or "closed Friday" is never a caption or a review reply.
  if (await handleLinkText(ctx, account, text)) return "link";
  const waits = await hasAwaitingDraft(ctx, account.id);
  const answers = isYes(text) || isSkip(text) || isNo(text);
  // A reply to a customer, even one typed while a photo was on its way or a caller was ringing.
  const forReview = waits && (saysPost(text) || looksLikeLateReply(text, ""));
  const forDraft = answers || (changeRequest(text) !== null && !/^(?:please )?(?:tell|ask)\b/i.test(text));
  const readable = parseHours(text, localToday(ctx, account)) !== null;
  if (!readable && !forReview && !isTapback(text) && !catchUpWord(text)) {
    // "On my way": meant for the caller they've just been told about. A one-word answer to something waiting is asked about below.
    if (!(forDraft && (await somethingWaits(ctx, account))) && !isLooseYes(text) && (await followsMissedCall(ctx, account))) {
      if (!answers && (await attachCaptionToRecentPhoto(ctx, account, text))) return "photo";
      await notToTheCaller(ctx, account);
      return "other";
    }
    // Half of an hours change with a draft waiting: "closed Christmas and maybe Saturday". Hardly a reply to a customer.
    if (waits && !forDraft && mentionsHours(text) && !soundsLikeAReply(text, "")) return explainHours(ctx, account, "I haven't changed anything.", OR_YOUR_REPLY);
  }
  const hours = await handleHoursText(ctx, account, text, messageId, unsure);
  if (hours) return hours;

  // A phone often sends a photo and its words as two texts. Words right after an uncaptioned photo describe the photo.
  if (!answers && !isTapback(text) && !catchUpWord(text) && !forReview && (await attachCaptionToRecentPhoto(ctx, account, text))) return "photo";

  if (await handleOwnerDecision(ctx, account, text, unsure)) return "decision";
  if (isTapback(text)) return "other"; // a reaction to one of our texts, with nothing waiting
  if (isYes(text) && (await yesAfterExpiry(ctx, account))) return "decision";
  if (!isYes(text) && !isNo(text) && !isSkip(text) && (await lateReply(ctx, account, text))) return "decision";

  if (mentionsHours(text)) return explainHours(ctx, account, "I haven't changed anything.");

  if (isLooseYes(text) && (await newestText(ctx, account.id))?.kind === "missed_call") return "other"; // "ok": they've seen it
  if (await noteQuestion(ctx, messageId, text)) {
    if (await hitRateLimit(ctx, `question:${account.id}`, 2, DAY)) return "other"; // told twice today already: it's on the list all the same
    await sendToOwner(ctx, account, {
      kind: "info",
      body: `I can't help with that by text, so I've passed it on. A person will read it and email you. You can also write to ${ctx.config.SUPPORT_EMAIL}. Reply HELP for what I can do here.`,
    });
  } else if (await mayAutoReply(ctx, account)) {
    await sendToOwner(ctx, account, {
      kind: "info",
      body: "Nothing is waiting on you right now. Text me a job photo and I'll post it to Google, and new review drafts will come here. Reply HELP for more.",
    });
  } else if (!((isYes(text) || isNo(text) || isSkip(text)) && (await justAnswered(ctx, account.id))) && !(await hitRateLimit(ctx, `idle:${account.id}`, 3, DAY))) {
    // Said once today already. Silence would leave them thinking a YES went through, or a question was read by someone.
    await sendToOwner(ctx, account, {
      kind: "info",
      body: isYes(text) || isNo(text) || isSkip(text) ? "There's nothing waiting for an answer, so I haven't posted or changed anything." : `I didn't get that, and nothing is waiting on you. Reply HELP for what I can do, or write to ${ctx.config.SUPPORT_EMAIL} for a person.`,
    });
  }
  return "other";
}

/**
 * "I want my money back": a person decides and refunds in Stripe (RUNBOOK.md). The owner hears how it goes on, in one
 * text, and whatever was waiting on them still is.
 */
async function handleRefundRequest(ctx: AppContext, account: Account, messageId: string | null): Promise<void> {
  if (messageId) await ctx.db.query(`UPDATE messages SET kind = 'refund_request' WHERE id = $1`, [messageId]);
  const c = ctx.config;
  const unpaid = account.billing_status === "none" || (account.billing_status === "trialing" && account.first_paid_at === null);
  if (!account.sms_opted_out_at && !(await hitRateLimit(ctx, `refund_ask:${account.id}`, 3, DAY))) {
    await sendToOwner(ctx, account, {
      kind: "info",
      body: unpaid
        ? `Profile Pilot: you haven't been charged, so there's nothing to refund. To leave before you are, reply CANCEL. Charged anyway? Write to ${c.SUPPORT_EMAIL}`
        : `Profile Pilot: we got your refund request and will email you. Our refund rule: ${c.PUBLIC_BASE_URL}/terms#refunds To end your plan too, reply CANCEL.`,
    });
  }
  await alertOnce(ctx, `refund_ask:${account.id}`, DAY, {
    title: "an owner asked for a refund by text",
    detail: { accountId: account.id, plan: account.plan, billing: account.billing_status, every: account.billing_interval, firstCharge: (account.trial_ends_at ?? account.subscription_started_at)?.toISOString() ?? "unknown" },
  });
}

/** The same YES sent twice, or an "ok" to "Posted your reply": they've just had their answer. */
async function justAnswered(ctx: AppContext, accountId: string): Promise<boolean> {
  const since = new Date(ctx.clock.now().getTime() - 5 * 60_000);
  const r = await ctx.db.query(
    `SELECT 1 FROM review_drafts WHERE account_id = $1 AND decided_at > $2 UNION ALL SELECT 1 FROM hours_requests WHERE account_id = $1 AND decided_at > $2
     UNION ALL SELECT 1 FROM messages WHERE account_id = $1 AND direction = 'out' AND kind = 'info' AND created_at > $2 AND body ~ 'nothing is waiting|nothing waiting|Nothing is waiting' LIMIT 1`,
    [accountId, since],
  );
  return r.rowCount > 0;
}

/** START from a phone the carrier had blocked: say texts work again, and ask again about a draft whose text never arrived. */
async function confirmTextsOn(ctx: AppContext, account: Account): Promise<void> {
  await inTx(ctx, async (tc) => {
    await sendToOwner(tc, account, { kind: "start_confirm", body: "Profile Pilot: texts to this phone are on. Reply HELP for help, STOP to cancel." });
    const last = await tc.db.query<{ status: string }>(`SELECT status FROM messages WHERE account_id = $1 AND kind = 'review_prompt' ORDER BY created_at DESC LIMIT 1`, [account.id]);
    if (last.rows[0]?.status !== "failed") return;
    const again = await tc.db.query(`UPDATE review_drafts SET status = 'queued', pending_edit = NULL WHERE account_id = $1 AND status = 'awaiting' RETURNING id`, [account.id]);
    if (again.rowCount) await enqueue(tc, "review.prompt_next", { accountId: account.id });
  });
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

/** Closing starts this long before a charge is due, so a retry or two still beats it. */
const CLOSE_BEFORE_CHARGE_MS = 2 * 3600_000;

/** How long after a trial's end or a renewal Stripe collects the payment. */
const CHARGE_AFTER_MS = 3600_000;

/** When the current period of a running plan began, if its payment comes later. Stripe tells us only when it ends. */
function periodStart(a: Account): Date | null {
  if (a.billing_status !== "active" || !a.current_period_ends_at) return null;
  const end = a.current_period_ends_at;
  const d = new Date(end);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - (a.billing_interval === "year" ? 12 : 1));
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(end.getUTCDate(), lastDay));
  // The first period of a plan without a trial was paid at checkout.
  return a.subscription_started_at && d.getTime() - a.subscription_started_at.getTime() < CHARGE_AFTER_MS ? null : d;
}

/**
 * STOP (or CANCEL) means leaving. Texts stop at once and nothing more is posted; one
 * confirmation goes out; the account is closed (Google access revoked, data deleted)
 * after STOP_GRACE_DAYS unless they reply START first.
 */
function stopDeadline(ctx: AppContext, account: Account): Date {
  const now = ctx.clock.now();
  let at = new Date(now.getTime() + ctx.config.STOP_GRACE_DAYS * DAY);
  // The grace period must not run past the next charge: the end of the trial (the trial-ending text says
  // "reply CANCEL"), or a paid plan's renewal. A renewal date already past has been charged, and Stripe's
  // next event replaces it.
  const trial = account.billing_status === "trialing" ? account.trial_ends_at : null;
  const renewal = account.current_period_ends_at && account.current_period_ends_at.getTime() > now.getTime() ? account.current_period_ends_at : null;
  for (const charge of [trial, renewal]) {
    if (charge && charge.getTime() - CLOSE_BEFORE_CHARGE_MS < at.getTime()) at = new Date(Math.max(now.getTime(), charge.getTime() - CLOSE_BEFORE_CHARGE_MS));
  }
  // A period that has just begun isn't paid for yet: Stripe takes the money about an hour in, and cancelling before that stops it.
  if ([account.trial_ends_at, periodStart(account)].some((d) => d && d <= now && now.getTime() - d.getTime() < CHARGE_AFTER_MS)) at = now;
  // Already closing sooner, because the subscription lapsed: that date stands.
  if (account.offboard_at && account.offboard_at < at) at = new Date(Math.max(now.getTime(), account.offboard_at.getTime()));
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
    const until = paidUntil(ctx, account, at);
    const paid = until && graceLeft ? ` You've paid until ${until}: to keep that time, reply START, then cancel at ${ctx.config.PUBLIC_BASE_URL}/history` : "";
    await sendToOwner(tc, { ...account, sms_opted_out_at: now }, {
      kind: "stop_confirm",
      body: `Profile Pilot: you're unsubscribed and won't get more texts. Your account will be cancelled and our access to your Google profile removed${when}.${undo}${paid}`,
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
    await catchUpTrialReminder(tc, account);
    // STOP before setup was finished: START is their yes to the texts, so setup carries on from here.
    if (!account.sms_opt_in_at && account.consent_at) {
      await tc.db.query(`UPDATE accounts SET sms_opted_out_at = NULL WHERE id = $1`, [account.id]);
      await handleOptIn(tc, { ...account, sms_opted_out_at: null }, messageId);
      return true;
    }
    await recordConsent(tc, account.id, "sms_opt_in", true, "START", messageId ? `message:${messageId}` : "sms");
    await tc.db.query(`UPDATE accounts SET sms_opted_out_at = NULL, sms_consent_at = COALESCE(sms_consent_at, $2) WHERE id = $1`, [account.id, tc.clock.now()]);
    if (account.status === "pending") {
      // They left part way through setup, and the STOP confirmation told them START undoes it.
      await sendToOwner(tc, { ...account, sms_opted_out_at: null }, {
        kind: "start_confirm",
        body: `Profile Pilot: you're back on and your account stays open. ${account.consent_at ? "Reply YES to finish setting up your texting line" : `Finish setting up at ${ctx.config.PUBLIC_BASE_URL}/onboarding`}. Reply HELP for help, STOP to cancel.`,
      });
      return true;
    }
    await sendToOwner(tc, { ...account, sms_opted_out_at: null }, {
      kind: "start_confirm",
      body: "Profile Pilot: you're back on. Your account stays open and review drafts will come here again. Reply HELP for help, STOP to cancel.",
    });
    // Drafts that queued up meanwhile go out again.
    await enqueue(tc, "review.prompt_next", { accountId: account.id });
    return true;
  });
}
