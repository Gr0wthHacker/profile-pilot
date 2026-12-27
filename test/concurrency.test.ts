import { describe, expect, it } from "vitest";
import type { AppContext } from "../src/context.js";
import { migrate } from "../src/db/migrate.js";
import { migrations } from "../src/db/migrations.js";
import { claim, complete, enqueue, heartbeat, STALE_AFTER_MS } from "../src/queue/queue.js";
import { drain, runOnce } from "../src/queue/worker.js";
import { createAccount, ValidationError } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { handleInboundSms } from "../src/services/inbound.js";
import { sendToOwner } from "../src/services/messaging.js";
import { connectGoogle, selectLocation, UserFacingError } from "../src/services/onboarding.js";
import { hitRateLimit } from "../src/services/ratelimit.js";
import { expireDraft, promptNext } from "../src/services/reviews.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createFreshDatabase, createTestEnv, fakeJpeg, OWNER_MOBILE, openDb, ownerTexts, peer, realPg, TEST_DATABASE_URL, type TestEnv, textsTo } from "./helpers.js";

/**
 * Races that only show on a real Postgres server, where each worker or web process has its own
 * connections. PGlite runs everything on one connection, so these are skipped there.
 * Each race is run several rounds, because a single round can pass by luck of timing.
 */

const ROUNDS = 8;

/** n separate "processes" on the test's database, each with its own connection pool. */
function peers(t: TestEnv, n: number): AppContext[] {
  return Array.from({ length: n }, () => peer(t, 4));
}

let seq = 0;
const sms = (text: string, providerId = `race-${++seq}`) => ({ providerId, from: OWNER_MOBILE, to: "+15555550100", text, media: [] });

async function awaitingDraft(t: TestEnv, accountId: string, reviewer = "Sam Carter") {
  // Well past the last decision, so a quick YES isn't held as maybe meant for the previous draft.
  t.clock.advance(15 * 60_000);
  // Many rounds in a few hours would hit the daily text cap: age the texts already sent.
  await t.ctx.db.query(`UPDATE messages SET sent_at = sent_at - interval '2 days' WHERE sent_at IS NOT NULL`);
  const review = t.mocks.google.addReview({ reviewerName: reviewer, starRating: 5, comment: "Fixed our water heater same day. Great work!" });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: review.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
  const r = await t.ctx.db.query<{ id: string; status: string; draft_text: string }>(`SELECT id, status, draft_text FROM review_drafts WHERE review_name = $1`, [review.name]);
  expect(r.rows[0]?.status).toBe("awaiting");
  return { review, draft: r.rows[0]! };
}

