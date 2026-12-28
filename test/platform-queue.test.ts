import { describe, expect, it } from "vitest";
import { RetryAfterError } from "../src/lib/http.js";
import { claim, complete, enqueue, enqueueForAccounts, fail, PRIORITY } from "../src/queue/queue.js";
import { drain, runOnce, schedulerTick, startWorker } from "../src/queue/worker.js";
import { sendToOwner } from "../src/services/messaging.js";
import { createActiveAccount, createTestEnv, peer, realPg, type TestEnv, textsTo } from "./helpers.js";

const until = async (what: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await what()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting");
};

/** n customers, each on their own profile. */
async function customers(t: TestEnv, n: number) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(await createActiveAccount(t, { mobile: `+1512555${String(1000 + i)}`, locationId: String(3000 + i) }));
  }
  return out;
}

/** Makes every Monday summary wait at Google until let go. */
function holdSummaries(t: TestEnv) {
  let open: () => void = () => {};
  const gate = new Promise<void>((r) => (open = r));
  const state = { running: 0, most: 0, open };
  const orig = t.mocks.google.fetchDailyMetrics.bind(t.mocks.google);
  t.mocks.google.fetchDailyMetrics = async (...a) => {
    state.running++;
    state.most = Math.max(state.most, state.running);
    await gate;
    state.running--;
    return orig(...a);
  };
  return state;
}

describe("worker concurrency", () => {
  it("runs several customers' jobs at once, and still sends a missed call while every other slot is busy", async () => {
    const t = await createTestEnv({ WORKER_POLL_MS: "10" });
    const people = await customers(t, 6);
    const hold = holdSummaries(t);
    for (const a of people) await enqueue(t.ctx, "summary.send", { accountId: a.id, weekKey: "2026-W49" });
    const w = startWorker(t.ctx, { concurrency: 4 });
    try {
      await until(() => hold.running === 3); // three of four slots: the last is kept for urgent work
      await sendToOwner(t.ctx, people[5]!, { kind: "missed_call", body: "Missed call from (512) 555-0000." });
      await until(() => textsTo(t, people[5]!.mobile).length === 1);
      expect(hold.most).toBe(3);
      expect(textsTo(t, people[0]!.mobile)).toHaveLength(0);
    } finally {
      hold.open();
      await w.stop();
    }
  });

  it("never runs two jobs of one customer at the same time, so their texts keep their order", async () => {
    const t = await createTestEnv({ WORKER_POLL_MS: "10" });
    const [a, b] = await customers(t, 2);
    const seen: string[] = [];
    let running = 0;
    let overlap = false;
    const orig = t.mocks.sms.send.bind(t.mocks.sms);
    t.mocks.sms.send = async (m) => {
      if (m.to === a!.mobile) {
        overlap ||= running > 0;
        running++;
        // The first text is the slowest: without lanes the later ones would overtake it.
        await new Promise((r) => setTimeout(r, seen.length ? 5 : 80));
        running--;
        seen.push(m.text);
      }
      return orig(m);
    };
    for (let i = 0; i < 6; i++) await sendToOwner(t.ctx, a!, { kind: "help", body: `text ${i}` });
    await sendToOwner(t.ctx, b!, { kind: "help", body: "other customer" });
    const w = startWorker(t.ctx, { concurrency: 6 });
    await until(() => seen.length === 6 && textsTo(t, b!.mobile).length === 1);
    await w.stop();
    expect(overlap).toBe(false);
    expect(seen).toEqual([0, 1, 2, 3, 4, 5].map((i) => `text ${i}`));
  });

  it("finds the customer for jobs that name a draft, a photo or a message", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const id = await sendToOwner(t.ctx, a, { kind: "help", body: "x" });
    await enqueue(t.ctx, "message.email_copy", { messageId: id! });
    await sendToOwner(t.ctx, a, { kind: "missed_call", body: "y" });
    const r = await t.ctx.db.query<{ type: string; priority: number; lane: string | null }>(`SELECT type, priority, lane FROM jobs ORDER BY seq`);
    expect(r.rows.filter((j) => Number(j.priority) === 0).map((j) => j.lane)).toEqual([a.id, a.id]);
    expect(r.rows.filter((j) => Number(j.priority) > 0).map((j) => j.lane)).toEqual([null, null]); // an alert never waits its turn
  });

  it.skipIf(!realPg)("two workers racing for one customer's jobs: one at a time, none lost", async () => {
    const t = await createTestEnv();
    const [a] = await customers(t, 1);
    for (let i = 0; i < 40; i++) await enqueue(t.ctx, "review.reconcile", { accountId: a!.id });
    let running = 0;
    let done = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 6 }, () => peer(t, 3)).map(async (w) => {
        while (done < 40) {
          const job = await claim(w);
          if (!job) {
            await new Promise((r) => setTimeout(r, 2));
            continue;
          }
          most = Math.max(most, ++running);
          await new Promise((r) => setTimeout(r, 1));
          running--;
          expect(await complete(w, job)).toBe(true);
          done++;
        }
      }),
    );
    expect(most).toBe(1);
    expect(done).toBe(40);
  });
});

