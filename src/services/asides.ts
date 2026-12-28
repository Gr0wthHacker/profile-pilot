import type { AppContext } from "../context.js";
import type { Aside } from "../lib/owner-talk.js";
import { maybeForCustomer, namesPhoto } from "../lib/owner-talk.js";
import { commandDates, type HoursChange } from "../lib/hours-parse.js";
import { reviewerShortName, toSmsText } from "../lib/text.js";
import { DAY, localParts, localTime, shortDate } from "../lib/time.js";
import { callbackNumber } from "../calls/service.js";
import type { Account } from "./accounts.js";
import { hoursOnTop, localToday } from "./hours.js";
import { newestText, newestTextIfNotAQuestion, type OutboundKind, sendToOwner } from "./messaging.js";
import { hitRateLimit } from "./ratelimit.js";
import { reviewWaiting, showWaitingReview, stopReply } from "./reviews.js";

/**
 * Answers to texts that are for us and not for a customer (lib/owner-talk.ts). None of them decides anything. Each says
 * what is still waiting, worded so that an "ok" to the explanation is not taken for a YES to the draft (messaging.ts
 * looks for "reply YES" in the newest text).
 */

/** The question their next one-word answer is for, or null when nothing is waiting. */
async function waiting(ctx: AppContext, account: Account): Promise<{ kind: "hours" | "review"; line: string; who?: string; until: Date | null; again?: () => Promise<void> } | null> {
  const hours = await hoursOnTop(ctx, account);
  if (hours) return { kind: "hours", line: `Still waiting: ${hours.what}. YES puts that on Google, NO leaves your hours as they are.`, until: hours.until, again: hours.again };
  const review = await reviewWaiting(ctx, account.id);
  return review && { kind: "review", line: `Still waiting: ${review.what}`, who: review.who, until: review.until };
}

const MORE_THAN_ENOUGH = 12;
export const OR_YOUR_REPLY = " If that was your reply to the review, text it again starting with POST:";

