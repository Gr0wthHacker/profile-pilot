import { type AppContext, inTx } from "../context.js";
import { DAY } from "../lib/time.js";
import { enqueue, type Job } from "../queue/queue.js";
import { type Account, businessName, firstName, getAccount, GoogleDisconnectedError, googleAccessToken, isServiceable } from "./accounts.js";
import { sendToOwner } from "./messaging.js";

/**
 * LINK: the owner's own Google review link, plus a text they can forward from their own phone.
 * We never text a customer. Google bars offering anything for a review and asking only happy
 * customers, so the wording asks for an honest review and tells the owner to ask everyone.
 *
 * The link is Google's content: it is read live each time and never stored, and the texts that
 * carry it are redacted after 30 days like any other.
 */
export function isLinkText(text: string): boolean {
  const t = text.toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
  return /^(?:(?:send|get|text)(?: me)? )?(?:(?:my|the|our) )?(?:(?:google )?(?:review )?link|(?:google )?review (?:link|qr(?: code)?)|qr(?: code)?)(?: please| pls| thanks)?$/.test(t);
}

export async function handleLinkText(ctx: AppContext, account: Account, text: string): Promise<boolean> {
  if (!isLinkText(text)) return false;
  await enqueue(ctx, "link.send", { accountId: account.id }, { maxAttempts: 3, priority: 1 });
  return true;
}

/** Google's review link, kept only if it really is an https link on one of Google's own hosts: it goes out in texts and on a printed code. */
export function safeReviewLink(u: string | undefined): string | null {
  if (!u) return null;
  try {
    const url = new URL(u);
    const host = url.hostname;
    return url.protocol === "https:" && !url.username && !url.port && (host === "g.page" || host === "google.com" || host.endsWith(".google.com")) ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Read live. Null when Google gives the profile no review link (not verified, or not shown). */
export async function fetchReviewLink(ctx: AppContext, account: Account): Promise<string | null> {
  const profile = await ctx.adapters.google.getProfile(await googleAccessToken(ctx, account), account.google_location_id!);
  return safeReviewLink(profile.newReviewUri);
}

export async function sendReviewLink(ctx: AppContext, accountId: string, job: Job): Promise<void> {
  const account = await getAccount(ctx, accountId);
  if (!account || !isServiceable(account)) return;
  let link: string | null;
  try {
    link = await fetchReviewLink(ctx, account);
  } catch (e) {
    if (job.attempts < job.max_attempts || e instanceof GoogleDisconnectedError) throw e;
    await sendToOwner(ctx, account, { kind: "review_link", body: "I couldn't reach Google for your review link just now. Text LINK again in a little while." });
    return;
  }
  if (!link) {
    await sendToOwner(ctx, account, { kind: "review_link", body: "Google isn't giving a review link for your profile right now. Check in the Google Maps app that it's verified and showing, then text LINK again." });
    return;
  }
  const mine = `Your Google review link: ${link}\n\nI'm also sending a text you can forward to customers from your own phone. Ask everyone, and don't offer anything for a review: Google doesn't allow it.\n\nQR code to print: ${ctx.config.PUBLIC_BASE_URL}/card`;
  const forward = `Hi, it's ${firstName(account.owner_name)} from ${businessName(account)}. Thanks for having us out. Would you leave us an honest Google review? ${link}`;
  await inTx(ctx, async (tc) => {
    await sendToOwner(tc, account, { kind: "review_link", body: mine, containsApiContent: true });
    await sendToOwner(tc, account, { kind: "review_link", body: forward, containsApiContent: true });
  });
}

const MENTION_EVERY_DAYS = 30;

/** A line for the photo text, at most once a month, not on the first photo and not to someone who has used LINK lately. Call it in the transaction that queues the text. */
export async function linkMention(tc: AppContext, account: Account): Promise<string> {
  const now = tc.clock.now();
  const since = new Date(now.getTime() - MENTION_EVERY_DAYS * DAY);
  const r = await tc.db.query(
    `UPDATE accounts SET link_mentioned_at = $2 WHERE id = $1 AND (link_mentioned_at IS NULL OR link_mentioned_at < $3)
       AND NOT EXISTS (SELECT 1 FROM messages WHERE account_id = $1 AND kind = 'review_link' AND created_at > $3)
       AND (SELECT count(*) FROM photos WHERE account_id = $1 AND status = 'posted') > 1 RETURNING id`,
    [account.id, now, since],
  );
  return r.rowCount ? "\n\nWant a review from this customer? Text LINK for your review link." : "";
}
