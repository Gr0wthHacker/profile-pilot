import { describe, expect, it } from "vitest";
import { runOps } from "../scripts/ops.js";
import { LiveGoogle } from "../src/adapters/google-live.js";
import { StripeBilling } from "../src/adapters/stripe.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { drain, schedulerTick } from "../src/queue/worker.js";
import { type Account, createAccount, isServiceable, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { sendToOwner } from "../src/services/messaging.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { onboardingStep, OPT_IN_TEXT } from "../src/services/onboarding.js";
import { type Action, blockers, failedJobs, findCustomers, jobAccount, needsYou, noteFirstPayments, overview, retryJob, retryProblem, runAction, scrub, shortList, spend, startOfDay, stateOf, UNIT_COSTS, unavailable } from "../src/services/operator.js";
import { buildDigest } from "../src/services/ops-digest.js";
import { startSignup } from "../src/services/signup.js";
import { createActiveAccount, createTestEnv, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const WHO = { operator: "founder@example.com", reason: "testing" };
const act = async (t: TestEnv, a: Account, action: Action, more: Partial<{ days: number; from: string; reason: string }> = {}) => runAction(t.ctx, a.id, action, { ...WHO, ...more });
const set = (t: TestEnv, id: string, sql: string, ...params: unknown[]) => t.ctx.db.query(`UPDATE accounts SET ${sql} WHERE id = $1`, [id, ...params]);

let seq = 0;
const person = (t: TestEnv, name = `Owner ${++seq}`) => createAccount(t.ctx, { ownerName: name, businessName: `${name} Plumbing`, mobile: `+1512555${String(1000 + ++seq)}`, email: `p${seq}@example.com` });

/** An account waiting on the YES text, with a trial running. */
async function waitingOnYes(t: TestEnv): Promise<Account> {
  const a = await createActiveAccount(t);
  await set(t, a.id, `status = 'pending', sms_opt_in_at = NULL, opt_in_prompted_at = $2, trial_ends_at = $3`, new Date(t.clock.now().getTime() - 3 * HOUR), new Date(t.clock.now().getTime() + 10 * DAY));
  return requireAccount(t.ctx, a.id);
}

async function giveUp(t: TestEnv, jobId: string, error = "boom") {
  await t.ctx.db.query(`UPDATE jobs SET status = 'failed', attempts = max_attempts, last_error = $2, finished_at = $3 WHERE id = $1`, [jobId, error, t.clock.now()]);
}

describe("where each customer stands", () => {
  it("names the same setup step the owner sees", async () => {
    const t = await createTestEnv();
    const a = await person(t);
    const steps: Array<[string, string, string]> = [
      ["email_confirmed_at = NULL", "setup_email", "billing"],
      ["email_confirmed_at = now()", "setup_card", "billing"],
      ["billing_status = 'trialing'", "setup_google", "google"],
      ["google_refresh_token_enc = 'x'", "setup_location", "location"],
      ["google_location_id = '1'", "setup_consent", "consent"],
      ["consent_at = now()", "setup_texting", "texting"],
    ];
    for (const [sql, state, step] of steps) {
      await set(t, a.id, sql);
      expect(await stateOf(t.ctx, a.id)).toBe(state);
      expect(onboardingStep(await requireAccount(t.ctx, a.id), true)).toBe(step);
      expect(blockers(await requireAccount(t.ctx, a.id), t.clock.now()).length).toBeGreaterThan(0);
    }
    await set(t, a.id, "sms_opt_in_at = now(), status = 'active'");
    expect(await stateOf(t.ctx, a.id)).toBe("trialing");
    for (const [sql, state] of [["billing_status = 'past_due'", "past_due"], ["billing_status = 'active'", "active"], ["operator_hold_at = now()", "on_hold"], ["offboard_at = now()", "closing"], ["status = 'deleted'", "closed"]] as const) {
      await set(t, a.id, sql);
      expect(await stateOf(t.ctx, a.id)).toBe(state);
    }
  });

  it("adds up money, trials, texts, jobs and speed", async () => {
    const t = await createTestEnv();
    const now = t.clock.now();
    const at = (days: number) => new Date(now.getTime() + days * DAY);
    const make = async (sql: string, ...p: unknown[]) => {
      const a = await person(t);
      await set(t, a.id, `status = 'active', google_refresh_token_enc = 'x', ${sql}`, ...p);
      return a;
    };
    await make(`billing_status = 'active', created_at = $2, trial_ends_at = $3, first_paid_at = $3`, at(-60), at(-46));
    await make(`billing_status = 'active', plan = 'calls', billing_interval = 'year', created_at = $2, trial_ends_at = $3, first_paid_at = $3`, at(-60), at(-46));
    await make(`billing_status = 'active', billing_paused_at = $2, created_at = $2`, at(-60)); // paused: collects nothing
    await make(`billing_status = 'past_due', created_at = $2`, at(-60));
    const trial = await make(`billing_status = 'trialing', trial_ends_at = $2`, at(3));
    await make(`billing_status = 'trialing', trial_ends_at = $2`, at(12));
    // Left during the trial, and left long ago.
    await make(`status = 'deleted', billing_status = 'canceled', created_at = $2, trial_ends_at = $3, deletion_requested_at = $3, deleted_at = $3`.replace("status = 'deleted', ", ""), at(-20), at(-6));
    await t.ctx.db.query(`UPDATE accounts SET status = 'deleted' WHERE billing_status = 'canceled'`);

    await t.ctx.db.query(`INSERT INTO messages (account_id, direction, kind, body, status, created_at, error) VALUES
      ($1, 'out', 'info', 'a', 'sent', $2, NULL), ($1, 'out', 'info', 'b', 'failed', $2, 'carrier said no'), ($1, 'out', 'info', 'c', 'failed', $2, 'owner opted out'), ($1, 'out', 'info', 'd', 'sent', $3, NULL)`, [trial.id, now, at(-1)]);
    await t.ctx.db.query(`INSERT INTO review_drafts (account_id, review_name, draft_text, status, created_at, prompted_at, posted_at, onboarding_sample) VALUES
      ($1, 'r1', 'x', 'posted', $2, $2::timestamptz + interval '2 minutes', $2::timestamptz + interval '60 minutes', false),
      ($1, 'r2', 'x', 'awaiting', $2, $2::timestamptz + interval '4 minutes', NULL, false),
      ($1, 'r3', 'x', 'queued', $2, NULL, NULL, false),
      ($1, 'r4', 'x', 'skipped', $2, $2::timestamptz + interval '900 minutes', NULL, true)`, [trial.id, at(-2)]);
    await enqueue(t.ctx, "review.reconcile", { accountId: trial.id }, { runAt: new Date(now.getTime() - 90_000) });
    await enqueue(t.ctx, "review.reconcile", { accountId: trial.id }, { runAt: at(1) });
    await giveUp(t, (await enqueue(t.ctx, "retention.purge", {}))!);

    const o = await overview(t.ctx);
    const n = (s: string) => o.states.find((x) => x.state === s)!.n;
    expect([n("active"), n("on_hold"), n("past_due"), n("trialing"), n("closed")]).toEqual([2, 1, 1, 2, 1]);
    expect(o.mrr).toBeCloseTo(39 + 590 / 12);
    expect(o.mrrOverdue).toBe(39);
    expect(o.mrrInTrial).toBe(78);
    expect(o.trialsEnding.map((x) => x.id)).toEqual([trial.id]);
    expect(o.newCustomers30d).toBe(3);
    expect(o.lostCustomers30d).toBe(1);
    expect(o.trials90d).toEqual({ ended: 3, paid: 2, unfinished: 0 });
    expect(o.textsToday).toEqual({ sent: 1, failed: 1 });
    expect(o.queue).toEqual({ due: 1, later: 1, oldestDueSeconds: 90 });
    expect(o.failedJobs7d).toEqual([{ type: "retention.purge", n: 1 }]);
    expect(o.drafts).toEqual({ waitingOnOwner: 1, inLine: 1 });
    expect(o.minutesToText).toMatchObject({ average: 3, n: 2 }); // the setup sample doesn't count
    expect(o.minutesToPost).toMatchObject({ average: 60, n: 1 });
  });

  it("counts a trial as paid only once it is still paying a day after it ended", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await set(t, a.id, `billing_status = 'active', trial_ends_at = $2`, t.clock.now());
    expect(await noteFirstPayments(t.ctx)).toBe(0); // Stripe says active for about an hour before it tries the card
    t.clock.advance(DAY + HOUR);
    await schedulerTick(t.ctx); // runs with the console switched off too, so the history is there when it's turned on
    expect((await requireAccount(t.ctx, a.id)).first_paid_at).not.toBeNull();
  });

  it("estimates spend from texts, photos, drafts and call minutes", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const now = t.clock.now();
    await t.ctx.db.query(`INSERT INTO messages (account_id, direction, kind, body, status, media_count, email_copy_status, created_at) VALUES
      ($1, 'out', 'info', repeat('a', 160), 'sent', 0, 'sent', $2), ($1, 'out', 'info', repeat('a', 161), 'sent', 0, 'sent', $2), ($1, 'out', 'info', 'x', 'failed', 0, 'skipped', $2),
      ($1, 'in', 'owner_text', 'YES', 'logged', 0, NULL, $2), ($1, 'in', 'photo_in', '', 'logged', 1, NULL, $2)`, [a.id, now]);
    await t.ctx.db.query(`INSERT INTO calls (account_id, call_control_id, caller, status, started_at, ended_at) VALUES ($1, 'c1', '+15125550100', 'processed', $2, $2::timestamptz + interval '3 minutes')`, [a.id, now]);
    const s = await spend(t.ctx, new Date(now.getTime() - DAY), new Date(now.getTime() + DAY));
    const u = UNIT_COSTS;
    expect(s.total).toBeCloseTo(3 * u.textOutPerSegment + 2 * u.email + u.textIn + u.photoIn + 3 * u.callMinute, 6);
    expect(s.customers).toBe(1);
  });

  it("finds a customer by name, business, mobile and email, and treats % as a letter", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await person(t, "Someone Else");
    for (const q of ["maria riv", "RIVERA PL", "(512) 555-0142", "+15125550142", "0142", "maria@example"]) expect((await findCustomers(t.ctx, q)).map((f) => f.id), q).toEqual([a.id]);
    for (const q of ["%", "_", "Maria%Rivera", "\\"]) expect(await findCustomers(t.ctx, q), q).toEqual([]);
    expect(await findCustomers(t.ctx, "")).toHaveLength(2);
    expect((await findCustomers(t.ctx, "", "trialing")).map((f) => f.id)).toEqual([a.id]);
  });

  it("knows when a day starts in New York, daylight saving included", () => {
    expect(startOfDay({ year: 2026, month: 12, day: 2 }, "America/New_York").toISOString()).toBe("2026-12-02T05:00:00.000Z");
    expect(startOfDay({ year: 2026, month: 3, day: 8 }, "America/New_York").toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(startOfDay({ year: 2026, month: 3, day: 9 }, "America/New_York").toISOString()).toBe("2026-03-09T04:00:00.000Z");
    expect(startOfDay({ year: 2026, month: 11, day: 1 }, "America/New_York").toISOString()).toBe("2026-11-01T04:00:00.000Z");
    expect(startOfDay({ year: 2026, month: 11, day: 2 }, "America/New_York").toISOString()).toBe("2026-11-02T05:00:00.000Z");
  });

  it("leaves ordinary text alone when it takes secrets out", () => {
    for (const s of ["Call me at (512) 555-0142 or +15125550142", "Job 2026-12-02 at 14:30, invoice 12345678", "11111111-1111-4111-8111-111111111111", "Thanks so much, Sam! We're glad we could help."]) expect(scrub(s)).toBe(s);
  });
});

