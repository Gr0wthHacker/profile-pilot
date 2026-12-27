import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../src/lib/time.js";
import { fitsSms } from "../src/lib/text.js";
import { schedulerTick } from "../src/queue/worker.js";
import { enqueue } from "../src/queue/queue.js";
import { textingRegistration } from "../scripts/texting-registration.js";
import { type Account, requireAccount } from "../src/services/accounts.js";
import { CHECKIN_TEXT, CHECKIN_THANKS, recentFeedback, WHICH_ONE } from "../src/services/feedback.js";
import { needsYou } from "../src/services/operator.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const asks = (t: TestEnv) => textsTo(t).filter((x) => x === CHECKIN_TEXT).length;
const said = async (t: TestEnv) => (await recentFeedback(t.ctx, "checkin", new Date(0))).map((f) => f.answer);

/** Set up, with a first reply posted at noon New York time on Thursday Dec 3. The question is due a week later. */
async function owner(t: TestEnv): Promise<Account> {
  const a = await createActiveAccount(t);
  t.clock.set(new Date("2026-12-03T17:00:00Z"));
  await t.ctx.db.query(`UPDATE accounts SET trial_ends_at = $2 WHERE id = $1`, [a.id, new Date("2027-01-02T15:00:00Z")]);
  await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, status, draft_text, final_text, star_rating, created_at, posted_at) VALUES ($1, 'r/0', 'posted', 'Thanks!', 'Thanks!', 5, $2, $2)`, [a.id, t.clock.now()]);
  return a;
}
/** Only the check-in step, so summaries and profile checks don't add texts of their own. */
async function tick(t: TestEnv, at?: string) {
  if (at) t.clock.set(new Date(at));
  const { queueCheckins } = await import("../src/services/feedback.js");
  await queueCheckins(t.ctx);
  await drain(t.ctx);
}
const DUE = "2026-12-10T18:00:00Z"; // Thursday, 1 PM New York
async function asked(t: TestEnv): Promise<Account> {
  const a = await owner(t);
  await tick(t, DUE);
  expect(asks(t)).toBe(1);
  t.clock.advance(5 * 60_000);
  return a;
}
/** A review comes in and its draft is texted. */
async function draftArrives(t: TestEnv, a: Account) {
  const r = t.mocks.google.addReview({ reviewerName: "Sam Ortiz", starRating: 5, comment: "Fast and tidy", createTime: t.clock.now() });
  await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  expect(lastText(t)).toMatch(/^New 5-star review from Sam.*Reply YES to post it/s);
}
const draft = async (t: TestEnv) => (await t.ctx.db.query<{ status: string; pending_edit: string | null; draft_text: string; final_text: string | null }>(`SELECT status, pending_edit, draft_text, final_text FROM review_drafts WHERE review_name <> 'r/0'`)).rows[0]!;

describe("the check-in question", () => {
  it("goes once, a week after the first reply, by day and on a quiet moment", async () => {
    const t = await createTestEnv();
    await owner(t);
    await tick(t, "2026-12-10T16:59:00Z"); // a minute short of a week
    await tick(t, "2026-12-11T02:00:00Z"); // 9 PM
    await tick(t, "2026-12-11T13:30:00Z"); // 8:30 AM
    await tick(t, "2026-12-13T18:00:00Z"); // Sunday
    await tick(t, "2026-12-14T18:00:00Z"); // Monday, the report's day
    expect(asks(t)).toBe(0);
    await tick(t, "2026-12-15T18:00:00Z");
    expect(asks(t)).toBe(1);
    expect(fitsSms(CHECKIN_TEXT) && CHECKIN_TEXT.length <= 160).toBe(true);
    for (let d = 0; d < 40; d++) {
      t.clock.advance(DAY);
      await tick(t);
    }
    expect(asks(t)).toBe(1);
  });

  it("is one of the scheduler's steps", async () => {
    const t = await createTestEnv();
    await owner(t);
    t.clock.set(new Date("2026-12-10T18:32:00Z"));
    await schedulerTick(t.ctx);
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'feedback.ask'`)).rowCount).toBe(1);
  });

  it("never goes to someone leaving, on hold or behind on payment, or while something waits for an answer", async () => {
    const t = await createTestEnv();
    const a = await owner(t);
    t.clock.set(new Date(DUE));
    const now = t.clock.now();
    const bars: Array<[string, unknown]> = [["offboard_at", now], ["subscription_ends_at", now], ["disputed_at", now], ["billing_paused_at", now], ["operator_hold_at", now], ["google_disconnected_at", now], ["sms_opted_out_at", now], ["pending_mobile", "+15125550199"], ["billing_status", "past_due"]];
    for (const [col, v] of bars) {
      const was = (await requireAccount(t.ctx, a.id))[col as keyof Account];
      await t.ctx.db.query(`UPDATE accounts SET ${col} = $2 WHERE id = $1`, [a.id, v]);
      await tick(t);
      expect(asks(t), col).toBe(0);
      await t.ctx.db.query(`UPDATE accounts SET ${col} = $2 WHERE id = $1`, [a.id, was]);
    }
    for (const status of ["queued", "awaiting"]) {
      const d = await t.ctx.db.query<{ id: string }>(`INSERT INTO review_drafts (account_id, review_name, status, draft_text, created_at) VALUES ($1, 'r/9', $2, 'x', $3) RETURNING id`, [a.id, status, now]);
      await tick(t);
      await t.ctx.db.query(`DELETE FROM review_drafts WHERE id = $1`, [d.rows[0]!.id]);
    }
    const h = await t.ctx.db.query<{ id: string }>(`INSERT INTO hours_requests (account_id, source, change, status, created_at) VALUES ($1, 'owner', '{}', 'awaiting', $2) RETURNING id`, [a.id, now]);
    await tick(t);
    await t.ctx.db.query(`DELETE FROM hours_requests WHERE id = $1`, [h.rows[0]!.id]);
    expect(asks(t)).toBe(0);
    await tick(t);
    expect(asks(t)).toBe(1);
  });

  it("isn't sent when a draft gets in between the look and the text", async () => {
    const t = await createTestEnv();
    const a = await owner(t);
    t.clock.set(new Date(DUE));
    const { queueCheckins } = await import("../src/services/feedback.js");
    await queueCheckins(t.ctx);
    await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, status, draft_text, created_at) VALUES ($1, 'r/9', 'queued', 'x', $2)`, [a.id, t.clock.now()]);
    await drain(t.ctx);
    expect(asks(t)).toBe(0);
  });
});

describe("the answer", () => {
  it.each(["Works great, saves me an hour a week", "yes", "No", "👍", "Great", "meh. skip", 'Liked "How is Profile Pilot working for you? Text us one line, good or bad. A person reads it."'])("%s", async (answer) => {
    const t = await createTestEnv();
    await asked(t);
    expect(await ownerTexts(t, answer)).toBe("feedback");
    expect(lastText(t)).toBe(CHECKIN_THANKS);
    expect(await said(t)).toEqual([answer.startsWith("Liked") ? "Liked (a reaction to the question)" : answer]);
    expect(t.mocks.alerts.sent.map((x) => x.title)).toEqual(["an owner told us how it's going"]);
    expect(JSON.stringify(t.mocks.alerts.sent)).not.toContain("saves me");
    expect((await needsYou(t.ctx)).find((n) => n.kind === "feedback")).toMatchObject({ daily: true });
  });

  it("can come in several texts, and a thanks back gets no answer", async () => {
    const t = await createTestEnv();
    await asked(t);
    await ownerTexts(t, "Pretty good so far");
    t.clock.advance(60_000);
    expect(await ownerTexts(t, "But the drafts are a bit long")).toBe("feedback");
    expect(await ownerTexts(t, "ok thanks")).toBe("feedback");
    expect(await said(t)).toEqual(["Pretty good so far\nBut the drafts are a bit long"]);
    expect(textsTo(t).filter((x) => x === CHECKIN_THANKS)).toHaveLength(1);
    expect(lastText(t)).toBe(CHECKIN_THANKS);
    t.clock.advance(2 * HOUR);
    expect(await ownerTexts(t, "Anything new?")).toBe("other");
  });

  it("counts after other texts have gone out, as long as nothing waits", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    await draftArrives(t, a);
    t.clock.advance(10 * 60_000);
    await ownerTexts(t, "YES");
    expect((await draft(t)).status).toBe("posted");
    t.clock.advance(HOUR);
    expect(await ownerTexts(t, "It's working well for us")).toBe("feedback");
    expect(await said(t)).toEqual(["It's working well for us"]);
  });

  it("leaves commands alone: STOP, HELP, LINK, hours, refunds and photos do what they always do", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    expect(await ownerTexts(t, "HELP")).toBe("help");
    expect(await ownerTexts(t, "LINK")).toBe("link");
    expect(await ownerTexts(t, "closed Dec 24")).toBe("hours");
    await ownerTexts(t, "NO");
    expect(await ownerTexts(t, "Friday closed")).toBe("hours"); // half an hours change is explained, never thanked for
    expect(await said(t)).toEqual([]);
    expect(await ownerTexts(t, "STOP")).toBe("stop");
    expect(await said(t)).toEqual([]);
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).not.toBeNull();
  });

  it("is never taken for a STOP, but asks when it mentions one, and keeps the words", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    expect(await ownerTexts(t, "Good, but could you stop sending the Monday one twice")).toBe("other");
    expect(lastText(t)).toContain("did you want these texts to stop?");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).toBeNull();
    expect(await said(t)).toEqual(["Good, but could you stop sending the Monday one twice"]);
  });

  it("a plain request to stop is still a STOP, and a refund request still a refund, with the words kept", async () => {
    const t = await createTestEnv();
    await asked(t);
    expect(await ownerTexts(t, "I want my money back")).toBe("refund");
    expect(await said(t)).toEqual(["I want my money back"]);
    const u = await createTestEnv();
    await asked(u);
    expect(await ownerTexts(u, "Stop texting me, this is no use")).toBe("stop");
    expect(await said(u)).toEqual(["Stop texting me, this is no use"]);
    expect(textsTo(u)).not.toContain(CHECKIN_THANKS);
  });
});

describe("a review draft that arrives before the answer", () => {
  it("YES and SKIP are for the draft", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    await draftArrives(t, a);
    t.clock.advance(3 * 60_000);
    expect(await ownerTexts(t, "YES")).toBe("decision");
    expect((await draft(t)).final_text).toBe((await draft(t)).draft_text);
    expect(await said(t)).toEqual([]);
  });

  it("a yes that crossed with the draft is checked, not taken as an approval", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    await draftArrives(t, a);
    t.clock.advance(20_000);
    await ownerTexts(t, "Yes");
    expect((await draft(t)).status).toBe("awaiting");
    expect(lastText(t)).toContain("Just checking: post the draft reply to Sam");
  });

  it("other words are asked about once: ANSWER keeps them for us, and the review still waits", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    await draftArrives(t, a);
    t.clock.advance(3 * 60_000);
    expect(await ownerTexts(t, "Really happy with it")).toBe("feedback");
    expect(lastText(t)).toBe(WHICH_ONE);
    expect((await draft(t)).pending_edit).toBeNull();
    // A yes to that question is no approval either.
    await ownerTexts(t, "yes");
    expect(await draft(t)).toMatchObject({ status: "awaiting" });
    expect(lastText(t)).toContain("Just checking");
    expect(await ownerTexts(t, "Answer.")).toBe("feedback");
    expect(await said(t)).toEqual(["Really happy with it"]);
    expect(await draft(t)).toMatchObject({ status: "awaiting", pending_edit: null });
    t.clock.advance(3 * 60_000);
    await ownerTexts(t, "YES");
    expect((await draft(t)).final_text).toBe((await draft(t)).draft_text);
  });

  it("REVIEW reads their words back as the reply, and posts them only on YES", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    await draftArrives(t, a);
    t.clock.advance(3 * 60_000);
    await ownerTexts(t, "Thanks Sam, great working with you");
    expect(await ownerTexts(t, "review")).toBe("decision");
    expect(lastText(t)).toContain(`I'll post this as your reply to Sam O.: "Thanks Sam, great working with you"`);
    expect((await draft(t)).status).toBe("awaiting");
    t.clock.advance(2 * 60_000);
    await ownerTexts(t, "YES");
    expect((await draft(t)).final_text).toBe("Thanks Sam, great working with you");
    expect(await said(t)).toEqual([]);
  });

  it("asks which only once, and not about words that are plainly for the review", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    await draftArrives(t, a);
    t.clock.advance(3 * 60_000);
    expect(await ownerTexts(t, "make it shorter")).toBe("decision");
    expect(await ownerTexts(t, "Reply: Cheers Sam, any time")).toBe("decision");
    await ownerTexts(t, "NO"); // back to the draft
    await ownerTexts(t, "Best plumber app around");
    expect(lastText(t)).toBe(WHICH_ONE);
    expect(await ownerTexts(t, "Thanks Sam, see you next year")).toBe("decision");
    expect(lastText(t)).toContain("I'll post this as your reply");
  });

  it("a day later, words are for the review without asking", async () => {
    const t = await createTestEnv();
    const a = await asked(t);
    t.clock.advance(25 * HOUR);
    await draftArrives(t, a);
    t.clock.advance(3 * 60_000);
    expect(await ownerTexts(t, "Thanks Sam, great working with you")).toBe("decision");
    expect(lastText(t)).toContain("I'll post this as your reply");
  });
});

it("the texting registration, the box on the form and the terms all name the question", async () => {
  const { smsConsentText } = await import("../src/services/onboarding.js");
  const { termsPage } = await import("../src/web/legal.js");
  const { siteFacts } = await import("../src/web/site/routes.js");
  const t = await createTestEnv();
  const r = textingRegistration({ base: "https://pilot.test", supportEmail: "help@pilot.test", line: "+15555550100", calls: false });
  expect(r.description).toContain("one question about how the service is working for them");
  expect(smsConsentText(false)).toContain("a question about how it's working for you");
  expect(termsPage(siteFacts(t.ctx)).value.replace(/&#39;/g, "'")).toContain("a question about how it's working for you");
});
