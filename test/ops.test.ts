import { describe, expect, it } from "vitest";
import { assertMediaUrl } from "../src/adapters/telnyx.js";
import { DAY } from "../src/lib/time.js";
import { backoffMs, claim, complete, enqueue, fail, MAX_BACKOFF_MS, STALE_AFTER_MS } from "../src/queue/queue.js";
import { drain } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { DAILY_TEXT_CAP, sendToOwner } from "../src/services/messaging.js";
import { connectGoogle, dayThreeCheckIn, sendNoPostNudge } from "../src/services/onboarding.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { createAccount } from "../src/services/accounts.js";
import { createActiveAccount, createTestEnv, fakeJpeg, lastText, ownerTexts, textsTo } from "./helpers.js";

describe("job queue", () => {
  it("backs off 30s, 2m, 8m, 32m, then hourly", () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffMs)).toEqual([30_000, 120_000, 480_000, 1_920_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS]);
  });

  it("lets only the current lock holder finish a job, and takes over a stalled one", async () => {
    const t = await createTestEnv();
    await enqueue(t.ctx, "retention.purge", {}, { maxAttempts: 3 });
    const first = (await claim(t.ctx))!;
    expect(await claim(t.ctx)).toBeNull(); // still locked
    t.clock.advance(STALE_AFTER_MS + 1000);
    const second = (await claim(t.ctx))!;
    expect(second.id).toBe(first.id);
    expect(second.attempts).toBe(2);
    expect(await complete(t.ctx, first)).toBe(false); // the stalled worker woke up too late
    expect(await fail(t.ctx, first, new Error("late"))).toBe("lost");
    expect(await complete(t.ctx, second)).toBe(true);
  });

  it("revives a failed job when the same work is queued again, but not a queued one", async () => {
    const t = await createTestEnv();
    const id = await enqueue(t.ctx, "retention.purge", {}, { dedupeKey: "k", maxAttempts: 1 });
    expect(await enqueue(t.ctx, "retention.purge", {}, { dedupeKey: "k" })).toBeNull();
    const j = (await claim(t.ctx))!;
    expect(await fail(t.ctx, j, new Error("boom"))).toBe("failed");
    expect(await enqueue(t.ctx, "retention.purge", {}, { dedupeKey: "k" })).toBe(id);
    const again = await t.ctx.db.query<{ status: string; attempts: number }>(`SELECT status, attempts FROM jobs WHERE id = $1`, [id]);
    expect(again.rows[0]).toEqual({ status: "queued", attempts: 0 });
  });

  it("alerts when a job that matters gives up", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.sms.send = async () => {
      throw new Error("carrier down");
    };
    await sendToOwner(t.ctx, a, { kind: "info", body: "hello" });
    for (let i = 0; i < 8; i++) {
      await drain(t.ctx);
      t.clock.advance(MAX_BACKOFF_MS);
    }
    expect(t.mocks.alerts.sent.map((x) => x.title)).toContain("job message.deliver gave up");
    const m = await t.ctx.db.query<{ status: string }>(`SELECT status FROM messages WHERE kind = 'info'`);
    expect(m.rows[0]?.status).toBe("failed");
  });
});

describe("texts", () => {
  it("stops at the daily cap, except for STOP and HELP replies, and alerts", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    for (let i = 0; i < DAILY_TEXT_CAP + 2; i++) await sendToOwner(t.ctx, a, { kind: "info", body: `n${i}` });
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(DAILY_TEXT_CAP);
    expect(t.mocks.alerts.sent.some((x) => x.title === "daily text cap reached")).toBe(true);
    await ownerTexts(t, "HELP");
    expect(lastText(t)).toContain("Help:");
  });

  it("sends the email copy separately, so an email outage never resends the text", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const realSend = t.mocks.email.send.bind(t.mocks.email);
    let fails = 1;
    t.mocks.email.send = async (input) => {
      if (fails-- > 0) throw new Error("email down");
      return realSend(input);
    };
    await sendToOwner(t.ctx, a, { kind: "info", body: "hello" });
    await drain(t.ctx);
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(textsTo(t)).toEqual(["hello"]);
    expect(t.mocks.email.sent).toHaveLength(1);
  });

  it("answers small talk at most once a day", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await ownerTexts(t, "thanks!");
    await ownerTexts(t, "ok");
    expect(textsTo(t).filter((m) => m.startsWith("Nothing is waiting on you"))).toHaveLength(1);
    t.clock.advance(DAY + 1000);
    await ownerTexts(t, "ok");
    expect(textsTo(t).filter((m) => m.startsWith("Nothing is waiting on you"))).toHaveLength(2);
  });

  it("writes texts in plain GSM characters", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await sendToOwner(t.ctx, a, { kind: "info", body: "“Great” job ★★★★★ — thanks" });
    await drain(t.ctx);
    expect(lastText(t)).toBe('"Great" job 5 stars - thanks');
  });
});

