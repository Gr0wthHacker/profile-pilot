import { describe, expect, it } from "vitest";
import { handleVoiceEvent, provisionNumber, purgeRecordings, releaseNumber } from "../src/calls/service.js";
import type { VoiceEvent } from "../src/calls/types.js";
import { DAY } from "../src/lib/time.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { requireAccount } from "../src/services/accounts.js";
import { sendToOwner } from "../src/services/messaging.js";
import { purgeExpired, requestCancellation } from "../src/services/offboarding.js";
import { createActiveAccount, createTestEnv, drain, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

/**
 * Audit proofs for the Calls tier. Each test describes the behaviour we WANT; a failure is the finding.
 */
const env = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };
const CALLER = "+15125550199";
let seq = 0;
function ev(e: Partial<VoiceEvent> & Pick<VoiceEvent, "type" | "callControlId">): VoiceEvent {
  return { eventId: `aud-${++seq}`, direction: "incoming", from: CALLER, to: "", ...e };
}
async function callsAccount(t: TestEnv) {
  const a = await createActiveAccount(t);
  await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
  await provisionNumber(t.ctx, a.id);
  await drain(t.ctx);
  const r = await t.ctx.db.query<{ voice_number: string }>(`SELECT voice_number FROM accounts WHERE id = $1`, [a.id]);
  return { ...a, voice_number: r.rows[0]!.voice_number };
}
async function runJobs(t: TestEnv, ms = 6_000, n = 12) {
  for (let i = 0; i < n; i++) {
    t.clock.advance(ms);
    await drain(t.ctx);
  }
}
async function oneAnswerCall(t: TestEnv, to: string, id: string, text = "Burst pipe at 12 Oak St", from = CALLER) {
  const v = t.mocks.voice;
  await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to, from }));
  await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: id, to, from, clientState: v.last(id)?.state }));
  await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: id, to, from, clientState: v.last(id)?.state }));
  const url = `https://rec.example/${id}.mp3`;
  v.recordings.set(url, Buffer.from(text));
  await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: id, to, from, clientState: v.last(id)?.state, recordingUrl: url }));
  await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: id, to, from }));
}
const missedTexts = (t: TestEnv) => textsTo(t).filter((s) => s.includes("Missed call"));

describe("Calls audit: call lifecycle", () => {
  it("retrying 'initiated' after answer() failed still answers the call", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    const orig = v.answer.bind(v);
    let fail = true;
    v.answer = async (...args: Parameters<typeof orig>) => {
      if (fail) {
        fail = false;
        throw new Error("Telnyx 503");
      }
      return orig(...args);
    };
    const e = ev({ type: "initiated", callControlId: "ans1", to: a.voice_number });
    await expect(handleVoiceEvent(t.ctx, e)).rejects.toThrow("Telnyx 503");
    await handleVoiceEvent(t.ctx, e); // Telnyx retries the same event (5xx is retried)
    expect(v.commands.filter((c) => c.callControlId === "ans1" && c.action === "answer")).toHaveLength(1);
  });

  it("speak.ended that arrives after the caller hung up does not start a recording on a dead call", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "sh1", to: a.voice_number }));
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: "sh1", to: a.voice_number, clientState: v.last("sh1")?.state }));
    const greetingState = v.last("sh1")?.state;
    // Caller hangs up during the greeting; Telnyx sends call.hangup and call.speak.ended (status call_hangup).
    await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: "sh1", to: a.voice_number, clientState: greetingState }));
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: "sh1", to: a.voice_number, clientState: greetingState }));
    expect(v.commands.filter((c) => c.callControlId === "sh1" && c.action === "record")).toHaveLength(0);
    const c = await t.ctx.db.query<{ recordings_started: number }>(`SELECT recordings_started FROM calls WHERE call_control_id = 'sh1'`);
    expect(c.rows[0]?.recordings_started).toBe(0);
  });

  it("a call whose hangup webhook never arrives still alerts the owner (sweeper)", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "lost1", to: a.voice_number }));
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: "lost1", to: a.voice_number, clientState: v.last("lost1")?.state }));
    // hangup webhook lost (our outage beyond Telnyx's retries, or a 4xx which Telnyx does not retry)
    await runJobs(t, 10 * 60_000, 6);
    expect(missedTexts(t)).toHaveLength(1);
  });
});

describe("Calls audit: lost or flooded alerts", () => {
  it("during the STOP grace period the missed-call alert still goes by email", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await ownerTexts(t, "STOP");
    const emails = t.mocks.email.sent.length;
    await oneAnswerCall(t, a.voice_number, "stop1");
    await runJobs(t);
    expect(t.mocks.email.sent.length).toBe(emails + 1);
    expect(t.mocks.email.sent.at(-1)?.text).toContain("Missed call");
  });

  it("a robodialer calling 45 times in an hour is merged, and doesn't starve the owner's other texts", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    for (let i = 0; i < 45; i++) {
      await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: `robo${i}`, to: a.voice_number, from: "+12025550123" }));
      await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: `robo${i}`, to: a.voice_number, from: "+12025550123" }));
      t.clock.advance(80_000);
      await drain(t.ctx);
    }
    await runJobs(t);
    const acct = await requireAccount(t.ctx, a.id);
    await sendToOwner(t.ctx, acct, { kind: "review_prompt", body: "New 5-star review from Sam. Reply YES to post: Thanks Sam!" });
    await drain(t.ctx);
    expect(textsTo(t).at(-1)).toContain("New 5-star review"); // currently blocked by DAILY_TEXT_CAP
    expect(missedTexts(t).length).toBeLessThanOrEqual(5); // currently 39-40 separate texts
  });
});

