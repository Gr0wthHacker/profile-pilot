import { describe, expect, it } from "vitest";
import { LiveGoogle } from "../src/adapters/google-live.js";
import type { GoogleHoursPeriod } from "../src/adapters/types.js";
import { DAY, HOUR, localParts } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { profileValues, slot, watchProfile, weekHours } from "../src/services/profile-watch.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const WEEKDAYS: GoogleHoursPeriod[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));

async function setup() {
  const t = await createTestEnv();
  const a = await createActiveAccount(t);
  await t.ctx.db.query(`UPDATE accounts SET google_token_expires_at = '2030-01-01' WHERE id = $1`, [a.id]);
  t.mocks.google.profile.regularHours = structuredClone(WEEKDAYS);
  t.mocks.google.profile.specialHours = [{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }, { startDate: { year: 2027, month: 1, day: 1 }, closed: true }]; // keeps the holiday questions out of these tests
  const check = () => watchProfile(t.ctx, a.id).then(() => drain(t.ctx));
  await check();
  expect(textsTo(t)).toEqual([]); // the first look only remembers
  return { t, a, check };
}
/** A day's check, and the second look an hour later when there is one. */
async function nextDay(t: TestEnv, check: () => Promise<unknown>) {
  t.clock.advance(DAY - HOUR);
  await check();
  t.clock.advance(HOUR);
  await drain(t.ctx);
}

describe("profile watch: what changed", () => {
  it("tells the owner once, in plain words, after a second look agrees", async () => {
    const { t, check } = await setup();
    t.mocks.google.profile.primaryPhone = "+1 737-555-0199";
    t.clock.advance(4 * HOUR);
    await check();
    expect(textsTo(t)).toEqual([]);
    t.clock.advance(HOUR);
    await drain(t.ctx);
    expect(textsTo(t)).toEqual(["Your Google profile changed. Phone is now (737) 555-0199, it was (512) 555-0142. If that was you, all good. If not, open your profile in the Google Maps app, put it back under Edit profile, and check who has access."]);
    for (let i = 0; i < 5; i++) await nextDay(t, check);
    expect(textsTo(t)).toHaveLength(1);
  });

  it("puts several changes in one text and names the days whose hours changed", async () => {
    const { t, a, check } = await setup();
    const p = t.mocks.google.profile;
    p.title = "Rivera Plumbing & Drain";
    p.websiteUri = "https://riveradrain.example/home";
    p.category = { name: "categories/gcid:drainage_service", displayName: "Drainage service" };
    p.regularHours[4]!.closeTime = { hours: 15, minutes: 30 };
    p.regularHours.push({ openDay: "SATURDAY", openTime: { hours: 9 }, closeDay: "SATURDAY", closeTime: { hours: 12 } });
    await nextDay(t, check);
    expect(textsTo(t)).toHaveLength(1);
    expect(lastText(t)).toContain(
      "Name is now Rivera Plumbing & Drain, it was Rivera Plumbing. Website is now riveradrain.example/home, it was example.com. Main category is now Drainage service, it was Plumber. Friday hours are now 8 AM to 3:30 PM, they were 8 AM to 5 PM (and 1 more day).",
    );
    // Drafts and pages follow the new name.
    expect((await t.ctx.db.query<{ n: string }>(`SELECT google_location_title AS n FROM accounts WHERE id = $1`, [a.id])).rows[0]!.n).toBe("Rivera Plumbing & Drain");
  });

  it("no false alarms: formatting, order, midnight written two ways, a passing glitch", async () => {
    const { t, check } = await setup();
    const p = t.mocks.google.profile;
    p.primaryPhone = "+1 512.555.0142";
    p.websiteUri = "http://www.Example.com";
    p.title = " Rivera  Plumbing";
    p.category!.displayName = "Plumbing contractor"; // Google renamed the same category
    p.regularHours.reverse();
    p.openStatus = undefined;
    await nextDay(t, check);
    p.primaryPhone = undefined; // Google answers with a field missing, once
    t.clock.advance(DAY);
    await check();
    p.primaryPhone = "(512) 555-0142";
    t.clock.advance(HOUR);
    await drain(t.ctx);
    await nextDay(t, check);
    expect(textsTo(t)).toEqual([]);
    const late = (close: GoogleHoursPeriod["closeTime"], closeDay: string) => weekHours([{ openDay: "FRIDAY", openTime: { hours: 18 }, closeDay, closeTime: close }])[4];
    expect(late({ hours: 24 }, "FRIDAY")).toBe("6 PM to midnight");
    expect(late(undefined, "SATURDAY")).toBe("6 PM to midnight");
    expect(late({ hours: 2 }, "SATURDAY")).toBe("6 PM to 2 AM");
    expect(profileValues({ ...p, regularHours: [{ openDay: "MONDAY", closeDay: "MONDAY", closeTime: { hours: 24 } }] }).hours.key).toMatch(/^open 24 hours\|closed/);
  });

  it("a value that flips back and forth is told once, not every day", async () => {
    const { t, check } = await setup();
    const p = t.mocks.google.profile;
    for (let i = 0; i < 8; i++) {
      p.primaryPhone = i % 2 ? "(512) 555-0142" : "(737) 555-0199";
      await nextDay(t, check);
    }
    expect(textsTo(t)).toHaveLength(1);
    // Weeks later the same change is news again.
    p.primaryPhone = "(512) 555-0142";
    await nextDay(t, check);
    t.clock.advance(15 * DAY);
    await check();
    p.primaryPhone = "(737) 555-0199";
    await nextDay(t, check);
    expect(textsTo(t)).toHaveLength(2);
  });

  it("two notifications seconds apart count as one look", async () => {
    const { t, check } = await setup();
    t.mocks.google.profile.primaryPhone = "(737) 555-0199";
    t.clock.advance(HOUR);
    await check();
    t.clock.advance(5_000);
    await check();
    expect(textsTo(t)).toEqual([]);
    t.clock.advance(HOUR);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(1);
  });

  it("being marked closed is told straight away", async () => {
    const { t, check } = await setup();
    t.mocks.google.profile.openStatus = "CLOSED_PERMANENTLY";
    t.clock.advance(HOUR);
    await check();
    expect(lastText(t)).toContain("It's now marked permanently closed, it was open.");
  });

  it("what Google shows customers instead is told once, and nothing is ever changed back for them", async () => {
    const { t, check } = await setup();
    t.mocks.google.shownInstead = { primaryPhone: "(737) 555-0199", openStatus: "OPEN" };
    t.clock.advance(HOUR);
    await check();
    expect(lastText(t)).toBe("Google now shows customers your phone as (737) 555-0199, your profile has (512) 555-0142. If that's wrong, open your profile in the Google Maps app and correct it under Edit profile. I can't change it back for you.");
    await nextDay(t, check);
    expect(textsTo(t)).toHaveLength(1);
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    // The owner accepts Google's version: their own values now match it. They did that, so it isn't news.
    t.mocks.google.profile.primaryPhone = "(737) 555-0199";
    t.mocks.google.shownInstead = null;
    await nextDay(t, check);
    expect(textsTo(t)).toHaveLength(1);
  });

  it("the owner's own edit still being published is not a difference", async () => {
    const { t, check } = await setup();
    t.mocks.google.shownInstead = { websiteUri: "https://old.example" };
    t.mocks.google.pendingFields = ["websiteUri"];
    await nextDay(t, check);
    expect(textsTo(t)).toEqual([]);
  });
});

