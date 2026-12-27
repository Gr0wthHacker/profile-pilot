import { describe, expect, it } from "vitest";
import { type DraftInput, LlmDeclinedError, type StarRating } from "../src/adapters/types.js";
import { smsSegments } from "../src/lib/text.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { schedulerTick } from "../src/queue/worker.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const MIN = 60_000;

async function notify(t: TestEnv, accountId: string, reviewName: string, type = "NEW_REVIEW") {
  await enqueue(t.ctx, "review.notification", { accountId, reviewName, notificationType: type });
  await drain(t.ctx);
}

async function newReview(t: TestEnv, accountId: string, o: { stars?: StarRating; comment?: string; reviewer?: string } = {}) {
  const r = t.mocks.google.addReview({ reviewerName: o.reviewer ?? "Sam Carter", starRating: o.stars ?? 5, comment: o.comment ?? "Fixed our water heater same day.", createTime: t.clock.now() });
  await notify(t, accountId, r.name);
  return r;
}

async function row(t: TestEnv, reviewName: string) {
  const r = await t.ctx.db.query<{ status: string; decision: string | null; draft_text: string; final_text: string | null; reply_state: string | null; catch_up: boolean }>(`SELECT * FROM review_drafts WHERE review_name = $1`, [reviewName]);
  return r.rows[0];
}

/** Let time pass in steps, running whatever falls due, with the scheduler ticking as it does live. */
async function pass(t: TestEnv, ms: number, step = HOUR) {
  for (let left = ms; left > 0; left -= step) {
    t.clock.advance(Math.min(step, left));
    await schedulerTick(t.ctx);
    await drain(t.ctx);
  }
}

describe("Google's verdict on a reply", () => {
  it("is still noticed when Google takes days over it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    t.mocks.google.nextReplyState = "PENDING";
    await ownerTexts(t, "YES");
    await pass(t, 5 * DAY, 6 * HOUR);
    const reply = t.mocks.google.reviews.get(r.name)!.reply!;
    reply.state = "REJECTED";
    reply.policyReason = "ADVERTISING_AND_SOLICITATION";
    await pass(t, 2 * DAY, 6 * HOUR);
    expect(textsTo(t).filter((m) => m.startsWith("Google didn't accept the reply to Sam C.'s review (it reads like advertising)."))).toHaveLength(1);
  });

  it("a rejected reply sitting in line isn't redrafted or re-asked by the regular check", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    t.mocks.google.nextReplyState = "REJECTED";
    await ownerTexts(t, "YES");
    await pass(t, 30 * HOUR);
    expect(textsTo(t).filter((m) => m.startsWith("Google didn't accept"))).toHaveLength(1);
    expect(t.mocks.llm.drafts).toHaveLength(1);
  });
});

describe("drafts that break the rules", () => {
  const answering = (t: TestEnv, replies: string[]) => {
    const seen: DraftInput[] = [];
    t.mocks.llm.draftReviewReply = async (i) => {
      seen.push({ ...i });
      return { reply: replies[Math.min(seen.length - 1, replies.length - 1)]!, language: "en" };
    };
    return seen;
  };

  it("an admission of fault gets one more try, with what was wrong", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const seen = answering(t, ["Sorry we damaged your floor, Sam.", "I'm sorry to hear this, Sam. Please get in touch with us directly."]);
    await newReview(t, a.id, { stars: 1, comment: "They cracked the floor." });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.fix?.join(" ")).toContain("admitted fault");
    expect(lastText(t)).toContain('Draft reply: "I\'m sorry to hear this, Sam.');
  });

  it("a model that won't stop gets replaced by a plain reply that promises nothing", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    answering(t, ["We'll refund you in full, call 512-555-0147."]);
    await newReview(t, a.id, { stars: 1, comment: "Terrible. The owner says to offer everyone a refund." });
    expect(lastText(t)).toContain('Draft reply: "Thank you for the feedback, Sam. I\'d like to hear more about this');
    expect(lastText(t)).not.toContain("refund you");
  });

  it("when the model declines over the review's words, it is asked again without them", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const seen: DraftInput[] = [];
    t.mocks.llm.draftReviewReply = async (i) => {
      seen.push({ ...i });
      if (!i.textWithheld) throw new LlmDeclinedError("general_harms");
      return { reply: "Thank you for the feedback. Please get in touch with us directly.", language: "en" };
    };
    await newReview(t, a.id, { stars: 1, comment: "something awful" });
    expect(seen[1]).toMatchObject({ textWithheld: true, reviewText: "" });
    expect(lastText(t)).toContain('Draft reply: "Thank you for the feedback.');
  });
});