describe("holds and disputes", () => {
  it("a hold stops work and explains itself, and taking it off picks up what was missed", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    expect((await act(t, a, "hold")).ok).toBe(true);
    expect(isServiceable(await requireAccount(t.ctx, a.id))).toBe(false);
    const review = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great", createTime: new Date(t.clock.now().getTime() + 60_000) });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: review.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    expect(textsTo(t)).toEqual([]);
    await ownerTexts(t, "hello?");
    expect(textsTo(t)[0]).toContain("on hold right now");

    t.clock.advance(HOUR);
    expect((await act(t, a, "unhold")).ok).toBe(true);
    await drain(t.ctx);
    expect(textsTo(t).at(-1)).toContain("New 5-star review from Sam");
    expect((await act(t, a, "unhold")).ok).toBe(false);
  });

  it("clears a lost dispute, and a later one that we win still lifts its own hold", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const dispute = (id: string, type: "dispute_opened" | "dispute_closed", status: string) => handleBillingEvent(t.ctx, { type, disputeId: id, customerId: "cus_1", status });
    await dispute("dp_1", "dispute_opened", "needs_response");
    expect((await needsYou(t.ctx))[0]!.text).toContain("Answer it in Stripe");
    await dispute("dp_1", "dispute_closed", "lost");
    expect((await needsYou(t.ctx))[0]!.text).toContain("still on hold");
    expect((await act(t, a, "clear-dispute")).ok).toBe(true);
    expect((await requireAccount(t.ctx, a.id)).disputed_at).toBeNull();
    expect((await act(t, a, "clear-dispute")).ok).toBe(false);

    await dispute("dp_2", "dispute_opened", "needs_response");
    expect((await requireAccount(t.ctx, a.id)).disputed_at).not.toBeNull();
    await dispute("dp_2", "dispute_closed", "won");
    expect((await requireAccount(t.ctx, a.id)).disputed_at).toBeNull();
  });
});