describe("lost Google access", () => {
  it("texts the owner once, pauses work, and picks up again after reconnecting", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.clock.advance(2 * 3600_000); // stored access token expired
    t.mocks.google.grantRevoked = true;
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("lost access to your Google profile"))).toHaveLength(1);
    expect(t.mocks.alerts.sent).toHaveLength(0); // not an incident: the owner's choice
    let acct = await requireAccount(t.ctx, a.id);
    expect(acct.google_refresh_token_enc).toBeNull();
    expect(acct.google_disconnected_at).not.toBeNull();

    t.mocks.google.grantRevoked = false;
    t.mocks.google.identity.sub = `sub-${a.id}`;
    await connectGoogle(t.ctx, a.id, await t.mocks.google.exchangeCode());
    acct = await requireAccount(t.ctx, a.id);
    expect(acct.google_disconnected_at).toBeNull();
    expect(acct.google_location_id).toBe("2002");
    await drain(t.ctx); // notifications are turned back on by a retried job
    expect(t.mocks.google.notificationsEnabledFor).toContain("accounts/1001");
  });

  it("refuses a connection where the owner unticked the manage permission", async () => {
    const t = await createTestEnv();
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: "+15125550142", email: "maria@example.com" });
    t.mocks.google.grantedScope = "openid email";
    await expect(connectGoogle(t.ctx, a.id, await t.mocks.google.exchangeCode())).rejects.toThrow(/make sure that box is ticked/);
  });
});

describe("billing events", () => {
  it("ignores a redelivered event and an out-of-order one", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const ev = (status: string, created: string, eventId: string) =>
      ({ type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status, trialEnd: null, created: new Date(created), eventId }) as const;
    await handleBillingEvent(t.ctx, ev("active", "2026-12-02T12:00:00Z", "evt_2"));
    await handleBillingEvent(t.ctx, ev("past_due", "2026-12-02T11:00:00Z", "evt_1")); // older, arrived late
    expect((await requireAccount(t.ctx, a.id)).billing_status).toBe("active");
    await t.ctx.db.query(`UPDATE accounts SET billing_status = 'trialing'`);
    await handleBillingEvent(t.ctx, ev("active", "2026-12-02T12:00:00Z", "evt_2")); // redelivery
    expect((await requireAccount(t.ctx, a.id)).billing_status).toBe("trialing");
  });

  it("cancels a second subscription from a double checkout and keeps the first", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_2", eventId: "evt_x" });
    expect(t.mocks.billing.cancelled).toEqual(["sub_2"]);
    expect((await requireAccount(t.ctx, a.id)).stripe_subscription_id).toBe("sub_1");
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_2", eventId: "evt_y" });
    expect((await requireAccount(t.ctx, a.id)).status).toBe("active");
  });

  it("texts about a failed payment at most every 3 days", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    for (let i = 0; i < 3; i++) await handleBillingEvent(t.ctx, { type: "payment_failed", customerId: "cus_1", eventId: `evt_p${i}` });
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("payment didn't go through"))).toHaveLength(1);
    t.clock.advance(3 * DAY + 1000);
    await handleBillingEvent(t.ctx, { type: "payment_failed", customerId: "cus_1", eventId: "evt_p9" });
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("payment didn't go through"))).toHaveLength(2);
  });

  it("sends the trial-ending text once with what was done", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const trialEnd = new Date(t.clock.now().getTime() + 3 * DAY);
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd, eventId: "evt_t1" });
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd, eventId: "evt_t2" });
    t.clock.advance(DAY); // day 12: two days before the trial ends
    await drain(t.ctx);
    const t12 = textsTo(t).filter((m) => m.startsWith("Your Profile Pilot trial ends"));
    expect(t12).toEqual(["Your Profile Pilot trial ends on Dec 5, then it's $39 a month. Text a job photo any time and I'll post it. To cancel, reply CANCEL."]);
  });
});

