import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { CHECKIN_TEXT } from "../src/services/feedback.js";
import { type OutboundKind, sendToOwner } from "../src/services/messaging.js";
import { sendOptInPrompt } from "../src/services/onboarding.js";
import { requireAccount } from "../src/services/accounts.js";
import type { InboundSms, StarRating } from "../src/adapters/types.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

/** Whole conversations with an owner who is driving, dictating, or answering something else. */
const MINUTE = 60_000;
const DRAFT = "Thanks so much, Ann! We're glad we could help. - Maria";

async function setup(opts: { env?: Record<string, string> } = {}) {
  const t = await createTestEnv(opts.env);
  const a = await createActiveAccount(t);
  t.mocks.google.profile.regularHours = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));
  const says = async (text: string, media?: InboundSms["media"], after = 2 * MINUTE) => {
    t.clock.advance(after);
    return ownerTexts(t, text, media ? { media } : {});
  };
  return { t, a, says };
}
async function review(t: TestEnv, accountId: string, who = "Ann Adams", stars: StarRating = 5, comment = "Fixed our leak fast.") {
  const r = t.mocks.google.addReview({ reviewerName: who, starRating: stars, comment, createTime: t.clock.now() });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  return r;
}
let n = 0;
function photo(t: TestEnv, type = "image/jpeg") {
  const url = `https://media.telnyx.example/texts-${n++}`;
  t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: type });
  return { url, contentType: type };
}
const posted = (t: TestEnv) => t.mocks.google.replies.map((r) => r.comment);
const captions = (t: TestEnv) => t.mocks.google.posts.map((p) => p.summary);
const tell = async (t: TestEnv, accountId: string, kind: OutboundKind, body: string) => {
  t.clock.advance(MINUTE);
  await sendToOwner(t.ctx, await requireAccount(t.ctx, accountId), { kind, body });
  await drain(t.ctx);
};
const later = async (t: TestEnv, ms: number) => {
  t.clock.advance(ms);
  await drain(t.ctx);
};

describe("asking to leave in a sentence", () => {
  it("cancels before the charge, whatever is waiting, and never reads it back as a reply", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    expect(await says("I want to cancel my trial please")).toBe("stop");
    expect(lastText(t)).toContain("Your account will be cancelled");
    expect((await requireAccount(t.ctx, a.id)).offboard_at).not.toBeNull();
    expect(posted(t)).toEqual([]);
  });

  it("asks what 'cancel it' means, says how to cancel, and keeps the draft", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    expect(await says("cancel it")).toBe("aside");
    expect(lastText(t)).toBe("Which one? To skip Ann A.'s review, reply SKIP. To cancel Profile Pilot itself, reply CANCEL.");
    await says("how do I cancel?");
    expect(lastText(t)).toContain("to cancel, reply CANCEL");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).toBeNull();
    await says("yes"); // to what? They were just told how to cancel
    expect(posted(t)).toEqual([]);
    await says("yes");
    expect(posted(t)).toEqual([DRAFT]);
  });
});

