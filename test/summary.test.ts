import { describe, expect, it } from "vitest";
import { addDays, isoDate } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { formatSummary, summaryWindow } from "../src/services/summary.js";
import { createActiveAccount, createTestEnv, drain, lastText, textsTo } from "./helpers.js";

describe("Monday summary", () => {
  it("covers the 7 days ending 5 days ago and the week before that", () => {
    const w = summaryWindow({ year: 2026, month: 12, day: 7 }); // a Monday
    expect(isoDate(w.current.start)).toBe("2026-11-26");
    expect(isoDate(w.current.end)).toBe("2026-12-02");
    expect(isoDate(w.previous.start)).toBe("2026-11-19");
    expect(isoDate(w.previous.end)).toBe("2026-11-25");
  });

  it("formats changes in plain words", () => {
    const { text, email } = formatSummary({
      range: { start: { year: 2026, month: 11, day: 26 }, end: { year: 2026, month: 12, day: 2 } },
      current: { CALL_CLICKS: 14, WEBSITE_CLICKS: 20, BUSINESS_DIRECTION_REQUESTS: 9 },
      previous: { CALL_CLICKS: 11, WEBSITE_CLICKS: 22, BUSINESS_DIRECTION_REQUESTS: 9 },
      newReviews: 2,
      averageRating: 4.84,
      totalReviews: 63,
      repliesPosted: 2,
      photosPosted: 1,
    });
    expect(text).toBe(
      [
        "Your Google week, Nov 26 to Dec 2:",
        "Call taps: 14 (up 3)",
        "Website clicks: 20 (down 2)",
        "Directions: 9 (same as the week before)",
        "",
        "Last 7 days: 2 new reviews, 2 replies and 1 photo posted",
        "Your rating: 4.8 stars from 63 reviews",
      ].join("\n"),
    );
    expect(email).toContain("Google doesn't report whether the call connected");
  });

  it("doesn't call a week 'down' when Google hasn't reported its last days yet", () => {
    const { text } = formatSummary({
      range: { start: { year: 2026, month: 11, day: 26 }, end: { year: 2026, month: 12, day: 2 } },
      current: { CALL_CLICKS: 4, WEBSITE_CLICKS: 20, BUSINESS_DIRECTION_REQUESTS: 9 },
      previous: { CALL_CLICKS: 11, WEBSITE_CLICKS: 22, BUSINESS_DIRECTION_REQUESTS: 9 },
      newReviews: 0,
      repliesPosted: 0,
      photosPosted: 0,
      incomplete: ["CALL_CLICKS"],
    });
    expect(text).toContain("Call taps: 4 (Google is still counting)");
    expect(text).toContain("Website clicks: 20 (down 2)");
  });

  it("sends once on Monday morning local time, from numbers fetched live", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    // Metrics for every day of the 14-day window: 1/day the earlier week, 2/day the latest week.
    const start = { year: 2026, month: 11, day: 19 };
    for (let i = 0; i < 14; i++) {
      const date = isoDate(addDays(start, i));
      const v = i < 7 ? 1 : 2;
      t.mocks.google.metrics.CALL_CLICKS.push({ date, value: v });
      t.mocks.google.metrics.WEBSITE_CLICKS.push({ date, value: v * 3 });
      t.mocks.google.metrics.BUSINESS_DIRECTION_REQUESTS.push({ date, value: 1 });
    }
    t.mocks.google.addReview({ reviewerName: "Ann B", starRating: 5, comment: "Great", createTime: new Date("2026-11-30T18:00:00Z"), reply: { comment: "Thanks" } });
    t.mocks.google.addReview({ reviewerName: "Old R", starRating: 4, comment: "ok", createTime: new Date("2026-10-01T18:00:00Z"), reply: { comment: "Thanks" } });

    // Monday Dec 7, 07:30 in New York: too early
    t.clock.set(new Date("2026-12-07T12:30:00Z"));
    await schedulerTick(t.ctx);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(0);

    // 08:05: sends
    t.clock.set(new Date("2026-12-07T13:05:00Z"));
    await schedulerTick(t.ctx);
    await drain(t.ctx);
    expect(lastText(t)).toContain("Your Google week, Nov 26 to Dec 2:");
    expect(lastText(t)).toContain("Call taps: 14 (up 7)");
    expect(lastText(t)).toContain("Website clicks: 42 (up 21)");
    expect(lastText(t)).toContain("Last 7 days: 1 new review\nYour rating: 4.5 stars from 2 reviews");
    expect(t.mocks.email.sent.at(-1)?.subject).toBe("Profile Pilot: Your Monday Google summary");
    expect(t.mocks.email.sent.at(-1)?.text).toContain("Call taps are how many people tapped Call");

    // later ticks the same Monday don't resend
    t.clock.set(new Date("2026-12-07T18:00:00Z"));
    await schedulerTick(t.ctx);
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.startsWith("Your Google week"))).toHaveLength(1);

    // nothing about the metrics themselves is stored outside the flagged message log
    // (the daily profile check keeps its own snapshot of the profile's name, phone and so on)
    const tables = await t.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM api_content WHERE kind <> 'profile'`);
    expect(tables.rows[0]?.n).toBe(0);
  });
});
