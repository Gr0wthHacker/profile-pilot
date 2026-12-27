import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_REFUND_POLICY, loadConfig } from "../src/config.js";
import { hmac } from "../src/lib/crypto.js";
import { isRefundRequest } from "../src/lib/replies.js";
import { smsSegments } from "../src/lib/text.js";
import { DAY } from "../src/lib/time.js";
import { requireAccount } from "../src/services/accounts.js";
import { needsYou } from "../src/services/operator.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const RULE = "write to help@example.com within 30 days of your first payment and we'll refund that payment in full, whether it was for a month or a year";
const plain = (body: string) => body.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const set = (t: TestEnv, id: string, sql: string, ...p: unknown[]) => t.ctx.db.query(`UPDATE accounts SET ${sql} WHERE id = $1`, [id, ...p]);
async function pageAs(t: TestEnv, id: string, url: string) {
  const app = await buildServer(t.ctx);
  const value = `${id}.0.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
  const res = await app.inject({ method: "GET", url, headers: { cookie: `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}` } });
  await app.close();
  return plain(res.body);
}

describe("the refund rule", () => {
  it("reads the same in the terms, the answers, checkout and the cancel page", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    for (const url of ["/terms", "/pricing", "/questions"]) expect(await pageAs(t, a.id, url), url).toContain(RULE);
    await set(t, a.id, `billing_status = 'active'`);
    expect(await pageAs(t, a.id, "/account/cancel")).toContain(RULE);
    await set(t, a.id, `status = 'pending', billing_status = 'none', stripe_subscription_id = NULL`);
    const checkout = await pageAs(t, a.id, "/onboarding");
    expect(checkout).toContain(RULE);
    expect(checkout).toContain("If you don't finish setting up, we cancel your trial before it ends and you pay nothing.");
    expect(await pageAs(t, a.id, "/account/cancel")).not.toContain("refund"); // nothing has been paid
  });

  it("is a setting, with {support} filled in, and the same default in .env.example and render.yaml", () => {
    expect(loadConfig({ REFUND_POLICY_TEXT: "Ask {support}.", SUPPORT_EMAIL: "x@y.test" }).REFUND_POLICY_TEXT).toBe("Ask x@y.test.");
    for (const f of [".env.example", "render.yaml"]) expect(readFileSync(f, "utf8"), f).toContain(`"${DEFAULT_REFUND_POLICY}"`);
  });

  it("the setup rule is in the terms and the answers only while it is on", async () => {
    for (const [setting, on] of [["cancel", true], ["charge", false]] as const) {
      const t = await createTestEnv({ UNFINISHED_SETUP: setting });
      const a = await createActiveAccount(t);
      const terms = await pageAs(t, a.id, "/terms");
      expect(terms.includes("we don't charge you: we cancel the trial shortly before it ends")).toBe(on);
      expect(terms.includes("your card is charged that day, even if you haven't finished setting up.")).toBe(!on);
      expect((await pageAs(t, a.id, "/questions")).includes("If you never finish, we cancel the trial and don't charge you.")).toBe(on);
    }
  });
});

describe("asking for a refund by text", () => {
  it("knows the ways to ask, and never an owner's own reply about one", () => {
    for (const s of [
      "refund", "Refund!", "REFUND PLEASE", "I want my money back", "can I get a refund", "Can I get a refund? This isn't for me and my wife is mad", "how do I get my money back?", "I'd like a refund for this month please",
      "refund me", "Can you refund my last payment?", "cancel and refund", "I need a full refund", "give me my money back", "money back please", "Hi, I want a refund. It never worked.", "could I get a refund please",
    ]) expect(isRefundRequest(s), s).toBe(true);
    for (const s of [
      "We refunded you in full, Sam. Sorry it went wrong.", "I can get you a refund", "Sorry about that. Call me and I'll refund you", "You can have your money back any time", "Thanks Sam! We don't do refunds on parts", "Your refund is on the way", "We'd be glad to give you your money back",
      "Hi Dana, we want you happy, so a refund is on its way", "No refund was asked for, but thanks for the kind words", "yes", "money well spent, thanks!", "Give me a call", "I want my truck back on the road too", 'Liked "Our refund rule: https://x.test/terms"', "",
    ]) expect(isRefundRequest(s), s).toBe(false);
  });

  it("gets one short answer, tells us, and leaves the draft waiting", async () => {
    const t = await createTestEnv({ PUBLIC_BASE_URL: "https://www.getprofilepilot.com", SUPPORT_EMAIL: "help@getprofilepilot.com" });
    const a = await createActiveAccount(t);
    await set(t, a.id, `billing_status = 'active', first_paid_at = $2, trial_ends_at = $2`, t.clock.now());
    await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at, prompted_at, expires_at) VALUES ($1, 'r1', 5, 'Thanks!', 'awaiting', $2, $2, $3)`, [a.id, t.clock.now(), new Date(t.clock.now().getTime() + DAY)]);
    expect(await ownerTexts(t, "I want my money back")).toBe("refund");
    expect(textsTo(t)).toEqual(["Profile Pilot: we got your refund request and will email you. Our refund rule: https://www.getprofilepilot.com/terms#refunds To end your plan too, reply CANCEL."]);
    expect(smsSegments(lastText(t))).toBe(1);
    expect((await t.ctx.db.query<{ status: string; pending_edit: string | null }>(`SELECT status, pending_edit FROM review_drafts`)).rows).toEqual([{ status: "awaiting", pending_edit: null }]);
    expect(t.mocks.alerts.sent).toEqual([{ title: "an owner asked for a refund by text", detail: expect.objectContaining({ accountId: a.id, billing: "active", firstCharge: t.clock.now().toISOString() }) }]);
    expect((await needsYou(t.ctx)).find((n) => n.kind === "refund")).toMatchObject({ accountId: a.id, daily: true });
    // Said over and over: no flood of texts, and one alert.
    for (let i = 0; i < 6; i++) await ownerTexts(t, "REFUND");
    expect(textsTo(t)).toHaveLength(3);
    expect(t.mocks.alerts.sent).toHaveLength(1);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
  });

  it("someone still in their trial hears that there is nothing to refund", async () => {
    const t = await createTestEnv({ SUPPORT_EMAIL: "help@getprofilepilot.com" });
    await createActiveAccount(t);
    await ownerTexts(t, "can i get a refund");
    expect(lastText(t)).toBe("Profile Pilot: you haven't been charged, so there's nothing to refund. To leave before you are, reply CANCEL. Charged anyway? Write to help@getprofilepilot.com");
    expect(smsSegments(lastText(t))).toBe(1);
  });

  it("isn't taken from a photo's caption, and after STOP it reaches us without a text back", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    expect(await ownerTexts(t, "refund", { media: [{ url: "https://m.test/1", contentType: "image/jpeg" }] })).toBe("photo");
    await ownerTexts(t, "STOP");
    const n = textsTo(t).length;
    await ownerTexts(t, "I want my money back");
    expect(textsTo(t)).toHaveLength(n);
    expect(t.mocks.alerts.sent.map((a) => a.title)).toContain("an owner asked for a refund by text");
  });
});

describe("when we answer", () => {
  it("is said where the support address is, and is a setting", async () => {
    for (const [env, text] of [[{}, "We answer within one business day."], [{ SUPPORT_HOURS_TEXT: "We answer the same day." }, "We answer the same day."]] as const) {
      const t = await createTestEnv(env);
      const a = await createActiveAccount(t);
      for (const url of ["/terms", "/privacy", "/questions"]) expect(await pageAs(t, a.id, url), url).toContain(`help@example.com. ${text}`);
      await set(t, a.id, `operator_hold_at = $2`, t.clock.now());
      for (const url of ["/history", "/account"]) expect(await pageAs(t, a.id, url), url).toContain(`help@example.com. ${text}`);
    }
  });
});
