import { describe, expect, it } from "vitest";
import { GoogleApiError } from "../src/adapters/google-live.js";
import type { GoogleHoursPeriod, GoogleSpecialHours } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { mergeSpecialHours } from "../src/services/hours.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, peer, realPg, type TestEnv, textsTo } from "./helpers.js";

const WEEKDAYS: GoogleHoursPeriod[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));
const d = (month: number, day: number, year = 2026) => ({ year, month, day });
const closed = (month: number, day: number, year = 2026): GoogleSpecialHours => ({ startDate: d(month, day, year), closed: true });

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
const consents = async (t: TestEnv) => (await t.ctx.db.query<{ text_shown: string; source: string }>(`SELECT text_shown, source FROM consent_records WHERE kind = 'hours_edit'`)).rows;
const status = async (t: TestEnv) => (await t.ctx.db.query<{ status: string }>(`SELECT status FROM hours_requests ORDER BY created_at DESC LIMIT 1`)).rows[0]?.status;
async function pass(t: TestEnv, ms: number, step = HOUR) {
  for (let done = 0; done < ms; done += step) {
    t.clock.advance(Math.min(step, ms - done));
    await drain(t.ctx);
  }
}

describe("changing hours by text", () => {
  it("reads back the real date, changes nothing until YES, and records the exact consent", async () => {
    const { t } = await setup();
    expect(await ownerTexts(t, "closed Friday")).toBe("hours");
    const question = "Closed Friday, Dec 4. Post this to Google? Reply YES, or NO to leave your hours as they are.";
    expect(textsTo(t)).toEqual([question]);
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);

    await ownerTexts(t, "YES");
    expect(t.mocks.google.specialHoursUpdates).toEqual([[closed(12, 4)]]);
    expect(lastText(t)).toBe("Sent to Google: closed Friday, Dec 4. It usually shows within 10 minutes. To undo it, text: open Dec 4.");
    const c = await consents(t);
    expect(c).toHaveLength(1);
    expect(c[0]!.text_shown).toBe(question);
    expect(c[0]!.source).toMatch(/^message:/);
  });

  it("NO, and no answer in 48 hours, change nothing", async () => {
    const { t } = await setup();
    await ownerTexts(t, "closed Dec 25");
    await ownerTexts(t, "no");
    expect(lastText(t)).toBe("OK, your hours on Google stay as they are.");
    await ownerTexts(t, "closed Dec 25");
    t.clock.advance(48 * HOUR);
    await ownerTexts(t, "yes");
    expect(lastText(t)).toBe("That question about your hours ran out, so nothing was changed. Text me the days again if you still want it.");
    await ownerTexts(t, "yes");
    expect(lastText(t)).toContain("Nothing is waiting on you");
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    expect(await consents(t)).toEqual([]);
  });

  it("keeps every special hour already on the profile, exactly as Google gave it", async () => {
    const { t } = await setup();
    const others: GoogleSpecialHours[] = [closed(11, 26), { startDate: d(12, 24), endDate: d(12, 24), openTime: { hours: 8 }, closeTime: { hours: 12, minutes: 30 } }, closed(1, 1, 2027)];
    t.mocks.google.profile.specialHours = structuredClone(others);
    await ownerTexts(t, "closed Dec 25 and 26");
    // The owner adds one in Google's own app before answering.
    t.mocks.google.profile.specialHours.push(closed(12, 31));
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours).toEqual([...others, closed(12, 31), closed(12, 25), closed(12, 26)]);
  });

  it("replaces both halves of a split day, says so, and posts short and late hours in Google's format", async () => {
    const { t } = await setup();
    t.mocks.google.profile.specialHours = [
      { startDate: d(12, 24), openTime: { hours: 8 }, closeTime: { hours: 11 } },
      { startDate: d(12, 24), openTime: { hours: 13 }, closeTime: { hours: 15 } },
    ];
    await ownerTexts(t, "open Dec 24 8-12");
    expect(lastText(t)).toBe("Open Thursday, Dec 24, 8 AM to noon. This replaces the special hours set for that day. Post this to Google? Reply YES, or NO to leave your hours as they are.");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours).toEqual([{ startDate: d(12, 24), endDate: d(12, 24), openTime: { hours: 8 }, closeTime: { hours: 12 } }]);
    // What it replaced isn't kept, so it doesn't offer an undo it couldn't do.
    expect(lastText(t)).toBe("Sent to Google: open Thursday, Dec 24, 8 AM to noon. It usually shows within 10 minutes. To go back to your usual hours, text: open Dec 24.");
    await ownerTexts(t, "open Dec 31 6:30pm-2am");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours[1]).toEqual({ startDate: d(12, 31), endDate: d(1, 1, 2027), openTime: { hours: 18, minutes: 30 }, closeTime: { hours: 2 } });
    await ownerTexts(t, "open Dec 30 5pm-12am");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours[2]).toEqual({ startDate: d(12, 30), endDate: d(12, 30), openTime: { hours: 17 }, closeTime: { hours: 24 } });
  });

  it("'open Friday' takes the closure off, and says when there is nothing to take off", async () => {
    const { t } = await setup();
    t.mocks.google.profile.specialHours = [closed(12, 4), closed(12, 25)];
    await ownerTexts(t, "open Friday");
    expect(lastText(t)).toBe("Back to your usual hours on Friday, Dec 4. Post this to Google? Reply YES, or NO to leave your hours as they are.");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours).toEqual([closed(12, 25)]);
    expect(lastText(t)).toBe("Sent to Google: back to your usual hours on Friday, Dec 4. It usually shows within 10 minutes.");
    await ownerTexts(t, "open Friday");
    expect(lastText(t)).toContain("You're already on your usual hours on Friday, Dec 4");
    await ownerTexts(t, "open Saturday");
    expect(lastText(t)).toBe("Saturday, Dec 5 is a day you're normally closed, so tell me the hours too, like: open Dec 5 8am-12pm.");
    await ownerTexts(t, "closed Dec 25");
    expect(lastText(t)).toBe("Google already has you closed Friday, Dec 25, so there's nothing to change.");
    // The last one off leaves an empty list, not a missing one.
    await ownerTexts(t, "open Dec 25");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.specialHoursUpdates.at(-1)).toEqual([]);
  });

  it("the undo it offers works, also on days they never open", async () => {
    const { t } = await setup();
    const undo = () => /To undo it, text: (.+)\.$/.exec(lastText(t))?.[1];
    for (const [text, back, left] of [
      ["closed Dec 24 to 26", "open Dec 24 to Dec 26", 0], // the 26th is a Saturday
      ["open Dec 24 8-12", "open Dec 24", 0],
      ["open Dec 26 8-12", "closed Dec 26", 1],
    ] as const) {
      await ownerTexts(t, text);
      await ownerTexts(t, "yes");
      expect(undo(), text).toBe(back);
      await ownerTexts(t, back);
      await ownerTexts(t, "yes");
      expect(t.mocks.google.profile.specialHours, text).toHaveLength(left);
      expect(t.mocks.google.profile.specialHours.every((p) => p.closed)).toBe(true);
    }
    await ownerTexts(t, "closed Dec 27");
    await ownerTexts(t, "yes");
    expect(undo()).toBeUndefined(); // closed on a day they're closed anyway: nothing to go back to
  });

  it("explains what Google won't take: no regular hours, marked closed, hours running into the next day's", async () => {
    const { t } = await setup();
    t.mocks.google.profile.regularHours = [];
    await ownerTexts(t, "closed Friday");
    expect(lastText(t)).toContain("no regular hours yet");
    t.mocks.google.profile.regularHours = structuredClone(WEEKDAYS);
    t.mocks.google.profile.openStatus = "CLOSED_TEMPORARILY";
    await ownerTexts(t, "closed Friday");
    expect(lastText(t)).toContain("marked temporarily closed");
    t.mocks.google.profile.openStatus = "OPEN";
    t.mocks.google.profile.specialHours = [closed(1, 1, 2027)];
    await ownerTexts(t, "open Dec 31 6pm-2am");
    expect(lastText(t)).toBe("The hours for Dec 31 run past midnight into Jan 1, and Google won't take both. Set Dec 31 to end by midnight first, like: open Dec 31 5pm-12am.");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
  });

  it("a 24 hour business can close for a day and go back", async () => {
    const { t } = await setup();
    t.mocks.google.profile.regularHours = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"].map((x) => ({ openDay: x, openTime: {}, closeDay: x, closeTime: { hours: 24 } }));
    await ownerTexts(t, "closed Christmas");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours).toEqual([closed(12, 25)]);
    await ownerTexts(t, "open Christmas");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours).toEqual([]);
    // The same week written as one long period.
    t.mocks.google.profile.regularHours = [{ openDay: "SUNDAY", openTime: {}, closeDay: "SATURDAY", closeTime: { hours: 24 } }];
    await ownerTexts(t, "open Friday");
    expect(lastText(t)).toContain("already on your usual hours");
  });

  it("uses the owner's own time zone for 'today', and drops a question whose day has passed", async () => {
    const { t, a } = await setup();
    await t.ctx.db.query(`UPDATE accounts SET timezone = 'America/Los_Angeles' WHERE id = $1`, [a.id]);
    t.clock.set(new Date("2026-12-04T06:30:00Z")); // still Thursday 10:30 p.m. in Los Angeles
    await ownerTexts(t, "closed today");
    expect(lastText(t)).toContain("Closed Thursday, Dec 3.");
    t.clock.set(new Date("2026-12-04T17:00:00Z"));
    await ownerTexts(t, "yes");
    expect(lastText(t)).toBe("That day has already passed, so I left your hours as they are.");
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    expect(await consents(t)).toEqual([]);
  });

  it("an ordinary text is not an hours command, and a half-readable one gets the how-to", async () => {
    const { t } = await setup();
    await ownerTexts(t, "Closed deals fast, thanks!");
    expect(lastText(t)).toContain("I can't help with that by text");
    await ownerTexts(t, "closed early Friday");
    expect(lastText(t)).toContain("I couldn't tell which day or times you mean. To change one day's hours");
    await ownerTexts(t, "hours");
    expect(lastText(t)).toMatch(/^To change one day's hours/);
  });

  it("a new command replaces the question that was waiting", async () => {
    const { t } = await setup();
    await ownerTexts(t, "closed Friday");
    await ownerTexts(t, "closed Dec 11");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours).toEqual([closed(12, 11)]);
    await ownerTexts(t, "closed Dec 18");
    await ownerTexts(t, "wait what");
    expect(lastText(t)).toBe("Reply YES to post this to Google: closed Friday, Dec 18. Reply NO to leave your hours alone, or text different days.");
  });
});