describe("photos and media", () => {
  it("downloads texted photos only from the carrier's hosts", () => {
    const hosts = [".telnyx.com", ".amazonaws.com"];
    expect(() => assertMediaUrl("https://media.telnyx.com/a.jpg", hosts)).not.toThrow();
    for (const bad of ["http://media.telnyx.com/a.jpg", "https://evil.example/a.jpg", "https://telnyx.com.evil.example/a.jpg", "https://u:p@media.telnyx.com/a.jpg", "https://media.telnyx.com:8443/a.jpg", "https://169.254.169.254/latest"]) {
      expect(() => assertMediaUrl(bad, hosts), bad).toThrow();
    }
  });

  it("retries a failed post from the stored copy, without downloading again", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/retry.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    const realPost = t.mocks.google.createLocalPost.bind(t.mocks.google);
    let fails = 1;
    t.mocks.google.createLocalPost = async (...args) => {
      if (fails-- > 0) throw new Error("Google 500");
      return realPost(...args);
    };
    await ownerTexts(t, "deck repair", { media: [{ url, contentType: "image/jpeg" }] });
    t.mocks.sms.media.delete(url); // carrier link expired
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(t.mocks.google.posts).toHaveLength(1);
    expect(lastText(t)).toContain("Posted your photo to Google");
  });
});

describe("nudges", () => {
  it("checks in on day 3: a photo nudge if no reviews came in, what happened with them if some did", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await dayThreeCheckIn(t.ctx, a.id);
    await drain(t.ctx);
    expect(lastText(t)).toContain("No new reviews yet");

    const t2 = await createTestEnv();
    const b = await createActiveAccount(t2);
    const r = t2.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t2.ctx, "review.notification", { accountId: b.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t2.ctx);
    const before = textsTo(t2).length;
    await dayThreeCheckIn(t2.ctx, b.id);
    await drain(t2.ctx);
    // The spec's day-3 text covers the first drafts when reviews came in (this used to send nothing).
    expect(textsTo(t2).length).toBe(before + 1);
    expect(lastText(t2)).toBe("Day 3 check-in: 1 new review came in since you set up, and I drafted a reply to it. So far 0 replies posted. Text a job photo any time and I'll post it too.");
  });

  it("nudges after 30 days without a photo post, once a month", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await sendNoPostNudge(t.ctx, a.id);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(0); // signed up today
    t.clock.advance(31 * DAY);
    await sendNoPostNudge(t.ctx, a.id);
    await sendNoPostNudge(t.ctx, a.id);
    await drain(t.ctx);
    expect(textsTo(t).filter((m) => m.includes("hasn't had a new post"))).toHaveLength(1);
  });
});

describe("housekeeping", () => {
  it("removes abandoned sign-ups after a week, keeping ones that went further", async () => {
    const t = await createTestEnv();
    await createAccount(t.ctx, { ownerName: "Gone Away", mobile: "+15125550199", email: "g@example.com" });
    await createActiveAccount(t);
    t.clock.advance(8 * DAY);
    await purgeExpired(t.ctx);
    const left = await t.ctx.db.query<{ mobile: string }>(`SELECT mobile FROM accounts`);
    expect(left.rows.map((r) => r.mobile)).toEqual(["+15125550142"]);
  });
});

describe("health and migrations", () => {
  it("stays ready when the worker falls behind, and says so on /workerz instead", async () => {
    const { buildServer } = await import("../src/web/server.js");
    const { checkIn } = await import("../src/services/health.js");
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await checkIn(t.ctx, "w1", t.clock.now());
    expect((await app.inject({ method: "GET", url: "/readyz" })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: "GET", url: "/workerz" })).statusCode).toBe(200);
    await enqueue(t.ctx, "retention.purge", {});
    t.clock.advance(20 * 60_000);
    // The host restarts the web service when this fails: a slow queue must not cost us webhooks.
    expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    const res = await app.inject({ method: "GET", url: "/workerz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ queueLagSeconds: 1200, problems: ["worker silent", "queue far behind"] });
    await app.close();
  });

  it("migrates once, and refuses a database from a newer build", async () => {
    const { migrate } = await import("../src/db/migrate.js");
    const t = await createTestEnv();
    expect(await migrate(t.ctx.db)).toEqual([]);
    await t.ctx.db.query(`INSERT INTO schema_migrations (id) VALUES ('999_future')`);
    await expect(migrate(t.ctx.db)).rejects.toThrow(/999_future/);
  });
});
