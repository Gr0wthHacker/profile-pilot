import { describe, expect, it } from "vitest";
import { noticeAnswer } from "../src/lib/replies.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { dayThreeCheckIn } from "../src/services/onboarding.js";
import { watchProfile } from "../src/services/profile-watch.js";
import { handleReviewNotification, reconcileReviews } from "../src/services/reviews.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, textsTo } from "./helpers.js";
import { toTexting } from "./review1-web.js";

describe("journeys across features", () => {
  it("takes \"that was me\" as an answer to the profile notice, not as a reply to a customer", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Bo Park", starRating: 1, comment: "Never showed up", createTime: t.clock.now() });
    await handleReviewNotification(t.ctx, { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    await watchProfile(t.ctx, a.id);
    t.mocks.google.profile.primaryPhone = "(512) 555-0199";
    for (const recheck of [false, true]) {
      t.clock.advance(HOUR);
      await watchProfile(t.ctx, a.id, { recheck });
    }
    await drain(t.ctx);
    expect(lastText(t)).toContain("If that was you, all good.");
    t.clock.advance(60_000);
    await ownerTexts(t, "That was me");
    expect(lastText(t)).toBe("Good, then there's nothing to do.");
    expect((await t.ctx.db.query(`SELECT 1 FROM review_drafts WHERE status = 'awaiting' AND pending_edit IS NULL`)).rowCount).toBe(1);
    // Later on the same words are theirs to post, after a read-back.
    await ownerTexts(t, "That was me");
    expect(lastText(t)).toContain("I'll post this as your reply to Bo P.");
    expect(t.mocks.google.replies).toHaveLength(0);
  });

  it("reads the ways people answer that notice, and leaves review replies alone", () => {
    for (const s of ["that was me", "Yes that was me", "It was me!", "me", "that's my wife", "I changed the number", "we updated the hours, thanks", "yep, was us"]) expect(noticeAnswer(s), s).toBe("mine");
    for (const s of ["not me", "No that wasn't me", "wasn’t us", "I didn't change that", "we never changed the phone number"]) expect(noticeAnswer(s), s).toBe("not_mine");
    for (const s of ["Thanks Dana, sorry about the wait. We've changed how we schedule Sunday calls.", "yes", "no", "Thanks for the kind words", "It was my pleasure working with you, call us any time", "I fixed the leak the same day", "that was a tough job"]) expect(noticeAnswer(s), s).toBeNull();
  });

  it("doesn't count older reviews as new in the day 3 text", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    for (let i = 1; i <= 4; i++) t.mocks.google.addReview({ reviewerName: `Old Customer${i}`, starRating: 5, comment: "Good", createTime: new Date(t.clock.now().getTime() - i * 30 * DAY) });
    t.clock.advance(DAY + HOUR);
    await ownerTexts(t, "CATCHUP");
    await reconcileReviews(t.ctx, a.id);
    await drain(t.ctx);
    expect(lastText(t)).toContain("Older 5-star review");
    t.clock.advance(2 * DAY);
    await dayThreeCheckIn(t.ctx, a.id);
    await drain(t.ctx);
    expect(textsTo(t).some((x) => /new reviews? came in/.test(x))).toBe(false);
    expect(textsTo(t).some((x) => x.startsWith("No new reviews yet"))).toBe(true);
  });

  it("says so when a photo comes in while Google is disconnected, even if they were told why today", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET google_disconnected_at = $2, google_refresh_token_enc = NULL WHERE id = $1`, [a.id, t.clock.now()]);
    await ownerTexts(t, "LINK");
    expect(lastText(t)).toBe("Profile Pilot lost access to your Google profile. Reconnect here: https://pilot.test/onboarding");
    await ownerTexts(t, "new tank", { media: [{ url: "https://media.telnyx.com/1.jpg", contentType: "image/jpeg" }] });
    expect(lastText(t)).toContain("The photo you just sent wasn't posted. Send it again once that's sorted.");
  });

  it("calls a months-old review older when it is the sample at the end of setup", async () => {
    const t = await createTestEnv();
    t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great", createTime: new Date(t.clock.now().getTime() - 90 * DAY) });
    const b = await toTexting(t, true);
    await ownerTexts(t, "YES");
    expect(lastText(t)).toContain("Older 5-star review from Sam C.");
    await b.close();
  });
});