describe("texts meant for us with a draft waiting", () => {
  it.each(["who is this", "not now im driving", "thanks", "this is fake", "??", "how much is this", "wait"])("%s: answered, not read back, and an 'ok' to the answer posts nothing", async (x) => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    expect(await says(x)).toBe("aside");
    expect(lastText(t)).not.toContain("I'll post this as your reply");
    await says("ok");
    expect(posted(t)).toEqual([]);
    expect(lastText(t)).toBe("Just checking: post the draft reply to Ann A.'s review? Reply YES to post it.");
    await says("yes");
    expect(posted(t)).toEqual([DRAFT]);
  });

  it("'what did they say' shows the review again; 'POST: thanks' still posts a one-word reply", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    const first = lastText(t);
    await says("what did they say?");
    expect(lastText(t)).toBe(first);
    await says("POST: Thanks");
    expect(lastText(t)).toContain('I\'ll post this as your reply to Ann A.: "Thanks"');
    await says("yes");
    expect(posted(t)).toEqual(["Thanks"]);
  });

  it("a phone in driving mode gets no answer and changes nothing", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    const before = textsTo(t).length;
    expect(await says("I'm driving with Do Not Disturb While Driving turned on. I'll see your message when I get where I'm going.")).toBe("other");
    expect(textsTo(t)).toHaveLength(before);
    await says("yes");
    expect(posted(t)).toEqual([DRAFT]);
  });

  it("words that hardly sound like a reply need a plain YES, straight after they were read back", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await says("she never paid me");
    expect(lastText(t)).toContain("If you were texting me and not Ann A., reply NO");
    await says("ok");
    expect(posted(t)).toEqual([]);
    expect(lastText(t)).toContain('put "she never paid me" on Google, for everyone to read');
    // Something else in between: even a YES isn't plainly about those words any more.
    await tell(t, a.id, "photo_posted", "Posted your photo to Google.");
    await says("yes");
    expect(posted(t)).toEqual([]);
    await says("yes");
    expect(posted(t)).toEqual(["she never paid me"]);
  });

  it("warns when their words greet the customer from the review before", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await says("yes");
    await review(t, a.id, "Bob Kerr", 5, "Good work, Mike was great");
    await says("Thanks Ann! Loved working with you");
    expect(lastText(t)).toContain("Check the name first: this is Bob K.'s review.");
    await says("Thanks Bob, Mike says hi");
    expect(lastText(t)).not.toContain("Check the name");
    await says("yes for Ann");
    expect(lastText(t)).toContain("The one waiting right now is Bob K.'s review, not Ann's.");
    await says("skip Bob");
    expect(lastText(t)).toContain("OK, skipped");
    expect(posted(t)).toHaveLength(1);
  });

  it("'undo' after a YES says where to take it down", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await says("yes");
    await says("wait take that down");
    expect(lastText(t)).toContain("Your reply to Ann A.'s review has already gone to Google");
  });

  it("a change asked for after some chat was read back is made to the draft, not to the chat", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await says("on my way");
    await says("make it shorter");
    expect(lastText(t)).toContain(`Here's the new version: "${DRAFT} (make it shorter)"`);
    await says("yes");
    expect(posted(t)).toEqual([`${DRAFT} (make it shorter)`]);
    await says("did it post?");
    expect(lastText(t)).toContain("The last thing I sent to Google was your reply to Ann A.'s review, on Dec 2");
  });

  it("a complaint about lawyers, or a threat, comes with a word of care", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id, "Bob Kerr", 1, "Flooded my kitchen. My lawyer will be in touch.");
    expect(lastText(t)).toContain("Think about asking your insurer or a lawyer before you reply.");
    await says("skip");
    await review(t, a.id, "Rob Roe", 1, "I know where you live. Watch your back.");
    expect(lastText(t)).toContain("This one reads like a threat.");
    await says("skip");
    await review(t, a.id, "Sue Court", 2, "Sue here. Slow to call back, over on Elm Court.");
    expect(lastText(t)).not.toContain("lawyer");
  });
});

describe("two answers in one text", () => {
  it("'YES. closed Friday' posts the draft and asks about Friday", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    expect(await says("YES. closed Friday")).toBe("hours");
    expect(posted(t)).toEqual([DRAFT]);
    expect(lastText(t)).toContain("Closed Friday, Dec 4. Post this to Google?");
    expect(t.mocks.google.specialHoursUpdates).toHaveLength(0);
  });

  it("'yes closed Friday' and 'ok closed Friday' only ask about Friday: the yes may be part of the sentence", async () => {
    for (const x of ["yes closed Friday", "ok, closed Friday"]) {
      const { t, a, says } = await setup();
      await review(t, a.id);
      await says(x);
      expect(posted(t)).toEqual([]);
      expect(lastText(t)).toContain("We'll come back to your review draft after.");
    }
  });
});

describe("with an hours question on top of a draft", () => {
  it.each(["??", "\u{2764}\u{FE0F}", "who is this", "thanks"])("%s is answered about the hours, and YES changes the hours", async (x) => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await says("closed Friday");
    await says(x);
    expect(lastText(t)).toContain("Still waiting: closed Friday, Dec 4. YES puts that on Google");
    await says("yes");
    expect([posted(t).length, t.mocks.google.specialHoursUpdates.length]).toEqual([0, 1]);
  });
});