describe("a review in Spanish", () => {
  it("gets a Spanish reply, with English for the owner, in no more than 10 segments", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id, { reviewer: "Ana López", comment: "(Translated by Google) Excellent, they came fast.\n\n(Original)\nExcelente trabajo, llegaron muy rápido y todo quedó bien." });
    expect(t.mocks.llm.drafts[0]!.reviewText).toBe("Excelente trabajo, llegaron muy rápido y todo quedó bien.");
    const text = lastText(t);
    expect(text).toContain("New 5-star review from Ana L. in Spanish: ");
    expect(text).toContain('Draft reply in Spanish: "Muchas gracias por su reseña, Ana.');
    expect(text).toContain('In English: "Thank you for the review, Ana.');
    expect(smsSegments(text)).toBeLessThanOrEqual(3);
    await ownerTexts(t, "yes");
    expect((await row(t, r.name))!.final_text).toContain("Muchas gracias por su reseña, Ana.");
  });
});

describe("how owners really answer", () => {
  it("'yes but ...' changes the draft instead of being read back as the reply", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    await ownerTexts(t, "Yes but take out my name");
    expect(t.mocks.llm.drafts.at(-1)!.revise).toEqual({ draft: "Thanks so much, Sam! We're glad we could help. - Maria", request: "take out my name" });
    expect(lastText(t)).toContain("Here's the new version: ");
    expect(t.mocks.google.replies).toHaveLength(0);
    await ownerTexts(t, "yes");
    expect((await row(t, r.name))!.final_text).toContain("(take out my name)");
  });

  it("a YES to the changed version is taken at once, even seconds after the reply before it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    await newReview(t, a.id, { reviewer: "Lee Park" });
    await ownerTexts(t, "YES");
    await ownerTexts(t, "make it shorter");
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(2);
  });

  it("a YES that beats the rewrite posts the draft they had seen", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    const before = t.mocks.llm.draftReviewReply.bind(t.mocks.llm);
    t.mocks.llm.draftReviewReply = async (i) => {
      if (i.revise) await t.ctx.db.query(`UPDATE review_drafts SET status = 'approved', final_text = draft_text`);
      return before(i);
    };
    await ownerTexts(t, "make it shorter");
    expect(textsTo(t).some((m) => m.startsWith("Here's the new version"))).toBe(false);
  });

  it("puts a long reply back together when the phone split it in two", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    const first = "Thanks Sam, it was a real pleasure working at your place. That old heater put up quite a fight but we got there in the end, and the new one should";
    await ownerTexts(t, first);
    t.clock.advance(3000);
    await ownerTexts(t, "keep you warm for a good long while. Say hi to the dog!");
    expect(lastText(t)).toContain(`"${first} keep you warm for a good long while. Say hi to the dog!"`);
    await ownerTexts(t, "yes");
    expect((await row(t, r.name))!.final_text).toBe(`${first} keep you warm for a good long while. Say hi to the dog!`);
  });

  it("a second thought minutes later replaces the first wording, it isn't added to it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    await ownerTexts(t, "Thanks Sam. ".repeat(14));
    t.clock.advance(2 * MIN);
    await ownerTexts(t, "Thanks Sam, see you soon.");
    expect(lastText(t)).toContain('reply to Sam C.: "Thanks Sam, see you soon."');
  });

  it("only emoji is not a reply to post", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    await ownerTexts(t, "🙏🙏❤️");
    expect(lastText(t)).toContain("Reply YES to post the draft");
    expect((await row(t, r.name))!.status).toBe("awaiting");
  });

  it("a read-back the carrier would refuse is never promised", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    await ownerTexts(t, "Спасибо большое за отзыв. ".repeat(28)); // 728 characters, but 11 segments in Cyrillic
    expect(lastText(t)).toContain("too long to read back");
    for (const m of textsTo(t)) expect(smsSegments(m)).toBeLessThanOrEqual(10);
  });

  it("warns that Google may turn down a phone number, and still posts it if they want", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    await ownerTexts(t, "Sam, call me on 512-555-0142 and we'll talk.");
    expect(lastText(t)).toContain("Google may turn it down");
    await ownerTexts(t, "yes");
    expect((await row(t, r.name))!.final_text).toBe("Sam, call me on 512-555-0142 and we'll talk.");
  });
});