/** Returns true when the text is dealt with. False: treat it like any other text. */
export async function answerAside(ctx: AppContext, account: Account, aside: Aside, text: string, help: string): Promise<boolean> {
  const { PUBLIC_BASE_URL: base, SUPPORT_EMAIL: support } = ctx.config;
  const w = await waiting(ctx, account);
  const orReply = w?.kind === "review" && maybeForCustomer(text, aside) ? OR_YOUR_REPLY : "";
  const still = w ? `\n\n${w.line}${orReply}` : "";
  const say = async (body: string, kind: OutboundKind = "info"): Promise<true> => {
    // Two machines could go on like this for ever. How to cancel is always answered.
    if (aside.startsWith("cancel") || !(await hitRateLimit(ctx, `aside:${account.id}`, MORE_THAN_ENOUGH, DAY))) await sendToOwner(ctx, account, { kind, body, containsApiContent: Boolean(w) });
    return true;
  };
  switch (aside) {
    case "cancel_how":
      return say(`Profile Pilot: to cancel, reply CANCEL. Texts and posting stop right away. Or do it on the web: ${base}/account/cancel`);
    case "cancel_which":
      if (!w) return say("Profile Pilot: do you want to cancel your account? Reply CANCEL and it will be closed. If not, you don't need to do anything.");
      return say(`Which one? ${w.kind === "hours" ? "To leave your hours as they are, reply NO." : `To skip ${w.who}'s review, reply SKIP.`} To cancel Profile Pilot itself, reply CANCEL.`);
    case "who":
      return say(`This is Profile Pilot, the service you signed up for that looks after your Google profile by text. It's automated. For a person, write to ${support}.${still}`);
    case "person":
      return say(`This line is automated and can't take calls. A person reads ${support}, so write there.${still}`);
    case "how":
      return say(help, "help");
    case "account":
      return say(`Your plan, card and invoices are at ${base}/history. Your phone number and email are at ${base}/account. To cancel, reply CANCEL.${still}`);
    case "numbers":
      return say(`Your Google numbers come by text every Monday morning. Past texts are at ${base}/history.${still}`);
    case "thanks":
      // A thanks for "Posted your reply" needs no answer. Straight after a draft it may be a yes, or the words they want posted.
      if (!w || (await newestTextIfNotAQuestion(ctx, account.id)) !== null) return true;
      return say(`You're welcome. ${w.line}${w.kind === "review" ? ` To post "${toSmsText(text).trim()}" itself, text: POST: ${toSmsText(text).trim()}` : ""}`);
    case "later":
      if (!w) return false;
      return say(`No rush. ${w.line}${w.until ? ` It waits until ${shortDate(localParts(w.until, account.timezone))}, ${localTime(w.until, account.timezone)}.` : ""}${orReply}`);
    case "again":
      if (!w) return false;
      if (await hitRateLimit(ctx, `aside:${account.id}`, MORE_THAN_ENOUGH, DAY)) return true;
      if (w.again) await w.again();
      else await showWaitingReview(ctx, account);
      return true;
    case "fake":
      return say(
        `If it isn't from a real customer, ask Google to take it down: open the review in the Google Maps app, tap the three dots, then Report review. Leave it without a reply meanwhile.${w?.kind === "review" ? ` SKIP drops my draft for ${w.who}, YES posts it anyway.${orReply}` : still}`,
      );
    case "hello":
      return w ? say(w.line) : false;
    case "posted": {
      const last = await lastPosted(ctx, account, text);
      if (!last) return w ? say(`Nothing new has gone up. ${w.line}`) : false;
      const what = last.kind === "photo" ? "your photo" : last.kind === "hours" ? "your hours change" : `your reply to ${last.who}'s review`;
      if (!last.up) return say(`Not yet: ${what} is still on its way to Google. I'll text you when it's up.${still}`);
      return say(`The last thing I sent to Google was ${what}, on ${shortDate(localParts(last.at, account.timezone))} at ${localTime(last.at, account.timezone)}. It usually shows within 10 minutes.${still}`);
    }
    case "undo": {
      const how = await undoHowTo(ctx, account, text);
      return how ? say(`${how}${still}`) : w ? say(`Nothing has been posted. ${w.line}${orReply}`) : false;
    }
    case "confused":
      if (w?.kind === "hours" && !(await reviewWaiting(ctx, account.id))) return false; // hours.ts spells the change out again
      return w ? say(`${w.line} Text HELP for everything I can do.`) : say(help, "help");
  }
}

type Posted = { id: string; kind: "reply" | "photo" | "hours"; at: Date; up: boolean; /** An earlier try reached for Google and got no answer. */ tried: boolean; change: HoursChange | null; who: string };

/** The last thing that went to Google in the past few days, or is on its way there (`up` is false), or the last of the kind their words name. */
async function lastPosted(ctx: AppContext, account: Account, text: string): Promise<Posted | null> {
  const since = new Date(ctx.clock.now().getTime() - 3 * DAY);
  const about = namesPhoto(text) || /\b(?:caption|the post|my post)\b/i.test(text) ? "photo" : /\b(?:reply|response|review)\b/i.test(text) ? "reply" : null;
  const r = await ctx.db.query<Omit<Posted, "who"> & { ref: string | null }>(
    `SELECT * FROM (
       SELECT id, 'reply' AS kind, status = 'posted' AS up, status = 'posting' AS tried, COALESCE(posted_at, decided_at) AS at, review_name AS ref, NULL::jsonb AS change FROM review_drafts WHERE account_id = $1 AND status IN ('approved', 'posting', 'posted') AND decided_at > $2
       UNION ALL SELECT id, 'photo', status = 'posted', true, COALESCE(posted_at, media_started_at), NULL, NULL FROM photos WHERE account_id = $1 AND (status = 'posted' OR (status = 'received' AND media_started_at IS NOT NULL)) AND created_at > $2
       UNION ALL SELECT id, 'hours', status = 'posted', true, decided_at, NULL, change FROM hours_requests WHERE account_id = $1 AND status IN ('approved', 'posting', 'posted') AND decided_at > $2
     ) x WHERE $3::text IS NULL OR kind = $3 ORDER BY at DESC LIMIT 1`,
    [account.id, since, about],
  );
  const last = r.rows[0];
  if (!last) return null;
  const who = last.ref ? await ctx.db.query<{ name: string | null }>(`SELECT data->>'reviewerName' AS name FROM api_content WHERE account_id = $1 AND kind = 'review' AND ref = $2`, [account.id, last.ref]) : null;
  return { ...last, who: reviewerShortName(who?.rows[0]?.name ?? "") };
}

/** How to take back the last thing that went up. We can't pull it down for them, so say where they can. */
async function undoHowTo(ctx: AppContext, account: Account, text: string): Promise<string | null> {
  const last = await lastPosted(ctx, account, text);
  if (!last) return null;
  if (last.kind === "reply" && !last.up && (await stopReply(ctx, last.id))) {
    return `OK, I've stopped your reply to ${last.who}'s review.${last.tried ? " Google wasn't answering when I tried it, so if it does show up, delete it in the Google Maps app." : ""} I'll ask you about that review again.`;
  }
  if (last.kind === "hours" && !last.up) return `That hours change is on its way to Google and I can't stop it. Once I text you that it's up, text: open ${commandDates(last.change!.dates, localToday(ctx, account))}.`;
  if (last.kind === "photo") return "That photo is already on your Google profile, and I can't take it down from here. Open your profile in the Google Maps app, find the photo and the post with it, and delete them there.";
  if (last.kind === "hours") return `That hours change has already gone to Google. To go back to your usual hours, text: open ${commandDates(last.change!.dates, localToday(ctx, account))}.`;
  return `Your reply to ${last.who}'s review has already gone to Google, and I can't take it down from here. Open the review in the Google Maps app to change or delete your reply.`;
}

const CALL_ANSWER_MS = 12 * 3600_000;
const NOT_TO_CALLER = "That only came to me.";

/** Whether the last thing they read was a missed-call alert, or our word that the caller can't see their answer to one. */
export async function followsMissedCall(ctx: AppContext, account: Account): Promise<boolean> {
  const last = await newestText(ctx, account.id);
  return last !== null && (last.kind === "missed_call" || last.body.startsWith(NOT_TO_CALLER)) && ctx.clock.now().getTime() - last.at.getTime() <= CALL_ANSWER_MS;
}

/**
 * "On my way", straight after a missed-call alert. The owner may think the caller gets it. Nobody but the owner ever hears
 * from us, so say so and give the number again: a caller left waiting is a lost job.
 */
export async function notToTheCaller(ctx: AppContext, account: Account): Promise<void> {
  if (await hitRateLimit(ctx, `to_caller:${account.id}`, MORE_THAN_ENOUGH, DAY)) return;
  const r = await ctx.db.query<{ caller: string }>(`SELECT caller FROM calls WHERE account_id = $1 AND alerted_at IS NOT NULL ORDER BY alerted_at DESC LIMIT 1`, [account.id]);
  const number = callbackNumber(r.rows[0]?.caller === account.mobile ? null : r.rows[0]?.caller);
  const w = await waiting(ctx, account);
  await sendToOwner(ctx, account, {
    kind: "info",
    body: `${NOT_TO_CALLER} The caller can't see it, and I never text your customers. ${number ? `Call or text them at ${number}.` : "Call them back from your phone."}${w ? `\n\n${w.line}${w.kind === "review" ? OR_YOUR_REPLY : ""}` : ""}`,
    containsApiContent: Boolean(w),
  });
}