describe("the setup text and the sign-in email", () => {
  it("sends the usual setup text, three times a day at most, never at night, never too soon", async () => {
    const t = await createTestEnv();
    const a = await waitingOnYes(t);
    for (let i = 0; i < 3; i++) {
      expect((await act(t, a, "resend-setup")).ok).toBe(true);
      await drain(t.ctx);
      expect((await act(t, a, "resend-setup")).message).toContain("less than two minutes");
      t.clock.advance(3 * 60_000);
    }
    expect((await act(t, a, "resend-setup")).message).toContain("three times today");
    expect(textsTo(t)).toEqual([OPT_IN_TEXT, OPT_IN_TEXT, OPT_IN_TEXT]);

    t.clock.set(new Date("2026-12-05T04:00:00Z")); // 11 PM in New York
    expect((await act(t, a, "resend-setup")).message).toContain("11:00 PM for them");
    expect(textsTo(t)).toHaveLength(3);
  });

  it("never texts someone who opted out, by any action or retry", async () => {
    const t = await createTestEnv();
    const a = await waitingOnYes(t);
    await sendToOwner(t.ctx, a, { kind: "info", body: "something they never got" });
    const job = (await t.ctx.db.query<{ id: string }>(`SELECT id FROM jobs WHERE type = 'message.deliver'`)).rows[0]!.id;
    await giveUp(t, job);
    await t.ctx.db.query(`UPDATE messages SET status = 'failed', error = 'boom'`);
    await ownerTexts(t, "STOP");
    const before = t.mocks.sms.sent.length;
    expect(before).toBe(1); // the one confirmation

    expect((await act(t, a, "resend-setup")).message).toBe("They opted out of texts.");
    expect((await retryJob(t.ctx, job, WHO)).message).toBe("They opted out of texts.");
    for (const action of ["hold", "unhold", "sign-in-email"] as const) expect((await act(t, a, action)).ok, action).toBe(action === "sign-in-email"); // email only
    await schedulerTick(t.ctx);
    await drain(t.ctx);
    expect((await act(t, a, "close")).ok).toBe(true);
    await drain(t.ctx);
    expect(t.mocks.sms.sent.length).toBe(before);
  });

  it("emails a working one-time link, without showing it to the operator, three a day at most", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = await act(t, a, "sign-in-email");
    expect(r).toMatchObject({ ok: true });
    const mail = t.mocks.email.sent[0]!;
    expect(mail.to).toBe("maria@example.com");
    const link = /resume\?t=(\S+)/.exec(mail.text)![1]!;
    expect(JSON.stringify([r, (await t.ctx.db.query(`SELECT * FROM operator_audit`)).rows])).not.toContain(link.slice(0, 40));
    expect(mail.text).not.toContain("tried to sign up"); // the sign-up form's wording would alarm them
    t.clock.advance(61_000); // later than a second press of the same button
    await act(t, a, "sign-in-email");
    t.clock.advance(61_000); // later than a second press of the same button
    await act(t, a, "sign-in-email");
    t.clock.advance(61_000);
    expect((await act(t, a, "sign-in-email")).ok).toBe(false);
    expect(t.mocks.email.sent).toHaveLength(3);
  });

  it("reports a failure and keeps the record of the attempt", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.email.send = async () => {
      throw new Error("Postmark send failed with 422: maria@example.com is inactive");
    };
    const r = await act(t, a, "sign-in-email");
    expect(r.ok).toBe(false);
    expect(r.message).toContain("[email] is inactive");
    expect((await t.ctx.db.query<{ result: string }>(`SELECT result FROM operator_audit`)).rows[0]!.result).toMatch(/^failed: /);
  });
});