describe("a review that arrives right after the check-in question", () => {
  async function asked() {
    const s = await setup();
    const messageId = await sendToOwner(s.t.ctx, s.a, { kind: "feedback_ask", body: CHECKIN_TEXT });
    await s.t.ctx.db.query(`INSERT INTO owner_feedback (account_id, kind, asked_at, message_id) VALUES ($1, 'checkin', $2, $3)`, [s.a.id, s.t.clock.now(), messageId]);
    await drain(s.t.ctx);
    s.t.clock.advance(5000);
    return s;
  }

  it("a quick YES is checked once, not over and over", async () => {
    const { t, a, says } = await asked();
    await review(t, a.id);
    await says("yes", undefined, 20_000);
    expect(lastText(t)).toContain("Just checking");
    await says("yes", undefined, 20_000);
    expect(posted(t)).toEqual([DRAFT]);
  });

  it("their words, once sorted out as the reply, take the YES from an hours question further up", async () => {
    const { t, a, says } = await asked();
    await review(t, a.id);
    await says("closed Friday");
    await says("Always a pleasure");
    expect(lastText(t)).toContain("Text REVIEW or ANSWER");
    await says("REVIEW");
    expect(lastText(t)).toContain("I'll post this as your reply to Ann A.");
    await says("YES");
    expect([posted(t), t.mocks.google.specialHoursUpdates.length]).toEqual([["Always a pleasure"], 0]);
  });
});

describe("answers that come late", () => {
  it("a YES four days on brings the draft back, and own words are read back", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await later(t, 4 * DAY);
    await says("Yes");
    expect(posted(t)).toEqual([]);
    expect(lastText(t)).toContain("That draft expired after 48 hours");
    await says("yes");
    expect(posted(t)).toEqual([DRAFT]);

    await review(t, a.id, "Bob Kerr");
    await later(t, 4 * DAY);
    await says("Thanks Bob, call us any time");
    expect(lastText(t)).toContain('I\'ll post this as your reply to Bob K.: "Thanks Bob, call us any time"');
    await says("yes");
    expect(posted(t)[1]).toBe("Thanks Bob, call us any time");
  });

  it("NO, then the words they'd rather say", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id, "Cid Clark", 3, "meh");
    await says("no");
    await says("thanks that's all for today");
    expect(lastText(t)).not.toContain("I'll post this");
    await says("Sorry to hear that Cid, give me a call");
    expect(lastText(t)).toContain("I'll post this as your reply to Cid C.");
  });

  it("a second YES or question in a day with nothing waiting isn't met with silence, up to a point", async () => {
    const { t, says } = await setup();
    await says("anything new");
    await says("YES", undefined, 10 * MINUTE);
    expect(lastText(t)).toBe("There's nothing waiting for an answer, so I haven't posted or changed anything.");
    await says("does this work on facebook", undefined, 10 * MINUTE);
    expect(lastText(t)).toContain("A person will read it and email you.");
    for (let i = 0; i < 10; i++) await says("does this work on facebook", undefined, 10 * MINUTE);
    expect(textsTo(t).length).toBeLessThanOrEqual(4);
  });
});

describe("photos", () => {
  it("'wrong photo' within the minute stops it, with a draft waiting or not", async () => {
    const { t, a, says } = await setup();
    for (const x of ["oops wrong photo", "no"]) {
      await says("", [photo(t)]);
      await says(x, undefined, 10_000);
      expect(lastText(t)).toBe("OK, I haven't posted that photo. Send the right one any time.");
      await later(t, 5 * MINUTE);
    }
    await review(t, a.id);
    await says("", [photo(t)]);
    await says("dont post that photo", undefined, 10_000);
    await later(t, 5 * MINUTE);
    expect([captions(t), t.mocks.google.media.length]).toEqual([[], 0]);
    // A bare no is for the question.
    await says("", [photo(t)]);
    await says("no", undefined, 10_000);
    expect(lastText(t)).toContain("OK, skipped");
    await later(t, 5 * MINUTE);
    expect(captions(t)).toHaveLength(1);
    await says("wrong picture");
    expect(lastText(t)).toContain("That photo is already on your Google profile");
  });

  it("a photo that says not to post it isn't posted", async () => {
    const { t, says } = await setup();
    await says("don't post this one, just for you", [photo(t)]);
    expect(lastText(t)).toContain("OK, I haven't posted that photo.");
    await says("post this tomorrow", [photo(t)]);
    expect(lastText(t)).toContain("I can't keep a photo for later");
    await later(t, HOUR);
    expect(captions(t)).toEqual([]);
  });

  it("small talk after a photo isn't its caption", async () => {
    const { t, a, says } = await setup();
    await says("", [photo(t)]);
    await says("who is this", undefined, 10_000);
    await later(t, 2 * MINUTE);
    expect(captions(t)).toEqual(["Another job done right by Rivera Plumbing."]);
    await review(t, a.id);
    await says("", [photo(t)]);
    await says("Thanks Ann, enjoy the new sink", undefined, 10_000);
    expect(lastText(t)).toContain("I'll post this as your reply to Ann A.");
    await later(t, 2 * MINUTE);
    expect(captions(t)[1]).toBe("Another job done right by Rivera Plumbing.");
  });

  it("a YES or 'closed Friday' sent with a photo isn't lost in the caption", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await says("YES", [photo(t)]);
    expect(captions(t)).toEqual(["Another job done right by Rivera Plumbing."]);
    expect(posted(t)).toEqual([]);
    expect(textsTo(t).some((x) => x.includes('If "YES" was your answer to my last question, text it again on its own.'))).toBe(true);
    await says("closed Friday", [photo(t)]);
    expect(textsTo(t).some((x) => x.startsWith("Closed Friday, Dec 4. Post this to Google?"))).toBe(true);
  });

  it("a video with words gets an answer, and its words aren't a reply", async () => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await says("check out this boiler", [photo(t, "video/mp4")]);
    expect(lastText(t)).toContain("I can only post photos, not videos");
    await says("finished kitchen", [photo(t), photo(t, "video/mp4")]);
    expect(textsTo(t)).toContain("I can only post photos, so the video with it isn't going up.");
    expect(captions(t)).toHaveLength(1);
  });
});