describe("profile watch: is it still on Google", () => {
  it("says at once when it's suspended, once, and when it's back", async () => {
    const { t, check } = await setup();
    t.mocks.google.profile.hasVoiceOfMerchant = false;
    t.mocks.google.standing = "suspended";
    t.clock.advance(HOUR);
    await check();
    expect(lastText(t)).toBe(
      "Google has suspended your business profile, so customers may not find it. Check it against Google's rules first, since you can only appeal once. Then sign in with the Google account that runs the profile and appeal at https://support.google.com/business/answer/4569145",
    );
    await nextDay(t, check);
    t.mocks.google.standing = "review"; // the appeal is being looked at
    for (let i = 0; i < 4; i++) await nextDay(t, check);
    expect(textsTo(t)).toHaveLength(1);
    t.mocks.google.standing = "ok";
    t.mocks.google.profile.hasVoiceOfMerchant = true;
    await nextDay(t, check);
    expect(lastText(t)).toContain("Good news: your profile is back in good standing");
    await nextDay(t, check);
    expect(textsTo(t)).toHaveLength(2);
  });

  it.each([["unverified", "tap Get verified"], ["disabled", "has disabled your business profile"], ["duplicate", "duplicate of another one"], ["unknown", null]] as const)("%s gets its own next step, or nothing when Google gives no reason", async (standing, says) => {
    const { t, check } = await setup();
    t.mocks.google.profile.hasVoiceOfMerchant = undefined; // Google leaves false out
    t.mocks.google.standing = standing;
    t.clock.advance(HOUR);
    await check();
    if (says) expect(lastText(t)).toContain(says);
    else expect(textsTo(t)).toEqual([]);
  });

  it("a short review by Google is normal; two days of it is mentioned once", async () => {
    const { t, check } = await setup();
    t.mocks.google.profile.hasVoiceOfMerchant = false;
    t.mocks.google.standing = "review";
    await nextDay(t, check);
    await nextDay(t, check);
    expect(textsTo(t)).toEqual([]);
    await nextDay(t, check);
    await nextDay(t, check);
    expect(textsTo(t)).toHaveLength(1);
    expect(lastText(t)).toContain("has been reviewing your business profile for a couple of days");
  });
});