describe("extending a trial", () => {
  it("moves it in Stripe and here, and still warns the owner before the new first charge", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const end = new Date(t.clock.now().getTime() + DAY);
    await set(t, a.id, `trial_ends_at = $2`, end);
    const r = await act(t, a, "extend-trial", { days: 7, from: end.toISOString() });
    expect(r.ok).toBe(true);
    const newEnd = new Date(end.getTime() + 7 * DAY);
    expect(t.mocks.billing.trialsExtended).toEqual([{ subscriptionId: "sub_1", trialEnd: newEnd }]);
    t.clock.set(new Date(newEnd.getTime() - 2 * DAY));
    // Stripe's own reminder for the new date lands on the same job: one text, not two.
    await handleBillingEvent(t.ctx, { type: "trial_will_end", customerId: "cus_1", trialEnd: newEnd });
    await drain(t.ctx);
    expect(textsTo(t).filter((x) => x.includes("trial ends on Dec 10"))).toHaveLength(1);
  });

  it("changes nothing here when Stripe says no", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const end = new Date(t.clock.now().getTime() + DAY);
    await set(t, a.id, `trial_ends_at = $2`, end);
    t.mocks.billing.failNextExtend = true;
    expect((await act(t, a, "extend-trial", { days: 7, from: end.toISOString() })).ok).toBe(false);
    expect((await requireAccount(t.ctx, a.id)).trial_ends_at).toEqual(end);
    await set(t, a.id, `billing_status = 'active'`);
    expect(unavailable(t.ctx, await requireAccount(t.ctx, a.id), "extend-trial")).toBe("They aren't in a trial.");
  });

  it("asks Stripe for no proration, and refuses a subscription that is already paying", async () => {
    const s = new StripeBilling("sk_test_x", "whsec_x", { pilotMonthly: "p" });
    const calls: unknown[][] = [];
    let status = "trialing";
    (s as unknown as { stripe: unknown }).stripe = { subscriptions: { retrieve: async () => ({ status }), update: async (...a: unknown[]) => void calls.push(a) } };
    const end = new Date("2026-12-20T00:00:00Z");
    await s.extendTrial("sub_1", end);
    expect(calls).toEqual([["sub_1", { trial_end: end.getTime() / 1000, proration_behavior: "none" }, { idempotencyKey: `extend_trial:sub_1:${end.getTime() / 1000}` }]]);
    status = "active";
    await expect(s.extendTrial("sub_1", end)).rejects.toThrow("not in its trial");
    expect(calls).toHaveLength(1);
  });
});