async function jobCounts(ctx: AppContext) {
  const r = await ctx.db.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM jobs GROUP BY status`);
  return Object.fromEntries(r.rows.map((x) => [x.status, Number(x.n)]));
}

describe.skipIf(!realPg)("real Postgres: job queue under concurrency", () => {
  it("several workers claiming at once never hand out the same job twice", async () => {
    const t = await createTestEnv();
    for (let i = 0; i < 300; i++) await t.ctx.db.query(`INSERT INTO jobs (type, payload, run_at, created_at) VALUES ('retention.purge', '{}', $1, $1)`, [t.clock.now()]);
    const workers = peers(t, 8);
    const claimed: string[] = [];
    await Promise.all(
      workers.map(async (w) => {
        for (;;) {
          const job = await claim(w);
          if (!job) return;
          claimed.push(job.id);
          expect(job.attempts).toBe(1);
        }
      }),
    );
    expect(claimed).toHaveLength(300);
    expect(new Set(claimed).size).toBe(300);
  });

  it("several workers draining together run every job exactly once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    // HELP replies are never capped, so every one of them must go out, once.
    for (let i = 0; i < 120; i++) await sendToOwner(t.ctx, a, { kind: "help", body: `help ${i}` });
    await Promise.all(peers(t, 6).map((w) => drain(w)));
    const sent = textsTo(t).filter((x) => x.startsWith("help "));
    expect(sent).toHaveLength(120);
    expect(new Set(sent).size).toBe(120);
    expect(t.mocks.email.sent).toHaveLength(120);
    expect(await jobCounts(t.ctx)).toEqual({ done: 240 });
    const attempts = await t.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE attempts <> 1`);
    expect(Number(attempts.rows[0]!.n)).toBe(0);
  });

  it("an enqueue with the same dedupe key from many processes at once makes one job", async () => {
    const t = await createTestEnv();
    const ws = peers(t, 10);
    for (let round = 0; round < ROUNDS; round++) {
      const ids = await Promise.all(ws.map((w) => enqueue(w, "retention.purge", {}, { dedupeKey: `purge:race:${round}` })));
      expect(ids.filter(Boolean)).toHaveLength(1);
      const r = await t.ctx.db.query(`SELECT 1 FROM jobs WHERE dedupe_key = $1`, [`purge:race:${round}`]);
      expect(r.rowCount).toBe(1);
    }
  });

  it("a failed job revived by many processes at once is revived once", async () => {
    const t = await createTestEnv();
    const ws = peers(t, 10);
    for (let round = 0; round < ROUNDS; round++) {
      const key = `offboard:race:${round}`;
      const first = await enqueue(t.ctx, "retention.purge", {}, { dedupeKey: key });
      await t.ctx.db.query(`UPDATE jobs SET status = 'failed', attempts = 5 WHERE id = $1`, [first]);
      const ids = await Promise.all(ws.map((w) => enqueue(w, "retention.purge", {}, { dedupeKey: key })));
      expect(ids.filter(Boolean)).toEqual([first]);
      const r = await t.ctx.db.query<{ status: string; attempts: number }>(`SELECT status, attempts FROM jobs WHERE dedupe_key = $1`, [key]);
      expect(r.rows).toEqual([{ status: "queued", attempts: 0 }]);
    }
  });

  it("a stale job is taken over by exactly one worker, and the old holder can no longer finish it", async () => {
    const t = await createTestEnv();
    const ws = peers(t, 8);
    for (let round = 0; round < ROUNDS; round++) {
      await enqueue(t.ctx, "retention.purge", {}, { dedupeKey: `stale:${round}` });
      const first = await claim(ws[0]!);
      expect(first).not.toBeNull();
      // Heartbeating keeps it: nobody else may take it.
      t.clock.advance(STALE_AFTER_MS - 1000);
      expect(await heartbeat(ws[0]!, first!)).toBe(true);
      t.clock.advance(STALE_AFTER_MS - 1000);
      expect((await Promise.all(ws.slice(1).map((w) => claim(w)))).filter(Boolean)).toHaveLength(0);

      // The worker died: once its lock is stale, all the others race for it and one wins.
      t.clock.advance(STALE_AFTER_MS + 1000);
      const takers = (await Promise.all(ws.slice(1).map((w) => claim(w)))).filter((j) => j !== null);
      expect(takers).toHaveLength(1);
      const taker = takers[0]!;
      expect(taker.id).toBe(first!.id);
      expect(taker.attempts).toBe(2);
      expect(taker.lock_token).not.toBe(first!.lock_token);

      // The old holder wakes up: its heartbeat and its completion are refused, the new holder's succeed.
      expect(await heartbeat(ws[0]!, first!)).toBe(false);
      expect(await complete(ws[0]!, first!)).toBe(false);
      expect(await complete(ws[1]!, taker)).toBe(true);
      expect(await jobCounts(t.ctx)).toMatchObject({ done: round + 1 });
    }
  });

  it("a heartbeat racing a takeover: the job stays with exactly one worker", async () => {
    const t = await createTestEnv();
    const [holder, other] = peers(t, 2) as [AppContext, AppContext];
    let kept = 0;
    let taken = 0;
    for (let round = 0; round < 30; round++) {
      await enqueue(t.ctx, "retention.purge", {}, { dedupeKey: `hb:${round}` });
      const job = (await claim(holder))!;
      t.clock.advance(STALE_AFTER_MS + 1000);
      const [beat, takeover] = await Promise.all([heartbeat(holder, job), claim(other)]);
      // Never both: either the heartbeat landed first and the job is still the holder's, or it was taken over.
      expect(beat !== (takeover !== null)).toBe(true);
      if (beat) kept++;
      else taken++;
      const owner = beat ? job : takeover!;
      expect(await complete(beat ? holder : other, owner)).toBe(true);
    }
    expect(kept + taken).toBe(30);
  });

  it("migrations started by several processes at once apply once", async () => {
    const url = await createFreshDatabase();
    const dbs = [openDb(url, 2), openDb(url, 2), openDb(url, 2), openDb(url, 2)];
    const results = await Promise.all(dbs.map((d) => migrate(d)));
    const all = migrations.map((m) => m.id);
    expect(results.filter((r) => r.length > 0)).toEqual([all]);
    expect(results.filter((r) => r.length === 0)).toHaveLength(3);
    const r = await dbs[0]!.query<{ id: string }>(`SELECT id FROM schema_migrations ORDER BY id`);
    expect(r.rows.map((x) => x.id)).toEqual([...all].sort()); // ORDER BY id sorts by name, not by list order
    // And a second wave, against a migrated database, is a no-op everywhere.
    expect(await Promise.all(dbs.map((d) => migrate(d)))).toEqual([[], [], [], []]);
  });
});

