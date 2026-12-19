import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { schedulerTick } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { businessDaysBetween, requestCancellation } from "../src/services/offboarding.js";
import { dayThreeCheckIn } from "../src/services/onboarding.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const MIN = 60_000;

/** 60 answered reviews. Google lists them by the review's update time; the replies were written in the opposite order. */
function answeredReviews(t: TestEnv) {
  const base = t.clock.now().getTime() - 30 * DAY;
  for (let i = 0; i < 60; i++) {
    t.mocks.google.addReview({
      reviewerName: `Customer ${i}`,
      starRating: 5,
      comment: `Review ${i}`,
      createTime: new Date(base + i * MIN),
      updateTime: new Date(base + i * MIN),
      reply: { comment: `Reply ${i}`, updateTime: new Date(base + 20 * DAY - i * MIN) },
    });
  }
}

describe("tone check at setup", () => {
  it("drafts in the voice of the last 10 replies on the profile, reading past the first page", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const base = t.clock.now().getTime() - 30 * DAY;
    // 20 older answered reviews; the oldest got its reply last. Then 45 newer ones with no reply yet,
    // so the first page of 50 holds only 5 replies.
    for (let i = 0; i < 20; i++) {
      t.mocks.google.addReview({
        reviewerName: `Customer ${i}`,
        starRating: 5,
        comment: `Review ${i}`,
        createTime: new Date(base + i * MIN),
        reply: { comment: `Reply ${i}`, updateTime: new Date(base + (i === 0 ? 25 * DAY : 20 * DAY + i * MIN)) },
      });
    }
    for (let j = 0; j < 45; j++) t.mocks.google.addReview({ reviewerName: "Pat Doyle", starRating: 4, comment: `Waiting ${j}`, createTime: new Date(base + DAY + j * MIN) });
    await enqueue(t.ctx, "onboarding.after_opt_in", { accountId: a.id });
    await drain(t.ctx);

    const voice = t.mocks.llm.drafts.at(-1)!.pastReplies;
    expect(voice).toEqual(["Reply 0", "Reply 19", "Reply 18", "Reply 17", "Reply 16", "Reply 15", "Reply 14", "Reply 13", "Reply 12", "Reply 11"]);
    expect(lastText(t)).toContain('New 4-star review from Pat D.: "Waiting 44"');
    const d = await t.ctx.db.query<{ onboarding_sample: boolean }>(`SELECT onboarding_sample FROM review_drafts`);
    expect(d.rows).toEqual([{ onboarding_sample: true }]);
  });

  it("when every review is answered, texts a sample for the newest one and says nothing will be posted", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    answeredReviews(t);
    await enqueue(t.ctx, "onboarding.after_opt_in", { accountId: a.id });
    await drain(t.ctx);

    expect(lastText(t)).toMatch(/^Here's the voice I'll use, from your past replies\. For Customer 5\.'s 5-star review I'd have written: "Thanks so much, Customer! .*"\n\nYou already replied to that one, so nothing will be posted\./);
    // The newest review's own reply isn't given to the model to copy.
    expect(t.mocks.llm.drafts.at(-1)!.pastReplies).not.toContain("Reply 59");
    expect((await t.ctx.db.query(`SELECT 1 FROM review_drafts`)).rowCount).toBe(0);
    expect(t.mocks.google.replies).toHaveLength(0);
  });
});

describe("day 3", () => {
  it("the setup sample doesn't count as a review that came in", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.google.addReview({ reviewerName: "Pat Doyle", starRating: 4, comment: "Quick and clean.", createTime: new Date(t.clock.now().getTime() - 5 * DAY) });
    await enqueue(t.ctx, "onboarding.after_opt_in", { accountId: a.id });
    await drain(t.ctx);
    await dayThreeCheckIn(t.ctx, a.id);
    await drain(t.ctx);
    expect(lastText(t)).toContain("No new reviews yet");
  });

  it("counts replies posted and photos, and goes only once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    for (const name of ["Sam Carter", "Dana Lee"]) {
      const r = t.mocks.google.addReview({ reviewerName: name, starRating: 5, comment: "Great" });
      await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
      await drain(t.ctx);
    }
    await ownerTexts(t, "YES");
    await t.ctx.db.query(`INSERT INTO photos (account_id, status, created_at, posted_at) VALUES ($1, 'posted', $2, $2)`, [a.id, t.clock.now()]);
    await dayThreeCheckIn(t.ctx, a.id);
    await dayThreeCheckIn(t.ctx, a.id);
    await drain(t.ctx);
    const day3 = textsTo(t).filter((m) => m.startsWith("Day 3 check-in"));
    expect(day3).toEqual(["Day 3 check-in: 2 new reviews came in since you set up, and I drafted a reply to each. So far 1 reply posted and 1 photo posted."]);
  });
});