describe("retrying failed jobs", () => {
  /** Sends a text that fails every try, as when the carrier is down for hours. */
  async function undelivered(t: TestEnv, a: Account): Promise<string> {
    await sendToOwner(t.ctx, a, { kind: "photo_posted", body: "Posted your photo" });
    const job = (await t.ctx.db.query<{ id: string }>(`SELECT id FROM jobs WHERE type = 'message.deliver' ORDER BY seq DESC LIMIT 1`)).rows[0]!.id;
    await t.ctx.db.query(`UPDATE jobs SET max_attempts = 1 WHERE id = $1`, [job]);
    t.mocks.sms.failNext = true;
    await drain(t.ctx);
    return job;
  }

  it("really sends a text that gave up", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const job = await undelivered(t, a);
    expect(textsTo(t)).toEqual([]);
    expect((await needsYou(t.ctx)).map((n) => n.kind)).toEqual(["text"]); // once, not also as a failed job
    expect((await retryJob(t.ctx, job, WHO)).ok).toBe(true);
    expect((await retryJob(t.ctx, job, WHO)).message).toContain("already waiting");
    await drain(t.ctx);
    expect(textsTo(t)).toEqual(["Posted your photo"]);
    expect(t.mocks.email.sent).toHaveLength(1); // the email copy went when the text failed, and isn't repeated
    expect((await t.ctx.db.query<{ status: string }>(`SELECT status FROM messages`)).rows).toEqual([{ status: "sent" }]);
  });

  it("holds a retried text until morning, and refuses one that is a day old", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const job = await undelivered(t, a);
    t.clock.set(new Date("2026-12-03T04:00:00Z")); // 11 PM
    const r = await retryJob(t.ctx, job, WHO);
    expect(r.message).toContain("8:00 AM their time");
    await drain(t.ctx);
    expect(textsTo(t)).toEqual([]);
    t.clock.set(new Date("2026-12-03T15:00:00Z"));
    await drain(t.ctx);
    const other = await undelivered(t, a);
    t.clock.advance(DAY + HOUR);
    expect((await retryJob(t.ctx, other, WHO)).message).toContain("more than a day old");
  });

  it("won't repeat a review draft that isn't waiting any more", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: review.name, notificationType: "NEW_REVIEW" });
    t.mocks.sms.failNext = true;
    await drain(t.ctx);
    const job = (await t.ctx.db.query<{ id: string }>(`SELECT id FROM jobs WHERE type = 'message.deliver'`)).rows[0]!.id;
    await giveUp(t, job);
    await t.ctx.db.query(`UPDATE messages SET status = 'failed' WHERE direction = 'out'`);
    const get = async () => retryProblem(t.ctx, (await failedJobs(t.ctx)).find((j) => j.id === job)!, await requireAccount(t.ctx, a.id));
    expect(await get()).toBeNull();
    await t.ctx.db.query(`UPDATE review_drafts SET status = 'expired'`);
    expect(await get()).toContain("isn't waiting for an answer");
  });

  it("says so when the app already settled it, and finds whose job it was", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const d = (await t.ctx.db.query<{ id: string }>(`INSERT INTO review_drafts (account_id, review_name, draft_text, final_text, status, created_at) VALUES ($1, 'r1', 'x', 'x', 'failed', $2) RETURNING id`, [a.id, t.clock.now()])).rows[0]!.id;
    const post = (await enqueue(t.ctx, "review.post_reply", { draftId: d }))!;
    await giveUp(t, post);
    await giveUp(t, (await enqueue(t.ctx, "scheduler.tick", {}))!);
    await giveUp(t, (await enqueue(t.ctx, "account.offboard", { accountId: a.id, reason: "x" }))!);
    const jobs = await failedJobs(t.ctx);
    const by = async (type: string) => {
      const j = jobs.find((x) => x.type === type)!;
      const who = await jobAccount(t.ctx, j);
      return { who: who?.id, problem: await retryProblem(t.ctx, j, who) };
    };
    expect(await by("review.post_reply")).toMatchObject({ who: a.id, problem: expect.stringContaining("settled") });
    expect(await by("scheduler.tick")).toMatchObject({ who: undefined, problem: expect.stringContaining("by itself") });
    expect(await by("account.offboard")).toEqual({ who: a.id, problem: null });
    await t.ctx.db.query(`UPDATE review_drafts SET status = 'posting'`); // the worker died mid-post instead
    expect((await by("review.post_reply")).problem).toBeNull();
  });
});