describe("profile watch: when, and what's kept", () => {
  it("checks each account once a day in waking hours, spread over the day", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const runs: number[] = [];
    const read = t.mocks.google.getProfile.bind(t.mocks.google);
    t.mocks.google.getProfile = async () => {
      runs.push(localParts(t.clock.now(), a.timezone).hour);
      return read();
    };
    t.clock.set(new Date("2026-12-03T05:00:00Z")); // midnight in New York
    for (let i = 0; i < 2 * 24 * 2; i++) {
      await schedulerTick(t.ctx);
      await drain(t.ctx);
      t.clock.advance(30 * 60_000);
    }
    expect(runs).toHaveLength(2);
    expect(runs.every((h) => h >= 8 && h < 21)).toBe(true);
    // 2,000 accounts: no minute gets more than a sliver of Google's 300 a minute.
    const perMinute = new Map<number, number>();
    for (let i = 0; i < 2000; i++) {
      const id = `${i.toString(16).padStart(8, "0")}-0000-4000-8000-${(i * 7919).toString(16).padStart(12, "0")}`;
      perMinute.set(slot(id, 690), (perMinute.get(slot(id, 690)) ?? 0) + 1);
    }
    expect(Math.max(...perMinute.values())).toBeLessThan(20);
    expect(perMinute.size).toBeGreaterThan(500);
  });

  it("a notice from Google triggers a check now, or in the morning if it comes at night", async () => {
    const { t, a } = await setup();
    const app = await buildServer(t.ctx);
    const push = (type: string, id: string) =>
      app.inject({ method: "POST", url: "/webhooks/google-pubsub", headers: { authorization: `Bearer ${t.ctx.config.PUBSUB_MOCK_TOKEN}` }, payload: { message: { messageId: id, data: Buffer.from(JSON.stringify({ type, location: `accounts/1001/locations/${a.google_location_id}` })).toString("base64") } } });
    t.mocks.google.profile.hasVoiceOfMerchant = false;
    t.mocks.google.standing = "suspended";
    t.clock.set(new Date("2026-12-03T08:00:00Z")); // 3 a.m.
    expect((await push("VOICE_OF_MERCHANT_UPDATED", "m1")).statusCode).toBe(204);
    await drain(t.ctx);
    expect(textsTo(t)).toEqual([]);
    t.clock.set(new Date("2026-12-03T14:30:00Z"));
    await drain(t.ctx);
    expect(lastText(t)).toContain("Google has suspended your business profile");
    const reads = t.mocks.google.profileReads;
    await push("GOOGLE_UPDATE", "m2");
    await push("GOOGLE_UPDATE", "m2"); // redelivered
    await drain(t.ctx);
    expect(t.mocks.google.profileReads).toBe(reads + 1);
    await app.close();
  });

  it("the snapshot is rewritten daily, purged when stale, tied to the profile, and deleted on closing", async () => {
    const { t, a, check } = await setup();
    const snap = async () => (await t.ctx.db.query<{ ref: string; fetched_at: Date }>(`SELECT ref, fetched_at FROM api_content WHERE kind = 'profile'`)).rows;
    await nextDay(t, check);
    expect(t.clock.now().getTime() - (await snap())[0]!.fetched_at.getTime()).toBeLessThanOrEqual(HOUR);
    // Another profile picked: start over, don't compare the two.
    await t.ctx.db.query(`UPDATE accounts SET google_location_id = '3003' WHERE id = $1`, [a.id]);
    t.mocks.google.profile.primaryPhone = "(737) 555-0199";
    await nextDay(t, check);
    expect(textsTo(t)).toEqual([]);
    expect((await snap()).map((s) => s.ref)).toEqual(["3003"]);
    const { purgeExpired } = await import("../src/services/offboarding.js");
    await t.ctx.db.query(`UPDATE accounts SET billing_paused_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    t.clock.advance(31 * DAY);
    await check();
    await purgeExpired(t.ctx);
    expect(await snap()).toEqual([]);
    await t.ctx.db.query(`UPDATE accounts SET billing_paused_at = NULL WHERE id = $1`, [a.id]);
    await check();
    expect(await snap()).toHaveLength(1);
    await requestCancellation(t.ctx, a.id, "test");
    await drain(t.ctx);
    expect(await snap()).toEqual([]);
  });
});

describe("holiday questions", () => {
  async function holidaySetup() {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET google_token_expires_at = '2030-01-01' WHERE id = $1`, [a.id]);
    t.mocks.google.profile.regularHours = structuredClone(WEEKDAYS);
    /** On to a date, with one scheduler tick a day at 8 p.m., by when every account's minute has come. */
    const until = async (iso: string) => {
      while (t.clock.now().getTime() < Date.parse(iso)) {
        t.clock.advance(HOUR);
        if (localParts(t.clock.now(), a.timezone).hour !== 20) continue;
        await schedulerTick(t.ctx);
        await drain(t.ctx);
      }
    };
    const asked = () => t.mocks.sms.sent.map((m) => m.text).filter((x) => x.includes("Are you closed?"));
    return { t, a, until, asked };
  }

  it("asks about ten days ahead, once, and YES closes that day", async () => {
    const { t, until, asked } = await holidaySetup();
    await until("2026-12-15T04:00:00Z");
    expect(asked()).toEqual([]);
    await until("2026-12-16T04:00:00Z");
    expect(asked()).toEqual(["Christmas Day is Friday, Dec 25. Are you closed? Reply YES and I'll show you closed on Google that day, or NO if you're open. Text HOLIDAYS OFF to stop these."]);
    await ownerTexts(t, "yes we're closed");
    expect(t.mocks.google.profile.specialHours).toEqual([{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }]);
    const c = await t.ctx.db.query<{ text_shown: string }>(`SELECT text_shown FROM consent_records WHERE kind = 'hours_edit'`);
    expect(c.rows[0]!.text_shown).toBe(asked()[0]);
    await until("2026-12-21T04:00:00Z");
    expect(asked()).toHaveLength(1);
    await until("2026-12-23T04:00:00Z");
    expect(asked()).toHaveLength(2);
    expect(asked()[1]).toContain("New Year's Day is Friday, Jan 1.");
    await ownerTexts(t, "no we're open");
    expect(lastText(t)).toBe("OK, your hours on Google stay as they are. If you're working short hours that day, text them like: open Jan 1 8am-12pm.");
    await until("2027-01-02T04:00:00Z");
    expect(asked()).toHaveLength(2);
  });

  it("doesn't ask when the day is already set, a day they're closed anyway, or after HOLIDAYS OFF", async () => {
    const { t, until, asked } = await holidaySetup();
    t.mocks.google.profile.specialHours = [{ startDate: { year: 2026, month: 12, day: 25 }, openTime: { hours: 8 }, closeTime: { hours: 12 } }];
    await until("2026-12-20T04:00:00Z");
    expect(asked()).toEqual([]);
    await ownerTexts(t, "holidays off");
    expect(lastText(t)).toContain("no more holiday questions");
    await until("2027-01-02T04:00:00Z");
    expect(asked()).toEqual([]);
    await ownerTexts(t, "HOLIDAYS ON");
    // July 4, 2027 is a Sunday, and they don't open on Sundays.
    t.clock.set(new Date("2027-06-24T04:00:00Z"));
    await until("2027-07-05T04:00:00Z");
    expect(asked()).toEqual([]);
  });

  it("holds off while a review draft is waiting, until it's nearly the day", async () => {
    const { t, a, until, asked } = await holidaySetup();
    await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at, prompted_at, expires_at) VALUES ($1, 'r1', 5, 'Thanks!', 'awaiting', $2, $2, '2027-02-01')`, [a.id, t.clock.now()]);
    await until("2026-12-20T03:00:00Z");
    expect(asked()).toEqual([]);
    await until("2026-12-21T03:00:00Z");
    expect(asked()).toHaveLength(1);
    // Turning them off also answers the one that's waiting: a later YES is for the review.
    await ownerTexts(t, "holidays off");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
  });

  it("a YES already on its way for a review draft doesn't close the holiday", async () => {
    const { t, a, asked } = await holidaySetup();
    t.clock.set(new Date("2026-12-21T15:00:00Z"));
    await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at, prompted_at, expires_at) VALUES ($1, 'r1', 5, 'Thanks!', 'awaiting', $2, $2, '2027-02-01')`, [a.id, new Date(t.clock.now().getTime() - HOUR)]);
    await watchProfile(t.ctx, a.id);
    await drain(t.ctx);
    expect(asked()).toHaveLength(1);
    t.clock.advance(5_000);
    await ownerTexts(t, "yes");
    expect(t.mocks.google.specialHoursUpdates).toEqual([]);
    expect(lastText(t)).toBe("Back to your hours: closed Friday, Dec 25. Post this to Google? Reply YES or NO.");
    await ownerTexts(t, "yes");
    expect(t.mocks.google.specialHoursUpdates).toHaveLength(1);
  });

  it("never talks over an hours question the owner started", async () => {
    const b = await holidaySetup();
    await b.until("2026-12-15T06:00:00Z");
    b.t.clock.advance(3 * HOUR);
    await ownerTexts(b.t, "closed Dec 18");
    await b.until("2026-12-16T03:00:00Z");
    expect(b.asked()).toEqual([]);
    await ownerTexts(b.t, "yes");
    expect(b.t.mocks.google.profile.specialHours[0]?.startDate.day).toBe(18);
  });
});