describe("hours when Google misbehaves", () => {
  const apiError = (code: number, reason: string) => new GoogleApiError(code, JSON.stringify({ error: { details: [{ reason }] } }), "PATCH");

  it("a refused change is explained at once and not retried", async () => {
    const { t } = await setup();
    for (const [reason, says] of [
      ["OVERLAPPED_SPECIAL_HOURS", "overlap with others on your profile"],
      ["THROTTLED", "isn't taking changes to your hours right now"],
      ["SPECIAL_HOURS_SET_WITHOUT_REGULAR_HOURS", "no regular hours yet"],
      ["SOMETHING_NEW", "Google didn't accept that change, so your hours are as they were"],
    ]) {
      await ownerTexts(t, "closed Friday");
      t.mocks.google.nextHoursError = { error: apiError(400, reason!) };
      await ownerTexts(t, "yes");
      expect(lastText(t)).toContain(says);
      expect(await status(t)).toBe("failed");
    }
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
  });

  it("a passing error is retried, and a lost response doesn't change anything twice", async () => {
    const { t } = await setup();
    await ownerTexts(t, "closed Friday");
    t.mocks.google.nextHoursError = { error: new Error("socket hang up"), after: true };
    await ownerTexts(t, "yes");
    expect(await status(t)).toBe("approved");
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(t.mocks.google.specialHoursUpdates).toHaveLength(1);
    expect(textsTo(t).filter((x) => x.startsWith("Sent to Google"))).toHaveLength(1);
  });

  it("says so when it can't reach Google to check, or loses access before posting", async () => {
    const { t, a } = await setup();
    const orig = t.mocks.google.getProfile.bind(t.mocks.google);
    t.mocks.google.getProfile = async () => {
      throw new GoogleApiError(500, "", "GET");
    };
    await ownerTexts(t, "closed Friday");
    expect(textsTo(t)).toEqual([]);
    await pass(t, 10 * 60_000, 60_000);
    expect(textsTo(t)).toEqual(["I couldn't reach Google just now, so I haven't changed your hours. Text me the days again in a little while."]);
    t.mocks.google.getProfile = orig;
    await ownerTexts(t, "closed Friday");
    await t.ctx.db.query(`UPDATE accounts SET google_access_token_enc = NULL WHERE id = $1`, [a.id]);
    t.mocks.google.grantRevoked = true;
    await ownerTexts(t, "yes");
    expect(textsTo(t).some((x) => x.startsWith("I've lost access to your Google profile, so your hours weren't changed."))).toBe(true);
    expect(await status(t)).toBe("failed");
  });

  it("looks again after an hour and tells the owner if Google isn't showing the change", async () => {
    const { t } = await setup();
    await ownerTexts(t, "closed Friday");
    await ownerTexts(t, "yes");
    t.mocks.google.shownInstead = { specialHours: [] };
    t.mocks.google.pendingFields = ["specialHours"];
    await pass(t, 2 * HOUR);
    expect(lastText(t)).toContain("Sent to Google"); // still being reviewed: nothing to say
    t.mocks.google.pendingFields = [];
    await pass(t, DAY);
    expect(lastText(t)).toBe("Google isn't showing the hours change you made (closed Friday, Dec 4). Please check it in the Google Maps app: Edit profile, then Hours.");
  });
});

