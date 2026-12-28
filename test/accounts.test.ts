import { describe, expect, it } from "vitest";
import { enqueue } from "../src/queue/queue.js";
import { DAY } from "../src/lib/time.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { createActiveAccount, createTestEnv, drain, lastText, OWNER_MOBILE, ownerTexts, textsTo } from "./helpers.js";

describe("shared texting line", () => {
  it("never answers a number that isn't a customer", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    expect(await ownerTexts(t, "hi is this the plumber?", { from: "+12145550199" })).toBe("ignored_unknown_sender");
    expect(t.mocks.sms.sent).toHaveLength(0);
  });

  it("ignores a webhook delivered twice", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const { handleInboundSms } = await import("../src/services/inbound.js");
    const sms = { providerId: "dup-1", from: OWNER_MOBILE, to: "+15555550100", text: "hello", media: [] };
    expect(await handleInboundSms(t.ctx, sms)).toBe("other");
    expect(await handleInboundSms(t.ctx, sms)).toBe("duplicate");
  });

  it("answers HELP", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await ownerTexts(t, "help");
    expect(lastText(t)).toContain("Reply YES to approve a draft");
    expect(lastText(t)).toContain("https://pilot.test/history");
  });
});

describe("leaving", () => {
  it("STOP stops texts at once, then after the grace period revokes Google, cancels billing and deletes stored data", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);

    expect(await ownerTexts(t, "STOP")).toBe("stop");
    expect(lastText(t)).toBe(
      "Profile Pilot: you're unsubscribed and won't get more texts. Your account will be cancelled and our access to your Google profile removed on Dec 5. Changed your mind? Reply START before then.",
    );
    expect(await ownerTexts(t, "STOP")).toBe("stop"); // a second STOP sends nothing more
    expect(textsTo(t).filter((m) => m.includes("unsubscribed"))).toHaveLength(1);
    expect(t.mocks.google.revoked).toEqual([]);
    expect(await ownerTexts(t, "yes")).toBe("ignored_opted_out"); // only START lifts the carrier's block, so only START undoes a STOP
    expect(await ownerTexts(t, "START")).toBe("start"); // START during the grace period resubscribes...
    expect(await ownerTexts(t, "STOP")).toBe("stop"); // ...and STOP again restarts the clock

    t.clock.advance(3 * DAY + 60_000);
    await drain(t.ctx);
    expect(t.mocks.google.revoked).toEqual(["refresh-1"]);
    expect(t.mocks.google.notificationsDisabledFor).toEqual(["accounts/1001"]);
    expect(t.mocks.billing.cancelled).toEqual(["sub_1"]);

    const acct = await t.ctx.db.query<{ status: string; google_refresh_token_enc: string | null }>(`SELECT status, google_refresh_token_enc FROM accounts WHERE id = $1`, [a.id]);
    expect(acct.rows[0]).toEqual({ status: "deleted", google_refresh_token_enc: null });
    expect((await t.ctx.db.query(`SELECT * FROM api_content`)).rowCount).toBe(0);
    const bodies = await t.ctx.db.query<{ body: string }>(`SELECT body FROM messages WHERE kind = 'review_prompt'`);
    expect(bodies.rows[0]?.body).toBe("[removed: account closed]");
    const consents = await t.ctx.db.query<{ kind: string; granted: boolean }>(`SELECT kind, granted FROM consent_records WHERE account_id = $1`, [a.id]);
    expect(consents.rows).toContainEqual({ kind: "sms_opt_out", granted: false });

    // nothing more is sent afterwards
    const before = textsTo(t).length;
    await ownerTexts(t, "yes");
    expect(textsTo(t).length).toBe(before);
  });

  it("START during the grace period keeps the account and opts back in", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "stop");
    expect(await ownerTexts(t, "hello?")).toBe("ignored_opted_out");
    expect(await ownerTexts(t, "START")).toBe("start");
    expect(lastText(t)).toContain("you're back on");
    t.clock.advance(4 * DAY);
    await drain(t.ctx);
    const acct = await t.ctx.db.query<{ status: string; sms_opted_out_at: Date | null }>(`SELECT status, sms_opted_out_at FROM accounts WHERE id = $1`, [a.id]);
    expect(acct.rows[0]).toEqual({ status: "active", sms_opted_out_at: null });
    expect(t.mocks.google.revoked).toHaveLength(0);
    const kinds = await t.ctx.db.query<{ kind: string }>(`SELECT kind FROM consent_records WHERE account_id = $1 ORDER BY created_at`, [a.id]);
    expect(kinds.rows.map((r) => r.kind)).toEqual(["sms_opt_out", "sms_opt_in"]);
  });

  it("answers HELP even after STOP", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await ownerTexts(t, "stop");
    await ownerTexts(t, "HELP");
    expect(lastText(t)).toContain("Help: help@example.com");
  });

  it("cancelling on the web after STOP closes the account straight away", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "stop");
    const { requestCancellation } = await import("../src/services/offboarding.js");
    await requestCancellation(t.ctx, a.id, "cancelled on the web");
    await drain(t.ctx);
    expect(t.mocks.google.revoked).toEqual(["refresh-1"]);
  });

  it("retries a failed offboarding when asked again, and alerts when it gives up", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const realRevoke = t.mocks.google.revoke.bind(t.mocks.google);
    t.mocks.google.revoke = async () => {
      throw new Error("Google is down");
    };
    const { requestCancellation } = await import("../src/services/offboarding.js");
    await requestCancellation(t.ctx, a.id, "test");
    for (let i = 0; i < 12; i++) {
      await drain(t.ctx);
      t.clock.advance(2 * 3600_000);
    }
    expect(t.mocks.alerts.sent.map((x) => x.title)).toContain("job account.offboard gave up");
    t.mocks.google.revoke = realRevoke;
    await requestCancellation(t.ctx, a.id, "test again");
    await drain(t.ctx);
    const acct = await t.ctx.db.query<{ status: string }>(`SELECT status FROM accounts WHERE id = $1`, [a.id]);
    expect(acct.rows[0]?.status).toBe("deleted");
  });

  it("cancelling the subscription in Stripe's portal also offboards", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "cancellation_requested" });
    await drain(t.ctx);
    const acct = await t.ctx.db.query<{ status: string }>(`SELECT status FROM accounts WHERE id = $1`, [a.id]);
    expect(acct.rows[0]?.status).toBe("deleted");
    expect(t.mocks.google.revoked).toHaveLength(1);
  });
});

