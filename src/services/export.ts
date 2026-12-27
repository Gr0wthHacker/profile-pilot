import type { AppContext } from "../context.js";
import type { Account } from "./accounts.js";

/**
 * "Download my data": everything we hold about one account, as one JSON file. Left out on purpose: Google
 * tokens, sign-in nonces and Stripe ids (they are keys, not facts about the owner), and where a photo sits in
 * our storage. Google content is only what the 30-day rule still lets us have.
 */
export async function exportAccount(ctx: AppContext, a: Account): Promise<Record<string, unknown>> {
  const rows = async (sql: string) => (await ctx.db.query(sql, [a.id])).rows;
  return {
    exportedAt: ctx.clock.now().toISOString(),
    account: {
      name: a.owner_name,
      businessName: a.business_name,
      mobile: a.mobile,
      email: a.email,
      timeZone: a.timezone,
      signedUpAt: a.created_at,
      status: a.status,
      textingLine: a.texting_line,
      textsOptedInAt: a.sms_opt_in_at,
      textsOptedOutAt: a.sms_opted_out_at,
      autoRepliesOnSince: a.auto_reply_at,
      closesAt: a.offboard_at,
    },
    google: { email: a.google_email, profile: a.google_location_title, profileId: a.google_location_id },
    billing: { plan: a.plan, interval: a.billing_interval, status: a.billing_status, trialEndsAt: a.trial_ends_at, endsAt: a.subscription_ends_at },
    callLine: a.voice_number ? { number: a.voice_number, carrier: a.carrier, forwardingWorksSince: a.forwarding_verified_at } : null,
    permissions: await rows(`SELECT kind, granted, text_shown AS "wording", phone, source, created_at AS "at" FROM consent_records WHERE account_id = $1 ORDER BY created_at`),
    messages: await rows(
      `SELECT direction, kind, body, email_text AS "emailBody", status, media_count AS "photos", to_mobile AS "sentTo", created_at AS "at", sent_at AS "sentAt" FROM messages WHERE account_id = $1 ORDER BY created_at`,
    ),
    reviewReplies: await rows(
      `SELECT review_name AS "review", star_rating AS "stars", draft_text AS "draft", final_text AS "posted", status, decision, created_at AS "at", posted_at AS "postedAt" FROM review_drafts WHERE account_id = $1 ORDER BY created_at`,
    ),
    reviewsFromGoogle: await rows(`SELECT data, fetched_at AS "fetchedAt" FROM api_content WHERE account_id = $1 AND kind = 'review' ORDER BY fetched_at`),
    profileFromGoogle: await rows(`SELECT data, fetched_at AS "fetchedAt" FROM api_content WHERE account_id = $1 AND kind = 'profile' ORDER BY fetched_at`),
    hoursChanges: await rows(
      `SELECT source, change, prompt_text AS "question", status, created_at AS "at", decided_at AS "answeredAt", finished_at AS "finishedAt" FROM hours_requests WHERE account_id = $1 ORDER BY created_at`,
    ),
    photos: await rows(`SELECT caption, owner_text AS "yourWords", status, post_url AS "link", created_at AS "at", posted_at AS "postedAt" FROM photos WHERE account_id = $1 ORDER BY created_at`),
    whatYouToldUs: await rows(`SELECT kind, reason, answer AS "words", answered_at AS "at" FROM owner_feedback WHERE account_id = $1 AND answered_at IS NOT NULL`),
    noticesEmailed: await rows(
      `SELECT n.subject, n.body, s.email AS "sentTo", s.status, s.sent_at AS "sentAt" FROM announcement_sends s JOIN announcements n ON n.id = s.announcement_id WHERE s.account_id = $1 ORDER BY s.queued_at`,
    ),
    missedCalls: await rows(
      `SELECT c.caller, c.caller_name AS "name", c.job, c.urgency, c.summary, c.started_at AS "at",
         (SELECT json_agg(json_build_object('question', r.prompt, 'answer', r.transcript) ORDER BY r.created_at) FROM call_recordings r WHERE r.call_id = c.id) AS "answers"
       FROM calls c WHERE c.account_id = $1 ORDER BY c.started_at`,
    ),
  };
}
