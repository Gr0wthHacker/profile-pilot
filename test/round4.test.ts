import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent, sendTrialEndingText } from "../src/services/billing.js";
import { connectGoogle, giveConsent, sendNoPostNudge } from "../src/services/onboarding.js";
import { reconcileReviews } from "../src/services/reviews.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

async function notify(t: TestEnv, accountId: string, reviewName: string, type = "NEW_REVIEW") {
  await enqueue(t.ctx, "review.notification", { accountId, reviewName, notificationType: type });
  await drain(t.ctx);
}

async function draftOf(t: TestEnv, reviewName: string) {
  const r = await t.ctx.db.query<{ status: string; decision: string | null; pending_edit: string | null }>(`SELECT status, decision, pending_edit FROM review_drafts WHERE review_name = $1`, [reviewName]);
  return r.rows[0];
}

describe("reviews beyond the first page", () => {
  it("finds a missed review even when 60 newer-updated reviews sit in front of it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    // Old reviews that were just edited (or replied to) come first in Google's list.
    for (let i = 0; i < 60; i++) {
      t.mocks.google.addReview({ reviewerName: `Old ${i}`, starRating: 5, comment: "Fine", createTime: new Date(t.clock.now().getTime() - 400 * DAY), updateTime: new Date(t.clock.now().getTime() + 2 * HOUR), reply: { comment: "Thanks" } });
    }
    const missed = t.mocks.google.addReview({ reviewerName: "Pat Lee", starRating: 4, comment: "Good job on the sink", createTime: new Date(t.clock.now().getTime() + HOUR) });
    t.clock.advance(3 * HOUR);
    expect(await reconcileReviews(t.ctx, a.id)).toBe(1);
    await drain(t.ctx);
    expect((await draftOf(t, missed.name))?.status).toBe("awaiting");
    expect(t.mocks.google.listReviewsCalls).toBeGreaterThanOrEqual(2);
  });
});

describe("reviewer edits while the owner's wording waits", () => {
  it("keeps the owner's own reply and asks again with the new review", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work" });
    await notify(t, a.id, r.name);
    await ownerTexts(t, "Thanks Sam, glad the heater is working!");
    t.mocks.google.reviews.get(r.name)!.starRating = 3;
    t.mocks.google.reviews.get(r.name)!.comment = "Good work but a bit pricey";
    await notify(t, a.id, r.name, "UPDATED_REVIEW");
    expect(lastText(t)).toContain("Sam C. updated their review, now 3 stars");
    expect(lastText(t)).toContain('Your reply hasn\'t been posted yet: "Thanks Sam, glad the heater is working!"');
    expect((await draftOf(t, r.name))?.pending_edit).toBe("Thanks Sam, glad the heater is working!");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.replies[0]?.comment).toBe("Thanks Sam, glad the heater is working!");
  });

  it("spells the draft out when the owner says NO to their own wording", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work" });
    await notify(t, a.id, r.name);
    await ownerTexts(t, "Thanks a lot Sam!");
    await ownerTexts(t, "no");
    expect(lastText(t)).toContain('Reply YES to post this draft instead: "Thanks so much, Sam!');
  });
});

describe("Google disconnects after the owner approved", () => {
  it("holds the approved reply and the photo, then posts both after reconnecting", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work" });
    await notify(t, a.id, r.name);
    t.clock.advance(2 * HOUR); // stored access token expired
    t.mocks.google.grantRevoked = true;
    await ownerTexts(t, "yes");
    const url = "https://media.telnyx.example/held.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    // The photo arrives after the disconnect was noticed: the owner is told to reconnect instead.
    expect(t.mocks.google.replies).toHaveLength(0);
    expect((await draftOf(t, r.name))?.status).toBe("approved");
    expect(textsTo(t).some((m) => m.includes("lost access to your Google profile"))).toBe(true);

    t.mocks.google.grantRevoked = false;
    t.mocks.google.identity.sub = `sub-${a.id}`;
    await connectGoogle(t.ctx, a.id, await t.mocks.google.exchangeCode());
    await drain(t.ctx);
    expect(t.mocks.google.replies).toHaveLength(1);
    expect((await draftOf(t, r.name))?.status).toBe("posted");
    expect(lastText(t)).toContain("Posted your reply to Sam C.'s review");
  });

  it("finishes a photo that was mid-way when Google access was lost", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const url = "https://media.telnyx.example/mid.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    t.clock.advance(2 * HOUR);
    t.mocks.google.grantRevoked = true;
    await ownerTexts(t, "new deck", { media: [{ url, contentType: "image/jpeg" }] });
    const before = await t.ctx.db.query<{ status: string }>(`SELECT status FROM photos`);
    expect(before.rows[0]?.status).toBe("received");
    t.mocks.google.grantRevoked = false;
    t.mocks.google.identity.sub = `sub-${a.id}`;
    await connectGoogle(t.ctx, a.id, await t.mocks.google.exchangeCode());
    await drain(t.ctx);
    expect(t.mocks.google.posts).toHaveLength(1);
    expect(lastText(t)).toContain("Posted your photo to Google");
  });
});