describe("answers to texts about something else", () => {
  it("'on my way' after a missed call: the caller can't see it, and the number again", async () => {
    const { t, a, says } = await setup({ env: { CALLS_TIER_ENABLED: "true" } });
    await review(t, a.id);
    await t.ctx.db.query(`INSERT INTO calls (account_id, call_control_id, caller, status, step, started_at, alerted_at) VALUES ($1, 'c1', '+15125550199', 'processed', 'name', $2, $2)`, [a.id, t.clock.now()]);
    await tell(t, a.id, "missed_call", "URGENT. Missed call from Dana, (512) 555-0199: Burst pipe.\n\nCall back: (512) 555-0199");
    await says("on my way");
    expect(lastText(t)).toContain("That only came to me. The caller can't see it, and I never text your customers. Call or text them at (512) 555-0199.");
    await says("tell her I'll be there at 5");
    expect(lastText(t)).toContain("That only came to me.");
    await says("Thanks Ann, great working with you");
    expect(lastText(t)).toContain("I'll post this as your reply to Ann A.");
    expect(posted(t)).toEqual([]);
  });

  it.each(["missed_call", "trial_ending", "payment_failed"] as const)("a YES right after %s doesn't post the draft further up", async (kind) => {
    const { t, a, says } = await setup();
    await review(t, a.id);
    await tell(t, a.id, kind, "Something about a call or the card.");
    await says("Yes");
    expect(posted(t)).toEqual([]);
    expect(lastText(t)).toContain("Just checking");
  });
});

describe("the first texts", () => {
  async function unconfirmed() {
    const { t, a, says } = await setup();
    t.mocks.google.addReview({ reviewerName: "Ann Adams", starRating: 5, comment: "Great", createTime: t.clock.now() });
    await t.ctx.db.query(`UPDATE accounts SET sms_opt_in_at = NULL, status = 'pending', sms_consent_at = $1 WHERE id = $2`, [t.clock.now(), a.id]);
    await sendOptInPrompt(t.ctx, await requireAccount(t.ctx, a.id));
    await drain(t.ctx);
    return { t, a, says };
  }

  it("a YES sent twice turns the texts on and posts nothing", async () => {
    const { t, says } = await unconfirmed();
    await says("YES");
    await says("YES", undefined, 5000);
    expect(posted(t)).toEqual([]);
    expect(lastText(t)).toContain("Just checking");
    await says("yes");
    expect(posted(t)).toHaveLength(1);
  });

  it("a no is taken for an answer, once", async () => {
    const { t, says } = await unconfirmed();
    await says("no thanks");
    expect(lastText(t)).toBe("Profile Pilot: OK, no texts then. If you change your mind, reply YES. To close your account as well, reply STOP.");
    const before = textsTo(t).length;
    await says("not interested");
    expect(textsTo(t)).toHaveLength(before);
    expect(await says("yes")).toBe("opt_in");
  });

  it("a stranger's phone: 'wrong number' stops everything", async () => {
    const { t, says } = await unconfirmed();
    expect(await says("wrong number")).toBe("stop");
    const before = textsTo(t).length;
    await says("who is this");
    expect(textsTo(t)).toHaveLength(before);
  });
});
