import { describe, expect, it } from "vitest";
import type { GoogleHoursPeriod } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { completeMobileChange, requestMobileChange } from "../src/services/details.js";
import { schedulerTick } from "../src/queue/worker.js";
import { runAction } from "../src/services/operator.js";
import { exportAccount } from "../src/services/export.js";
import { queueProfileWatch } from "../src/services/profile-watch.js";
import { requireAccount } from "../src/services/accounts.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const MINUTE = 60_000;
/** Reviews, photos and hours all ask by text, and one YES may only ever answer one of them. */

const WEEKDAYS: GoogleHoursPeriod[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));

async function setup() {
  const t = await createTestEnv();
  const a = await createActiveAccount(t);
  t.mocks.google.profile.regularHours = structuredClone(WEEKDAYS);
  return { t, a };
}
async function newReview(t: TestEnv, accountId: string, reviewerName = "Sam Carter") {
  const r = t.mocks.google.addReview({ reviewerName, starRating: 5, comment: "Great work on the water heater." });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  return r;
}
function photo(t: TestEnv, name: string) {
  const url = `https://media.telnyx.example/${name}`;
  t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
  return { url, contentType: "image/jpeg" };
}
async function pass(t: TestEnv, ms: number, step = 10 * MINUTE) {
  for (let done = 0; done < ms; done += step) {
    t.clock.advance(Math.min(step, ms - done));
    await schedulerTick(t.ctx);
    await drain(t.ctx);
  }
}
const did = (t: TestEnv) => ({ hours: t.mocks.google.specialHoursUpdates.length, replies: t.mocks.google.replies.length, posts: t.mocks.google.posts.length });

describe("an hours question, a review draft and a photo held back, all at once", () => {
  async function allThree() {
    const { t, a } = await setup();
    await newReview(t, a.id);
    await pass(t, 5 * MINUTE);
    await ownerTexts(t, "closed Dec 24");
    expect(lastText(t)).toContain("We'll come back to your review draft after.");
    t.mocks.llm.holdBackNext = "an invoice.";
    await ownerTexts(t, "for the site", { media: [photo(t, "inv.jpg")] });
    expect(lastText(t)).toContain("POST ANYWAY");
    expect(did(t)).toEqual({ hours: 0, replies: 0, posts: 0 });
    return { t, a };
  }

  it("each answer settles one of them, and the photo never needs a YES", async () => {
    const { t } = await allThree();
    t.mocks.llm.holdBackNext = "an invoice.";
    expect(await ownerTexts(t, "post anyway", { media: [photo(t, "inv.jpg")] })).toBe("photo");
    expect(did(t)).toEqual({ hours: 0, replies: 0, posts: 1 });
    expect(await ownerTexts(t, "YES")).toBe("hours");
    expect(did(t)).toEqual({ hours: 1, replies: 0, posts: 1 });
    t.clock.advance(MINUTE);
    expect(await ownerTexts(t, "YES")).toBe("decision");
    expect(did(t)).toEqual({ hours: 1, replies: 1, posts: 1 });
  });

  it("POST ANYWAY without the photo asks for the photo, and is never a review reply or an hours answer", async () => {
    const { t } = await allThree();
    expect(await ownerTexts(t, "Post anyway")).toBe("photo");
    expect(lastText(t)).toBe("Send the photo again with the words POST ANYWAY in the same text, and I'll put it up.");
    expect(did(t)).toEqual({ hours: 0, replies: 0, posts: 0 });
    await ownerTexts(t, "NO");
    expect(lastText(t)).toContain("your hours on Google stay as they are.");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ hours: 0, replies: 1, posts: 0 });
  });
});