describe("30-day rule for Google API content", () => {
  it("purges review text and redacts texts that quoted Google data after 30 days", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    await ownerTexts(t, "YES");

    t.clock.advance(29 * DAY);
    expect(await purgeExpired(t.ctx)).toMatchObject({ apiContent: 0, messages: 0 });

    t.clock.advance(2 * DAY);
    const res = await purgeExpired(t.ctx);
    expect(res.apiContent).toBe(1);
    expect(res.messages).toBe(2); // the prompt that quoted the review, and the notice that named the reviewer
    const prompt = await t.ctx.db.query<{ body: string }>(`SELECT body FROM messages WHERE kind = 'review_prompt'`);
    expect(prompt.rows[0]?.body).toContain("[removed after 30 days");
    // our own draft and the owner's reply are kept
    const draft = await t.ctx.db.query<{ draft_text: string }>(`SELECT draft_text FROM review_drafts`);
    expect(draft.rows[0]?.draft_text).toContain("Thanks so much");
  });
});

describe("billing", () => {
  it("tracks subscription status from Stripe and texts before the trial ends", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null });
    const r = await t.ctx.db.query<{ billing_status: string }>(`SELECT billing_status FROM accounts WHERE id = $1`, [a.id]);
    expect(r.rows[0]?.billing_status).toBe("active");

    const trialEnd = new Date("2026-12-05T15:00:00Z");
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "trialing", trialEnd });
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd });
    // Stripe says so three days ahead; the text goes on day 12, two days before the end.
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.startsWith("Your Profile Pilot trial ends"))).toHaveLength(0);
    t.clock.advance(DAY);
    await drain(t.ctx);
    expect(lastText(t)).toBe("Your Profile Pilot trial ends on Dec 5, then it's $39 a month. Text a job photo any time and I'll post it. To cancel, reply CANCEL.");
  });

  it("stops working for an account whose subscription is unpaid", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "unpaid", trialEnd: null });
    expect(await ownerTexts(t, "hello")).toBe("not_active");
    expect(lastText(t)).toContain("isn't active right now");
  });
});