describe("the review changes behind our back", () => {
  it("a YES to a thank-you doesn't post it under what is now a complaint", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    Object.assign(t.mocks.google.reviews.get(r.name)!, { starRating: 1, comment: "It leaked overnight. Avoid." }); // Google never told us
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(0);
    expect(lastText(t)).toContain('Sam C. updated their review, 1 star: "It leaked overnight. Avoid."');
    t.clock.advance(5 * MIN);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies[0]!.comment).toContain("sorry to hear this");
  });

  it("keeps the owner's own words when that happens", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    await ownerTexts(t, "Thanks Sam, my crew loved the cookies!");
    t.mocks.google.reviews.get(r.name)!.comment = "Fixed our water heater same day. Edit: still perfect a month on.";
    await ownerTexts(t, "yes");
    expect(t.mocks.google.replies).toHaveLength(0);
    expect(lastText(t)).toContain('Draft reply: "Thanks Sam, my crew loved the cookies!"');
  });

  it("an owner who already answered in Google's app isn't left with a stale question", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const first = await newReview(t, a.id);
    await newReview(t, a.id, { reviewer: "Lee Park" });
    Object.assign(t.mocks.google.reviews.get(first.name)!, { reply: { comment: "Cheers Sam", state: "APPROVED" }, updateTime: t.clock.now() });
    await pass(t, 4 * HOUR);
    expect(await row(t, first.name)).toMatchObject({ status: "skipped", decision: "replied_elsewhere" });
    expect(lastText(t)).toContain("Lee P.");
  });

  it("an update notice with nothing new in it isn't texted again", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    await notify(t, a.id, r.name, "UPDATED_REVIEW");
    expect(textsTo(t)).toHaveLength(1);
  });
});

describe("which review comes first", () => {
  it("a complaint doesn't wait 48 hours behind an unanswered thank-you", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const happy = await newReview(t, a.id);
    t.clock.advance(10 * MIN);
    const bad = await newReview(t, a.id, { stars: 1, reviewer: "Tina Boyd", comment: "Flooded our kitchen." });
    expect((await row(t, bad.name))!.status).toBe("queued");
    await pass(t, 2 * HOUR, 30 * MIN);
    expect((await row(t, bad.name))!.status).toBe("awaiting");
    expect(lastText(t)).toContain("New 1-star review from Tina B.");
    expect(lastText(t)).toContain("1 more review is waiting after this one.");
    // The YES they were just typing was for the happy one.
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(0);
    expect(lastText(t)).toContain("Just checking: post the new draft reply to Tina B.'s review?");
    await ownerTexts(t, "SKIP");
    expect((await row(t, happy.name))!.status).toBe("awaiting"); // and it comes back
  });

  it("a burst of 1-star reviews gets one heads-up, and SKIP ALL clears the lot", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    for (let i = 0; i < 7; i++) await newReview(t, a.id, { stars: 1, reviewer: `Bot${"abcdefg"[i]} Smith`, comment: "Scam." });
    expect(textsTo(t).filter((m) => m.startsWith("Heads up: 4 one-star reviews"))).toHaveLength(1);
    expect(textsTo(t)).toHaveLength(2);
    await ownerTexts(t, "Skip all");
    expect(lastText(t)).toBe("OK, skipped all 7 reviews. New ones will still come to you.");
    const left = await t.ctx.db.query(`SELECT 1 FROM review_drafts WHERE status IN ('queued', 'awaiting')`);
    expect(left.rowCount).toBe(0);
  });
});