describe("shutdown", () => {
  it("finishes what is running, and hands back what doesn't finish in time without using up an attempt", async () => {
    const t = await createTestEnv({ WORKER_POLL_MS: "10" });
    const [a] = await customers(t, 1);
    const hold = holdSummaries(t);
    await enqueue(t.ctx, "summary.send", { accountId: a!.id, weekKey: "2026-W49" });
    const w = startWorker(t.ctx, { concurrency: 2 });
    await until(() => hold.running === 1);
    await w.stop(50);
    const j = await t.ctx.db.query<{ status: string; attempts: number }>(`SELECT status, attempts FROM jobs WHERE type = 'summary.send'`);
    expect(j.rows[0]).toEqual({ status: "queued", attempts: 0 });
    hold.open();
    await until(() => hold.running === 0);

    // A job that does finish in time is done, not handed back.
    await sendToOwner(t.ctx, a!, { kind: "help", body: "last one" });
    const w2 = startWorker(t.ctx, { concurrency: 2 });
    await until(() => textsTo(t, a!.mobile).includes("last one"));
    await w2.stop(5000);
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE status = 'running'`)).rows).toHaveLength(0);
  });
});

describe("slowing down when asked", () => {
  it("a rate limit doesn't use up a job's attempts, a real failure does", async () => {
    const t = await createTestEnv();
    await enqueue(t.ctx, "retention.purge", {}, { maxAttempts: 2 });
    for (let i = 0; i < 10; i++) {
      const job = (await claim(t.ctx))!;
      expect(job.attempts).toBe(1);
      expect(await fail(t.ctx, job, new RetryAfterError("slow down", 60_000), 60_000)).toBe("retry");
      expect(await claim(t.ctx)).toBeNull();
      t.clock.advance(60_000);
    }
    expect(await fail(t.ctx, (await claim(t.ctx))!, new Error("boom"))).toBe("retry");
    t.clock.advance(60_000);
    expect(await fail(t.ctx, (await claim(t.ctx))!, new Error("boom"))).toBe("failed");
  });

  it("gives up in the end when a provider never stops saying wait", async () => {
    const t = await createTestEnv();
    await enqueue(t.ctx, "retention.purge", {}, { maxAttempts: 2 });
    let tries = 0;
    for (; tries < 100; tries++) {
      const job = await claim(t.ctx);
      if (!job) break;
      if ((await fail(t.ctx, job, new RetryAfterError("slow down", 1000), 1000)) === "failed") break;
      t.clock.advance(1000);
    }
    expect(tries).toBe(61);
  });
});

describe("Monday morning and the daily checks", () => {
  /** Monday Dec 7 2026, 8:05 in New York: 7:05 in Chicago. */
  const MONDAY = new Date("2026-12-07T13:05:00Z");

  it("spreads summaries a second apart, only for zones where it is past 8, and only once", async () => {
    const t = await createTestEnv();
    const people = await customers(t, 5);
    await t.ctx.db.query(`UPDATE accounts SET timezone = 'America/Chicago' WHERE id = $1`, [people[4]!.id]);
    t.clock.set(MONDAY);
    await schedulerTick(t.ctx);
    const due = () => t.ctx.db.query<{ run_at: Date; priority: number }>(`SELECT run_at, priority FROM jobs WHERE type = 'summary.send' ORDER BY run_at`);
    expect((await due()).rows.map((r) => (new Date(r.run_at).getTime() - MONDAY.getTime()) / 1000)).toEqual([0, 1, 2, 3]);
    expect(Number((await due()).rows[0]!.priority)).toBe(PRIORITY.bulk);
    await schedulerTick(t.ctx);
    expect((await due()).rows).toHaveLength(4);
    t.clock.advance(3600_000);
    await schedulerTick(t.ctx);
    expect((await due()).rows).toHaveLength(5);
  });

  it("an owner's answer goes ahead of the batch", async () => {
    const t = await createTestEnv();
    const people = await customers(t, 3);
    for (const a of people) await enqueue(t.ctx, "review.reconcile", { accountId: a.id }, { priority: PRIORITY.bulk });
    await ownerTextsQueued(t, people[2]!.mobile);
    expect((await claim(t.ctx))?.type).toBe("message.deliver");
  });

  it("a quiet tick asks the database a handful of questions, however many customers there are", async () => {
    const t = await createTestEnv();
    await customers(t, 12);
    t.clock.set(MONDAY);
    await schedulerTick(t.ctx);
    let queries = 0;
    const orig = t.ctx.db.query.bind(t.ctx.db);
    t.ctx.db.query = ((sql: string, p?: unknown[]) => {
      queries++;
      return orig(sql, p);
    }) as typeof orig;
    await schedulerTick(t.ctx);
    expect(queries).toBeLessThanOrEqual(13);
  });

  it("brings back a failed batch job only when asked to", async () => {
    const t = await createTestEnv();
    const [a] = await customers(t, 1);
    const rows = [{ payload: { accountId: a!.id }, dedupeKey: "k1" }];
    expect(await enqueueForAccounts(t.ctx, "review.reconcile", rows)).toBe(1);
    expect(await enqueueForAccounts(t.ctx, "review.reconcile", rows)).toBe(0);
    await t.ctx.db.query(`UPDATE jobs SET status = 'failed'`);
    expect(await enqueueForAccounts(t.ctx, "review.reconcile", rows, { reviveFailed: false })).toBe(0);
    expect(await enqueueForAccounts(t.ctx, "review.reconcile", rows)).toBe(1);
    expect(await runOnce(t.ctx)).toBe(true);
  });
});

async function ownerTextsQueued(t: TestEnv, from: string) {
  const { handleInboundSms } = await import("../src/services/inbound.js");
  await handleInboundSms(t.ctx, { providerId: "q-1", from, to: "+15555550100", text: "HELP", media: [] });
}

describe("alerts during an outage", () => {
  it("sends one alert for many failed jobs of a kind, then says how many were held back", async () => {
    const t = await createTestEnv();
    const people = await customers(t, 4);
    t.mocks.sms.send = async () => {
      throw new Error("carrier down for +15125551000");
    };
    const texts = () => t.mocks.alerts.sent.filter((x) => x.title === "job message.deliver gave up");
    const failAll = async () => {
      for (const a of people) await sendToOwner(t.ctx, a, { kind: "help", body: "hi" });
      await t.ctx.db.query(`UPDATE jobs SET attempts = max_attempts - 1 WHERE type = 'message.deliver' AND status = 'queued'`);
      await drain(t.ctx);
    };
    await failAll();
    expect(texts()).toHaveLength(1);
    expect(JSON.stringify(texts()[0])).not.toContain("5125551000");
    t.clock.advance(20 * 60_000);
    await failAll();
    expect(texts()).toHaveLength(2);
    expect(texts()[1]!.detail).toMatchObject({ "more like this since the last alert": 3 });
    const j = await t.ctx.db.query<{ last_error: string }>(`SELECT last_error FROM jobs WHERE status = 'failed' LIMIT 1`);
    expect(j.rows[0]!.last_error).toBe("carrier down for [phone ..1000]");
  });
});

