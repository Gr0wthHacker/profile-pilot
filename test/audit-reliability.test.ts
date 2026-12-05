/**
 * Round 4 audit findings (reliability / data integrity / text-flow UX), kept as regression tests.
 * Each test was written failing against the earlier code and is named after its finding.
 */
import { describe, expect, it } from "vitest";
import { clip, smsSegments, toSmsText } from "../src/lib/text.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { drain, schedulerTick } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { handleInboundSms } from "../src/services/inbound.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { createActiveAccount, createTestEnv, fakeJpeg, lastText, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

async function newReview(t: TestEnv, accountId: string, opts: { stars?: 1 | 2 | 3 | 4 | 5; comment?: string; reviewer?: string } = {}) {
  const r = t.mocks.google.addReview({ reviewerName: opts.reviewer ?? "Sam Carter", starRating: opts.stars ?? 5, comment: opts.comment ?? "Fixed our water heater same day. Great work!" });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  return r;
}
const draftRow = async (t: TestEnv, reviewName: string) =>
  (await t.ctx.db.query<{ status: string; pending_edit: string | null; final_text: string | null; decision: string | null }>(
    `SELECT status, pending_edit, final_text, decision FROM review_drafts WHERE review_name = $1`,
    [reviewName],
  )).rows[0];

function failOnce(t: TestEnv, match: (sql: string, params?: unknown[]) => boolean) {
  const orig = t.ctx.db.query.bind(t.ctx.db);
  let done = false;
  (t.ctx.db as { query: typeof orig }).query = (async (sql: string, params?: unknown[]) => {
    if (!done && match(sql, params)) {
      done = true;
      throw new Error("connection reset");
    }
    return orig(sql, params);
  }) as typeof orig;
}

describe("audit: STOP handling", () => {
  it("audit-stop-retry: a STOP whose offboarding enqueue fails is still scheduled on the carrier's retry", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    failOnce(t, (sql, p) => sql.includes("INSERT INTO jobs") && p?.[0] === "account.offboard");
    const sms = { providerId: "stop-1", from: OWNER_MOBILE, to: "+15555550100", text: "STOP", media: [] };
    await expect(handleInboundSms(t.ctx, sms)).rejects.toThrow("connection reset");
    expect(await handleInboundSms(t.ctx, sms)).toBe("stop");
    const acct = await requireAccount(t.ctx, a.id);
    const jobs = await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'account.offboard'`);
    // Opted out, and closing is on the schedule (billing cancelled, data deleted).
    expect(acct.sms_opted_out_at).not.toBeNull();
    expect(acct.offboard_at).not.toBeNull();
    expect(jobs.rowCount).toBe(1);
  });

  it("audit-stop-again-revives: a second STOP after offboarding failed retries it (as enqueue's comment promises)", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "STOP");
    await t.ctx.db.query(`UPDATE jobs SET status = 'failed' WHERE type = 'account.offboard'`);
    await ownerTexts(t, "STOP");
    const j = await t.ctx.db.query<{ status: string }>(`SELECT status FROM jobs WHERE type = 'account.offboard'`);
    expect(j.rows[0]?.status).toBe("queued");
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
  });

  it("audit-stop-phrase-edit: an owner's own reply 'Stop by anytime!' is not an opt-out", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    expect(await ownerTexts(t, "Stop by anytime!")).toBe("decision");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).toBeNull();
  });
});

describe("audit: draft approval flow", () => {
  it("audit-skip-phrases: 'Skip it' / 'no thanks' / 'don't post it' skip instead of being read back as the reply", async () => {
    for (const phrase of ["Skip it", "no thanks", "Don't post it"]) {
      const t = await createTestEnv();
      const a = await createActiveAccount(t);
      const r = await newReview(t, a.id);
      await ownerTexts(t, phrase);
      expect(lastText(t), phrase).not.toContain("I'll post this as your reply");
      expect((await draftRow(t, r.name))?.status, phrase).toBe("skipped");
    }
  });

  it("audit-skip-after-readback: SKIP after a read-back skips the review", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    await ownerTexts(t, "Thanks Sam, see you next time");
    await ownerTexts(t, "SKIP");
    expect((await draftRow(t, r.name))?.status).toBe("skipped");
  });

  it("audit-edit-yes-race: own wording and YES arriving together never post the AI draft after reading back the owner's words", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    const base = { from: OWNER_MOBILE, to: "+15555550100", media: [] };
    await Promise.all([
      handleInboundSms(t.ctx, { ...base, providerId: "race-1", text: "Thank you Sam! It was a pleasure." }),
      handleInboundSms(t.ctx, { ...base, providerId: "race-2", text: "yes" }),
    ]);
    await drain(t.ctx);
    const readBack = textsTo(t).some((m) => m.includes("I'll post this as your reply"));
    const d = await draftRow(t, r.name);
    // Either the owner's words were posted, or they were never promised.
    if (readBack && d?.status === "posted") expect(d.final_text).toContain("pleasure");
  });
});

describe("audit: photos", () => {
  it("audit-photo-then-caption: a caption sent as its own text right after a photo goes to the photo, not the waiting review", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    const url = "https://media.telnyx.example/p1.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    // iPhone sends a photo and its words as two separate messages.
    await ownerTexts(t, "", { media: [{ url, contentType: "image/jpeg" }] });
    await ownerTexts(t, "Tankless water heater install in Round Rock");
    expect((await draftRow(t, r.name))?.pending_edit).toBeNull();
    expect(textsTo(t).some((m) => m.includes('your reply to Sam C.: "Tankless'))).toBe(false);
  });

  it("audit-video-mms: a video-only MMS is told videos can't be posted", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await ownerTexts(t, "", { media: [{ url: "https://media.telnyx.example/v.mp4", contentType: "video/mp4" }] });
    expect(lastText(t)).toContain("photo");
    expect(lastText(t)).not.toContain("Got it");
  });
});

describe("audit: retention", () => {
  it("audit-retention-names: texts and inbound tapbacks that name the reviewer are redacted after 30 days", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    // Tapback quoting our review prompt (reviewer name + review text) is logged as an ordinary inbound text.
    await ownerTexts(t, 'Liked "New 5-star review from Sam C.: "Fixed our water heater same day."');
    // A review removed before posting: "Sam C.'s review was removed..." (flagged as not API content).
    const r2 = await newReview(t, a.id, { reviewer: "Dana Whitfield" });
    void r2;
    t.clock.advance(31 * DAY);
    await purgeExpired(t.ctx);
    const left = await t.ctx.db.query<{ body: string }>(`SELECT body FROM messages WHERE account_id = $1 AND body LIKE '%Sam C.%'`, [a.id]);
    expect(left.rows.map((m) => m.body)).toEqual([]);
  });

  it("audit-retention-review-removed: 'X's review was removed' / 'already has a reply' texts are flagged as API content", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    t.mocks.google.reviews.delete(r.name);
    await ownerTexts(t, "yes");
    expect(lastText(t)).toContain("Sam C.'s review was removed");
    t.clock.advance(31 * DAY);
    await purgeExpired(t.ctx);
    const left = await t.ctx.db.query<{ body: string }>(`SELECT body FROM messages WHERE direction = 'out' AND body LIKE '%Sam C.%'`);
    expect(left.rows.map((m) => m.body)).toEqual([]);
  });

  it("audit-purge-order: one failing photo delete doesn't stop the rest of the retention purge", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    const url = "https://media.telnyx.example/p2.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    await ownerTexts(t, "", { media: [{ url, contentType: "image/jpeg" }] });
    t.mocks.storage.delete = async () => {
      throw new Error("S3 503");
    };
    t.clock.advance(31 * DAY);
    await purgeExpired(t.ctx).catch(() => undefined);
    const stars = await t.ctx.db.query(`SELECT 1 FROM review_drafts WHERE star_rating IS NOT NULL`);
    expect(stars.rowCount).toBe(0);
  });
});

describe("audit: duplicate side effects and scheduling", () => {
  it("audit-welcome-dup: a Google hiccup after opt-in doesn't send the welcome text twice", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET sms_opt_in_at = NULL, status = 'pending' WHERE id = $1`, [a.id]);
    const orig = t.mocks.google.listReviews.bind(t.mocks.google);
    let n = 0;
    t.mocks.google.listReviews = (async (...args: Parameters<typeof orig>) => {
      if (n++ === 0) throw Object.assign(new Error("Google 503"), { status: 503 });
      return orig(...args);
    }) as typeof orig;
    await ownerTexts(t, "YES");
    t.clock.advance(HOUR);
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("you're all set"))).toHaveLength(1);
  });

  it("audit-quiet-hours: a review that lands at 3 a.m. local is not texted until morning", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.clock.set(new Date("2026-12-03T08:00:00Z")); // 3:00 a.m. in New York
    await newReview(t, a.id);
    expect(textsTo(t).filter((m) => m.startsWith("New 5-star review"))).toHaveLength(0);
  });

  it("audit-failed-daily-revived: a failed once-a-day job is not revived on every 5-minute tick", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const day = t.clock.now().toISOString().slice(0, 10);
    await enqueue(t.ctx, "retention.purge", {}, { dedupeKey: `purge:${day}` });
    await t.ctx.db.query(`UPDATE jobs SET status = 'failed', attempts = 5 WHERE dedupe_key = $1`, [`purge:${day}`]);
    t.clock.advance(5 * 60_000);
    await schedulerTick(t.ctx);
    const j = await t.ctx.db.query<{ status: string }>(`SELECT status FROM jobs WHERE dedupe_key = $1`, [`purge:${day}`]);
    expect(j.rows[0]?.status).toBe("failed");
  });
});

describe("audit: SMS text", () => {
  it("audit-clip-surrogate: clipping a review excerpt never leaves half an emoji", () => {
    const s = clip(`${"a".repeat(156)}😀 and more words after it`, 160);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(s)).toBe(false);
  });

  it("audit-emoji-ucs2: one emoji in the quoted review doesn't more than double the prompt's segments", () => {
    const plain = `New 5-star review from Sam C.: "${"Great job on the water heater, fast and clean. ".repeat(3).trim()}"\n\nDraft reply: "Thanks so much, Sam! We're glad we could help. - Maria"\n\nReply YES to post it, SKIP to skip, or text your own reply.`;
    const withEmoji = plain.replace("clean.", "clean 👍.");
    expect(smsSegments(toSmsText(withEmoji))).toBeLessThanOrEqual(smsSegments(toSmsText(plain)) + 1);
  });
});