describe("photo posts are never doubled", () => {
  it("adopts the post Google made when the first attempt lost its response", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/once.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    t.mocks.google.loseNextPostResponse = true;
    await ownerTexts(t, "fence repair", { media: [{ url, contentType: "image/jpeg" }] });
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(t.mocks.google.posts).toHaveLength(1);
    expect(lastText(t)).toContain("See it: https://local.google.com/place?post=1");
  });
});

describe("no-post nudge", () => {
  it("counts a post the owner made in Google's own app", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.clock.advance(31 * DAY);
    t.mocks.google.externalPosts.push({ name: "localPosts/own", summary: "Holiday hours", createTime: new Date(t.clock.now().getTime() - 5 * DAY) });
    await sendNoPostNudge(t.ctx, a.id);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(0);
  });
});

describe("yearly billing and abandoned checkout", () => {
  it("offers yearly billing and quotes the yearly price afterwards", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", status: "trialing", trialEnd: new Date(t.clock.now().getTime() + 3 * DAY), interval: "year" });
    expect((await requireAccount(t.ctx, a.id)).billing_interval).toBe("year");
    await sendTrialEndingText(t.ctx, a.id, new Date(t.clock.now().getTime() + 3 * DAY));
    await drain(t.ctx);
    expect(lastText(t)).toContain("then it's $390 a year");
  });

  it("emails once after an abandoned checkout, and not after a finished one", async () => {
    const t = await createTestEnv();
    const { createAccount } = await import("../src/services/accounts.js");
    const a = await createAccount(t.ctx, { ownerName: "Lee Park", mobile: "+15125550199", email: "lee@example.com" });
    await handleBillingEvent(t.ctx, { type: "checkout_expired", accountId: a.id, eventId: "evt_exp1" });
    await handleBillingEvent(t.ctx, { type: "checkout_expired", accountId: a.id, eventId: "evt_exp2" });
    await drain(t.ctx);
    expect(t.mocks.email.sent.filter((e) => e.to === "lee@example.com")).toHaveLength(1);
    expect(t.mocks.email.sent[0]?.text).toContain("https://pilot.test/login");
    expect(t.mocks.sms.sent).toHaveLength(0); // never texted before opt-in

    const b = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "checkout_expired", accountId: b.id, eventId: "evt_exp3" });
    await drain(t.ctx);
    expect(t.mocks.email.sent.filter((e) => e.to === "maria@example.com" && e.subject.includes("setup"))).toHaveLength(0);
  });
});

describe("auto-replies for 4 and 5 star reviews with no comment", () => {
  async function optedIn(t: TestEnv) {
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET auto_reply_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    return a;
  }

  it("posts straight away and texts what was posted", async () => {
    const t = await createTestEnv();
    const a = await optedIn(t);
    const r = t.mocks.google.addReview({ reviewerName: "Ann Bell", starRating: 5, comment: "" });
    await notify(t, a.id, r.name);
    expect(t.mocks.google.replies).toHaveLength(1);
    expect((await draftOf(t, r.name))?.decision).toBe("auto");
    expect(lastText(t)).toMatch(/^Auto-reply: posted ".+" on Ann B\.'s 5-star review/);
    expect(lastText(t)).toContain("Text AUTO OFF");
  });

  it("still asks for a review with words, any 1 to 3 star review, and when auto-replies are off", async () => {
    const t = await createTestEnv();
    const a = await optedIn(t);
    const worded = t.mocks.google.addReview({ reviewerName: "Ann Bell", starRating: 5, comment: "Lovely" });
    await notify(t, a.id, worded.name);
    expect((await draftOf(t, worded.name))?.status).toBe("awaiting");
    await ownerTexts(t, "skip");
    const low = t.mocks.google.addReview({ reviewerName: "Bo Diaz", starRating: 3, comment: "" });
    await notify(t, a.id, low.name);
    expect((await draftOf(t, low.name))?.status).toBe("awaiting");
    await ownerTexts(t, "skip");

    await ownerTexts(t, "Auto off");
    expect(lastText(t)).toContain("Auto-replies are off");
    const later = t.mocks.google.addReview({ reviewerName: "Cy Ruiz", starRating: 5, comment: "" });
    await notify(t, a.id, later.name);
    expect((await draftOf(t, later.name))?.status).toBe("awaiting");
    expect(t.mocks.google.replies).toHaveLength(0);
    const consents = await t.ctx.db.query<{ granted: boolean }>(`SELECT granted FROM consent_records WHERE account_id = $1 AND kind = 'auto_reply'`, [a.id]);
    expect(consents.rows.map((c) => c.granted)).toEqual([false]);
  });

  it("records the optional box on the consent screen", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET consent_at = NULL, sms_opt_in_at = NULL WHERE id = $1`, [a.id]);
    await giveConsent(t.ctx, a.id, "test", { autoReply: true });
    expect((await requireAccount(t.ctx, a.id)).auto_reply_at).not.toBeNull();
  });
});