describe.skipIf(!realPg)("real Postgres: texts arriving at the same time", () => {
  it("two YES texts at once post the reply once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const ws = peers(t, 2);
    for (let round = 0; round < ROUNDS; round++) {
      const { review, draft } = await awaitingDraft(t, a.id, `Reviewer ${round} Smith`);
      t.clock.advance(5 * 60_000);
      const before = t.mocks.google.replies.length;
      const outcomes = await Promise.all(ws.map((w) => handleInboundSms(w, sms("YES"))));
      // The second YES may find the draft already approved and be taken as an ordinary text.
      expect(outcomes).toContain("decision");
      await Promise.all(ws.map((w) => drain(w)));
      const posted = t.mocks.google.replies.slice(before);
      expect(posted).toEqual([{ reviewName: review.name, comment: draft.draft_text }]);
      expect(textsTo(t).filter((x) => x.startsWith("Posted your reply to"))).toHaveLength(round + 1);
    }
  });

  it("a YES racing the owner's own wording posts exactly one reply, and never words the owner wasn't told about", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      const { review, draft } = await awaitingDraft(t, a.id, `Reviewer ${round} Jones`);
      t.clock.advance(5 * 60_000);
      const own = `Thank you so much, round ${round}. See you next time!`;
      const before = t.mocks.google.replies.length;
      const textsBefore = textsTo(t).length;
      if (round > 0) await Promise.all([handleInboundSms(w1, sms("YES")), handleInboundSms(w2, sms(own))]);
      else for (const text of [own, "YES"]) await handleInboundSms(w1, sms(text)); // the order that is rare by chance, every time
      await Promise.all([drain(w1), drain(w2)]);
      // The YES can land after their wording was taken but before its read-back went out. They haven't seen that question
      // yet, so the YES can't be the answer to it (and may have been for the draft): nothing is posted, the read-back
      // goes, and their next YES decides. This is the app being careful, not a lost YES.
      if (t.mocks.google.replies.length === before) {
        const open = await t.ctx.db.query<{ status: string; pending_edit: string }>(`SELECT status, pending_edit FROM review_drafts WHERE id = $1`, [draft.id]);
        expect(open.rows[0]).toEqual({ status: "awaiting", pending_edit: own });
        expect(textsTo(t).at(-1)).toContain(`I'll post this as your reply to Reviewer J.: "${own}"`);
        await handleInboundSms(w1, sms("YES"));
        await drain(w1);
      }
      const posted = t.mocks.google.replies.slice(before);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.reviewName).toBe(review.name);
      const texts = textsTo(t).slice(textsBefore);
      const readBack = texts.some((x) => x.startsWith("I'll post this as your reply"));
      // Their own words go up only after they were read back to them; otherwise the draft they said YES to goes up.
      expect(posted[0]!.comment).toBe(readBack ? own : draft.draft_text);
      expect(texts.filter((x) => x.startsWith("Posted your reply to"))).toHaveLength(1);
      const row = await t.ctx.db.query<{ status: string; final_text: string }>(`SELECT status, final_text FROM review_drafts WHERE id = $1`, [draft.id]);
      expect(row.rows[0]).toEqual({ status: "posted", final_text: posted[0]!.comment });
    }
  });

  it("a YES racing the draft's expiry either posts it or expires it, never both", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      const { draft } = await awaitingDraft(t, a.id, `Reviewer ${round} Brown`);
      t.clock.advance(48 * 3600_000 + 1000);
      const before = t.mocks.google.replies.length;
      await Promise.all([handleInboundSms(w1, sms("YES")), expireDraft(w2, draft.id)]);
      await Promise.all([drain(w1), drain(w2)]);
      const row = await t.ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts WHERE id = $1`, [draft.id]);
      const posted = t.mocks.google.replies.length - before;
      // "awaiting" is the third fair outcome: it expired first, and the YES just after had it texted again.
      expect([["posted", 1], ["expired", 0], ["awaiting", 0]]).toContainEqual([row.rows[0]!.status, posted]);
      if (row.rows[0]!.status === "awaiting") await t.ctx.db.query(`UPDATE review_drafts SET status = 'skipped' WHERE id = $1`, [draft.id]);
    }
  });

  it("the same inbound text delivered several times at once is handled once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const ws = peers(t, 5);
    // A YES: the reply goes up once.
    const { review } = await awaitingDraft(t, a.id);
    const yes = sms("YES");
    const outcomes = await Promise.all(ws.map((w) => handleInboundSms(w, yes)));
    expect(outcomes.filter((o) => o === "duplicate")).toHaveLength(4);
    expect(outcomes.filter((o) => o === "decision")).toHaveLength(1);
    await Promise.all(ws.map((w) => drain(w)));
    expect(t.mocks.google.replies.filter((r) => r.reviewName === review.name)).toHaveLength(1);
    // HELP: one answer, one logged inbound text.
    for (let round = 0; round < ROUNDS; round++) {
      const help = sms("HELP");
      const before = textsTo(t).length;
      const res = await Promise.all(ws.map((w) => handleInboundSms(w, help)));
      expect(res.filter((o) => o === "help")).toHaveLength(1);
      await Promise.all(ws.map((w) => drain(w)));
      expect(textsTo(t).slice(before).filter((x) => x.startsWith("Profile Pilot posts your Google review replies"))).toHaveLength(1);
      const logged = await t.ctx.db.query(`SELECT 1 FROM messages WHERE direction = 'in' AND provider_id = $1`, [help.providerId]);
      expect(logged.rowCount).toBe(1);
    }
  });

  it("two STOP texts at once send one confirmation and schedule one closing", async () => {
    const t = await createTestEnv();
    const ws = peers(t, 3);
    for (let round = 0; round < ROUNDS; round++) {
      const mobile = `+1512563${String(1000 + round)}`;
      const a = await createActiveAccount(t, { mobile, locationId: `stop-${round}` });
      const outcomes = await Promise.all(ws.map((w, i) => handleInboundSms(w, { ...sms(i === 0 ? "STOP" : "stop"), from: mobile })));
      expect(outcomes).toEqual(["stop", "stop", "stop"]);
      await Promise.all(ws.map((w) => drain(w)));
      expect(textsTo(t, mobile).filter((x) => x.startsWith("Profile Pilot: you're unsubscribed"))).toHaveLength(1);
      const jobs = await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'account.offboard' AND status = 'queued' AND payload->>'accountId' = $1`, [a.id]);
      expect(jobs.rowCount).toBe(1);
    }
  });

  it("two prompt jobs at once text one draft, not two", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    // Three drafts queued, none texted yet.
    for (let i = 0; i < 3; i++) {
      await t.ctx.db.query(
        `INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, created_at) VALUES ($1, $2, 5, 'Thanks!', 'queued', $3)`,
        [a.id, `accounts/1001/locations/2002/reviews/q${i}`, new Date(t.clock.now().getTime() + i)],
      );
      await t.ctx.db.query(`INSERT INTO api_content (account_id, kind, ref, data, fetched_at) VALUES ($1, 'review', $2, $3::jsonb, $4)`, [
        a.id,
        `accounts/1001/locations/2002/reviews/q${i}`,
        JSON.stringify({ reviewerName: "Pat Lee", comment: "Great", starRating: 5, createTime: t.clock.now().toISOString() }),
        t.clock.now(),
      ]);
    }
    await Promise.all(peers(t, 4).map((w) => promptNext(w, a.id)));
    const r = await t.ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts WHERE account_id = $1 ORDER BY created_at`, [a.id]);
    expect(r.rows.map((x) => x.status)).toEqual(["awaiting", "queued", "queued"]);
    const prompts = await t.ctx.db.query(`SELECT 1 FROM messages WHERE kind = 'review_prompt'`);
    expect(prompts.rowCount).toBe(1);
  });
});

describe.skipIf(!realPg)("real Postgres: Stripe webhooks for one account at the same time", () => {
  async function pendingAccount(t: TestEnv, mobile = OWNER_MOBILE) {
    return createAccount(t.ctx, { ownerName: "Maria Rivera", businessName: "Rivera Plumbing", mobile, email: `m${mobile.slice(-4)}@example.com` });
  }
  async function billing(t: TestEnv, id: string) {
    const r = await t.ctx.db.query<{ stripe_customer_id: string | null; stripe_subscription_id: string | null; billing_status: string; trial_ends_at: Date | null }>(
      `SELECT stripe_customer_id, stripe_subscription_id, billing_status, trial_ends_at FROM accounts WHERE id = $1`,
      [id],
    );
    return r.rows[0]!;
  }

  it("checkout completed and subscription updated together end in one consistent state", async () => {
    const t = await createTestEnv();
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      const a = await pendingAccount(t, `+1512555${String(1000 + round)}`);
      const trialEnd = new Date(t.clock.now().getTime() + 14 * 24 * 3600_000);
      const sub = `sub_${round}`;
      const cus = `cus_${round}`;
      await Promise.all([
        handleBillingEvent(w1, { type: "checkout_completed", accountId: a.id, customerId: cus, subscriptionId: sub, eventId: `evt_c${round}` }),
        handleBillingEvent(w2, { type: "subscription_updated", accountId: a.id, customerId: cus, subscriptionId: sub, status: "trialing", trialEnd, eventId: `evt_s${round}`, created: t.clock.now() }),
      ]);
      expect(await billing(t, a.id)).toEqual({ stripe_customer_id: cus, stripe_subscription_id: sub, billing_status: "trialing", trial_ends_at: trialEnd });
      const seen = await t.ctx.db.query(`SELECT 1 FROM stripe_events WHERE id IN ($1, $2)`, [`evt_c${round}`, `evt_s${round}`]);
      expect(seen.rowCount).toBe(2);
      // The trial is on record for this person, once.
      const trials = await t.ctx.db.query(`SELECT 1 FROM trials_used WHERE account_id = $1`, [a.id]);
      expect(trials.rowCount).toBe(2); // mobile and email
    }
    expect(t.mocks.billing.cancelled).toEqual([]);
  });

  it("two checkouts finished at once (two tabs) keep one subscription and cancel the other", async () => {
    const t = await createTestEnv();
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      const a = await pendingAccount(t, `+1512556${String(1000 + round)}`);
      const subs = [`sub_a${round}`, `sub_b${round}`];
      const cancelledBefore = t.mocks.billing.cancelled.length;
      await Promise.all([
        handleBillingEvent(w1, { type: "checkout_completed", accountId: a.id, customerId: `cus_${round}`, subscriptionId: subs[0]!, eventId: `evt_a${round}` }),
        handleBillingEvent(w2, { type: "checkout_completed", accountId: a.id, customerId: `cus_${round}`, subscriptionId: subs[1]!, eventId: `evt_b${round}` }),
      ]);
      const kept = (await billing(t, a.id)).stripe_subscription_id;
      expect(subs).toContain(kept);
      expect(t.mocks.billing.cancelled.slice(cancelledBefore)).toEqual(subs.filter((s) => s !== kept));
    }
  });

  it("subscription events for two subscriptions at once never leave the account on the one that was cancelled", async () => {
    const t = await createTestEnv();
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      const a = await pendingAccount(t, `+1512557${String(1000 + round)}`);
      const [subA, subB] = [`sub_a${round}`, `sub_b${round}`];
      const cancelledBefore = t.mocks.billing.cancelled.length;
      const ev = (sub: string, n: string) => ({ type: "subscription_updated" as const, accountId: a.id, customerId: `cus_${round}`, subscriptionId: sub, status: "trialing", trialEnd: null, eventId: n, created: t.clock.now() });
      await Promise.all([
        handleBillingEvent(w1, { type: "checkout_completed", accountId: a.id, customerId: `cus_${round}`, subscriptionId: subA, eventId: `evt_ca${round}` }),
        handleBillingEvent(w2, ev(subB, `evt_sb${round}`)),
      ]);
      await Promise.all([
        handleBillingEvent(w1, { type: "checkout_completed", accountId: a.id, customerId: `cus_${round}`, subscriptionId: subB, eventId: `evt_cb${round}` }),
        handleBillingEvent(w2, ev(subA, `evt_sa${round}`)),
      ]);
      const kept = (await billing(t, a.id)).stripe_subscription_id!;
      const cancelled = t.mocks.billing.cancelled.slice(cancelledBefore);
      // Exactly one of the two survives, and it is not the one we cancelled.
      expect(cancelled).toHaveLength(1);
      expect([subA, subB].filter((s) => s !== kept)).toEqual(cancelled);
    }
  });

  it("two payment-failed events at once text the owner once", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      // One text every three days at most: each round is a new window.
      t.clock.advance(4 * 24 * 3600_000);
      await Promise.all([
        handleBillingEvent(w1, { type: "payment_failed", customerId: "cus_1", subscriptionId: "sub_1", eventId: `evt_pf${round}a` }),
        handleBillingEvent(w2, { type: "payment_failed", customerId: "cus_1", subscriptionId: "sub_1", eventId: `evt_pf${round}b` }),
      ]);
      const r = await t.ctx.db.query(`SELECT 1 FROM messages WHERE kind = 'payment_failed'`);
      expect(r.rowCount).toBe(round + 1);
    }
  });
});

describe.skipIf(!realPg)("real Postgres: other check-then-act races", () => {
  it("a rate limit holds when many requests hit it at once", async () => {
    const t = await createTestEnv();
    const ws = peers(t, 10);
    for (let round = 0; round < ROUNDS; round++) {
      const limited = await Promise.all(ws.map((w) => hitRateLimit(w, `race:${round}`, 3, 3600_000)));
      expect(limited.filter((x) => !x)).toHaveLength(3);
    }
  });

  it("the same sign-up submitted twice at once makes one account and a clear error, not a crash", async () => {
    const t = await createTestEnv();
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      const input = { ownerName: "Maria Rivera", mobile: `+1512558${String(1000 + round)}`, email: `r${round}@example.com` };
      const res = await Promise.allSettled([createAccount(w1, input), createAccount(w2, input)]);
      expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const err = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(err.reason).toBeInstanceOf(ValidationError);
    }
  });

  it("two accounts picking the same Google profile at once: one gets it, the other a clear error", async () => {
    const t = await createTestEnv();
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      const a = await createAccount(t.ctx, { ownerName: "A", mobile: `+1512559${String(1000 + round)}`, email: `a${round}@example.com` });
      const b = await createAccount(t.ctx, { ownerName: "B", mobile: `+1512560${String(1000 + round)}`, email: `b${round}@example.com` });
      const loc = { accountName: "accounts/9", locationId: `loc-${round}`, title: "Shared" };
      const res = await Promise.allSettled([selectLocation(w1, a.id, loc), selectLocation(w2, b.id, loc)]);
      expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((res.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(UserFacingError);
    }
  });

  it("two accounts connecting the same Google login at once: one gets it, the other a clear error", async () => {
    const t = await createTestEnv();
    const [w1, w2] = peers(t, 2) as [AppContext, AppContext];
    for (let round = 0; round < ROUNDS; round++) {
      const a = await createAccount(t.ctx, { ownerName: "A", mobile: `+1512561${String(1000 + round)}`, email: `ga${round}@example.com` });
      const b = await createAccount(t.ctx, { ownerName: "B", mobile: `+1512562${String(1000 + round)}`, email: `gb${round}@example.com` });
      // Both have a profile already, so connecting doesn't also race on picking one.
      await t.ctx.db.query(`UPDATE accounts SET google_account_name = 'accounts/1001', google_location_id = $2 WHERE id = $1`, [a.id, `pa-${round}`]);
      await t.ctx.db.query(`UPDATE accounts SET google_account_name = 'accounts/1001', google_location_id = $2 WHERE id = $1`, [b.id, `pb-${round}`]);
      t.mocks.google.locations = [`pa-${round}`, `pb-${round}`].map((locationId) => ({ accountName: "accounts/1001", locationId, title: "Shop" }));
      const tokens = { accessToken: "x", refreshToken: "r", expiresAt: new Date(t.clock.now().getTime() + 3600_000), idToken: { sub: `same-sub-${round}`, email: "o@example.com" } };
      const res = await Promise.allSettled([connectGoogle(w1, a.id, tokens), connectGoogle(w2, b.id, tokens)]);
      expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((res.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(UserFacingError);
    }
  });

  it("a worker loop draining alongside inbound texts leaves nothing stuck", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const ws = peers(t, 4);
    // Texts arrive on two web processes while two workers run jobs.
    const inbound = Promise.all(
      Array.from({ length: 20 }, (_, i) => handleInboundSms(ws[i % 2]!, sms(i % 2 ? "HELP" : "INFO"))),
    );
    const work = Promise.all(
      ws.slice(2).map(async (w) => {
        for (let i = 0; i < 200; i++) if (!(await runOnce(w))) await new Promise((r) => setTimeout(r, 5));
      }),
    );
    await Promise.all([inbound, work]);
    await drain(t.ctx);
    expect(textsTo(t).filter((x) => x.startsWith("Profile Pilot posts your Google review replies"))).toHaveLength(20);
    const counts = await jobCounts(t.ctx);
    expect(counts.queued ?? 0).toBe(0);
    expect(counts.running ?? 0).toBe(0);
    expect(counts.failed ?? 0).toBe(0);
    expect(a.id).toBeTruthy();
  });
});

describe.skipIf(!realPg)("real Postgres: the same work queued twice and run by two workers at once", () => {
  it("a photo whose job was queued again on a Google reconnect is posted once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const ws = peers(t, 2);
    for (let round = 0; round < ROUNDS; round++) {
      const url = `https://media.telnyx.example/race-${round}.jpg`;
      t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
      // A photo with no words waits a minute for a caption text...
      expect(await ownerTexts(t, "", { media: [{ url, contentType: "image/jpeg" }] })).toBe("photo");
      // ...and meanwhile the owner reconnects Google, which queues held photos again.
      await connectGoogle(t.ctx, a.id, { accessToken: "a", refreshToken: "r", expiresAt: new Date(t.clock.now().getTime() + 3600_000), idToken: { sub: `sub-${a.id}`, email: "o@example.com" } });
      t.clock.advance(61_000);
      const posts = t.mocks.google.posts.length;
      const media = t.mocks.google.media.length;
      await Promise.all(ws.map((w) => drain(w)));
      expect(t.mocks.google.posts.length - posts).toBe(1);
      expect(t.mocks.google.media.length - media).toBe(1);
      expect(textsTo(t).filter((x) => x.startsWith("Posted your photo"))).toHaveLength(round + 1);
    }
  });

  it("an approved reply queued twice is posted and announced once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const ws = peers(t, 2);
    // The bad interleaving is narrow: give it more rounds.
    for (let round = 0; round < 30; round++) {
      const { draft } = await awaitingDraft(t, a.id, `Reviewer ${round} Green`);
      t.clock.advance(5 * 60_000);
      await t.ctx.db.query(`UPDATE review_drafts SET status = 'approved', decision = 'yes', final_text = draft_text WHERE id = $1`, [draft.id]);
      await enqueue(t.ctx, "review.post_reply", { draftId: draft.id });
      await enqueue(t.ctx, "review.post_reply", { draftId: draft.id });
      await Promise.all(ws.map((w) => drain(w)));
      expect(textsTo(t).filter((x) => x.startsWith("Posted your reply to"))).toHaveLength(round + 1);
      const row = await t.ctx.db.query<{ status: string }>(`SELECT status FROM review_drafts WHERE id = $1`, [draft.id]);
      expect(row.rows[0]!.status).toBe("posted");
      const checks = await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'review.check_state' AND payload->>'draftId' = $1`, [draft.id]);
      expect(checks.rowCount).toBe(1);
    }
  });

  it("a new review notified twice (Pub/Sub and the daily check) gets one draft and one prompt", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const ws = peers(t, 3);
    for (let round = 0; round < ROUNDS; round++) {
      // Clear the way: nothing waiting on the owner.
      await t.ctx.db.query(`UPDATE review_drafts SET status = 'skipped' WHERE account_id = $1 AND status IN ('awaiting', 'queued')`, [a.id]);
      const review = t.mocks.google.addReview({ reviewerName: `Kim ${round} Park`, starRating: 4, comment: "Quick and tidy." });
      for (const key of ["pubsub:1", "pubsub:2", "reconcile"]) {
        await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: review.name, notificationType: "NEW_REVIEW" }, { dedupeKey: `${key}:${round}` });
      }
      const prompts = textsTo(t).filter((x) => x.includes("review from Kim")).length;
      await Promise.all(ws.map((w) => drain(w)));
      const drafts = await t.ctx.db.query(`SELECT 1 FROM review_drafts WHERE review_name = $1`, [review.name]);
      expect(drafts.rowCount).toBe(1);
      expect(textsTo(t).filter((x) => x.includes("review from Kim")).length - prompts).toBe(1);
    }
  });
});

describe.skipIf(!realPg)("real Postgres: connections dropped by the server", () => {
  it("an idle connection the server kills doesn't crash the process, and the next query works", async () => {
    const t = await createTestEnv();
    await t.ctx.db.query(`SELECT 1`);
    const dbName = new URL(t.dbUrl!).pathname.slice(1);
    const admin = openDb(TEST_DATABASE_URL!, 1);
    const killed = await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    expect(killed.rowCount).toBeGreaterThan(0);
    // Give the dropped connections a moment to report their error to the pool.
    await new Promise((r) => setTimeout(r, 200));
    const r = await t.ctx.db.query<{ ok: number }>(`SELECT 1 AS ok`);
    expect(r.rows[0]!.ok).toBe(1);
  });
});

describe.skipIf(!realPg)("real Postgres: webhooks hitting two web servers at once", () => {
  it("one Telnyx text delivered to two servers at once is handled once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const apps = await Promise.all(peers(t, 2).map((w) => buildServer(w)));
    try {
      for (let round = 0; round < ROUNDS; round++) {
        const { review } = await awaitingDraft(t, a.id, `Lee ${round} Wong`);
        t.clock.advance(5 * 60_000);
        const body = JSON.stringify({ providerId: `tx-${round}`, from: OWNER_MOBILE, to: "+15555550100", text: "YES" });
        const res = await Promise.all(
          apps.map((app) => app.inject({ method: "POST", url: "/webhooks/telnyx", headers: { "content-type": "application/json", "x-mock-signature": "ok" }, payload: body })),
        );
        expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
        await drain(t.ctx);
        expect(t.mocks.google.replies.filter((r) => r.reviewName === review.name)).toHaveLength(1);
        const logged = await t.ctx.db.query(`SELECT 1 FROM messages WHERE direction = 'in' AND provider_id = $1`, [`tx-${round}`]);
        expect(logged.rowCount).toBe(1);
      }
    } finally {
      await Promise.all(apps.map((app) => app.close()));
    }
  });

  it("Stripe's checkout and subscription webhooks on two servers at once leave the account consistent", async () => {
    const t = await createTestEnv();
    const apps = await Promise.all(peers(t, 2).map((w) => buildServer(w)));
    try {
      for (let round = 0; round < ROUNDS; round++) {
        const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: `+1512564${String(1000 + round)}`, email: `s${round}@example.com` });
        const trialEnd = new Date(t.clock.now().getTime() + 14 * 24 * 3600_000).toISOString();
        const events = [
          { type: "checkout_completed", accountId: a.id, customerId: `cus_${round}`, subscriptionId: `sub_${round}`, eventId: `evt_hc${round}` },
          { type: "subscription_updated", accountId: a.id, customerId: `cus_${round}`, subscriptionId: `sub_${round}`, status: "trialing", trialEnd, eventId: `evt_hs${round}` },
        ];
        const res = await Promise.all(
          events.map((ev, i) => apps[i]!.inject({ method: "POST", url: "/webhooks/stripe", headers: { "content-type": "application/json", "stripe-signature": "mock" }, payload: JSON.stringify(ev) })),
        );
        expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
        const r = await t.ctx.db.query<{ stripe_subscription_id: string; billing_status: string; trial_ends_at: Date }>(
          `SELECT stripe_subscription_id, billing_status, trial_ends_at FROM accounts WHERE id = $1`,
          [a.id],
        );
        expect(r.rows[0]).toEqual({ stripe_subscription_id: `sub_${round}`, billing_status: "trialing", trial_ends_at: new Date(trialEnd) });
      }
    } finally {
      await Promise.all(apps.map((app) => app.close()));
    }
  });
});
