import { describe, expect, it } from "vitest";
import { HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { markGoogleDisconnected, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent, sendTrialEndingText } from "../src/services/billing.js";
import { handleInboundSms } from "../src/services/inbound.js";
import { createActiveAccount, createTestEnv, drain, failQueryOnce, fakeJpeg, lastText, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

/** A failure on the INSERT that queues a text of this kind: what a crash between a change and its notice looks like. */
const noticeInsert = (kind: string) => (sql: string, params?: unknown[]) => sql.includes("INSERT INTO messages") && params?.[1] === kind;

async function newReview(t: TestEnv, accountId: string, reviewer = "Sam Carter") {
  const r = t.mocks.google.addReview({ reviewerName: reviewer, starRating: 5, comment: "Great work, fast and tidy." });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  return r;
}

describe("a change and the text that announces it commit together", () => {
  it("reply posted: a failure queuing the notice is retried, and the owner hears exactly once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    failQueryOnce(t, noticeInsert("reply_posted"));
    await ownerTexts(t, "YES");
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(t.mocks.google.replies).toHaveLength(1); // the retry saw our reply on Google and didn't post again
    expect(textsTo(t).filter((m) => m.startsWith("Posted your reply"))).toHaveLength(1);
    const d = await t.ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts WHERE review_name = $1`, [r.name]);
    expect(d.rows[0]!.status).toBe("posted");
  });

  it("photo posted: the same, with one post and one text", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/notice.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    failQueryOnce(t, noticeInsert("photo_posted"));
    await ownerTexts(t, "gutter guards", { media: [{ url, contentType: "image/jpeg" }] });
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(t.mocks.google.posts).toHaveLength(1);
    expect(t.mocks.google.media).toHaveLength(1);
    expect(textsTo(t).filter((m) => m.startsWith("Posted your photo"))).toHaveLength(1);
  });

  it("STOP: no opt-out without its confirmation; the carrier's retry does both", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    failQueryOnce(t, noticeInsert("stop_confirm"));
    const sms = { providerId: "stop-x", from: OWNER_MOBILE, to: "+15555550100", text: "STOP", media: [] };
    await expect(handleInboundSms(t.ctx, sms)).rejects.toThrow("connection reset");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).toBeNull();
    expect(await handleInboundSms(t.ctx, sms)).toBe("stop");
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("you're unsubscribed"))).toHaveLength(1);
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).not.toBeNull();
  });

  it("YES: an approval is never left without the job that posts it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    failQueryOnce(t, (sql, p) => sql.includes("INSERT INTO jobs") && p?.[0] === "review.post_reply");
    const sms = { providerId: "yes-x", from: OWNER_MOBILE, to: "+15555550100", text: "YES", media: [] };
    await expect(handleInboundSms(t.ctx, sms)).rejects.toThrow("connection reset");
    const d = await t.ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts`);
    expect(d.rows[0]!.status).toBe("awaiting"); // not 'approved' with nothing to post it
    await handleInboundSms(t.ctx, sms); // the carrier's retry
    await drain(t.ctx);
    expect(t.mocks.google.replies).toHaveLength(1);
  });

  it("auto-reply: an auto-approved reply is never left without the job that posts it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET auto_reply_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    failQueryOnce(t, (sql, p) => sql.includes("INSERT INTO jobs") && p?.[0] === "review.post_reply");
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    t.clock.advance(60_000); // the notification job's retry
    await drain(t.ctx);
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(textsTo(t).filter((m) => m.startsWith("Auto-reply: posted"))).toHaveLength(1);
  });

  it("lost Google access: 'texted' is never recorded without the text", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    failQueryOnce(t, noticeInsert("google_disconnected"));
    await expect(markGoogleDisconnected(t.ctx, a)).rejects.toThrow("connection reset");
    expect((await requireAccount(t.ctx, a.id)).google_reconnect_texted_at).toBeNull();
    await markGoogleDisconnected(t.ctx, a);
    await markGoogleDisconnected(t.ctx, await requireAccount(t.ctx, a.id));
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("lost access to your Google profile"))).toHaveLength(1);
  });

  it("payment failed: the once-every-few-days limit only counts a text that was queued", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    failQueryOnce(t, noticeInsert("payment_failed"));
    await expect(handleBillingEvent(t.ctx, { type: "payment_failed", customerId: "cus_1", eventId: "evt_f1" })).rejects.toThrow("connection reset");
    await handleBillingEvent(t.ctx, { type: "payment_failed", customerId: "cus_1", eventId: "evt_f1" }); // Stripe redelivers
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("payment didn't go through"))).toHaveLength(1);
  });

  it("a notice sent by a job that runs twice goes once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const trialEnd = new Date(t.clock.now().getTime() + 2 * 24 * HOUR);
    await sendTrialEndingText(t.ctx, a.id, trialEnd);
    await sendTrialEndingText(t.ctx, a.id, trialEnd); // the job ran again after a crash before it was marked done
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.startsWith("Your Profile Pilot trial ends"))).toHaveLength(1);
  });
});

describe("a rejected reply while another draft waits", () => {
  it("tells the owner straight away, and re-asks once the waiting draft is answered", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id, "Sam Carter");
    t.mocks.google.nextReplyState = "REJECTED";
    t.mocks.google.nextReplyPolicyReason = "off-topic";
    await ownerTexts(t, "YES");
    t.mocks.google.nextReplyState = "APPROVED";
    await newReview(t, a.id, "Dana Lee"); // now waiting on the owner
    expect(lastText(t)).toContain("New 5-star review from Dana L.");

    t.clock.advance(16 * 60_000);
    await drain(t.ctx);
    expect(lastText(t)).toBe("Google didn't accept your reply to Sam C.'s review (off-topic), so it isn't showing. I'll ask you for new wording after you answer the draft I sent before.");

    await ownerTexts(t, "SKIP"); // Dana's draft
    expect(lastText(t)).toBe("Google didn't accept the reply to Sam C.'s review (off-topic).\n\nText a new reply and I'll read it back before posting, or reply SKIP.");
    expect(textsTo(t).filter((m) => m.startsWith("Google didn't accept your reply"))).toHaveLength(1);
  });

  it("with nothing else waiting, the re-ask is the only text", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    t.mocks.google.nextReplyState = "REJECTED";
    await ownerTexts(t, "YES");
    t.clock.advance(16 * 60_000);
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.startsWith("Google didn't accept"))).toHaveLength(1);
  });
});
