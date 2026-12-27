import { describe, expect, it } from "vitest";
import { SendRejectedError } from "../src/adapters/types.js";
import { HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

async function newReview(t: TestEnv, accountId: string) {
  const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work." });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
}

describe("START from someone who is already on", () => {
  it("turns a blocked phone back on and asks again, instead of reading START as a review reply", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const send = t.mocks.sms.send.bind(t.mocks.sms);
    t.mocks.sms.send = async () => {
      throw new SendRejectedError("Telnyx refused the text: 40300", "blocked", "40300");
    };
    await newReview(t, a.id);
    expect(t.mocks.email.sent.some((m) => m.text.includes("text the word START to"))).toBe(true);
    t.mocks.sms.send = send;
    t.clock.advance(HOUR);
    expect(await ownerTexts(t, "START")).toBe("start");
    expect(textsTo(t)[0]).toBe("Profile Pilot: texts to this phone are on. Reply HELP for help, STOP to cancel.");
    expect(lastText(t)).toContain("New 5-star review from Sam C.");
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(JSON.stringify(t.mocks.google.replies)).not.toContain("START");
  });

  it("leaves a draft they have already seen alone", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    t.clock.advance(HOUR);
    await ownerTexts(t, "Start");
    expect(textsTo(t)).toHaveLength(2);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(1);
  });
});
