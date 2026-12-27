import { describe, expect, it } from "vitest";
import { hmac } from "../src/lib/crypto.js";
import { DAY } from "../src/lib/time.js";
import { type Account, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { exportAccount } from "../src/services/export.js";
import { LEAVING_REASONS, leavingToken, recentFeedback, saveLeaving } from "../src/services/feedback.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { runAction } from "../src/services/operator.js";
import { buildDigest } from "../src/services/ops-digest.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const left = (t: TestEnv) => recentFeedback(t.ctx, "leaving", new Date(0));
async function page(t: TestEnv, a: Account) {
  const app = await buildServer(t.ctx);
  const value = `${a.id}.${a.session_version}.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
  const cookie = `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`;
  const get = (url: string) => app.inject({ method: "GET", url, headers: { cookie } });
  const post = (url: string, form: Record<string, string>) => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(form).toString() });
  return { get, post, close: () => app.close() };
}
const closedMail = (t: TestEnv) => t.mocks.email.sent.find((m) => m.subject === "Profile Pilot: your account is closed")!;

describe("why they leave", () => {
  it("on the web: asked once it is done, never before, and never needed", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const p = await page(t, a);
    const before = await p.get("/account/cancel");
    expect(before.body).not.toContain("why did you leave");
    const done = await p.post("/account/cancel", { csrf: /name="csrf" value="([^"]+)"/.exec(before.body)![1]! });
    expect((await requireAccount(t.ctx, a.id)).status).toBe("cancelled"); // before any answer
    expect(done.body).toContain("You&#39;re cancelled".replace("&#39;", "'"));
    for (const label of Object.values(LEAVING_REASONS)) expect(done.body.replace(/&#39;/g, "'")).toContain(label);
    expect(done.body).not.toMatch(/name="reason"[^>]*(?:required|checked)/);
    const token = /name="t" value="([^"]+)"/.exec(done.body)![1]!;
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
    // They have just been asked, so the email doesn't ask again.
    expect(closedMail(t).text).not.toContain("/leaving");

    expect((await p.post("/leaving", { t: token })).statusCode).toBe(400); // nothing picked: says so, saves nothing
    expect(await left(t)).toEqual([]);
    expect((await p.post("/leaving", { t: token, reason: "price", words: "  Too slow   a season  " })).statusCode).toBe(200);
    expect(await left(t)).toMatchObject([{ reason: "price", answer: "Too slow a season", name: "Rivera Plumbing" }]);
    expect((await p.post("/leaving", { t: `${token}x`, reason: "bother" })).statusCode).toBe(400);
    expect((await p.post("/leaving", { t: token, reason: "made_up" })).statusCode).toBe(400);
    expect(await left(t)).toHaveLength(1);
    await p.close();
  });

  it("the link names one account, runs out, and opens nothing for an account that hasn't left", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const p = await page(t, a);
    const token = leavingToken(t.ctx, a.id);
    expect((await p.get(`/leaving?t=${token}`)).statusCode).toBe(400);
    await t.ctx.db.query(`UPDATE accounts SET status = 'deleted' WHERE id = $1`, [a.id]);
    expect((await p.get(`/leaving?t=${token}`)).statusCode).toBe(200);
    t.clock.advance(31 * DAY);
    expect((await p.get(`/leaving?t=${token}`)).statusCode).toBe(400);
    await p.close();
  });

  it("by text: the STOP confirmation asks nothing, and the closing email has the link", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "CANCEL");
    expect(textsTo(t)).toHaveLength(1);
    expect(textsTo(t)[0]).not.toMatch(/\?.*why|why|reason|leaving\b/i);
    t.clock.advance(4 * DAY);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(1);
    const link = /https:\/\/pilot\.test(\/leaving\?t=\S+)/.exec(closedMail(t).text)![1]!;
    const p = await page(t, a);
    expect((await p.get(link)).body).toContain("why did you leave?");
    await p.close();
  });

  it("in Stripe's portal: what they picked there is kept, and they aren't asked twice", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", reason: "cancellation_requested", feedback: "too_expensive", comment: "Back in spring" });
    await drain(t.ctx);
    expect(await left(t)).toMatchObject([{ reason: "price", answer: "Back in spring" }]);
    expect(closedMail(t).text).not.toContain("/leaving");
  });

  it("isn't asked of someone we closed ourselves", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await runAction(t.ctx, a.id, "close", { operator: "op@example.com", reason: "they asked by phone" });
    await drain(t.ctx);
    expect(closedMail(t).text).not.toContain("/leaving");
  });

  it("shows in the Monday email and in their data, and their words go after a year", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: "op@example.com" });
    const a = await createActiveAccount(t);
    t.clock.set(new Date("2026-12-12T15:00:00Z"));
    await saveLeaving(t.ctx, a.id, "few_reviews", "Two reviews a year. Card 4242 4242 4242 4242");
    expect(JSON.stringify((await exportAccount(t.ctx, a)).whatYouToldUs)).toContain("Two reviews a year");
    t.clock.set(new Date("2026-12-14T14:00:00Z"));
    const mail = (await buildDigest(t.ctx))!.text;
    expect(mail).toContain("Why people left this week\n- ");
    expect(mail).toContain(`I don't get enough reviews. "Two reviews a year. Card [number removed]"`);
    t.clock.advance(366 * DAY);
    await purgeExpired(t.ctx);
    expect(await left(t)).toMatchObject([{ reason: "few_reviews", answer: null }]);
  });
});
