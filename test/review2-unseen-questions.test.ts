import { describe, expect, it } from "vitest";
import type { GoogleHoursPeriod } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

/** A YES only ever counts for a question that has reached the owner's phone. */

const MINUTE = 60_000;
const WEEKDAYS: GoogleHoursPeriod[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));
const EVENING = new Date("2026-12-03T01:30:00Z"); // 8:30 PM in New York

async function setup(at = EVENING) {
  const t = await createTestEnv();
  const a = await createActiveAccount(t);
  t.mocks.google.profile.regularHours = structuredClone(WEEKDAYS);
  t.clock.set(at);
  const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work on the water heater.", createTime: t.clock.now() });
  await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  return { t, a, reviewName: r.name };
}
const replies = (t: TestEnv) => t.mocks.google.replies.map((r) => r.comment);

describe("a question that hasn't reached the owner yet", () => {
  it("a draft reworded at 9:30 PM is shown at once, not after a YES has posted it", async () => {
    const { t } = await setup();
    t.clock.advance(HOUR);
    await ownerTexts(t, "make it shorter");
    expect(lastText(t)).toContain("Here's the new version:");
    expect(replies(t)).toEqual([]);
    t.clock.advance(5 * MINUTE);
    await ownerTexts(t, "YES");
    expect(replies(t)).toHaveLength(1);
  });

  it("a review that turned into a complaint in the night is shown before their YES counts", async () => {
    const { t, a, reviewName } = await setup();
    t.clock.advance(20 * MINUTE);
    await ownerTexts(t, "Thanks a million Sam, you are the best");
    t.clock.advance(3 * HOUR);
    Object.assign(t.mocks.google.reviews.get(reviewName)!, { comment: "It leaked again and ruined my floor", starRating: 1, updateTime: t.clock.now() });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName, notificationType: "UPDATED_REVIEW" });
    await drain(t.ctx);
    expect(textsTo(t).join("\n")).not.toContain("ruined my floor"); // nobody is texted at midnight
    t.clock.advance(10 * MINUTE);
    await ownerTexts(t, "YES");
    expect(replies(t)).toEqual([]);
    expect(lastText(t)).toContain("ruined my floor");
    await ownerTexts(t, "SKIP");
    expect(replies(t)).toEqual([]);
  });

  it("a draft asked about again at night after it ran out is shown first", async () => {
    const { t } = await setup();
    t.clock.advance(2 * DAY + HOUR);
    await drain(t.ctx);
    await ownerTexts(t, "YES");
    expect(lastText(t)).toContain("That draft expired after 48 hours, so nothing was posted. Here it is again.");
    expect(replies(t)).toEqual([]);
  });

  it("an hours question stuck behind a texting outage isn't answered by a YES meant for the draft", async () => {
    const { t } = await setup(new Date("2026-12-02T15:00:00Z"));
    t.clock.advance(10 * MINUTE);
    const send = t.mocks.sms.send.bind(t.mocks.sms);
    t.mocks.sms.send = async () => {
      throw new Error("Telnyx is down");
    };
    await ownerTexts(t, "closed Friday");
    t.mocks.sms.send = send;
    t.clock.advance(5000);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    expect(replies(t)).toEqual([]);
    expect(lastText(t)).toContain("Closed Friday, Dec 4. Post this to Google?");
    await ownerTexts(t, "YES");
    expect(t.mocks.google.specialHoursUpdates).toHaveLength(1);
    expect(replies(t)).toEqual([]);
  });

  it("their own words aren't posted before the read-back has reached them", async () => {
    const { t } = await setup(new Date("2026-12-02T15:00:00Z"));
    t.clock.advance(10 * MINUTE);
    t.mocks.sms.failNext = true;
    await ownerTexts(t, "On my way, 10 minutes");
    t.clock.advance(5000);
    await ownerTexts(t, "yes");
    expect(replies(t)).toEqual([]);
    expect(lastText(t)).toContain('I\'ll post this as your reply to Sam C.: "On my way, 10 minutes"');
    await ownerTexts(t, "NO");
    expect(replies(t)).toEqual([]);
  });

  it("two questions that arrived the wrong way round: a YES is checked, because either could be meant", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.google.profile.regularHours = structuredClone(WEEKDAYS);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work.", createTime: t.clock.now() });
    t.mocks.sms.failNext = true; // the draft's text needs a second try
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    t.clock.advance(5000);
    await ownerTexts(t, "closed Friday");
    t.clock.advance(5 * MINUTE);
    await drain(t.ctx);
    expect(lastText(t)).toContain("New 5-star review from Sam C.");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "YES");
    expect([t.mocks.google.replies.length, t.mocks.google.specialHoursUpdates.length]).toEqual([0, 0]);
    expect(lastText(t)).toBe("Back to your hours: closed Friday, Dec 4. Post this to Google? Reply YES or NO.");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "YES");
    expect([t.mocks.google.replies.length, t.mocks.google.specialHoursUpdates.length]).toEqual([0, 1]);
  });

  it("a first hours change that finishes late doesn't say YES is for the review while a second one is being asked", async () => {
    const { t } = await setup(new Date("2026-12-02T15:00:00Z"));
    t.clock.advance(10 * MINUTE);
    await ownerTexts(t, "closed Friday");
    t.clock.advance(MINUTE);
    t.mocks.google.nextHoursError = { error: Object.assign(new Error("backend error"), { status: 500, body: "" }) };
    await ownerTexts(t, "YES");
    t.clock.advance(5000);
    await ownerTexts(t, "closed Dec 24");
    t.clock.advance(10 * MINUTE);
    await drain(t.ctx);
    expect(lastText(t)).toBe("Sent to Google: closed Friday, Dec 4. It usually shows within 10 minutes. To undo it, text: open Dec 4.");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "YES");
    expect([t.mocks.google.replies.length, t.mocks.google.specialHoursUpdates.length]).toEqual([0, 2]);
    expect(lastText(t)).toContain("Reply YES to post that one, or SKIP.");
  });
});
