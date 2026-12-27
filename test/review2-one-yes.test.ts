import { describe, expect, it } from "vitest";
import type { GoogleHoursPeriod } from "../src/adapters/types.js";
import { DAY } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { requireAccount } from "../src/services/accounts.js";
import { handleInboundSms } from "../src/services/inbound.js";
import { DAILY_TEXT_CAP, OPT_OUT_CHECK, sendToOwner } from "../src/services/messaging.js";
import { watchProfile } from "../src/services/profile-watch.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, lastText, ownerTexts, type TestEnv } from "./helpers.js";

/** A yes or no straight after a text that wasn't a question is checked before it does anything. */

const MINUTE = 60_000;
const WEEKDAYS: GoogleHoursPeriod[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));

async function setup() {
  const t = await createTestEnv();
  const a = await createActiveAccount(t);
  t.mocks.google.profile.regularHours = structuredClone(WEEKDAYS);
  return { t, a };
}
async function draft(t: TestEnv, accountId: string) {
  const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work on the water heater.", createTime: t.clock.now() });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  t.clock.advance(10 * MINUTE);
}
async function profileNotice(t: TestEnv, accountId: string) {
  await watchProfile(t.ctx, accountId);
  t.mocks.google.profile.openStatus = "CLOSED_TEMPORARILY";
  t.clock.advance(MINUTE);
  await watchProfile(t.ctx, accountId);
  await drain(t.ctx);
  t.clock.advance(MINUTE);
  expect(lastText(t)).toContain("If that was you, all good.");
}
const did = (t: TestEnv) => ({ replies: t.mocks.google.replies.length, hours: t.mocks.google.specialHoursUpdates.length });

describe("an answer to a text that wasn't a question", () => {
  it.each(["Yes", "yep", "👍", "ok", "Great, thanks"])("%s to \"If that was you, all good\" doesn't post the draft waiting above it", async (word) => {
    const { t, a } = await setup();
    await draft(t, a.id);
    await profileNotice(t, a.id);
    await ownerTexts(t, word);
    expect(did(t)).toEqual({ replies: 0, hours: 0 });
    expect(lastText(t)).toBe("Just checking: post the draft reply to Sam C.'s review? Reply YES to post it.");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ replies: 1, hours: 0 });
  });

  it("No to it doesn't skip the review; SKIP then does, and YES then posts", async () => {
    for (const [then, replies] of [["SKIP", 0], ["YES", 1]] as const) {
      const { t, a } = await setup();
      await draft(t, a.id);
      await profileNotice(t, a.id);
      await ownerTexts(t, "No");
      expect(lastText(t)).toBe("Just checking: skip Sam C.'s review? Reply SKIP to skip it, or YES to post the draft reply.");
      t.clock.advance(MINUTE);
      await ownerTexts(t, then);
      expect(did(t)).toEqual({ replies, hours: 0 });
      expect((await t.ctx.db.query(`SELECT 1 FROM review_drafts WHERE status = 'awaiting'`)).rowCount).toBe(0);
    }
  });

  it("Yes to it doesn't change hours either: the hours question is asked again", async () => {
    const { t, a } = await setup();
    await watchProfile(t.ctx, a.id);
    await ownerTexts(t, "closed Dec 24");
    t.clock.advance(MINUTE);
    t.mocks.google.profile.openStatus = "CLOSED_TEMPORARILY";
    await watchProfile(t.ctx, a.id);
    await drain(t.ctx);
    t.mocks.google.profile.openStatus = "OPEN";
    t.clock.advance(MINUTE);
    await ownerTexts(t, "Yes");
    expect(did(t)).toEqual({ replies: 0, hours: 0 });
    expect(lastText(t)).toBe("Back to your hours: closed Thursday, Dec 24. Post this to Google? Reply YES or NO.");
    await ownerTexts(t, "Yes");
    expect(did(t)).toEqual({ replies: 0, hours: 1 });
  });

  it("Yes to \"Want a review from this customer?\" under a photo doesn't post the draft", async () => {
    const { t, a } = await setup();
    const photo = async (name: string) => {
      const url = `https://media.telnyx.example/${name}`;
      t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
      await ownerTexts(t, "new heater in", { media: [{ url, contentType: "image/jpeg" }] });
    };
    await photo("one.jpg");
    t.clock.advance(DAY);
    await draft(t, a.id);
    await photo("two.jpg");
    expect(lastText(t)).toContain("Want a review from this customer? Text LINK for your review link.");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "yes");
    expect(did(t)).toEqual({ replies: 0, hours: 0 });
  });

  it("a thumbs-up to any other news is checked, a plain YES isn't", async () => {
    for (const [word, replies] of [["👍", 0], ["YES", 1]] as const) {
      const { t, a } = await setup();
      await draft(t, a.id);
      await sendToOwner(t.ctx, await requireAccount(t.ctx, a.id), { kind: "missed_call", body: "Missed call from (737) 555-0110. They hung up without leaving a message." });
      await drain(t.ctx);
      t.clock.advance(MINUTE);
      await ownerTexts(t, word);
      expect(did(t)).toEqual({ replies, hours: 0 });
    }
  });

  it("Yes to \"did you want these texts to stop?\" says how, and never approves the hours change that was waiting", async () => {
    const { t } = await setup();
    await ownerTexts(t, "closed Dec 24");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "Not now, please stop sending me questions about the shop");
    expect(lastText(t)).toBe(OPT_OUT_CHECK);
    t.clock.advance(MINUTE);
    await ownerTexts(t, "Yes");
    expect(did(t)).toEqual({ replies: 0, hours: 0 });
    expect(lastText(t)).toBe("To stop these texts, reply STOP. That cancels your account too.");
  });
});

