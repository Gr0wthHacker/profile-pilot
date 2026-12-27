import { describe, expect, it } from "vitest";
import type { VoiceEvent } from "../src/calls/types.js";
import { handleVoiceEvent, provisionNumber, purgeRecordings } from "../src/calls/service.js";
import { DAY } from "../src/lib/time.js";
import { createActiveAccount, createTestEnv, drain, lastText, type TestEnv, textsTo } from "./helpers.js";

const CALLER = "+15125550199";
let seq = 0;
function ev(e: Partial<VoiceEvent> & Pick<VoiceEvent, "type" | "callControlId">): VoiceEvent {
  return { eventId: `ev-${++seq}`, direction: "incoming", from: CALLER, to: "", ...e };
}

async function callsAccount(t: TestEnv) {
  const a = await createActiveAccount(t);
  await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
  await provisionNumber(t.ctx, a.id);
  await drain(t.ctx);
  const r = await t.ctx.db.query<{ voice_number: string }>(`SELECT voice_number FROM accounts WHERE id = $1`, [a.id]);
  return { ...a, voice_number: r.rows[0]!.voice_number };
}

/** Walk one call through greeting and three recorded answers, the way Telnyx would. */
async function guidedCall(t: TestEnv, to: string, answers: Array<string | null>, id = "call-1") {
  const v = t.mocks.voice;
  await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to }));
  let state = v.last(id)?.state;
  await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: id, to, clientState: state }));
  for (let i = 0; i < answers.length; i++) {
    state = v.last(id)?.state;
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: id, to, clientState: state }));
    const a = answers[i] ?? null;
    if (a === null) break; // caller hung up mid-prompt
    const url = `https://rec.example/${id}/${i}.mp3`;
    v.recordings.set(url, Buffer.from(a));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: id, to, clientState: v.last(id)?.state, recordingUrl: url }));
  }
  await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: id, to, clientState: v.last(id)?.state }));
  // Let the after-call job run, including its short waits for late recordings.
  for (let i = 0; i < 8; i++) {
    t.clock.advance(6_000);
    await drain(t.ctx);
  }
}

