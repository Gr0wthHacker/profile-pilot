import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleApiError } from "../src/adapters/google-live.js";
import type { BillingEvent, InboundSms } from "../src/adapters/types.js";
import { draftProblems } from "../src/lib/draft-check.js";
import { createPgDb } from "../src/db/db.js";
import { asideOf } from "../src/lib/owner-talk.js";
import { isNo, isSkip } from "../src/lib/replies.js";
import { DAY } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent, reconcileWithStripe } from "../src/services/billing.js";
import { createActiveAccount, createFreshDatabase, createTestEnv, drain, fakeJpeg, lastText, ownerTexts, realPg, type TestEnv } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());
const MINUTE = 60_000;
const away = () => new GoogleApiError(503, "away", "test");

describe("an owner who changes their mind while Google isn't answering", () => {
  async function approved() {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Ann Adams", starRating: 5, comment: "Fixed our leak fast.", createTime: t.clock.now() });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    t.clock.advance(3 * MINUTE);
    const google = vi.spyOn(t.mocks.google, "updateReply").mockRejectedValue(away());
    await ownerTexts(t, "yes");
    t.clock.advance(MINUTE);
    return { t, a, google };
  }

  it.each(["don't post that", "take that down", "no", "don't post it"])("'%s' stops the reply they approved, and asks about the review again", async (x) => {
    const { t, google } = await approved();
    await ownerTexts(t, "did it post?");
    expect(lastText(t)).toBe("Not yet: your reply to Ann A.'s review is still on its way to Google. I'll text you when it's up.");
    const said = vi.spyOn(t.mocks.sms, "send");
    await ownerTexts(t, x);
    expect(said.mock.calls.map((c) => c[0].text).join("\n")).toContain("OK, I've stopped your reply to Ann A.'s review. Google wasn't answering when I tried it");
    expect(lastText(t)).toContain("Reply YES to post it");
    google.mockRestore();
    t.clock.advance(DAY / 4);
    await drain(t.ctx);
    expect(t.mocks.google.replies).toEqual([]);
    await ownerTexts(t, "yes");
    expect(t.mocks.google.replies).toHaveLength(1); // once, though the job from before is still there
  });

  it("stops a photo that is waiting too, and doesn't say it is on Google already", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/reva-1";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    const google = vi.spyOn(t.mocks.google, "createMedia").mockRejectedValue(away());
    await ownerTexts(t, "new water heater", { media: [{ url, contentType: "image/jpeg" }] });
    for (let i = 0; i < 8; i++) { t.clock.advance(5 * MINUTE); await drain(t.ctx); }
    expect(lastText(t)).toContain("Posting to Google isn't working right now");
    await ownerTexts(t, "wrong photo");
    expect(lastText(t)).toContain("OK, I've stopped that photo. Google wasn't answering when I tried it");
    google.mockRestore();
    t.clock.advance(DAY / 4);
    await drain(t.ctx);
    expect(t.mocks.google.posts).toEqual([]);
  });
});