describe("live adapter: the documented endpoints", () => {
  it("reads, patches only special hours, and maps Google's answers", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const answers: unknown[] = [];
    const g = new LiveGoogle("id", "secret", "topic", (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method!, url: decodeURIComponent(String(url)), body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(answers.shift() ?? {}));
    }) as unknown as typeof fetch);
    answers.push({ title: "Rivera", phoneNumbers: { primaryPhone: "(512) 555-0142" }, categories: { primaryCategory: { name: "categories/gcid:plumber", displayName: "Plumber" } }, openInfo: { status: "OPEN" }, regularHours: { periods: WEEKDAYS }, metadata: { newReviewUri: "https://g.page/r/x/review", hasGoogleUpdated: true } });
    const p = await g.getProfile("tok", "456");
    expect(calls[0]).toEqual({ method: "GET", url: "https://mybusinessbusinessinformation.googleapis.com/v1/locations/456?readMask=title,phoneNumbers,categories,websiteUri,regularHours,specialHours,openInfo,metadata", body: undefined });
    expect(p).toMatchObject({ title: "Rivera", primaryPhone: "(512) 555-0142", specialHours: [], openStatus: "OPEN", newReviewUri: "https://g.page/r/x/review", hasGoogleUpdated: true, hasVoiceOfMerchant: undefined });

    await g.updateSpecialHours("tok", "456", [{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }]);
    expect(calls[1]).toEqual({ method: "PATCH", url: "https://mybusinessbusinessinformation.googleapis.com/v1/locations/456?updateMask=specialHours", body: { specialHours: { specialHourPeriods: [{ startDate: { year: 2026, month: 12, day: 25 }, closed: true }] } } });

    answers.push({ location: { title: "Rivera Drain" }, diffMask: "title,phoneNumbers.primaryPhone,website_uri", pendingMask: "" });
    const u = await g.getGoogleUpdated("tok", "456");
    expect(calls[2]!.url).toMatch(/\/v1\/locations\/456:getGoogleUpdated\?readMask=title,/);
    expect(u).toMatchObject({ differs: ["title", "phoneNumbers", "websiteUri"], pending: [] });
    expect(u.profile.title).toBe("Rivera Drain");

    for (const [answer, want] of [
      [{ hasVoiceOfMerchant: true, hasBusinessAuthority: true }, "ok"],
      [{ complyWithGuidelines: { recommendationReason: "BUSINESS_LOCATION_SUSPENDED" } }, "suspended"],
      [{ complyWithGuidelines: { recommendationReason: "BUSINESS_LOCATION_DISABLED" } }, "disabled"],
      [{ verify: {} }, "unverified"],
      [{ verify: { hasPendingVerification: true } }, "verifying"],
      [{ resolveOwnershipConflict: {} }, "duplicate"],
      [{ waitForVoiceOfMerchant: {} }, "review"],
      [{}, "unknown"],
    ] as const) {
      answers.push(answer);
      expect(await g.getStanding("tok", "456")).toBe(want);
    }
    expect(calls[3]!.url).toBe("https://mybusinessverifications.googleapis.com/v1/locations/456/VoiceOfMerchantState");
    await g.enableNotifications("tok", "accounts/1");
    expect((calls.at(-1)!.body as { notificationTypes: string[] }).notificationTypes).toEqual(["NEW_REVIEW", "UPDATED_REVIEW", "GOOGLE_UPDATE", "VOICE_OF_MERCHANT_UPDATED"]);
  });
});