describe("Calls audit: retention and offboarding", () => {
  it("transcripts are gone after 30 days, including the alert email copy and the calls row", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await oneAnswerCall(t, a.voice_number, "ret1", "Dana Lopez, 12 Oak St");
    await runJobs(t);
    t.clock.advance(31 * DAY);
    await purgeRecordings(t.ctx);
    const m = await t.ctx.db.query<{ email_text: string | null; body: string }>(`SELECT body, email_text FROM messages WHERE account_id = $1 AND kind = 'missed_call'`, [a.id]);
    expect(m.rows[0]?.email_text ?? "").not.toContain("12 Oak St");
    const c = await t.ctx.db.query<{ job: string | null; summary: string | null }>(`SELECT job, summary FROM calls WHERE call_control_id = 'ret1'`);
    expect(c.rows[0]?.summary ?? "").not.toContain("Oak");
  });

  it("closing the account tells the owner to turn call forwarding off before the number is released", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await requestCancellation(t.ctx, a.id, "web cancel");
    await runJobs(t, 3600_000, 3);
    const told = [...textsTo(t), ...t.mocks.email.sent.map((e) => e.text)].some((s) => s.includes("*73")); // Verizon turn-off code
    expect(told).toBe(true);
    // Held, not released: callers whose calls still forward there hear a notice instead of a stranger.
    expect(t.mocks.voice.released).not.toContain(a.voice_number);
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "held1", to: a.voice_number }));
    expect(t.mocks.voice.last("held1")?.state).toEqual({ kind: "notice" });
    t.clock.advance(61 * DAY);
    await purgeExpired(t.ctx);
    expect(t.mocks.voice.released).toContain(a.voice_number);
  });
});

describe("Calls audit: numbers and plans", () => {
  it("a failure between ordering and saving the number does not leave a paid, orphaned number", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
    const v = t.mocks.voice;
    let fail = true;
    v.lookupCarrier = async () => {
      if (fail) {
        fail = false;
        throw new Error("transient"); // stands in for any failure after orderNumber (DB blip, worker crash)
      }
      return "Verizon Wireless";
    };
    const { enqueue } = await import("../src/queue/queue.js");
    await enqueue(t.ctx, "calls.provision", { accountId: a.id });
    await runJobs(t, 3600_000, 4);
    const kept = (await requireAccount(t.ctx, a.id)).voice_number;
    expect(v.ordered.filter((n) => n !== kept && !v.released.includes(n))).toEqual([]);
  });

  it("moving back to Calls during the hold gets the same number back", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'pilot' WHERE id = $1`, [a.id]);
    await releaseNumber(t.ctx, a.id);
    expect((await requireAccount(t.ctx, a.id)).voice_number).toBeNull();
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, plan: "calls", eventId: "evt_back", created: t.clock.now() });
    await drain(t.ctx);
    const after = await requireAccount(t.ctx, a.id);
    expect(after.voice_number).toBe(a.voice_number); // their phone already forwards here
    expect(t.mocks.voice.ordered).toHaveLength(1);
    expect(textsTo(t).at(-1)).toContain("is back on");
  });

  it("moving back to Calls while the carrier is releasing the held number still ends with a number", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'pilot' WHERE id = $1`, [a.id]);
    await releaseNumber(t.ctx, a.id);
    t.clock.advance(31 * DAY);
    const v = t.mocks.voice;
    const orig = v.releaseNumber.bind(v);
    v.releaseNumber = async (n: string) => {
      // The owner switches back to Calls while Telnyx is releasing the number.
      await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, plan: "calls", eventId: "evt_race", created: t.clock.now() });
      await drain(t.ctx);
      return orig(n);
    };
    await purgeExpired(t.ctx);
    await runJobs(t, 3600_000, 3);
    const after = await requireAccount(t.ctx, a.id);
    expect(after.plan).toBe("calls");
    expect(after.voice_number).not.toBeNull();
    expect(after.voice_number).not.toBe(a.voice_number);
  });

  it("switching CALLS_TIER_ENABLED off (kill switch) does not release paying customers' numbers", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    (t.ctx.config as { CALLS_TIER_ENABLED: boolean }).CALLS_TIER_ENABLED = false;
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, plan: "calls", eventId: "evt_ks", created: t.clock.now() });
    await drain(t.ctx);
    expect(t.mocks.voice.released).not.toContain(a.voice_number);
  });

  it("a number we released is never handed to another customer (their old forwarding would leak callers)", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const old = a.voice_number;
    await t.ctx.db.query(`UPDATE accounts SET plan = 'pilot' WHERE id = $1`, [a.id]);
    await releaseNumber(t.ctx, a.id);
    const b = await createActiveAccount(t, { mobile: "+15125550177", name: "Bo Chen", locationId: "locations/second" });
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [b.id]);
    const v = t.mocks.voice;
    const orig = v.orderNumber.bind(v);
    let first = true;
    v.orderNumber = async (ac) => {
      if (first) {
        first = false;
        v.ordered.push(old);
        return { phoneNumber: old }; // carrier inventory offers the recycled number back
      }
      return orig(ac);
    };
    await provisionNumber(t.ctx, b.id);
    expect((await requireAccount(t.ctx, b.id)).voice_number).not.toBe(old);
  });
});