describe("after 'cancel it'", () => {
  async function asked(draft: boolean, x = "cancel it") {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    if (draft) {
      const r = t.mocks.google.addReview({ reviewerName: "Ann Adams", starRating: 5, comment: "Fixed our leak fast.", createTime: t.clock.now() });
      await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
      await drain(t.ctx);
    }
    t.clock.advance(3 * MINUTE);
    await ownerTexts(t, x);
    t.clock.advance(MINUTE);
    return { t, a };
  }

  it.each(["yes", "Yes please", "my account", "the account", "both"])("'%s' posts nothing and says how to cancel", async (x) => {
    for (const draft of [true, false]) {
      const { t } = await asked(draft);
      expect(lastText(t)).toContain(draft ? "Which one?" : "do you want to cancel your account?");
      await ownerTexts(t, x);
      expect(t.mocks.google.replies).toEqual([]);
      expect(lastText(t)).toContain("To cancel Profile Pilot, reply with just the word CANCEL.");
    }
  });

  it("'the review' skips the review, and the account stays", async () => {
    const { t, a } = await asked(true);
    await ownerTexts(t, "the review");
    expect((await t.ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts`)).rows[0]!.status).toBe("skipped");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).toBeNull();
  });

  it("a yes to 'how do I cancel' isn't a yes to the draft", async () => {
    const { t } = await asked(true, "how do I cancel?");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.replies).toEqual([]);
    expect(lastText(t)).toContain("Just checking: post the draft reply");
  });
});

it("a draft may thank someone for updating their review, and not ask for it", () => {
  const check = (reply: string) => draftProblems({ reply, reviewText: "UPDATE: they came back and fixed it.", starRating: 5, maxChars: 320 });
  for (const x of ["Thank you for updating your review, Ann!", "Thanks for taking the time to update your review.", "We appreciate you updating your review."]) expect(check(x), x).toEqual([]);
  for (const x of ["Please update your review.", "Would you consider changing your rating?"]) expect(check(x), x).toEqual(["asks_to_change"]);
});

describe("a photo just sent goes up without a second look, so any 'no' stops it", () => {
  async function sent(x: string) {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/reva-no";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    await ownerTexts(t, "", { media: [{ url, contentType: "image/jpeg" }] });
    t.clock.advance(15_000);
    await ownerTexts(t, x);
    const said = lastText(t);
    t.clock.advance(3 * MINUTE);
    await drain(t.ctx);
    return { said, posts: t.mocks.google.posts.length };
  }
  it.each(["actually no", "not that photo", "use the other photo", "never mind, cancel", "cancel the post", "Cancel my post please", "actually don't post it", "I sent the wrong photo"])("%s", async (x) => {
    expect(await sent(x)).toEqual({ said: "OK, I haven't posted that photo. Send the right one any time.", posts: 0 });
  });
  it.each(["wait", "hold on", "hold off on that", "not yet", "can you post it tomorrow", "Post it later"])("%s", async (x) => {
    expect(await sent(x)).toEqual({ said: "I can't keep a photo for later, so I haven't posted it. Send it again when you want it on Google.", posts: 0 });
  });
  it.each(["new sink", "not now im driving", "wait till you see the before", "the other side of the deck", "can you cancel the review"])("still posted: %s", async (x) => {
    expect((await sent(x)).posts).toBe(1);
  });
});

it("asks what to cancel when they name a review or their hours, rather than telling them how to leave", () => {
  for (const x of ["can I cancel the review", "how do I cancel the hours change", "cancel the reply", "can we cancel the closed Friday"]) expect(asideOf(x), x).toBe("cancel_which");
  for (const x of ["how do I cancel", "can I cancel this", "can I cancel any time"]) expect(asideOf(x), x).toBe("cancel_how");
  for (const x of ["actually no", "Actually, don't post that", "wait no"]) expect(isNo(x), x).toBe(true);
  for (const x of ["Sorry no one called you back", "oh no", "Actually no job is too small", "We had to cancel the open house, sorry"]) expect([isNo(x), isSkip(x), asideOf(x)], x).toEqual([false, false, null]);
});

it("a photo that came with others: says so when one of them is on Google already", async () => {
  const t = await createTestEnv();
  await createActiveAccount(t);
  const media: InboundSms["media"] = [0, 1].map((i) => ({ url: `https://media.telnyx.example/reva-two-${i}`, contentType: "image/jpeg" }));
  for (const m of media) t.mocks.sms.media.set(m.url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
  await ownerTexts(t, "new deck", { media });
  expect(t.mocks.google.posts).toHaveLength(1);
  t.clock.advance(3000);
  await ownerTexts(t, "oops wrong photo");
  expect(lastText(t)).toContain("at least one is already on your Google profile");
});

describe("the daily comparison with Stripe", () => {
  type Updated = Extract<BillingEvent, { type: "subscription_updated" }>;
  const at = (t: TestEnv, days: number) => new Date(t.clock.now().getTime() + days * DAY);
  const news = (t: TestEnv, over: Partial<Updated> = {}): Updated => ({ type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, startedAt: at(t, -20), periodEnd: at(t, 10), interval: "month", plan: "pilot", priceCents: 3900, ...over });

  it("goes on with the others when one account can't be put right", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, news(t, { created: t.clock.now() }));
    t.clock.advance(1000);
    // Two checkouts of the same person: ending the second one fails at Stripe.
    t.mocks.billing.subscriptions = [news(t, { accountId: a.id, subscriptionId: "sub_twice" }), news(t, { priceCents: 5900, plan: "pilot" })];
    vi.spyOn(t.mocks.billing, "cancelSubscription").mockRejectedValue(new Error("Stripe is away"));
    await expect(reconcileWithStripe(t.ctx)).rejects.toThrow("Stripe is away"); // the job tries again
    expect((await requireAccount(t.ctx, a.id)).price_cents).toBe(5900);
  });

  it("says nothing about other things sold from the same Stripe account, nor about someone who closed meanwhile", async () => {
    const t = await createTestEnv();
    t.mocks.billing.subscriptions = [
      ...Array.from({ length: 20 }, (_, i) => news(t, { customerId: `cus_other_${i}`, subscriptionId: `sub_other_${i}`, plan: undefined, accountId: undefined })),
      news(t, { customerId: "cus_gone", subscriptionId: "sub_gone", accountId: "3f2b8c1e-0000-4000-8000-000000000000" }),
    ];
    t.mocks.billing.live.set("sub_gone", { status: "canceled", trialEnd: null, lastPayment: null });
    expect(await reconcileWithStripe(t.ctx)).toEqual({ looked: 21, missed: 0 });
    expect(t.mocks.alerts.sent).toEqual([]);
    t.mocks.billing.live.set("sub_gone", { status: "active", trialEnd: null, lastPayment: null });
    await reconcileWithStripe(t.ctx);
    expect(t.mocks.alerts.sent.map((x) => x.title)).toEqual(["Stripe is charging someone who has no account here"]);
  });
});

it.runIf(realPg)("a transaction may wait longer for its answers than the app's queries do, and only that one", async () => {
  const db = createPgDb(await createFreshDatabase(), { max: 1, answerWithinMs: 200 });
  try {
    await db.tx(async (t) => t.query(`SELECT pg_sleep(0.5)`), { answerWithinMs: 5000 });
    await expect(db.query(`SELECT pg_sleep(0.5)`)).rejects.toThrow("Query read timeout");
    await expect(db.tx(async (t) => t.query(`SELECT pg_sleep(0.5)`))).rejects.toThrow("Query read timeout");
  } finally {
    await db.close();
  }
});
