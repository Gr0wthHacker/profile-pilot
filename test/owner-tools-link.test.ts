import { describe, expect, it } from "vitest";
import { buildServer } from "../src/web/server.js";
import { qrSvg } from "../src/lib/qr.js";
import { smsSegments } from "../src/lib/text.js";
import { DAY } from "../src/lib/time.js";
import { isLinkText, safeReviewLink } from "../src/services/review-link.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, lastText, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";
import { hmac } from "../src/lib/crypto.js";

const LINK = "https://g.page/r/CRiveraPlumbing/review";

/** The signed session cookie the app sets, made directly so the test needs no sign-in walk. */
function cookieFor(t: TestEnv, id: string): string {
  const value = `${id}.0.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
  return `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`;
}

describe("LINK", () => {
  it("sends the link and a text to forward, only to the owner, with nothing Google bars", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    expect(await ownerTexts(t, "Link")).toBe("link");
    expect(textsTo(t)).toEqual([
      `Your Google review link: ${LINK}\n\nThe other text is one to forward to customers. Ask everyone, and offer nothing for a review: Google doesn't allow it.\n\nQR code to print: https://pilot.test/card`,
      `Hi, it's Maria from Rivera Plumbing. Thanks for having us out. Would you leave us an honest Google review? ${LINK}`,
    ]);
    expect(t.mocks.sms.sent.every((m) => m.to === OWNER_MOBILE)).toBe(true);
    const forward = textsTo(t)[1]!;
    expect(forward).not.toMatch(/5.star|five.star|happy|enjoyed|discount|gift|\$/i);
    // Still two segments with Google's longer form of the link and a real-length domain.
    expect(smsSegments(textsTo(t)[0]!.replace(LINK, "https://search.google.com/local/writereview?placeid=ChIJN1t_tDeuEmsRUsoyG83frY4").replace("pilot.test", "www.profilepilot.com"))).toBe(2);
    // The link is Google's content: the texts holding it are redacted with the rest after 30 days.
    const m = await t.ctx.db.query<{ contains_api_content: boolean }>(`SELECT contains_api_content FROM messages WHERE kind = 'review_link'`);
    expect(m.rows.map((r) => r.contains_api_content)).toEqual([true, true]);
  });

  it("knows the ways to ask, and nothing else", () => {
    for (const s of ["LINK", "review link", "my link", "My review link please", "google review link", "send me my link", "QR code", "review qr"]) expect(isLinkText(s), s).toBe(true);
    for (const s of ["Link up with us any time", "thanks for the link", "The link is broken", "link in the chain fence repaired", "yes"]) expect(isLinkText(s), s).toBe(false);
  });

  it("a waiting review draft is not answered by it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at, prompted_at, expires_at) VALUES ($1, 'r1', 5, 'Thanks!', 'awaiting', $2, $2, $3)`, [a.id, t.clock.now(), new Date(t.clock.now().getTime() + DAY)]);
    await ownerTexts(t, "my link");
    expect((await t.ctx.db.query<{ status: string; pending_edit: string | null }>(`SELECT status, pending_edit FROM review_drafts`)).rows[0]).toEqual({ status: "awaiting", pending_edit: null });
    expect(textsTo(t)[0]).toContain(LINK);
  });

  it("only passes on Google's own https links, and says so when there is none", async () => {
    expect(safeReviewLink("https://search.google.com/local/writereview?placeid=ChIJ123")).toBe("https://search.google.com/local/writereview?placeid=ChIJ123");
    for (const u of [undefined, "", "http://g.page/r/x/review", "https://g.page.evil.com/r/x", "https://evilgoogle.com/x", "https://google.com@evil.com/", "javascript:alert(1)"]) expect(safeReviewLink(u), String(u)).toBeNull();
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.google.profile.newReviewUri = undefined;
    await ownerTexts(t, "link");
    expect(lastText(t)).toContain("isn't giving a review link for your profile right now");
  });

  it("after a photo: one light mention a month, never on the first photo or just after LINK", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    let n = 0;
    const photo = async () => {
      const url = `https://media.telnyx.example/${++n}.jpg`;
      t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900) });
      await ownerTexts(t, `job number ${n}`, { media: [{ url, contentType: "image/jpeg" }] });
      return lastText(t).includes("Text LINK");
    };
    expect(await photo()).toBe(false);
    expect(await photo()).toBe(true);
    expect(lastText(t)).toMatch(/\n\nWant a review from this customer\? Text LINK for your review link\.$/);
    expect(await photo()).toBe(false);
    t.clock.advance(31 * DAY);
    await ownerTexts(t, "link");
    expect(await photo()).toBe(false);
    t.clock.advance(31 * DAY);
    expect(await photo()).toBe(true);
  });
});

describe("HELP", () => {
  it("mentions the new words and stays within two segments with a real-length domain", async () => {
    const t = await createTestEnv({ PUBLIC_BASE_URL: "https://www.profilepilot.com", SUPPORT_EMAIL: "help@profilepilot.com" });
    await createActiveAccount(t);
    await ownerTexts(t, "help");
    expect(lastText(t)).toContain('"closed Dec 25" to change hours, or LINK for your review link');
    expect(smsSegments(lastText(t))).toBe(2);
  });
});

describe("the QR page", () => {
  it("shows the code at three sizes to the signed-in owner only", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const app = await buildServer(t.ctx);
    expect((await app.inject({ url: "/card" })).headers.location).toBe("/login");
    const r = await app.inject({ url: "/card", headers: { cookie: cookieFor(t, a.id) } });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    const code = qrSvg(LINK, "QR code that opens the Google review page for Rivera Plumbing");
    expect(r.body.split(code)).toHaveLength(4);
    expect(r.body.split("Leave us a Google review")).toHaveLength(4);
    for (const s of ["s-card", "s-invoice", "s-van"]) expect(r.body).toContain(`class="sheet ${s}"`);
    // The link is read live, not kept.
    expect((await t.ctx.db.query(`SELECT 1 FROM api_content`)).rowCount).toBe(0);
    const history = await app.inject({ url: "/history", headers: { cookie: cookieFor(t, a.id) } });
    expect(history.body).toContain('href="/card"');
    await app.close();
  });

  it("handles no link, Google being down, and a signed-out session", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const app = await buildServer(t.ctx);
    const get = () => app.inject({ url: "/card", headers: { cookie: cookieFor(t, a.id) } });
    t.mocks.google.nextProfileError = new Error("boom");
    expect((await get()).statusCode).toBe(502);
    t.mocks.google.profile.newReviewUri = "https://evil.example/review";
    expect((await get()).body).toContain("No review link yet");
    await t.ctx.db.query(`UPDATE accounts SET session_version = 1 WHERE id = $1`, [a.id]);
    expect((await get()).headers.location).toBe("/login");
    await app.close();
    await drain(t.ctx);
  });
});
