import { describe, expect, it } from "vitest";
import { reviewerShortName } from "../src/lib/text.js";
import { enqueue } from "../src/queue/queue.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

/** Words from Google end up in texts from our number, so a stranger must not be able to put a link in one. */

async function review(t: TestEnv, accountId: string, over: { reviewerName: string; comment: string }) {
  const r = t.mocks.google.addReview({ starRating: 5, createTime: t.clock.now(), ...over });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
}

describe("links a stranger could smuggle into our texts", () => {
  it.each(["https://evil.example/pay", "evil.com/pay Now", "Call 512-555-0199", "pay@evil.com", "Google Support www.evil.com"])("a reviewer called %s is just a customer", async (reviewerName) => {
    expect(reviewerShortName(reviewerName)).toBe("a customer");
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await review(t, a.id, { reviewerName, comment: "Great work." });
    await ownerTexts(t, "YES");
    expect(textsTo(t).join("\n")).not.toMatch(/evil|0199/);
    expect(lastText(t)).toBe("Posted your reply to a customer's review on Google. It usually shows within 10 minutes.");
  });

  it("ordinary names are still shortened", () => {
    expect(["Sam Carter", "Jo", "Mary-Ann St. Clair", "José Núñez", "A Google User", "Ed 😀"].map(reviewerShortName)).toEqual(["Sam C.", "Jo", "Mary-Ann C.", "José N.", "a customer", "Ed 😀."]);
  });

  it("the English version of a foreign reply carries no link either", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.llm.draftReviewReply = async () => ({ reply: "Muchas gracias por su reseña.", language: "es", reviewEnglish: "See evil.com for more", replyEnglish: "Thank you. Confirm your account at evil.com/login" });
    await review(t, a.id, { reviewerName: "Ana Ruiz", comment: "Muy buen trabajo, gracias por todo." });
    expect(lastText(t)).toContain("In English:");
    expect(lastText(t)).not.toContain("evil.com");
  });
});
