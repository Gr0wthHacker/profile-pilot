import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../src/lib/time.js";
import { checkReplyState, handleReviewNotification } from "../src/services/reviews.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";
import { browser, field, plain, signIn, toTexting, useLink } from "./review1-web.js";

const set = (t: TestEnv, sql: string, ...params: unknown[]) => t.ctx.db.query(`UPDATE accounts SET ${sql}`, params);

describe("signed-in pages", () => {
  it("keeps the history page open when Google access is lost, and says how to fix it", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const b = await signIn(t);
    await set(t, "google_refresh_token_enc = NULL, google_access_token_enc = NULL, google_disconnected_at = $1", t.clock.now());
    const page = await b.go("GET", "/history");
    expect(page.statusCode).toBe(200);
    expect(plain(page.body)).toContain("We've lost access to your Google profile.");
    expect(page.body).toContain("Reconnect Google");
    expect(page.body).not.toContain("Text it a job photo");
    const fix = (await b.follow("/onboarding")).body;
    expect(fix).toContain("Reconnect your Google profile");
    expect(fix).toContain('href="/history"');
    // A subscription that lapsed as well: the text said "restart at /history", so the button has to be there.
    await set(t, "billing_status = 'canceled', billing_ended_at = $1, offboard_at = $2", t.clock.now(), new Date(t.clock.now().getTime() + 14 * DAY));
    expect((await b.go("GET", "/history")).body).toContain("Restart for $39 a month");
    await b.close();
  });

  it("tells an owner who is half way through changing profile what is missing", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const b = await signIn(t);
    await set(t, "google_location_id = NULL, consent_at = NULL");
    expect((await b.go("GET", "/history")).body).toContain("Pick which business profile to use.");
    await set(t, "google_location_id = '2002', google_location_title = 'Rivera Plumbing'");
    expect((await b.go("GET", "/history")).body).toContain("We need your permission for this profile.");
    await b.close();
  });

  it("has a way out of setup when Google shows the wrong business", async () => {
    const t = await createTestEnv();
    const b = await browser(t);
    const form = await b.go("GET", "/start");
    await b.go("POST", "/signup", { form_token: field(form.body, "form_token"), owner_name: "Maria Rivera", mobile: "(512) 555-0142", email: "maria@example.com" });
    await drain(t.ctx);
    await useLink(t, b);
    const card = plain((await b.follow("/onboarding")).body);
    expect(card).toContain("again every month or year until you cancel"); // the renewal, before the button that starts it
    expect(card).toContain("you agree to our Terms of service");
    await b.follow("/onboarding/billing");
    // One profile is picked for them, and it may be their church's.
    const consent = (await b.follow("/auth/google/start")).body;
    expect(consent).toContain("Your permission");
    expect(consent).toContain('href="/onboarding/location"');
    expect((await b.go("GET", "/onboarding/location")).body).toContain('href="/auth/google/start"');
    await b.close();
  });

  it("puts the cursor on a mistake in the account settings and keeps the time zone picked", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const b = await signIn(t);
    const csrf = field((await b.go("GET", "/account")).body, "csrf");
    const email = (await b.go("POST", "/account/email", { csrf, email: "maria@" })).body;
    expect(email).toContain("<title>Error: Account settings | Profile Pilot</title>");
    expect(email).toMatch(/id="new_email"[^>]*aria-invalid="true"[^>]*autofocus/);
    const name = (await b.go("POST", "/account/details", { csrf, owner_name: "", timezone: "America/Denver" })).body;
    expect(name).toMatch(/value="America\/Denver" selected/);
    expect(name.match(/ selected/g)).toHaveLength(1);
    await set(t, "sms_opted_out_at = $1", t.clock.now());
    expect(plain((await b.go("GET", "/account")).body)).toContain("Texts to (512) 555-0142 are off, because that phone texted STOP.");
    const login = await browser(t);
    const lf = await login.go("GET", "/login");
    expect((await login.go("POST", "/login", { form_token: field(lf.body, "form_token"), who: "maria" })).body).toMatch(/id="who"[^>]*autofocus/);
    await b.close();
    await login.close();
  });

  it("counts one reply and one photo in the singular, and gives someone who answered YES a button to go on", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, draft_text, status, created_at) VALUES ($1, 'r1', 'x', 'posted', $2)`, [a.id, t.clock.now()]);
    const b = await signIn(t);
    expect((await b.go("GET", "/history")).body).toContain("1 reply posted · 0 photos posted");
    await b.close();
    const u = await createTestEnv();
    const s = await toTexting(u, true);
    expect((await s.follow("/onboarding")).body).toContain("I've answered, check now");
    await s.close();
  });
});

describe("what we say while Google moderates a reply", () => {
  it("says when it shows, and once, a day later, that Google is still checking", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work", createTime: t.clock.now() });
    t.mocks.google.nextReplyState = "PENDING";
    await handleReviewNotification(t.ctx, { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    await ownerTexts(t, "YES");
    expect(lastText(t)).toBe("Posted your reply to Sam C.'s review on Google. It usually shows within 10 minutes.");
    const id = (await t.ctx.db.query<{ id: string }>(`SELECT id FROM review_drafts`)).rows[0]!.id;
    const n = textsTo(t).length;
    t.clock.advance(HOUR);
    await checkReplyState(t.ctx, id, 2);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(n);
    t.clock.advance(DAY);
    await checkReplyState(t.ctx, id, 7);
    await checkReplyState(t.ctx, id, 8);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(n + 1);
    expect(lastText(t)).toContain("Google is still checking your reply to Sam C.'s review, so it may not show yet.");
    // And if it is turned down later, they are asked for new words.
    t.mocks.google.reviews.get(r.name)!.reply!.state = "REJECTED";
    await checkReplyState(t.ctx, id, 9);
    await drain(t.ctx);
    expect(lastText(t)).toContain("Google didn't accept the reply to Sam C.'s review");
  });
});

describe("what outside reviewers look for", () => {
  it("covers Google's rules for a privacy policy, and says who keeps copies of texts and photos", async () => {
    const t = await createTestEnv();
    const b = await browser(t);
    const page = plain((await b.go("GET", "/privacy")).body).replace(/\s+/g, " ");
    for (const must of ["Google API Services User Data Policy, including its Limited Use requirements", "train AI models", "stored encrypted", "deleted after 30 days", "The companies that carry our texts and emails hold their own copies for a while", "No mobile information will be sold or shared"]) expect(page).toContain(must);
    await b.close();
  });

  it("names the company and its address on every public page once they are set", async () => {
    const t = await createTestEnv({ COMPANY_NAME: "Example Pilot LLC", COMPANY_POSTAL_ADDRESS: "1 Main St, Austin, TX 78701" });
    const b = await browser(t);
    for (const url of ["/", "/pricing", "/terms"]) expect((await b.go("GET", url)).body).toContain("Profile Pilot is run by Example Pilot LLC, 1 Main St, Austin, TX 78701.");
    await b.close();
    const none = await browser(await createTestEnv());
    expect((await none.go("GET", "/")).body).not.toContain("is run by");
    await none.close();
  });

  it("shows a visitor the newer features, each worded as the app behaves", async () => {
    const t = await createTestEnv();
    const b = await browser(t);
    const how = plain((await b.go("GET", "/how-it-works")).body);
    for (const word of ["LINK", "HOLIDAYS OFF", "CATCHUP OFF", "HELP", "closed Dec 25", "Reviews in Spanish"]) expect(how).toContain(word);
    const home = (await b.go("GET", "/")).body;
    expect(home).toContain("Your Google review link and a QR code to print");
    expect(home).toContain('id="q-ask"');
    expect((await b.go("GET", "/questions")).body).toContain('id="q-new-phone"');
    await b.close();
  });
});