describe("Calls tier: missed-call catching", () => {
  const env = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };

  it("buys a number in the owner's area code and texts the setup link", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    expect(a.voice_number).toMatch(/^\+1512/);
    expect(lastText(t)).toContain("Your Profile Pilot call line is ready: (512)");
    expect(lastText(t)).toContain("https://pilot.test/calls/setup");
  });

  it("asks three questions, then texts the owner a summary within the minute", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await guidedCall(t, a.voice_number, ["This is Dana Lee.", "Burst pipe under the kitchen sink at 12 Oak St", "It's leaking now, urgent"]);
    const spoken = t.mocks.voice.commands.filter((c) => c.action === "speak").map((c) => c.text);
    expect(spoken[0]).toBe("You've reached Rivera Plumbing, and this call is being recorded. We can't pick up right now, so an automated system will write down your message and send it to us. If anyone is in danger, hang up and call 911. After the tone, please say your name.");
    expect(spoken).toHaveLength(4);
    expect(t.mocks.voice.commands.filter((c) => c.action === "record")).toHaveLength(3);
    expect(lastText(t)).toBe("URGENT. Missed call from Dana Lee, (512) 555-0199: Burst pipe under the kitchen sink at 12 Oak St.\n\nCall back: (512) 555-0199");
    expect(t.mocks.email.sent.at(-1)?.text).toContain("Job and address: Burst pipe under the kitchen sink at 12 Oak St");
    expect(t.mocks.storage.objects.size).toBe(3);
    // never texts the caller
    expect(t.mocks.sms.sent.some((m) => m.to === CALLER)).toBe(false);
  });

  it("still alerts the owner when the caller hangs up without a message", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await guidedCall(t, a.voice_number, [null]);
    expect(lastText(t)).toBe("Missed call from (512) 555-0199. They hung up without leaving a message.\n\nCall back: (512) 555-0199");
  });

  it("waits for a recording that's saved after hangup", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    const id = "late";
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to: a.voice_number }));
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: id, to: a.voice_number, clientState: v.last(id)?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: id, to: a.voice_number, clientState: v.last(id)?.state }));
    const recState = v.last(id)?.state;
    await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: id, to: a.voice_number }));
    t.clock.advance(6_000);
    await drain(t.ctx);
    const before = textsTo(t).length;
    v.recordings.set("https://rec.example/late.mp3", Buffer.from("Sam"));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: id, to: a.voice_number, clientState: recState, recordingUrl: "https://rec.example/late.mp3" }));
    t.clock.advance(7_000);
    await drain(t.ctx);
    expect(textsTo(t).length).toBe(before + 1);
    expect(lastText(t)).toContain("Missed call from Sam, (512) 555-0199");
  });

  it("handles each webhook event once", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const e = ev({ type: "initiated", callControlId: "dup", to: a.voice_number });
    await handleVoiceEvent(t.ctx, e);
    await handleVoiceEvent(t.ctx, e);
    expect(t.mocks.voice.commands.filter((c) => c.action === "answer")).toHaveLength(1);
  });

  it("hangs up on calls to a number with no active Calls account, and does nothing when the flag is off", async () => {
    const t = await createTestEnv(env);
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "x", to: "+15125550000" }));
    expect(t.mocks.voice.last("x")?.action).toBe("hangup");

    const off = await createTestEnv();
    const a = await createActiveAccount(off);
    await off.ctx.db.query(`UPDATE accounts SET plan = 'calls', voice_number = '+15125557777' WHERE id = $1`, [a.id]);
    await handleVoiceEvent(off.ctx, ev({ type: "initiated", callControlId: "y", to: "+15125557777" }));
    expect(off.mocks.voice.last("y")?.action).toBe("hangup");
  });

  it("verifies forwarding with a test call that rings through to our line", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const { startForwardingTest } = await import("../src/calls/service.js");
    const acct = await (await import("../src/services/accounts.js")).requireAccount(t.ctx, a.id);
    await startForwardingTest(t.ctx, acct);
    expect(t.mocks.voice.placed[0]).toMatchObject({ from: "+15555550999", to: a.mobile });
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "fwd", from: "+15555550999", to: a.voice_number }));
    await drain(t.ctx);
    expect(t.mocks.voice.last("fwd")?.action).toBe("hangup");
    expect(lastText(t)).toBe("Call forwarding works. From now on, a missed call reaches you here as a text within a minute.");
    t.clock.advance(120_000);
    await drain(t.ctx);
    expect(lastText(t)).toContain("Call forwarding works"); // the timeout doesn't fire after success
  });

  it("texts the carrier fix when the test call never arrives", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const { startForwardingTest } = await import("../src/calls/service.js");
    await startForwardingTest(t.ctx, await (await import("../src/services/accounts.js")).requireAccount(t.ctx, a.id));
    t.clock.advance(120_000);
    await drain(t.ctx);
    expect(lastText(t)).toContain("Our test call didn't reach your Profile Pilot line");
    expect(lastText(t)).toContain("Dial *73"); // mock carrier is Verizon
  });

  it("deletes recordings and transcripts after 30 days and releases the number on cancel", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await guidedCall(t, a.voice_number, ["Dana", "Leak", "Today"]);
    t.clock.advance(31 * DAY);
    expect(await purgeRecordings(t.ctx)).toBe(3);
    expect(t.mocks.storage.objects.size).toBe(0);
    const tr = await t.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM call_recordings WHERE transcript IS NOT NULL`);
    expect(tr.rows[0]?.n).toBe(0);

    const { requestCancellation } = await import("../src/services/offboarding.js");
    await requestCancellation(t.ctx, a.id, "cancelled on the web");
    await drain(t.ctx);
    expect(t.mocks.voice.released).toEqual([]); // held while the owner's phone may still forward to it
    t.clock.advance(61 * DAY);
    await (await import("../src/services/offboarding.js")).purgeExpired(t.ctx);
    expect(t.mocks.voice.released).toEqual([a.voice_number]);
  });
});

describe("forwarding codes", () => {
  it("picks codes by carrier", async () => {
    const { forwardingSteps } = await import("../src/calls/forwarding.js");
    expect(forwardingSteps("Verizon Wireless", "+15125550170").dial[0]?.code).toBe("*715125550170");
    expect(forwardingSteps("T-Mobile USA", "+15125550170").dial[0]?.code).toBe("**61*15125550170**20#");
    expect(forwardingSteps(null, "+15125550170").group).toBe("unknown");
  });
});

describe("Calls plan and billing", () => {
  const on = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };

  it("offers the $59 plan only while the flag is on", async () => {
    const { buildServer } = await import("../src/web/server.js");
    const { allowedPlan } = await import("../src/services/billing.js");
    const off = await createTestEnv();
    expect(allowedPlan(off.ctx, "calls")).toBe("pilot");
    const t = await createTestEnv(on);
    expect(allowedPlan(t.ctx, "calls")).toBe("calls");
    expect(allowedPlan(t.ctx, "anything")).toBe("pilot");
    const app = await buildServer(t.ctx);
    expect((await app.inject({ method: "GET", url: "/calls/setup" })).statusCode).toBe(302); // signed out
    const offApp = await buildServer(off.ctx);
    expect((await offApp.inject({ method: "GET", url: "/calls/setup" })).statusCode).toBe(404);
    await app.close();
    await offApp.close();
  });

  it("buys the number once the owner finishes setup on the Calls plan", async () => {
    const t = await createTestEnv(on);
    const a = await createActiveAccount(t);
    const { handleBillingEvent } = await import("../src/services/billing.js");
    await t.ctx.db.query(`UPDATE accounts SET status = 'pending' WHERE id = $1`, [a.id]);
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", plan: "calls" });
    await drain(t.ctx);
    expect(t.mocks.voice.ordered).toHaveLength(0); // not set up yet: nothing bought
    await t.ctx.db.query(`UPDATE accounts SET status = 'active' WHERE id = $1`, [a.id]);
    const { afterOptIn } = await import("../src/services/onboarding.js");
    await afterOptIn(t.ctx, a.id);
    await drain(t.ctx);
    expect(t.mocks.voice.ordered).toHaveLength(1);
    expect(textsTo(t).some((m) => m.includes("call line is ready"))).toBe(true);
  });

  it("switching plans in the billing portal buys or releases the number", async () => {
    const t = await createTestEnv(on);
    const a = await createActiveAccount(t);
    const { handleBillingEvent } = await import("../src/services/billing.js");
    const upd = (plan: "pilot" | "calls", n: number) =>
      handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, plan, eventId: `evt_${n}`, created: new Date(t.clock.now().getTime() + n) });
    await upd("calls", 1);
    await drain(t.ctx);
    const r = await t.ctx.db.query<{ voice_number: string | null; plan: string }>(`SELECT voice_number, plan FROM accounts WHERE id = $1`, [a.id]);
    expect(r.rows[0]?.plan).toBe("calls");
    const number = r.rows[0]?.voice_number;
    expect(number).toMatch(/^\+1/);
    await upd("pilot", 2);
    await drain(t.ctx);
    expect(t.mocks.voice.released).toEqual([]); // held for 30 days first
    t.clock.advance(31 * DAY);
    await (await import("../src/services/offboarding.js")).purgeExpired(t.ctx);
    expect(t.mocks.voice.released).toEqual([number]);
  });

  it("keeps a Calls subscription as Pilot while the flag is off, and the trial text names the price", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const { handleBillingEvent, sendTrialEndingText } = await import("../src/services/billing.js");
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "trialing", trialEnd: null, plan: "calls" });
    const r = await t.ctx.db.query<{ plan: string }>(`SELECT plan FROM accounts WHERE id = $1`, [a.id]);
    expect(r.rows[0]?.plan).toBe("pilot");
    expect(t.mocks.voice.ordered).toHaveLength(0);

    const t2 = await createTestEnv(on);
    const b = await createActiveAccount(t2);
    await t2.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [b.id]);
    await sendTrialEndingText(t2.ctx, b.id, null);
    await drain(t2.ctx);
    expect(lastText(t2)).toContain("then it's $59 a month");
  });
});