describe("a draft changed while an hours question waits", () => {
  it("YES posts the version they just read, then the hours question comes back", async () => {
    const { t, a } = await setup();
    await newReview(t, a.id);
    await pass(t, 5 * MINUTE);
    await ownerTexts(t, "closed Dec 24");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "Make it shorter");
    expect(lastText(t)).toContain("Here's the new version: ");
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ hours: 0, replies: 1, posts: 0 });
    await pass(t, 10 * MINUTE, MINUTE);
    expect(lastText(t)).toContain("Back to your hours: closed Thursday, Dec 24.");
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ hours: 1, replies: 1, posts: 0 });
  });

  it("an hours question asked after the new version is what YES answers", async () => {
    const { t, a } = await setup();
    await newReview(t, a.id);
    await pass(t, 5 * MINUTE);
    await ownerTexts(t, "Make it shorter");
    t.clock.advance(MINUTE);
    await ownerTexts(t, "closed Dec 24");
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ hours: 1, replies: 0, posts: 0 });
    t.clock.advance(MINUTE);
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ hours: 1, replies: 1, posts: 0 });
  });
});

describe("hours and a catch-up on older reviews", () => {
  async function withBacklog() {
    const { t, a } = await setup();
    for (let i = 0; i < 6; i++)
      t.mocks.google.addReview({ reviewerName: `Old${"abcdef"[i]} Smith`, starRating: 5, comment: `Job ${i} was good`, createTime: new Date(t.clock.now().getTime() - (i + 2) * 5 * DAY) });
    await pass(t, 2 * DAY, 3 * HOUR);
    expect(textsTo(t).some((m) => m.includes("Reply CATCHUP"))).toBe(true);
    return { t, a };
  }

  it("CATCHUP is heard with an hours question open, and the older reviews wait for the hours answer", async () => {
    const { t } = await withBacklog();
    await ownerTexts(t, "closed Dec 24");
    await ownerTexts(t, "CATCHUP");
    await pass(t, 20 * MINUTE);
    expect(textsTo(t).filter((m) => m.startsWith("Older 5-star review"))).toHaveLength(0);
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ hours: 1, replies: 0, posts: 0 });
    await pass(t, 30 * MINUTE);
    expect(lastText(t)).toContain('Older 5-star review from Olda S.: "Job 0 was good"');
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ hours: 1, replies: 1, posts: 0 });
  });

  it("an hours question between two older reviews isn't buried under the next one", async () => {
    const { t } = await withBacklog();
    await ownerTexts(t, "CATCHUP");
    expect(lastText(t)).toContain("Job 0 was good");
    t.clock.advance(2 * MINUTE);
    await ownerTexts(t, "closed Dec 24");
    await ownerTexts(t, "YES"); // the hours: asked last
    expect(did(t)).toEqual({ hours: 1, replies: 0, posts: 0 });
    t.clock.advance(2 * MINUTE);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(1);
    await pass(t, 30 * MINUTE);
    expect(lastText(t)).toContain("Job 1 was good");
  });

  it("SKIP ALL drops the reviews and leaves the hours question alone", async () => {
    const { t } = await withBacklog();
    await ownerTexts(t, "CATCHUP");
    t.clock.advance(2 * MINUTE);
    await ownerTexts(t, "closed Dec 24");
    expect(await ownerTexts(t, "SKIP ALL")).toBe("decision");
    expect((await t.ctx.db.query(`SELECT 1 FROM review_drafts WHERE status IN ('queued', 'awaiting')`)).rowCount).toBe(0);
    await ownerTexts(t, "YES");
    expect(did(t)).toEqual({ hours: 1, replies: 0, posts: 0 });
  });
});

describe("words that could mean two things", () => {
  it("'stop holiday texts' turns off the holiday questions and doesn't close the account", async () => {
    const { t, a } = await setup();
    expect(await ownerTexts(t, "Stop holiday texts")).toBe("hours");
    const after = await requireAccount(t.ctx, a.id);
    expect(after.holiday_prompts_off_at).not.toBeNull();
    expect(after.sms_opted_out_at).toBeNull();
    expect(await ownerTexts(t, "stop")).toBe("stop");
  });

  it("an hours question goes with them to a new number, and is asked there before a YES counts", async () => {
    const { t, a } = await setup();
    const NEW = "+15125550199";
    await ownerTexts(t, "closed Dec 24");
    await requestMobileChange(t.ctx, await requireAccount(t.ctx, a.id), NEW);
    await drain(t.ctx);
    await completeMobileChange(t.ctx, await requireAccount(t.ctx, a.id), NEW, null);
    await drain(t.ctx);
    expect(textsTo(t, NEW).some((m) => m.includes("Dec 24"))).toBe(false);
    await ownerTexts(t, "YES", { from: NEW }); // meant for the number change, sent twice
    expect(did(t).hours).toBe(0);
    expect(textsTo(t, NEW).at(-1)).toContain("Back to your hours: closed Thursday, Dec 24.");
    await ownerTexts(t, "YES", { from: NEW });
    expect(did(t).hours).toBe(1);
  });
});