describe("one YES, two questions: the last one asked wins", () => {
  it("a review draft waits, then an hours question: YES posts the hours and the text says what's next", async () => {
    const { t, a } = await setup();
    await newReview(t, a.id);
    t.clock.advance(HOUR);
    await ownerTexts(t, "closed Friday");
    expect(lastText(t)).toBe("Closed Friday, Dec 4. Post this to Google? Reply YES, or NO to leave your hours as they are. We'll come back to your review draft after.");
    await ownerTexts(t, "YES");
    expect(t.mocks.google.profile.specialHours).toEqual([closed(12, 4)]);
    expect(t.mocks.google.replies).toEqual([]);
    expect(lastText(t)).toBe("Sent to Google: closed Friday, Dec 4. It usually shows within 10 minutes. To undo it, text: open Dec 4.\n\nThe reply to Sam C.'s review is still waiting. Reply YES to post that one, or SKIP.");
    // The same YES sent twice doesn't post the review unread...
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toEqual([]);
    expect(lastText(t)).toContain("Just checking: post the draft reply to Sam C.'s review?");
    // ...and a real one does.
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(lastText(t)).toBe("Posted your reply to Sam C.'s review on Google. It usually shows within 10 minutes.");
  });

  it("an hours question waits, then a review draft arrives: YES posts the review, then the hours are asked again", async () => {
    const { t, a } = await setup();
    await ownerTexts(t, "closed Friday");
    t.clock.advance(HOUR);
    await newReview(t, a.id);
    t.clock.advance(HOUR);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    await pass(t, 60_000, 60_000);
    expect(lastText(t)).toBe("Back to your hours: closed Friday, Dec 4. Post this to Google? Reply YES or NO.");
    await ownerTexts(t, "YES");
    expect(t.mocks.google.profile.specialHours).toEqual([closed(12, 4)]);
    expect((await consents(t))[0]!.text_shown).toBe("Back to your hours: closed Friday, Dec 4. Post this to Google? Reply YES or NO.");
  });

  it("a YES that crosses with a draft arriving seconds later is checked, not guessed", async () => {
    const { t, a } = await setup();
    await ownerTexts(t, "closed Friday");
    t.clock.advance(20_000);
    await newReview(t, a.id);
    t.clock.advance(5_000);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toEqual([]);
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    expect(lastText(t)).toBe("Just checking: post the draft reply to Sam C.'s review? Reply YES again to post it. Your hours are separate.");
  });

  it("a second YES right after the review's never lands on the older hours question unseen", async () => {
    const { t, a } = await setup();
    await ownerTexts(t, "closed Friday");
    t.clock.advance(HOUR);
    await newReview(t, a.id);
    t.clock.advance(HOUR);
    await ownerTexts(t, "YES");
    await ownerTexts(t, "YES");
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    expect(lastText(t)).toContain("Back to your hours: closed Friday, Dec 4.");
    await pass(t, 2 * 60_000, 60_000);
    expect(textsTo(t).filter((x) => x.startsWith("Back to your hours"))).toHaveLength(1);
  });

  it("the owner's own wording goes to the review, and YES then means the review", async () => {
    const { t, a } = await setup();
    await newReview(t, a.id);
    t.clock.advance(HOUR);
    await ownerTexts(t, "closed Friday");
    await ownerTexts(t, "Closed deals fast, thanks! Appreciate it Sam.");
    expect(lastText(t)).toContain('I\'ll post this as your reply to Sam C.: "Closed deals fast, thanks! Appreciate it Sam."');
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies.map((r) => r.comment)).toEqual(["Closed deals fast, thanks! Appreciate it Sam."]);
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    await pass(t, 60_000, 60_000);
    expect(lastText(t)).toContain("Back to your hours");
  });

  it("NO and SKIP follow the same rule, and a reaction is not a yes", async () => {
    const { t, a } = await setup();
    await newReview(t, a.id);
    t.clock.advance(HOUR);
    await ownerTexts(t, "closed Friday");
    await ownerTexts(t, 'Liked "Closed Friday, Dec 4. Post this to Google?"');
    expect(lastText(t)).toContain("Reactions don't come through");
    await ownerTexts(t, "skip");
    expect(await status(t)).toBe("declined");
    expect(lastText(t)).toBe("OK, your hours on Google stay as they are.\n\nThe reply to Sam C.'s review is still waiting. Reply YES to post that one, or SKIP.");
    await ownerTexts(t, "skip");
    expect(lastText(t)).toContain("OK, skipped.");
  });

  it("with several reviews queued, the hours come back once, after the last of them", async () => {
    const { t, a } = await setup();
    await ownerTexts(t, "closed Friday");
    t.clock.advance(HOUR);
    await newReview(t, a.id, "Sam Carter");
    await newReview(t, a.id, "Dana Lee");
    t.clock.advance(HOUR);
    await ownerTexts(t, "YES");
    await pass(t, 5 * 60_000, 60_000);
    expect(textsTo(t).filter((x) => x.startsWith("Back to your hours"))).toHaveLength(0);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(2);
    await pass(t, 5 * 60_000, 60_000);
    expect(textsTo(t).filter((x) => x.startsWith("Back to your hours"))).toHaveLength(1);
  });

  it("words sent right after a photo are its caption, and the hours question still stands", async () => {
    const { t } = await setup();
    const { fakeJpeg } = await import("./helpers.js");
    await ownerTexts(t, "closed Friday");
    t.mocks.sms.media.set("https://media.telnyx.example/a.jpg", { data: fakeJpeg(1200, 900) });
    await ownerTexts(t, "", { media: [{ url: "https://media.telnyx.example/a.jpg", contentType: "image/jpeg" }] });
    expect(await ownerTexts(t, "new boiler on Elm St")).toBe("photo");
    expect(t.mocks.google.posts).toHaveLength(1);
    await ownerTexts(t, "yes");
    expect(t.mocks.google.profile.specialHours).toEqual([closed(12, 4)]);
  });

  it.runIf(realPg)("two YES texts at once post one change with one consent", async () => {
    const { t } = await setup();
    const { handleInboundSms } = await import("../src/services/inbound.js");
    await ownerTexts(t, "closed Friday");
    const p = peer(t);
    await Promise.all([t.ctx, p].map((c, i) => handleInboundSms(c, { providerId: `twin-${i}`, from: "+15125550142", to: "+15555550100", text: "YES", media: [] })));
    await Promise.all([drain(t.ctx), drain(p)]);
    expect(t.mocks.google.specialHoursUpdates).toHaveLength(1);
    expect(await consents(t)).toHaveLength(1);
    expect(textsTo(t).filter((x) => x.startsWith("Sent to Google"))).toHaveLength(1);
  });

  it.runIf(realPg)("two changes posted at the same time don't wipe each other", async () => {
    const { t, a } = await setup();
    const g = t.mocks.google;
    const read = g.getProfile.bind(g);
    g.getProfile = async () => {
      const p = await read();
      await new Promise((r) => setTimeout(r, 50)); // both would read the list before either writes it
      return p;
    };
    for (const day of [4, 11]) {
      const r = await t.ctx.db.query<{ id: string }>(`INSERT INTO hours_requests (account_id, source, change, status, prompt_text, created_at, decided_at) VALUES ($1, 'owner', $2::jsonb, 'approved', 'x', $3, $3) RETURNING id`, [a.id, JSON.stringify({ kind: "closed", dates: [d(12, day)] }), t.clock.now()]);
      await enqueue(t.ctx, "hours.post", { accountId: a.id, requestId: r.rows[0]!.id });
    }
    await Promise.all([drain(t.ctx), drain(peer(t))]);
    await pass(t, 60_000, 10_000);
    expect(g.profile.specialHours.map((p) => p.startDate.day).sort((x, y) => x - y)).toEqual([4, 11]);
  });
});

describe("hours housekeeping", () => {
  it("merging leaves past and other days alone and skips a day that has gone", () => {
    const existing = [closed(11, 26), closed(12, 25)];
    expect(mergeSpecialHours(existing, { kind: "closed", dates: [d(12, 1), d(12, 3)] }, d(12, 2))).toEqual([...existing, closed(12, 3)]);
    expect(mergeSpecialHours(existing, { kind: "usual", dates: [d(12, 25)] }, d(12, 2))).toEqual([closed(11, 26)]);
  });

  it("closing the account deletes the requests and keeps the consent", async () => {
    const { t, a } = await setup();
    await ownerTexts(t, "closed Friday");
    await ownerTexts(t, "yes");
    await requestCancellation(t.ctx, a.id, "test");
    await drain(t.ctx);
    expect((await t.ctx.db.query(`SELECT 1 FROM hours_requests`)).rowCount).toBe(0);
    expect(await consents(t)).toHaveLength(1);
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE status = 'queued' AND type LIKE 'hours.%'`)).rowCount).toBe(0);
  });
});