describe("replies Google refuses to the end", () => {
  it("show up even though the job finishes normally and no alert goes", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const review = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: review.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    t.mocks.google.updateReply = async () => {
      throw new Error("Google API failed with 400");
    };
    await ownerTexts(t, "YES");
    for (let i = 0; i < 6; i++) {
      t.clock.advance(HOUR);
      await drain(t.ctx);
    }
    expect(textsTo(t).at(-1)).toContain("I couldn't post your reply");
    expect(t.mocks.alerts.sent).toEqual([]);
    expect(await failedJobs(t.ctx)).toEqual([]);
    expect((await needsYou(t.ctx)).map((n) => n.text)).toEqual([expect.stringContaining("1 review reply couldn't be posted to Google since yesterday")]);
  });
});

describe("records", () => {
  it("don't stop unfinished sign-ups from being deleted", async () => {
    const t = await createTestEnv();
    await startSignup(t.ctx, { ownerName: "No Show", mobile: "(512) 555-0177", email: "no@example.com" });
    const id = (await findCustomers(t.ctx, "No Show"))[0]!.id;
    await runOps(t.ctx, ["customer", id], () => {}, "cli:test");
    t.clock.advance(8 * DAY);
    await purgeExpired(t.ctx);
    expect(await findCustomers(t.ctx, "No Show")).toEqual([]);
    expect((await t.ctx.db.query(`SELECT 1 FROM operator_audit WHERE account_id = $1`, [id])).rowCount).toBe(1);
  });
});

