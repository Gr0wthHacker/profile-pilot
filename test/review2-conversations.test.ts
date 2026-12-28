import { expect, it } from "vitest";
import type { GoogleHoursPeriod, StarRating } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { schedulerTick } from "../src/queue/worker.js";
import { CHECKIN_TEXT } from "../src/services/feedback.js";
import { sendToOwner } from "../src/services/messaging.js";
import { watchProfile } from "../src/services/profile-watch.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, ownerTexts, textsTo } from "./helpers.js";

/**
 * Made-up conversations: reviews, edits, photos, hours texts, profile notices, nights and outages in any order.
 * Whatever happens, one YES decides at most one thing, nothing is decided without one, the owner has been shown
 * the exact words, and the last question they were texted was about it.
 * More of them: CONVERSATIONS=500 FIRST=1000 npx vitest run test/review2-conversations.test.ts
 */
const MINUTE = 60_000;
const COUNT = Number(process.env.CONVERSATIONS ?? 12);
const FIRST = Number(process.env.FIRST ?? 1);
const WEEKDAYS: GoogleHoursPeriod[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));
const NAMES = "Ann Adams,Bob Brown,Cid Clark,Dee Davis,Eve Evans,Fay Ford,Gus Green,Hal Hill,Ida Irwin,Jim Jones,Kay King,Lou Lane,Moe Moss,Ned Nash,Ola Olson,Pam Price,Quin Quill,Ray Reed,Sue Stone,Tim Todd".split(",");
const YES = ["YES", "yes", "👍", "ok", "Yep", "sure", "Yea", "yeah that looks good go ahead and post it", "cool", "that works"];
const OTHER = ["NO", "SKIP", "closed Dec 24", "closed Friday", "open Dec 24 8-12", "closed Dec 25", "make it shorter", "Thanks from all of us", "Thanks from the crew", "yes but take out my name", "LINK", "CATCHUP", "SKIP ALL", "HOLIDAYS OFF", "AUTO OFF", "photo", "photo", "Liked “New 5-star review”", "closed", "we're open", "hours", "Works well for us", "ANSWER", "REVIEW", "who is this", "thanks", "not now", "wait", "undo", "wrong photo", "this is fake", "what did they say", "??", "no way", "never mind", "yes and mention the crew", "yes?", "on my way", "she never paid me", "cancel it", "how do I cancel", "hello?", "yes no", "skip it please", "closed Christmas and maybe Saturday"];

