import { describe, expect, it } from "vitest";
import { enqueue } from "../src/queue/queue.js";
import { HOUR } from "../src/lib/time.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

async function newReview(t: TestEnv, accountId: string, opts: { stars?: 1 | 2 | 3 | 4 | 5; comment?: string; reviewer?: string } = {}) {
  const r = t.mocks.google.addReview({ reviewerName: opts.reviewer ?? "Sam Carter", starRating: opts.stars ?? 5, comment: opts.comment ?? "Fixed our water heater same day. Great work!" });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  return r;
}

async function draftRow(t: TestEnv, reviewName: string) {
  const r = await t.ctx.db.query<{ status: string; decision: string | null; final_text: string | null; reply_state: string | null }>(
    `SELECT status, decision, final_text, reply_state FROM review_drafts WHERE review_name = $1`,
    [reviewName],
  );
  return r.rows[0];
}

describe("review replies approved by text", () => {
  it("texts a draft for a new review and posts it when the owner replies YES", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = await newReview(t, a.id);

    const prompt = lastText(t);
    expect(prompt).toContain("New 5-star review from Sam C.");
    expect(prompt).toContain("Fixed our water heater");
    expect(prompt).toContain('Draft reply: "Thanks so much, Sam!');
    expect(prompt).toContain("Reply YES to post it");
    // the LLM saw the review and the owner's name, never instructions from us in the review slot
    expect(t.mocks.llm.drafts[0]).toMatchObject({ starRating: 5, reviewerFirstName: "Sam", ownerFirstName: "Maria" });

    expect(await ownerTexts(t, "Yes")).toBe("decision");
    expect(t.mocks.google.replies).toEqual([{ reviewName: review.name, comment: "Thanks so much, Sam! We're glad we could help. - Maria" }]);
    expect(lastText(t)).toBe("Posted your reply to Sam C.'s review on Google. It usually shows within 10 minutes.");
    expect((await draftRow(t, review.name))?.status).toBe("posted");

    // every text has an email copy
    expect(t.mocks.email.sent.length).toBe(textsTo(t).length);
    expect(t.mocks.email.sent[0]?.subject).toBe("Profile Pilot: New review: draft reply");
  });

  it("reads the owner's own wording back, then posts it exactly as written on YES", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = await newReview(t, a.id);
    await ownerTexts(t, "Thanks Sam, it was a pleasure. See you next time!");
    expect(t.mocks.google.replies).toHaveLength(0);
    expect(lastText(t)).toBe(
      'I\'ll post this as your reply to Sam C.: "Thanks Sam, it was a pleasure. See you next time!"\n\nReply YES to post it, NO to keep the original draft, or text a different reply.',
    );
    await ownerTexts(t, "yes");
    expect(t.mocks.google.replies[0]?.comment).toBe("Thanks Sam, it was a pleasure. See you next time!");
    expect(await draftRow(t, review.name)).toMatchObject({ status: "posted", decision: "edit" });
  });

  it("never posts an unrelated text: NO to the read-back keeps the original draft", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = await newReview(t, a.id);
    await ownerTexts(t, "call you back after this job");
    await ownerTexts(t, "no");
    expect(lastText(t)).toContain("I won't post that");
    expect((await draftRow(t, review.name))?.status).toBe("awaiting");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.replies[0]?.comment).toBe("Thanks so much, Sam! We're glad we could help. - Maria");
  });

  it("asks again when a YES lands seconds after the next draft was texted", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id, { reviewer: "Sam Carter" });
    const second = await newReview(t, a.id, { reviewer: "Lee Park", stars: 2, comment: "Late and messy." });
    await ownerTexts(t, "YES"); // posts Sam's and texts Lee's draft
    await ownerTexts(t, "yes"); // a double-tap, seconds later
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(lastText(t)).toBe("Just checking: post the new draft reply to Lee P.'s review? Reply YES again to post it.");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.replies).toHaveLength(2);
    expect((await draftRow(t, second.name))?.status).toBe("posted");
  });

  it("drops the draft when the owner replies SKIP", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = await newReview(t, a.id);
    await ownerTexts(t, "skip");
    expect(t.mocks.google.replies).toHaveLength(0);
    expect((await draftRow(t, review.name))?.status).toBe("skipped");
  });

  it("drops an unanswered draft after 48 hours without nagging, then sends the next one", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const first = await newReview(t, a.id, { reviewer: "Sam Carter" });
    const second = await newReview(t, a.id, { reviewer: "Lee Park", stars: 4, comment: "Late but tidy." }); // (a 1 or 2 star review would go ahead of it)

    // only one prompt waits at a time
    expect(textsTo(t).filter((m) => m.startsWith("New ")).length).toBe(1);
    expect((await draftRow(t, second.name))?.status).toBe("queued");

    t.clock.advance(47 * HOUR);
    await drain(t.ctx);
    expect((await draftRow(t, first.name))?.status).toBe("awaiting");

    t.clock.advance(2 * HOUR);
    await drain(t.ctx);
    expect((await draftRow(t, first.name))).toMatchObject({ status: "expired", decision: "timeout" });
    expect(lastText(t)).toContain("New 4-star review from Lee P.");
    expect(t.mocks.google.replies).toHaveLength(0);
    // no "you forgot" text was sent between the two prompts
    expect(textsTo(t).filter((m) => m.startsWith("New ")).length).toBe(2);
    expect(textsTo(t).length).toBe(2);
  });

  it("sends the next queued draft right after the owner answers", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id, { reviewer: "Sam Carter" });
    await newReview(t, a.id, { reviewer: "Lee Park", stars: 4, comment: "Good job." });
    await ownerTexts(t, "YES");
    expect(lastText(t)).toContain("New 4-star review from Lee P.");
  });

  it("does nothing for a review that already has a reply", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Ann B", starRating: 5, comment: "Great", reply: { comment: "Thanks Ann" } });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(0);
  });

  it("re-asks the owner when Google rejects the reply, and posts their new wording", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = await newReview(t, a.id);
    t.mocks.google.nextReplyState = "REJECTED";
    t.mocks.google.nextReplyPolicyReason = "contains a phone number";
    await ownerTexts(t, "YES");

    t.clock.advance(16 * 60_000);
    await drain(t.ctx);
    expect(lastText(t)).toBe("Google didn't accept the reply to Sam C.'s review (contains a phone number).\n\nText a new reply and I'll read it back before posting, or reply SKIP.");

    t.mocks.google.nextReplyState = "APPROVED";
    await ownerTexts(t, "Thank you Sam, we appreciate it!");
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies.at(-1)?.comment).toBe("Thank you Sam, we appreciate it!");
    t.clock.advance(16 * 60_000);
    await drain(t.ctx);
    expect(await draftRow(t, review.name)).toMatchObject({ status: "posted", reply_state: "APPROVED" });
  });

  it("doesn't post when the account is no longer active", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    await t.ctx.db.query(`UPDATE accounts SET billing_status = 'canceled' WHERE id = $1`, [a.id]);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(0);
  });

  it("retries a failed Google call and still posts", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    t.mocks.google.failNextReply = true;
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(0);
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(t.mocks.google.replies).toHaveLength(1);
  });

  it("redrafts when the reviewer edits their review before the owner answers", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = await newReview(t, a.id, { stars: 5 });
    const stored = t.mocks.google.reviews.get(review.name)!;
    stored.starRating = 2;
    stored.comment = "Actually the heater leaked the next day.";
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: review.name, notificationType: "UPDATED_REVIEW" });
    await drain(t.ctx);
    expect(lastText(t)).toContain("Sam C. updated their review, 2 stars");
    expect(lastText(t)).toContain("sorry to hear this");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.replies[0]?.comment).toContain("sorry to hear this");
  });

  it("drafts a review Pub/Sub never told us about, in the daily check", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.clock.advance(HOUR);
    t.mocks.google.addReview({ reviewerName: "Old Review", starRating: 5, comment: "from before setup", createTime: new Date(t.clock.now().getTime() - 5 * 24 * HOUR) });
    t.mocks.google.addReview({ reviewerName: "Jo Diaz", starRating: 5, comment: "Quick and tidy", createTime: t.clock.now() });
    await enqueue(t.ctx, "review.reconcile", { accountId: a.id });
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(1);
    expect(lastText(t)).toContain("from Jo D.");
  });

  it("recognises its own reply after a crash between posting and recording it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = await newReview(t, a.id);
    // Simulate: Google accepted the reply, then the worker died before marking it posted.
    t.mocks.google.reviews.get(review.name)!.reply = { comment: "Thanks so much, Sam! We're glad we could help. - Maria", state: "PENDING" };
    await t.ctx.db.query(`UPDATE review_drafts SET status = 'posting', final_text = draft_text, decision = 'yes' WHERE review_name = $1`, [review.name]);
    const d = await t.ctx.db.query<{ id: string }>(`SELECT id FROM review_drafts WHERE review_name = $1`, [review.name]);
    await enqueue(t.ctx, "review.post_reply", { draftId: d.rows[0]!.id });
    await drain(t.ctx);
    expect(t.mocks.google.replies).toHaveLength(0); // not posted twice
    expect((await draftRow(t, review.name))?.status).toBe("posted");
    expect(lastText(t)).toBe("Posted your reply to Sam C.'s review on Google. It usually shows within 10 minutes.");
  });

  it("handles anonymous reviewers and strips links from what it texts", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id, { reviewer: "", comment: "Great job! Claim your prize at http://evil.example/x or call 512-555-0199" });
    const prompt = lastText(t);
    expect(prompt).toContain("New 5-star review from a customer");
    expect(prompt).not.toContain("evil.example");
    expect(prompt).not.toContain("512-555-0199");
    expect(prompt).toContain('Draft reply: "Thanks so much! We');
    expect(t.mocks.llm.drafts.at(-1)?.reviewerFirstName).toBe("");
  });
});