describe("the morning email", () => {
  const env = () => createTestEnv({ OPERATOR_EMAILS: "Founder@Example.com, second@example.com" });
  const digests = (t: TestEnv) => t.mocks.email.sent.filter((m) => m.subject.startsWith("Profile Pilot, "));
  const run = async (t: TestEnv, iso: string) => {
    t.clock.set(new Date(iso));
    await schedulerTick(t.ctx);
    await drain(t.ctx);
  };

  it("stays quiet when nothing needs a person, and goes at 8 AM Eastern, once each, when something does", async () => {
    const t = await env();
    const a = await createActiveAccount(t);
    await run(t, "2026-12-03T13:05:00Z"); // Thursday 8:05 AM
    expect(digests(t)).toEqual([]);

    t.clock.set(new Date("2026-12-04T05:00:00Z"));
    await handleBillingEvent(t.ctx, { type: "dispute_opened", disputeId: "dp_1", customerId: "cus_1", status: "needs_response" });
    await run(t, "2026-12-04T12:55:00Z"); // 7:55 AM
    expect(digests(t)).toEqual([]);
    await run(t, "2026-12-04T13:00:00Z");
    await run(t, "2026-12-04T13:05:00Z");
    expect(digests(t).map((m) => m.to).sort()).toEqual(["founder@example.com", "second@example.com"]);
    const mail = digests(t)[0]!;
    expect(mail.subject).toBe("Profile Pilot, Dec 4: 1 to look at");
    expect(mail.text).toContain("Card disputes\n- Rivera Plumbing: card dispute opened Dec 4, 12:00 AM. Answer it in Stripe.");
    expect(mail.text).toContain(`https://pilot.test/ops/customers/${a.id}`);
    expect(mail.text).toContain("Estimated spend yesterday: $");
    expect(mail.text).not.toContain(OWNER_MOBILE);
    // Told once: an open dispute isn't repeated every morning. Friday's news, not Saturday's.
    await run(t, "2026-12-05T13:05:00Z");
    expect(digests(t)).toHaveLength(2);
  });

  it("gives the week's numbers on Monday, with everything still open", async () => {
    const t = await env();
    await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "dispute_opened", disputeId: "dp_1", customerId: "cus_1", status: "needs_response" });
    await run(t, "2026-12-07T13:00:00Z");
    const mail = digests(t)[0]!;
    expect(mail.subject).toBe("Profile Pilot, week of Dec 7: 1 to look at");
    expect(mail.text).toContain("This week's numbers");
    expect(mail.text).toContain("Card disputes");
  });

  it("covers stuck setups, failed jobs, payments, texts and slow closings, and says each at the right time", async () => {
    const t = await env();
    const now = t.clock.now();
    const at = (days: number) => new Date(now.getTime() + days * DAY);
    const stuck = async (created: number, trialEnd: number) => {
      const a = await person(t);
      await set(t, a.id, `billing_status = 'trialing', email_confirmed_at = $2, created_at = $2, trial_ends_at = $3`, at(created), at(trialEnd));
      return a.id;
    };
    const fresh = await stuck(-1.5, 12);
    const middle = await stuck(-5, 9);
    const charged = await stuck(-12, 2);
    const longPaid = await stuck(-40, -26);
    await stuck(-0.5, 13); // signed up this morning: give them the day
    await person(t); // no card: only counted
    const owes = await person(t);
    await set(t, owes.id, `status = 'active', billing_status = 'past_due', billing_event_at = $2`, at(-0.5));
    const closing = await person(t);
    await set(t, closing.id, `status = 'cancelled', deletion_requested_at = $2, offboard_at = $2`, at(-6));
    await giveUp(t, (await enqueue(t.ctx, "account.offboard", { accountId: closing.id, reason: "x" }))!);
    await giveUp(t, (await enqueue(t.ctx, "review.reconcile", { accountId: owes.id }))!, "Google is not connected for this account"); // not ours to fix

    await giveUp(t, (await enqueue(t.ctx, "review.reconcile", { accountId: owes.id }))!, "socket hang up"); // runs again tomorrow by itself

    const items = await needsYou(t.ctx);
    const daily = (kind: string) => items.filter((i) => i.kind === kind && i.daily).map((i) => i.accountId ?? i.text);
    expect(daily("setup").sort()).toEqual([fresh, charged].sort());
    expect(items.filter((i) => i.kind === "setup").map((i) => i.accountId)).toEqual([longPaid, charged, middle, fresh]);
    expect(daily("payment")).toEqual([owes.id]);
    expect(daily("closing")).toEqual([closing.id]);
    expect(daily("job")).toEqual(["Closing an account: failed once in 7 days, 1 since yesterday. Open it to see why and whether to retry."]);
    expect(items[0]!.kind).toBe("closing");
    const text = (await buildDigest(t.ctx))!.text;
    expect(text).toContain("setup stopped, Google not connected");
    expect(text).toContain("Google allows 7");
    expect(text).not.toMatch(/undefined|null|NaN|\u2014/);
    expect(shortList(Array.from({ length: 12 }, () => items[0]!), 5).at(-1)!.text).toBe("and 7 more like that");
  });

  it("isn't sent with OPERATOR_EMAILS unset, to someone taken off the list, or a day late", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await run(t, "2026-12-07T13:00:00Z"); // a Monday
    expect(digests(t)).toEqual([]);

    const u = await env();
    u.clock.set(new Date("2026-12-07T13:00:00Z"));
    await schedulerTick(u.ctx);
    u.ctx.config.operatorEmails = ["second@example.com"];
    await drain(u.ctx);
    expect(digests(u).map((m) => m.to)).toEqual(["second@example.com"]);
    await enqueue(u.ctx, "ops.digest", { day: "2026-12-06", to: "second@example.com" });
    await drain(u.ctx);
    expect(digests(u)).toHaveLength(1);
  });
});

