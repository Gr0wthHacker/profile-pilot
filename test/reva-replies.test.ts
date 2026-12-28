import { describe, expect, it } from "vitest";
import type { StarRating } from "../src/adapters/types.js";
import { asideOf, isAutoReply, maybeForCustomer } from "../src/lib/owner-talk.js";
import { changeRequest, isStopPhrase, mentionsOptOut, noticeAnswer } from "../src/lib/replies.js";
import { DAY } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { requireAccount } from "../src/services/accounts.js";
import { sendToOwner } from "../src/services/messaging.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, textsTo } from "./helpers.js";
import { REPLIES } from "./reva-replies.js";

/** A draft is waiting, and the owner types their own words for the customer instead. */
async function waiting(stars: StarRating = 5) {
  const t = await createTestEnv();
  const a = await createActiveAccount(t);
  const review = async () => {
    const r = t.mocks.google.addReview({ reviewerName: "Ann Adams", starRating: stars, comment: "Fixed our leak fast.", createTime: t.clock.now() });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    t.clock.advance(3 * 60_000);
  };
  const pending = async () => (await t.ctx.db.query<{ pending_edit: string | null }>(`SELECT pending_edit FROM review_drafts`)).rows[0]?.pending_edit;
  return { t, a, review, pending };
}

/** Replies whose first words mean something else to us. The answer has to say how to get them posted, or show what they'd get. */
const SAYS_HOW = /starting with POST:|text: POST:|Here's the new version|text the whole reply you'd like/;
const KNOWN = ["Yes ma'am, thank you", "Sorry I'm driving, I'll call when I stop"]; // a yes to the draft they read, and what phones send by themselves

describe("an owner's own reply is never lost", () => {
  it("reads every one of them back, or says how to get it posted, and closes no account", async () => {
    const { t, a, review, pending } = await waiting();
    await review();
    const lost: string[] = [];
    for (const x of REPLIES.filter((r) => !KNOWN.includes(r))) {
      await t.ctx.db.query(`UPDATE review_drafts SET pending_edit = NULL, pending_edit_at = NULL`);
      for (const table of ["rate_events", "messages"]) await t.ctx.db.query(`DELETE FROM ${table}`); // so many would pass a day's limit
      // As if the draft had just been texted: what they answer is always the draft.
      await sendToOwner(t.ctx, a, { kind: "review_prompt", body: "Draft. Reply YES to post it." });
      await drain(t.ctx);
      t.clock.advance(20_000);
      const before = textsTo(t).length;
      await ownerTexts(t, x);
      const said = textsTo(t).length > before ? lastText(t) : "(silence)";
      if ((await pending()) !== x && !SAYS_HOW.test(said)) lost.push(`${x} => ${said}`);
      expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at, x).toBeNull();
    }
    expect(lost).toEqual([]);
    expect(t.mocks.google.replies).toEqual([]);
  }, 120_000);

  it.each(["Please call me", "We never worked for this person", "I will call you later", "My bad", "Thank you", "We are closed Sundays but always answer the phone", "Never contact us again", "You can cancel any time", "It was my pleasure"])("POST: %s", async (x) => {
    const { review, t, pending } = await waiting();
    await review();
    await ownerTexts(t, `POST: ${x}`);
    expect(await pending()).toBe(x);
  });

  it("an answer to a customer isn't the answer to 'your profile changed'", async () => {
    const { t, a, review, pending } = await waiting();
    await sendToOwner(t.ctx, a, { kind: "profile_changed", body: "Your Google profile changed: the phone number. If that was you, all good." });
    await drain(t.ctx);
    await review();
    await ownerTexts(t, "It was our pleasure!");
    expect(await pending()).toBe("It was our pleasure!");
    await ownerTexts(t, "We didn't do that");
    expect(noticeAnswer("it was my wife")).toBe("mine");
  });

  it("a thanks and open hours for a customer stay one reply", async () => {
    const { review, t, pending } = await waiting();
    await review();
    await ownerTexts(t, "Thanks. We're open Saturday if you need us");
    expect(await pending()).toBe("Thanks. We're open Saturday if you need us");
  });
});

describe("what still counts as asking to leave", () => {
  it.each(["don't text me again", "do not contact me", "never message us again", "leave me alone", "cancel today please", "yes cancel", "no cancel my account"])("leaves: %s", (x) => expect(isStopPhrase(x)).toBe(true));
  it.each(["Never contact us again", "please do not contact us again"])("asks first: %s", (x) => expect([isStopPhrase(x), mentionsOptOut(x)]).toEqual([false, true]));
  it.each(["no, cancel", "No cancel", "wait cancel", "cancel for today", "no cancel that please"])("asks which: %s", (x) => expect([isStopPhrase(x), asideOf(x)]).toEqual([false, "cancel_which"]));

  it("'no, cancel' to a question about hours keeps the account", async () => {
    const { t, a } = await waiting();
    t.mocks.google.profile.regularHours = [{ openDay: "FRIDAY", openTime: { hours: 8 }, closeDay: "FRIDAY", closeTime: { hours: 17 } }];
    await ownerTexts(t, "closed Friday");
    t.clock.advance(60_000);
    await ownerTexts(t, "No, cancel");
    expect(lastText(t)).toContain("Which one? To leave your hours as they are, reply NO.");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).toBeNull();
  });

  it("'never contact us again' with nothing waiting is asked about", async () => {
    const { t, a } = await waiting();
    await ownerTexts(t, "Do not contact us again");
    expect(lastText(t)).toContain("did you want these texts to stop?");
    expect((await requireAccount(t.ctx, a.id)).offboard_at).toBeNull();
    t.clock.advance(DAY);
  });
});

it("phones answering by themselves, and people who only sound like one", () => {
  for (const x of ["I'm driving with Driving Focus turned on. I'll see your message when I get where I'm going.", "My work focus is on.", "I'm in Sleep Focus mode", "We're currently out of the office and will be back Monday"]) expect(isAutoReply(x), x).toBe(true);
  for (const x of ["We put personal focus on every job, thank you", "Our work focus is on quality, thanks Ann", "Sorry, I was out of the office and just got back to this"]) expect(isAutoReply(x), x).toBe(false);
});

it("a change to the draft, and words that only start like one", () => {
  for (const x of ["use our full business name", "use my name", "change your wording a bit", "don't mention the price", "fix it so it's shorter"]) expect(changeRequest(x), x).toBe(x);
  for (const x of ["Use our emergency line any time", "Change your filter every 90 days", "Don't mention it Ann!", "Fix it right the first time"]) expect(changeRequest(x), x).toBeNull();
  for (const x of ["how do I report this", "can I report this review"]) expect(maybeForCustomer(x, "fake")).toBe(false);
});
