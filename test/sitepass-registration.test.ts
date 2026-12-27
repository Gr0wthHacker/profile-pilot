import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TELNYX_START_REPLY, TELNYX_STOP_REPLY, textingRegistration } from "../scripts/texting-registration.js";
import { watchProfile } from "../src/services/profile-watch.js";
import { googleAccessToken } from "../src/services/accounts.js";
import { handleReviewNotification } from "../src/services/reviews.js";
import { HOUR } from "../src/lib/time.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, textsTo } from "./helpers.js";
import { plain, toTexting } from "./review1-web.js";

const reg = (calls = false) => textingRegistration({ base: "https://getprofilepilot.com", supportEmail: "help@getprofilepilot.com", line: "+15555550100", calls });
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** Carrier reviewers compare the registration with the site and with real texts. Each part is checked against what is really shown or sent. */
describe("texting registration", () => {
  it("fits the form's limits and has what reviewers look for", () => {
    for (const calls of [false, true]) {
      const r = reg(calls);
      expect(r.description.length).toBeLessThanOrEqual(4096);
      expect(r.messageFlow.length).toBeLessThanOrEqual(2048);
      for (const k of ["optInMessage", "optOutMessage", "helpMessage"] as const) {
        expect(r[k].length, k).toBeGreaterThanOrEqual(20);
        expect(r[k].length, k).toBeLessThanOrEqual(320);
        expect(r[k], k).toContain("Profile Pilot");
      }
      for (const text of [r.optInMessage, TELNYX_START_REPLY]) for (const must of ["Msg frequency varies", "Msg & data rates may apply", "HELP", "STOP"]) expect(text).toContain(must);
      expect([r.sample1, r.sample2, r.sample3, r.sample4, r.sample5].some((s) => s.includes("STOP"))).toBe(true); // at least one sample has to say how to stop
      expect(JSON.stringify(r)).not.toMatch(/[–—\u00a0]/);
    }
  });

  it("quotes the box, the links and the first texts exactly as a customer meets them", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    const r = reg();
    expect(lastText(t)).toBe(r.sample5);
    expect(r.messageFlow).toContain(lastText(t));
    await b.close();

    const u = await createTestEnv();
    const b2 = await toTexting(u, false);
    expect(textsTo(u)).toEqual([]);
    const page = squash(plain((await b2.follow("/onboarding")).body));
    const quoted = [...r.messageFlow.matchAll(/"([^"]{40,})"/g)].map((m) => m[1]!);
    expect(quoted).toHaveLength(3);
    expect(page).toContain(quoted[0]); // the box's wording, shown to them too
    expect(page).toContain(quoted[2]); // Text START to ...
    await ownerTexts(u, "START");
    expect(textsTo(u)[0]).toBe(r.optInMessage);
    await ownerTexts(u, "HELP");
    expect(lastText(u).replaceAll("https://pilot.test", "https://getprofilepilot.com").replace(u.ctx.config.SUPPORT_EMAIL, "help@getprofilepilot.com")).toBe(r.helpMessage);
    const form = (await b2.go("GET", "/start")).statusCode;
    expect(form).toBe(302); // signed in, so the form is only for new visitors
    await b2.close();
  });

  it("uses sample messages the app really sends", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = reg();
    t.mocks.google.profile.regularHours = (["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"] as const).map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));
    // 1: a review draft (the words in quotes are the example's)
    const review = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Fixed our burst pipe on a Sunday. Fast and fair.", createTime: t.clock.now() });
    await handleReviewNotification(t.ctx, { accountId: a.id, reviewName: review.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    const noDraft = (s: string) => s.replace(/Draft reply: "[^"]*"/, "Draft reply");
    expect(noDraft(lastText(t))).toBe(noDraft(r.sample1));
    await ownerTexts(t, "SKIP");
    // 2: hours
    await ownerTexts(t, "closed Dec 25");
    expect(lastText(t)).toBe(r.sample2);
    await ownerTexts(t, "NO");
    // 4: a changed profile
    await watchProfile(t.ctx, a.id);
    t.mocks.google.profile.primaryPhone = "(512) 555-0199";
    t.clock.advance(HOUR);
    await watchProfile(t.ctx, a.id);
    t.clock.advance(HOUR);
    await watchProfile(t.ctx, a.id, { recheck: true });
    await drain(t.ctx);
    expect(lastText(t)).toBe(r.sample4);
    // 3: a lost Google connection
    t.mocks.google.grantRevoked = true;
    await t.ctx.db.query(`UPDATE accounts SET google_token_expires_at = $1`, [new Date(0)]);
    await expect(googleAccessToken(t.ctx, (await t.ctx.db.query(`SELECT * FROM accounts`)).rows[0] as never)).rejects.toThrow();
    await drain(t.ctx);
    expect(lastText(t).replace("https://pilot.test", "https://getprofilepilot.com")).toBe(r.sample3);
  });

  it("matches the messaging profile settings in the README", () => {
    const readme = readFileSync("README.md", "utf8");
    expect(readme).toContain(TELNYX_STOP_REPLY);
    expect(readme).toContain(TELNYX_START_REPLY);
    const listed = /Opt-out rule for `\*`: keywords ([^.]+)\./.exec(readme)![1]!.split(", ").sort();
    expect(listed).toEqual(reg().optOutKeywords.split(",").sort());
  });
});