describe("the command line", () => {
  it("shows status, a customer and failed jobs, and retries one", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const job = (await enqueue(t.ctx, "google.enable_notifications", { accountId: a.id }))!;
    await giveUp(t, job, "refused for +15125550142 with key sk_live_abcdefgh12345678");
    const run = async (...argv: string[]) => {
      const lines: string[] = [];
      const code = await runOps(t.ctx, argv, (l) => lines.push(l), "cli:test");
      return { code, out: lines.join("\n") };
    };
    expect(await run()).toMatchObject({ code: 2, out: expect.stringContaining("Usage") });
    expect(await run("customer")).toMatchObject({ code: 2 });
    expect((await run("status")).out).toContain("Turning on review notifications: failed once");
    expect((await run("customer", "maria", "rivera")).out).toContain("In trial. Working.");
    expect(await run("customer", "nobody")).toEqual({ code: 1, out: "No one found." });
    const failed = (await run("failed-jobs")).out;
    expect(failed).toContain(job);
    expect(failed).toContain("Can be retried.");
    expect(failed).not.toMatch(/sk_live|5125550142/);
    expect(await run("retry", "nope")).toMatchObject({ code: 1 });
    expect(await run("retry", job, "Google", "is", "back")).toMatchObject({ code: 0 });
    await drain(t.ctx);
    expect(t.mocks.google.notificationsEnabledFor).toHaveLength(1);
    const log = (await t.ctx.db.query<{ action: string; operator: string; reason: string | null }>(`SELECT action, operator, reason FROM operator_audit WHERE action <> 'searched' ORDER BY action`)).rows;
    expect(log).toEqual([
      { action: "retry-job", operator: "cli:test", reason: "Google is back" },
      { action: "viewed", operator: "cli:test", reason: null },
    ]);
  });
});

describe("Google's word on whether an email is verified", () => {
  it("is passed on only when Google says yes", async () => {
    const idToken = (claims: Record<string, unknown>) => ["{}", JSON.stringify(claims), "sig"].map((x) => Buffer.from(x).toString("base64url")).join(".");
    const seen = [];
    for (const email_verified of [true, false, undefined]) {
      const fetchImpl = (async () => new Response(JSON.stringify({ access_token: "a", expires_in: 3600, id_token: idToken({ sub: "1", email: "a@b.co", email_verified }) }))) as typeof fetch;
      seen.push((await new LiveGoogle("id", "secret", "topic", fetchImpl).exchangeCode("code", "https://x.test")).idToken?.emailVerified);
    }
    expect(seen).toEqual([true, false, false]);
  });
});