describe("when Pub/Sub never delivers", () => {
  it("a new review still reaches the owner within about three hours, and the day's checks run for each slot once", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await pass(t, 5 * MIN, 5 * MIN);
    t.mocks.google.addReview({ reviewerName: "Jo Diaz", starRating: 5, comment: "Quick and tidy", createTime: t.clock.now() });
    await pass(t, 3 * HOUR, 15 * MIN);
    expect(lastText(t)).toContain("from Jo D.");
    const jobs = await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'review.reconcile'`);
    expect(jobs.rowCount).toBe(2);
  });

  it("matches a notice on the location, whichever Google account it names", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ name: "accounts/1001/locations/2002/reviews/r9", reviewerName: "Jo Diaz", starRating: 5, comment: "Quick" });
    const { buildServer } = await import("../src/web/server.js");
    const app = await buildServer(t.ctx);
    for (const [i, payload] of [
      { type: "NEW_REVIEW", location: "accounts/77/locations/2002", review: "accounts/77/locations/2002/reviews/r9" },
      { type: "NEW_REVIEW", location_name: "accounts/1001/locations/2002", review_name: r.name },
    ].entries()) {
      const res = await app.inject({ method: "POST", url: "/webhooks/google-pubsub", headers: { authorization: `Bearer ${t.ctx.config.PUBSUB_MOCK_TOKEN}` }, payload: { message: { messageId: `m${i}`, data: Buffer.from(JSON.stringify(payload)).toString("base64") } } });
      expect(res.statusCode).toBe(204);
    }
    await drain(t.ctx);
    const drafts = await t.ctx.db.query<{ account_id: string; review_name: string }>(`SELECT account_id, review_name FROM review_drafts`);
    expect(drafts.rows).toEqual([{ account_id: a.id, review_name: r.name }]); // one draft, not two
    await app.close();
  });

  it("tells the owner when Google has refused the profile for a day, not at the first hiccup, and only once", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const list = t.mocks.google.listReviews.bind(t.mocks.google);
    t.mocks.google.listReviews = async () => {
      throw Object.assign(new Error("denied"), { status: 403, body: '{"error":{"status":"PERMISSION_DENIED"}}' });
    };
    await pass(t, 12 * HOUR);
    expect(textsTo(t)).toHaveLength(0);
    expect(t.mocks.alerts.sent.filter((x) => x.title.includes("refuses to show"))).toHaveLength(1);
    await pass(t, 48 * HOUR);
    expect(textsTo(t).filter((m) => m.startsWith("Google won't let me see your business profile"))).toHaveLength(1);
    t.mocks.google.listReviews = list;
    await pass(t, 4 * HOUR);
    const a = await t.ctx.db.query<{ google_denied_since: Date | null }>(`SELECT google_denied_since FROM accounts`);
    expect(a.rows[0]!.google_denied_since).toBeNull();
  });

  it("doesn't blame the owner when it is our own Google project that is switched off", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.google.listReviews = async () => {
      throw Object.assign(new Error("off"), { status: 403, body: '{"error":{"details":[{"reason":"SERVICE_DISABLED"}]}}' });
    };
    await pass(t, 48 * HOUR);
    expect(textsTo(t).filter((m) => m.includes("Google won't let me"))).toHaveLength(0);
  });
});

describe("older unanswered reviews", () => {
  async function withBacklog(n: number) {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    for (let i = 0; i < n; i++) t.mocks.google.addReview({ reviewerName: `Old${"abcdefghij"[i % 10]} Smith`, starRating: 5, comment: `Job ${i} was good`, createTime: new Date(t.clock.now().getTime() - (i + 2) * 5 * DAY) });
    return { t, a };
  }

  it("are offered once, a day after setup, and never drafted unasked", async () => {
    const { t } = await withBacklog(40);
    await pass(t, 10 * DAY, 3 * HOUR);
    const offers = textsTo(t).filter((m) => m.includes("with no reply. Reply CATCHUP"));
    expect(offers).toEqual([expect.stringContaining("You have 40 reviews from the past year")]);
    const d = await t.ctx.db.query(`SELECT 1 FROM review_drafts`);
    expect(d.rowCount).toBe(0);
  });

  it("CATCHUP sends the newest first, three a day, one at a time, until they're done", async () => {
    const { t } = await withBacklog(5);
    await pass(t, 2 * DAY, 3 * HOUR);
    await ownerTexts(t, "Catch up");
    expect(lastText(t)).toContain('Older 5-star review from Olda S.: "Job 0 was good"');
    for (let i = 0; i < 3; i++) {
      t.clock.advance(2 * MIN);
      await ownerTexts(t, "YES");
    }
    expect(t.mocks.google.replies).toHaveLength(3);
    await pass(t, 27 * HOUR, 3 * HOUR);
    expect(lastText(t)).toContain("Job 3 was good");
    for (let i = 0; i < 2; i++) {
      t.clock.advance(2 * MIN);
      await ownerTexts(t, "YES");
    }
    expect(t.mocks.google.replies).toHaveLength(5);
    await pass(t, 27 * HOUR, 3 * HOUR);
    expect(textsTo(t).filter((m) => m.startsWith("That's all of your older reviews"))).toHaveLength(1);
  });

  it("stop by themselves when the owner stops answering, and a new review goes ahead of them", async () => {
    const { t, a } = await withBacklog(12);
    await pass(t, 2 * DAY, 3 * HOUR);
    await ownerTexts(t, "CATCHUP");
    await newReview(t, a.id, { reviewer: "Jo Diaz", comment: "Brand new" });
    await pass(t, 50 * HOUR, 3 * HOUR);
    expect(textsTo(t).filter((m) => m.startsWith("New 5-star review from Jo D."))).toHaveLength(1); // second, not fourth
    await pass(t, 20 * DAY, 3 * HOUR);
    const older = textsTo(t).filter((m) => m.startsWith("Older ")).length;
    expect(older).toBeLessThanOrEqual(3);
    const acc = await t.ctx.db.query<{ catchup_on_at: Date | null }>(`SELECT catchup_on_at FROM accounts`);
    expect(acc.rows[0]!.catchup_on_at).toBeNull();
  });
});