function random(seed: number) {
  let n = seed * 7919;
  return () => (n = (n * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}
const asksForYes = (x: string) => /\b(?:reply|text) yes\b/i.test(x) && !/^Reactions|^Profile Pilot posts/.test(x);

it.each(Array.from({ length: COUNT }, (_, i) => FIRST + i))("conversation %i", async (seed) => {
  const next = random(seed);
  const pick = <T>(a: T[]): T => a[Math.floor(next() * a.length)]!;
  const t = await createTestEnv();
  const a = await createActiveAccount(t);
  const google = t.mocks.google;
  google.profile.regularHours = structuredClone(WEEKDAYS);
  // Time moves with every look at the clock, as it does outside tests: no two texts are sent at the same instant.
  const read = t.clock.now.bind(t.clock);
  t.clock.now = () => {
    t.clock.advance(1);
    return read();
  };
  const log: string[] = [];
  const names = [...NAMES];
  const reviewerOf = new Map<string, string>();
  const addReview = (daysAgo: number, stars: StarRating) => {
    const name = names.pop()!;
    const r = google.addReview({ reviewerName: name, starRating: stars, comment: `Job for ${name}`, createTime: new Date(read().getTime() - daysAgo * DAY) });
    reviewerOf.set(r.name, name);
    return r;
  };
  for (let i = 0; i < 5; i++) addReview(60, 5);
  let n = 100;

  for (let step = 0; step < 40; step++) {
    // The check-in question, at any moment: worse than the app, which asks only when nothing is waiting.
    if (step === (seed * 7) % 40) {
      const messageId = await sendToOwner(t.ctx, a, { kind: "feedback_ask", body: CHECKIN_TEXT });
      await t.ctx.db.query(`INSERT INTO owner_feedback (account_id, kind, asked_at, message_id) VALUES ($1, 'checkin', $2, $3)`, [a.id, read(), messageId]);
      await drain(t.ctx);
      log.push(`  > ${CHECKIN_TEXT}`);
    }
    t.clock.advance(pick([4000, 15_000, 100_000]));
    const trouble = next();
    google.nextProfileError = null;
    if (trouble < 0.06) google.nextHoursError = { error: Object.assign(new Error("backend error"), { status: 500, body: "" }), after: next() < 0.5 };
    else if (trouble < 0.12) google.failNextReply = true;
    else if (trouble < 0.18) t.mocks.sms.failNext = true;

    const shown = textsTo(t);
    const lastQuestion = [...shown].reverse().find(asksForYes) ?? "";
    const open = await t.ctx.db.query<{ id: string }>(`SELECT id FROM review_drafts WHERE status IN ('queued', 'awaiting') UNION ALL SELECT id FROM hours_requests WHERE status IN ('awaiting', 'checking')`);
    const kind = next();
    let said: string | null = null;
    if (kind < 0.13 && names.length) {
      const r = addReview(0, pick<StarRating>([1, 2, 4, 5, 5]));
      log.push(`review from ${r.reviewerName}`);
      await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    } else if (kind < 0.18) {
      const r = pick([...google.reviews.values()]);
      Object.assign(r, { comment: `${r.comment} edit`, starRating: pick<StarRating>([1, 5]), updateTime: read() });
      log.push(`${r.reviewerName} edited`);
      await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "UPDATED_REVIEW" });
    } else if (kind < 0.23) {
      google.profile.primaryPhone = `(737) 555-0${n++}`;
      await watchProfile(t.ctx, a.id);
      await watchProfile(t.ctx, a.id, { recheck: true });
      log.push("profile changed");
    } else if (kind < 0.35) {
      const ms = pick([20_000, 2 * MINUTE, 10 * MINUTE, 40 * MINUTE, 3 * HOUR, 9 * HOUR, 26 * HOUR]);
      t.clock.advance(ms);
      log.push(`${ms / MINUTE} minutes later`);
      await schedulerTick(t.ctx);
    } else said = kind < 0.62 ? pick(YES) : pick(OTHER);

    if (said === null) await drain(t.ctx);
    else {
      log.push(`OWNER: ${said}`);
      const url = `https://media.telnyx.example/${n++}`;
      t.mocks.sms.media.set(url, { data: fakeJpeg(900, 900), contentType: "image/jpeg" });
      await ownerTexts(t, said === "photo" ? "new sink" : said, said === "photo" ? { media: [{ url, contentType: "image/jpeg" }] } : {});
    }
    for (const x of textsTo(t).slice(shown.length)) log.push(`  > ${x.replace(/\n+/g, " / ")}`);

    const decided = await t.ctx.db.query<{ kind: string; words: string; review: string }>(
      `SELECT 'reply' AS kind, final_text AS words, review_name AS review FROM review_drafts WHERE id = ANY($1) AND decision IN ('yes', 'edit') AND status NOT IN ('queued', 'awaiting')
       UNION ALL SELECT 'hours', prompt_text, '' FROM hours_requests WHERE id = ANY($1) AND status IN ('approved', 'posting', 'posted')`,
      [open.rows.map((x) => x.id)],
    );
    const story = log.slice(-20).join("\n");
    expect(decided.rows.length, `one YES decided two things\n${story}`).toBeLessThanOrEqual(1);
    const d = decided.rows[0];
    if (!d) continue;
    expect([...YES, "closed"], `decided without a yes\n${story}`).toContain(said);
    if (d.kind === "hours") expect(lastQuestion, story).toMatch(/this to Google|Back to your hours|Are you closed/i);
    else {
      const [first, last] = reviewerOf.get(d.review)!.split(" ");
      expect(shown.some((x) => x.includes(`"${d.words}"`)), `posted words they were never shown\n${story}`).toBe(true);
      expect(lastQuestion.includes(`${first} ${last![0]}.`) || lastQuestion.includes(`"${d.words}"`), `the last question wasn't about this review\n${story}`).toBe(true);
    }
  }
});
