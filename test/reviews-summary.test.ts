import { describe, expect, it } from "vitest";
import { addDays, isoDate } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { formatSummary, type WeekNumbers } from "../src/services/summary.js";
import { createActiveAccount, createTestEnv, drain, lastText, type TestEnv, textsTo } from "./helpers.js";

const quiet: WeekNumbers = {
  range: { start: { year: 2026, month: 11, day: 26 }, end: { year: 2026, month: 12, day: 2 } },
  current: { CALL_CLICKS: 0, WEBSITE_CLICKS: 0, BUSINESS_DIRECTION_REQUESTS: 0 },
  previous: { CALL_CLICKS: 0, WEBSITE_CLICKS: 0, BUSINESS_DIRECTION_REQUESTS: 0 },
  newReviews: 0,
  repliesPosted: 0,
  photosPosted: 0,
};

async function monday(t: TestEnv, iso: string) {
  t.clock.set(new Date(iso));
  await schedulerTick(t.ctx);
  await drain(t.ctx);
}

describe("the Monday text for unusual profiles", () => {
  it("a brand new profile isn't told 'Google is still counting' three times, or given a rating of 0", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t); // joined Wednesday; nothing on the profile yet
    t.mocks.google.listReviews = async () => ({ reviews: [], averageRating: 0, totalReviewCount: 0, nextPageToken: undefined });
    await monday(t, "2026-12-07T13:05:00Z");
    expect(lastText(t)).toContain("Google has no call or click numbers for your profile yet");
    expect(lastText(t)).not.toContain("still counting");
    expect(lastText(t)).not.toContain("rating");
    expect(lastText(t)).toContain("Last 7 days: 0 new reviews");
  });

  it("counts reviews from the last 7 days, so last week's approvals don't sit beside '0 new reviews'", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    for (let i = 0; i < 14; i++) for (const s of Object.values(t.mocks.google.metrics)) s.push({ date: isoDate(addDays({ year: 2026, month: 11, day: 19 }, i)), value: 1 });
    t.mocks.google.addReview({ reviewerName: "Jo D", starRating: 5, comment: "Great", createTime: new Date("2026-12-04T18:00:00Z"), reply: { comment: "Thanks" } }); // Friday
    await monday(t, "2026-12-07T13:05:00Z");
    expect(lastText(t)).toContain("Last 7 days: 1 new review\nYour rating: 5.0 stars from 1 review");
    expect(lastText(t)).toContain("This is your starting point.");
    await monday(t, "2026-12-14T13:05:00Z");
    expect(lastText(t)).not.toContain("starting point");
  });

  it("months of nothing still bring one new thing to try each week, with no promises", () => {
    const texts = Array.from({ length: 8 }, (_, week) => formatSummary({ ...quiet, week }).text);
    expect(new Set(texts).size).toBe(8);
    for (const x of texts) expect(x).not.toMatch(/rank|guarantee|more calls|discount/i);
    expect(formatSummary({ ...quiet, week: 1, photosPosted: 2 }).text).not.toContain("before and after");
  });

  it("a photo post Google turned down isn't counted as posted", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`INSERT INTO photos (account_id, status, created_at, posted_at) VALUES ($1, 'rejected', $2, $2), ($1, 'posted', $2, $2)`, [a.id, new Date("2026-12-04T18:00:00Z")]);
    await monday(t, "2026-12-07T13:05:00Z");
    expect(lastText(t)).toContain("1 photo posted");
  });

  it("goes at 8 in the morning local time and covers whole weeks across both clock changes", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    // Clocks go forward on Sunday March 14 2027 and back on Sunday November 7 2027.
    for (const [early, due, range] of [
      ["2027-03-15T11:55:00Z", "2027-03-15T12:01:00Z", "Mar 4 to Mar 10"],
      ["2027-11-08T12:55:00Z", "2027-11-08T13:01:00Z", "Oct 28 to Nov 3"],
    ] as const) {
      for (const s of Object.values(t.mocks.google.metrics)) s.splice(0, s.length, ...Array.from({ length: 30 }, (_, i) => ({ date: isoDate(addDays({ year: 2027, month: due.startsWith("2027-03") ? 2 : 10, day: 15 }, i)), value: 1 })));
      const before = textsTo(t).filter((m) => m.includes("Your Google week")).length;
      await monday(t, early);
      expect(textsTo(t).filter((m) => m.includes("Your Google week"))).toHaveLength(before);
      await monday(t, due);
      const sent = textsTo(t).filter((m) => m.includes("Your Google week"));
      expect(sent).toHaveLength(before + 1);
      expect(sent.at(-1)).toContain(`Your Google week, ${range}:`);
      expect(sent.at(-1)).toContain("Call taps: 7 (same as the week before)");
    }
  });
});