describe("the daily profile check as background work", () => {
  it("is queued once a day for everyone in one go, spread out, behind everything an owner is waiting for", async () => {
    const t = await createTestEnv();
    for (let i = 0; i < 5; i++) await createActiveAccount(t, { mobile: `+1512555020${i}`, locationId: `90${i}` });
    t.clock.advance(DAY);
    let queries = 0;
    const db = new Proxy(t.ctx.db, { get: (o, k) => (k === "query" ? (...x: unknown[]) => (queries++, (o.query as (...y: unknown[]) => unknown)(...x)) : Reflect.get(o, k)) });
    for (let i = 0; i < 24; i++) {
      await queueProfileWatch({ ...t.ctx, db });
      t.clock.advance(30 * MINUTE);
    }
    expect(queries).toBeLessThan(24 * 2);
    const jobs = await t.ctx.db.query<{ priority: number; lane: string | null; run_at: Date }>(`SELECT priority, lane, run_at FROM jobs WHERE type = 'profile.watch' AND dedupe_key LIKE 'watch:%'`);
    expect(jobs.rows).toHaveLength(5);
    expect(jobs.rows.every((j) => j.priority < 0 && j.lane !== null)).toBe(true);
    expect(new Set(jobs.rows.map((j) => j.run_at.getTime())).size).toBeGreaterThan(1);
  });
});

describe("download my data", () => {
  it("has the hours changes and the profile copy, each under its own name", async () => {
    const { t, a } = await setup();
    await ownerTexts(t, "closed Dec 24");
    await ownerTexts(t, "YES");
    await t.ctx.db.query(`INSERT INTO api_content (account_id, kind, ref, data, fetched_at) VALUES ($1, 'profile', 'x', '{"phone":"1"}'::jsonb, $2)`, [a.id, t.clock.now()]);
    const out = await exportAccount(t.ctx, await requireAccount(t.ctx, a.id));
    expect(out.hoursChanges).toEqual([expect.objectContaining({ source: "owner", status: "posted", question: expect.stringContaining("Closed Thursday, Dec 24.") })]);
    expect(out.profileFromGoogle).toHaveLength(1);
    expect(out.reviewsFromGoogle).toHaveLength(0);
  });
});

describe("an account the operator put on hold", () => {
  it("gets no hours change, no review link, no profile check and no profile notice until it is off hold", async () => {
    const { t, a } = await setup();
    await ownerTexts(t, "closed Dec 24"); // asked before the hold
    await runAction(t.ctx, a.id, "hold", { operator: "founder@example.com", reason: "testing" });
    const before = textsTo(t).length;
    const reads = t.mocks.google.profile.title;
    t.mocks.google.profile.title = "Somebody Else";
    for (const text of ["YES", "LINK", "closed Dec 26"]) expect(await ownerTexts(t, text)).toBe("not_active");
    await pass(t, 2 * DAY, 2 * HOUR);
    expect(did(t)).toEqual({ hours: 0, replies: 0, posts: 0 });
    const told = textsTo(t).slice(before);
    expect(told.length).toBeGreaterThan(0);
    expect(told.every((m) => /isn't active right now|on hold/.test(m))).toBe(true);
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'profile.watch'`)).rowCount).toBe(0);
    t.mocks.google.profile.title = reads;

    await runAction(t.ctx, a.id, "unhold", { operator: "founder@example.com", reason: "testing" });
    await ownerTexts(t, "LINK");
    expect(textsTo(t).some((m) => m.startsWith("Your Google review link"))).toBe(true);
  });
});
