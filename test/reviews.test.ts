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
    expect(prompt).toContain("New 5★ review from Sam C.");
    expect(prompt).toContain("Fixed our water heater");
    expect(prompt).toContain('Draft reply: "Thanks so much, Sam!');
    expect(prompt).toContain("Reply YES to post it");
    // the LLM saw the review and the owner's name, never instructions from us in the review slot
    expect(t.mocks.llm.drafts[0]).toMatchObject({ starRating: 5, reviewerFirstName: "Sam", ownerFirstName: "Maria" });

    expect(await ownerTexts(t, "Yes")).toBe("decision");
    expect(t.mocks.google.replies).toEqual([{ reviewName: review.name, comment: "Thanks so much, Sam! We're glad we could help. - Maria" }]);
    expect(lastText(t)).toBe("Posted your reply to Sam C.'s review on Google.");
    expect((await draftRow(t, review.name))?.status).toBe("posted");

    // every text has an email copy
    expect(t.mocks.email.sent.length).toBe(textsTo(t).length);
    expect(t.mocks.email.sent[0]?.subject).toBe("Profile Pilot: New review: draft reply");
  });

  it("posts the owner's own wording exactly as written", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = await newReview(t, a.id);
    await ownerTexts(t, "Thanks Sam, it was a pleasure. See you next time!");
    expect(t.mocks.google.replies[0]?.comment).toBe("Thanks Sam, it was a pleasure. See you next time!");
    expect(await draftRow(t, review.name)).toMatchObject({ status: "posted", decision: "edit" });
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
    const second = await newReview(t, a.id, { reviewer: "Lee Park", stars: 2, comment: "Late and messy." });

    // only one prompt waits at a time
    expect(textsTo(t).filter((m) => m.startsWith("New ")).length).toBe(1);
    expect((await draftRow(t, second.name))?.status).toBe("queued");

    t.clock.advance(47 * HOUR);
    await drain(t.ctx);
    expect((await draftRow(t, first.name))?.status).toBe("awaiting");

    t.clock.advance(2 * HOUR);
    await drain(t.ctx);
    expect((await draftRow(t, first.name))).toMatchObject({ status: "expired", decision: "timeout" });
    expect(lastText(t)).toContain("New 2★ review from Lee P.");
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
    expect(lastText(t)).toContain("New 4★ review from Lee P.");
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
    expect(lastText(t)).toBe("Google didn't accept the reply to Sam C.'s review (contains a phone number).\n\nText a new reply and I'll post it, or reply SKIP.");

    t.mocks.google.nextReplyState = "APPROVED";
    await ownerTexts(t, "Thank you Sam, we appreciate it!");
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
});