describe("day 12", () => {
  it("goes two days before the trial ends, in the morning if that falls at night, with what was done", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    // Trial ends 3 a.m. New York time on Saturday Dec 5; Stripe's notice comes 3 days earlier.
    const trialEnd = new Date("2026-12-05T08:00:00Z");
    t.clock.set(new Date(trialEnd.getTime() - 3 * DAY));
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd });
    await drain(t.ctx);
    t.clock.set(new Date(trialEnd.getTime() - 2 * DAY + HOUR)); // 4 a.m. Thursday: still quiet hours
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(0);
    t.clock.set(new Date("2026-12-03T13:01:00Z")); // 8:01 a.m. Thursday
    await drain(t.ctx);
    expect(lastText(t)).toBe("Your Profile Pilot trial ends on Dec 5, then it's $24 a month. Text a job photo any time and I'll post it. To cancel, reply CANCEL.");
  });

  it("a trial that was moved since doesn't get the old date", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const trialEnd = new Date(t.clock.now().getTime() + 3 * DAY);
    await t.ctx.db.query(`UPDATE accounts SET trial_ends_at = $2 WHERE id = $1`, [a.id, trialEnd]);
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd });
    await t.ctx.db.query(`UPDATE accounts SET trial_ends_at = $2 WHERE id = $1`, [a.id, new Date(trialEnd.getTime() + 7 * DAY)]);
    t.clock.advance(DAY);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(0);
  });
});

describe("48-hour expiry", () => {
  it("reading back the owner's own wording gives them a fresh 48 hours to say YES", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    t.clock.advance(47 * HOUR);
    await ownerTexts(t, "Thanks Sam, it was a pleasure!");
    t.clock.advance(2 * HOUR); // past the first 48 hours
    await schedulerTick(t.ctx);
    await drain(t.ctx);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies.map((x) => x.comment)).toEqual(["Thanks Sam, it was a pleasure!"]);
  });

  it("an unanswered draft still drops quietly after 48 hours", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    const before = textsTo(t).length;
    t.clock.advance(48 * HOUR + MIN);
    await drain(t.ctx);
    const d = await t.ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts`);
    expect(d.rows[0]!.status).toBe("expired");
    expect(textsTo(t)).toHaveLength(before);
  });
});

describe("leaving within 7 business days", () => {
  it("counts business days", () => {
    expect(businessDaysBetween(new Date("2026-12-04T15:00:00Z"), new Date("2026-12-07T15:00:00Z"))).toBe(1); // Fri → Mon
    expect(businessDaysBetween(new Date("2026-12-02T15:00:00Z"), new Date("2026-12-11T15:00:00Z"))).toBe(7);
  });

  it("a closing that gave up is queued again by the daily check, and a person is told before the limit", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    let down = true;
    const revoke = t.mocks.google.revoke.bind(t.mocks.google);
    t.mocks.google.revoke = async (token: string) => {
      if (down) throw new Error("Google 503");
      return revoke(token);
    };
    await requestCancellation(t.ctx, a.id, "cancelled on the web");
    for (let i = 0; i < 12; i++) {
      t.clock.advance(HOUR);
      await drain(t.ctx);
    }
    const job = await t.ctx.db.query<{ status: string }>(`SELECT status FROM jobs WHERE type = 'account.offboard'`);
    expect(job.rows[0]!.status).toBe("failed");

    // Days later it's still failing: the daily check retries it, and alerts once it's 4 business days old.
    t.clock.set(new Date("2026-12-08T15:00:00Z")); // Tuesday: 4 business days after Wednesday Dec 2
    await schedulerTick(t.ctx);
    await drain(t.ctx, 50);
    expect(t.mocks.alerts.sent.some((x) => x.title.startsWith("account closing unfinished after 4 business days"))).toBe(true);

    down = false;
    t.clock.set(new Date("2026-12-09T15:00:00Z"));
    await schedulerTick(t.ctx);
    for (let i = 0; i < 3; i++) {
      t.clock.advance(HOUR);
      await drain(t.ctx);
    }
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
    expect(t.mocks.google.revoked).toEqual(["refresh-1"]);
  });
});

describe("published notices", () => {
  it("every page, the sign-up page included, says Business Profile itself is free", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    for (const url of ["/", "/terms", "/privacy"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.body, url).toContain("Google Business Profile is a free service from Google.");
    }
    await app.close();
  });
});
