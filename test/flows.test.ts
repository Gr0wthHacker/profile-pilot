import { describe, expect, it } from "vitest";
import { isStopPhrase, isTapback, isYes } from "../src/lib/replies.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { drain, schedulerTick } from "../src/queue/worker.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { sendToOwner } from "../src/services/messaging.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { connectGoogle, giveConsent } from "../src/services/onboarding.js";
import { createActiveAccount, createTestEnv, failQueryOnce, lastText, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

async function newReview(t: TestEnv, accountId: string, opts: { stars?: 1 | 2 | 3 | 4 | 5; comment?: string; reviewer?: string } = {}) {
  const r = t.mocks.google.addReview({ reviewerName: opts.reviewer ?? "Sam Carter", starRating: opts.stars ?? 5, comment: opts.comment ?? "Fixed our water heater same day. Great work!" });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  return r;
}
const draft = async (t: TestEnv, reviewName: string) =>
  (await t.ctx.db.query<{ status: string; pending_edit: string | null; final_text: string | null }>(`SELECT status, pending_edit, final_text FROM review_drafts WHERE review_name = $1`, [reviewName])).rows[0];
async function runFor(t: TestEnv, ms: number, step = HOUR) {
  for (let done = 0; done < ms; done += step) {
    t.clock.advance(step);
    await drain(t.ctx);
  }
}

describe("reading owner replies", () => {
  it("recognises everyday yeses, tapbacks and opt-outs", () => {
    for (const y of ["YES please", "yes, post it", "Looks good", "👍🏽", "Yes 👍", "ok thanks", "Yes!", "y"]) expect(isYes(y), y).toBe(true);
    for (const n of ["yes but change the name", "no", "Thanks for the reply to Sam", "Liked “New review”", ""]) expect(isYes(n), n).toBe(false);
    expect(isTapback('Liked “New 5-star review from Sam C.: "Great work!"”')).toBe(true);
    expect(isTapback('Reacted 👍 to "New 5-star review"')).toBe(true);
    expect(isTapback("Loved an image")).toBe(false);
    for (const s of ["stop please", "Stop texting me", "unsubscribe me", "STOP!"]) expect(isStopPhrase(s), s).toBe(true);
    for (const s of ["stop by the house on Friday to look at the leak", "please don't stop the review texts"]) expect(isStopPhrase(s), s).toBe(false);
  });
});

describe("text flows: audit fixes", () => {
  it("a tapback on the draft is never read back or posted, and a 'YES please' posts it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    await ownerTexts(t, 'Liked “New 5-star review from Sam C.: "Fixed our water heater same day."”');
    expect(lastText(t)).toContain("Reactions don't come through");
    expect((await draft(t, r.name))?.pending_edit).toBeNull();
    await ownerTexts(t, "YES please 👍🏽");
    expect((await draft(t, r.name))?.status).toBe("posted");
  });

  it("'Yes please' to the opt-in prompt opts in, and an unclear answer gets a short nudge", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET sms_opt_in_at = NULL, status = 'pending', opt_in_prompted_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    expect(await ownerTexts(t, "what is this?")).toBe("awaiting_opt_in");
    expect(lastText(t)).toContain("reply YES to finish setting up");
    expect(await ownerTexts(t, "Yes please")).toBe("opt_in");
  });

  it("CANCEL in reply to the trial-ending text cancels before the first charge", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const trialEnd = new Date(t.clock.now().getTime() + 2 * DAY);
    await t.ctx.db.query(`UPDATE accounts SET trial_ends_at = $2 WHERE id = $1`, [a.id, trialEnd]);
    await ownerTexts(t, "CANCEL");
    expect(lastText(t)).toContain("Reply START"); // more than an hour left, so START is still offered
    await runFor(t, 2 * DAY - HOUR);
    expect(t.clock.now().getTime()).toBeLessThan(trialEnd.getTime());
    expect(t.mocks.billing.cancelled).toContain("sub_1");
  });

  it("a passing database error while handling STOP doesn't lose it: the carrier's retry is processed", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const { handleInboundSms } = await import("../src/services/inbound.js");
    // STOP's changes now commit in one transaction, so the failure is injected inside it too.
    failQueryOnce(t, (sql) => sql.includes("INSERT INTO consent_records"));
    const sms = { providerId: "stop-1", from: OWNER_MOBILE, to: "+15555550100", text: "STOP", media: [] };
    await expect(handleInboundSms(t.ctx, sms)).rejects.toThrow("connection reset");
    expect(await handleInboundSms(t.ctx, sms)).toBe("stop");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).not.toBeNull();
  });

  it("when a text can never be delivered, the email copy still goes", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.sms.send = async () => {
      throw new Error("number blocked");
    };
    await sendToOwner(t.ctx, a, { kind: "info", body: "Hello" });
    await runFor(t, 4 * HOUR, 30 * 60_000);
    expect(t.mocks.email.sent.some((e) => e.text.includes("Hello"))).toBe(true);
  });

  it("when the AI can't draft, the owner still hears about the review and can write their own reply", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.llm.draftReviewReply = async () => {
      throw new Error("refused");
    };
    const r = await newReview(t, a.id, { stars: 1, comment: "Never showed up." });
    expect(lastText(t)).toContain("couldn't write a draft");
    expect(t.mocks.alerts.sent.some((s) => s.title.includes("review draft failed"))).toBe(true);
    await ownerTexts(t, "yes");
    expect(lastText(t)).toContain("no draft for this one");
    await ownerTexts(t, "Sorry we missed you. Please call me so we can make it right.");
    await ownerTexts(t, "yes");
    expect((await draft(t, r.name))?.final_text).toContain("Sorry we missed you");
  });

  it("cancelling one account leaves review notifications on for another account under the same Google business", async () => {
    const t = await createTestEnv();
    const first = await createActiveAccount(t);
    const second = await createActiveAccount(t, { mobile: "+15125550111", locationId: "locations/second" });
    await t.ctx.db.query(`UPDATE accounts SET google_location_id = '2003' WHERE id = $1`, [second.id]);
    await requestCancellation(t.ctx, first.id, "test");
    await drain(t.ctx);
    expect(t.mocks.google.notificationsDisabledFor).toHaveLength(0);
  });

  it("a Google error at the consent step still sends the opt-in text, and notifications are retried", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET consent_at = NULL, sms_opt_in_at = NULL, status = 'pending' WHERE id = $1`, [a.id]);
    const orig = t.mocks.google.enableNotifications.bind(t.mocks.google);
    let fail = true;
    t.mocks.google.enableNotifications = async (tok, name) => {
      if (fail) {
        fail = false;
        throw new Error("Google 500");
      }
      return orig(tok, name);
    };
    await giveConsent(t.ctx, a.id, "web");
    await drain(t.ctx);
    expect(lastText(t)).toContain("Reply YES");
    await runFor(t, 10 * 60_000, 60_000);
    expect(t.mocks.google.notificationsEnabledFor).toContain("accounts/1001");
  });

  it("reconnecting with a Google account that doesn't manage the old profile sends them to pick again", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET google_refresh_token_enc = NULL, google_disconnected_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    t.mocks.google.locations.splice(0, t.mocks.google.locations.length, { accountName: "accounts/9", locationId: "91", title: "Other A" }, { accountName: "accounts/9", locationId: "92", title: "Other B" });
    t.mocks.google.identity.sub = `sub-${a.id}`;
    await connectGoogle(t.ctx, a.id, await t.mocks.google.exchangeCode());
    expect((await requireAccount(t.ctx, a.id)).google_location_id).toBeNull();

    // And a Google account with no profiles is refused before anything is saved.
    t.mocks.google.locations.splice(0);
    await t.ctx.db.query(`UPDATE accounts SET google_refresh_token_enc = NULL WHERE id = $1`, [a.id]);
    await expect(connectGoogle(t.ctx, a.id, await t.mocks.google.exchangeCode())).rejects.toThrow("doesn't manage any business profiles");
    expect((await requireAccount(t.ctx, a.id)).google_refresh_token_enc).toBeNull();
  });

  it("drafts that queued during the STOP grace period go out after START", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id, { reviewer: "Sam Carter" });
    const second = await newReview(t, a.id, { reviewer: "Lee Park", stars: 4, comment: "Good job." });
    await ownerTexts(t, "STOP");
    await runFor(t, 49 * HOUR); // the first draft expires meanwhile
    await ownerTexts(t, "START");
    expect((await draft(t, second.name))?.status).toBe("awaiting");
    expect(lastText(t)).toContain("Lee P.");
  });

  it("a YES just after a draft expired says so and texts it again, and doesn't approve the next draft unread", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id, { reviewer: "Sam Carter" });
    await runFor(t, 49 * HOUR);
    await ownerTexts(t, "Yes");
    expect(lastText(t)).toContain("expired");
    expect(lastText(t)).toContain('Draft reply: "Thanks so much, Sam!');
    expect(t.mocks.google.replies).toHaveLength(0);
    t.clock.advance(HOUR);
    await ownerTexts(t, "Yes"); // now they mean it
    expect(t.mocks.google.replies).toHaveLength(1);

    const r1 = await newReview(t, a.id, { reviewer: "Ann Lee" });
    const r2 = await newReview(t, a.id, { reviewer: "Lee Park", stars: 1, comment: "Bad." });
    t.clock.advance(48 * HOUR + 10_000); // Ann's expires; Lee's goes out
    await drain(t.ctx);
    expect((await draft(t, r1.name))?.status).toBe("expired");
    await ownerTexts(t, "Yes"); // meant for Ann's
    expect((await draft(t, r2.name))?.status).toBe("awaiting");
    expect(lastText(t)).toContain("Just checking");
  });

  it("a review removed before the YES is skipped with a clear text, not five retries", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    t.mocks.google.reviews.delete(r.name);
    await ownerTexts(t, "yes");
    expect((await draft(t, r.name))?.status).toBe("skipped");
    expect(lastText(t)).toContain("was removed from Google");
  });

  it("an own reply too long to read back is refused politely", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    await ownerTexts(t, "Thank you so much. ".repeat(90));
    expect(lastText(t)).toContain("under 1,300 characters");
    expect((await draft(t, r.name))?.pending_edit).toBeNull();
  });

  it("'stop please' opts out, and a YES sent as MMS with a text part still counts as YES", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await newReview(t, a.id);
    expect(await ownerTexts(t, "YES", { media: [{ url: "https://media.example/part.txt", contentType: "text/plain" }] })).toBe("decision");
    expect((await draft(t, r.name))?.status).toBe("posted");
    expect(await ownerTexts(t, "stop please")).toBe("stop");
    expect((await requireAccount(t.ctx, a.id)).sms_opted_out_at).not.toBeNull();
  });

  it("STOP after cancelling on the web finishes closing now, not three days later", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET status = 'cancelled', offboard_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    await ownerTexts(t, "STOP");
    expect(lastText(t)).toContain("already being closed");
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
  });

  it("one account with a broken time zone doesn't stop the scheduler for everyone", async () => {
    const t = await createTestEnv();
    const good = await createActiveAccount(t);
    const bad = await createActiveAccount(t, { mobile: "+15125550111", locationId: "locations/second" });
    await t.ctx.db.query(`UPDATE accounts SET timezone = 'Not/AZone', google_location_id = '2003' WHERE id = $1`, [bad.id]);
    await newReview(t, good.id);
    t.clock.advance(49 * HOUR);
    await schedulerTick(t.ctx);
    const r = await t.ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts WHERE account_id = $1`, [good.id]);
    expect(r.rows[0]?.status).toBe("expired");
  });

  it("an owner who lost their browser before connecting Google gets a link by email to carry on", async () => {
    const t = await createTestEnv();
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    await t.ctx.db.query(`UPDATE accounts SET billing_status = 'trialing' WHERE id = $1`, [a.id]);
    const { buildServer } = await import("../src/web/server.js");
    const app = await buildServer(t.ctx);
    const home = await app.inject({ method: "GET", url: "/" });
    const formToken = /name="form_token" value="([^"]+)"/.exec(home.body)?.[1] ?? "";
    const cookie = String(home.headers["set-cookie"] ?? "").split(";")[0];
    const res = await app.inject({
      method: "POST",
      url: "/signup",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ form_token: formToken, owner_name: "Maria", mobile: "(512) 555-0142", email: "someone@else.com" }).toString(),
    });
    expect(res.body).toContain("Check your email");
    await drain(t.ctx); // the email goes from a job, so the page takes the same time whether or not the number has an account
    const mail = t.mocks.email.sent.at(-1)!;
    expect(mail.to).toBe("maria@example.com"); // only ever the address already on the account
    const link = /https:\/\/pilot\.test(\/resume\?t=\S+)/.exec(mail.text)![1]!;
    // Opening the link (or a mail scanner fetching it) only shows a Continue button.
    const opened = await app.inject({ method: "GET", url: link });
    expect(opened.statusCode).toBe(200);
    expect(String(opened.headers["set-cookie"] ?? "")).not.toContain("pp_session=");
    const t1 = decodeURIComponent(link.split("t=")[1]!);
    const post = () => app.inject({ method: "POST", url: "/resume", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ t: t1 }).toString() });
    const resumed = await post();
    expect(resumed.statusCode).toBe(302);
    expect(String(resumed.headers["set-cookie"])).toContain("pp_session=");
    expect((await post()).statusCode).toBe(400); // works once
    t.clock.advance(2 * HOUR);
    expect((await app.inject({ method: "GET", url: link })).statusCode).toBe(400);
    await app.close();
  });
});