describe("which question is on top", () => {
  it("after an hours change that turned out to need nothing, the owner is told YES is for the review again", async () => {
    const { t, a } = await setup();
    t.mocks.google.profile.specialHours = [{ startDate: { year: 2026, month: 12, day: 24 }, closed: true }];
    await draft(t, a.id);
    await ownerTexts(t, "open Dec 24 8-12");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "closed Dec 24");
    expect(lastText(t)).toBe("Google already has you closed Thursday, Dec 24, so there's nothing to change.\n\nThe reply to Sam C.'s review is still waiting. Reply YES to post that one, or SKIP.");
  });

  it("\"yes\" to \"Do you mean this Friday or next?\" posts nothing", async () => {
    const { t, a } = await setup();
    await draft(t, a.id);
    await ownerTexts(t, "closed next Friday");
    expect(lastText(t)).toBe("Do you mean Friday, Dec 4 or Friday, Dec 11? Text it again with the date.");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "yes");
    expect(did(t)).toEqual({ replies: 0, hours: 0 });
    expect(lastText(t)).toContain("Just checking: post the draft reply to Sam C.'s review?");
  });

  it("a question dropped at the daily cap is sent again, not approved unseen", async () => {
    const { t, a } = await setup();
    for (let i = 0; i < DAILY_TEXT_CAP; i++) await sendToOwner(t.ctx, a, { kind: "info", body: `text ${i}` });
    await drain(t.ctx);
    await ownerTexts(t, "closed Dec 24");
    expect(lastText(t)).toBe(`text ${DAILY_TEXT_CAP - 1}`);
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ replies: 0, hours: 0 });
    t.clock.advance(DAY);
    await ownerTexts(t, "YES");
    expect(lastText(t)).toContain("Closed Thursday, Dec 24. Post this to Google?");
    expect(did(t)).toEqual({ replies: 0, hours: 0 });
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ replies: 0, hours: 1 });
  });

  it("two YES texts handled at the same moment approve one thing between them", async () => {
    const { t, a } = await setup();
    await draft(t, a.id);
    await ownerTexts(t, "closed Dec 24");
    t.clock.advance(MINUTE);
    const yes = (id: string) => handleInboundSms(t.ctx, { providerId: id, from: a.mobile, to: "+15555550100", text: "YES", media: [] });
    await Promise.all([yes("twin-1"), yes("twin-2")]);
    await drain(t.ctx);
    expect(did(t)).toEqual({ replies: 0, hours: 1 });
  });
});
