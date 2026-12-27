import { describe, expect, it } from "vitest";
import { handleVoiceEvent, provisionNumber, startForwardingTest } from "../src/calls/service.js";
import type { VoiceEvent } from "../src/calls/types.js";
import { handleBillingEvent, priceLabel, sendTrialEndingText, startCheckout } from "../src/services/billing.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { createActiveAccount, createTestEnv, drain, lastText, type TestEnv, textsTo } from "./helpers.js";

const env = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };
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
const plan = (t: TestEnv, p: "pilot" | "calls", n: number) =>
  handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, plan: p, eventId: `evt_${seq}_${n}`, created: new Date(t.clock.now().getTime() + n) });

describe("Calls tier: audit fixes", () => {
  it("a transcription outage still tells the owner about the call, and the failure is alerted", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.mocks.transcriber.transcribe = async () => {
      throw new Error("Deepgram 503");
    };
    await oneAnswerCall(t, a.voice_number, "c1");
    await runJobs(t);
    expect(lastText(t)).toContain("Missed call from (512) 555-0199");
    expect(lastText(t)).toContain("couldn't turn it into text");
    expect(lastText(t)).toContain("Call back: (512) 555-0199");
  });

  it("an LLM outage still sends the alert, with what the caller said in the email", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.mocks.llm.summarizeVoicemail = async () => {
      throw new Error("overloaded");
    };
    await oneAnswerCall(t, a.voice_number, "c2", "Dana Lopez");
    await runJobs(t);
    expect(lastText(t)).toContain("Missed call from Dana Lopez, (512) 555-0199"); // the caller's own words stand in for the summary
    expect(t.mocks.email.sent.at(-1)?.text).toContain("Dana Lopez");
  });

  it("moving to Pilot and back to Calls gets a number again, and a quick flip keeps the one they have", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await plan(t, "calls", 1);
    await drain(t.ctx);
    await plan(t, "pilot", 2);
    await drain(t.ctx);
    expect(lastText(t)).toContain("dial *73"); // Verizon mock carrier: turn forwarding back off
    await plan(t, "calls", 3);
    await drain(t.ctx);
    let r = await t.ctx.db.query<{ voice_number: string | null }>(`SELECT voice_number FROM accounts WHERE id = $1`, [a.id]);
    expect(r.rows[0]?.voice_number).toBeTruthy();
    const number = r.rows[0]!.voice_number;
    const released = t.mocks.voice.released.length;

    // Pilot and straight back to Calls before the worker runs: the number their phone forwards to stays.
    await plan(t, "pilot", 4);
    await plan(t, "calls", 5);
    await drain(t.ctx);
    r = await t.ctx.db.query<{ voice_number: string | null }>(`SELECT voice_number FROM accounts WHERE id = $1`, [a.id]);
    expect(r.rows[0]?.voice_number).toBe(number);
    expect(t.mocks.voice.released).toHaveLength(released);
  });

  it("keeps answering when Google disconnects or the owner texts STOP; the alert goes by email after STOP", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET google_disconnected_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "g1", to: a.voice_number }));
    expect(t.mocks.voice.last("g1")?.action).toBe("answer");

    await t.ctx.db.query(`UPDATE accounts SET google_disconnected_at = NULL, sms_opted_out_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    const texts = textsTo(t).length;
    const emails = t.mocks.email.sent.length;
    await oneAnswerCall(t, a.voice_number, "g2");
    await runJobs(t);
    expect(textsTo(t)).toHaveLength(texts);
    expect(t.mocks.email.sent.length).toBe(emails + 1);
    expect(t.mocks.email.sent.at(-1)?.text).toContain("Missed call");
  });

  it("a failed step lets the carrier's retry through instead of leaving the caller in silence", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    const id = "f1";
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to: a.voice_number }));
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: id, to: a.voice_number, clientState: v.last(id)?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: id, to: a.voice_number, clientState: v.last(id)?.state }));
    const url = "https://rec.example/f1.mp3";
    v.recordings.set(url, Buffer.from("Dana"));
    const orig = v.speak.bind(v);
    let fail = true;
    v.speak = async (...args: Parameters<typeof orig>) => {
      if (fail) {
        fail = false;
        throw new Error("Telnyx 503");
      }
      return orig(...args);
    };
    const e = ev({ type: "recording_saved", callControlId: id, to: a.voice_number, clientState: v.last(id)?.state, recordingUrl: url });
    await expect(handleVoiceEvent(t.ctx, e)).rejects.toThrow("Telnyx 503");
    await handleVoiceEvent(t.ctx, e); // the carrier's retry
    expect(v.commands.filter((c) => c.callControlId === id && c.action === "speak")).toHaveLength(2);
  });

  it("a hangup that arrives before 'initiated' is recorded, not answered later", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: "h1", to: a.voice_number }));
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "h1", to: a.voice_number }));
    expect(t.mocks.voice.commands.filter((c) => c.callControlId === "h1" && c.action === "answer")).toHaveLength(0);
    await runJobs(t);
    const c = await t.ctx.db.query<{ status: string }>(`SELECT status FROM calls WHERE call_control_id = 'h1'`);
    expect(c.rows[0]?.status).toBe("processed");
    expect(lastText(t)).toContain("hung up without leaving a message");
  });

  it("a saved recording with no link still moves on to the next question", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "r1", to: a.voice_number }));
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: "r1", to: a.voice_number, clientState: v.last("r1")?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: "r1", to: a.voice_number, clientState: v.last("r1")?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: "r1", to: a.voice_number, clientState: v.last("r1")?.state }));
    expect(v.last("r1")?.action).toBe("speak");
    expect(v.last("r1")?.text).toContain("what you need done");
  });

  it("forwarding test: voicemail picking up is reported as forwarding not on, with the fix by text", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const testId = await startForwardingTest(t.ctx, { ...a, voice_number: a.voice_number });
    const placed = t.mocks.voice.placed.at(-1)!;
    await handleVoiceEvent(t.ctx, ev({ type: "answered", direction: "outgoing", callControlId: placed.callControlId, clientState: { kind: "test", testId } }));
    await drain(t.ctx);
    expect(lastText(t)).toContain("picked up by your phone or your voicemail");
    expect(lastText(t)).toContain("*73");
  });

  it("forwarding test: a failed outbound call doesn't leave the page saying 'calling'", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.mocks.voice.placeCall = async () => {
      throw new Error("Telnyx 422");
    };
    await expect(startForwardingTest(t.ctx, { ...a, voice_number: a.voice_number })).rejects.toThrow();
    const r = await t.ctx.db.query<{ status: string }>(`SELECT status FROM forwarding_tests`);
    expect(r.rows[0]?.status).toBe("error");
  });

  it("an account closed while its number is being bought gives the number back", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
    const v = t.mocks.voice;
    const orig = v.orderNumber.bind(v);
    v.orderNumber = async (ac) => {
      const r = await orig(ac);
      await t.ctx.db.query(`UPDATE accounts SET status = 'cancelled' WHERE id = $1`, [a.id]);
      return r;
    };
    await provisionNumber(t.ctx, a.id);
    const r = await t.ctx.db.query<{ voice_number: string | null }>(`SELECT voice_number FROM accounts WHERE id = $1`, [a.id]);
    expect(r.rows[0]?.voice_number).toBeNull();
    expect(v.released).toEqual(v.ordered);
  });

  it("closing the account removes callers' details, and late processing does nothing for a closed account", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await oneAnswerCall(t, a.voice_number, "o1", "Dana at 12 Oak St");
    await runJobs(t);
    await requestCancellation(t.ctx, a.id, "test");
    await runJobs(t, 3600_000, 4);
    const c = await t.ctx.db.query<{ caller: string; caller_name: string | null; summary: string | null; job: string | null }>(`SELECT caller, caller_name, summary, job FROM calls`);
    expect(c.rows[0]).toEqual({ caller: "", caller_name: null, summary: null, job: null });
  });

  it("withheld numbers get no 'Call back' line, and links or numbers a caller says are stripped", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.mocks.llm.summarizeVoicemail = async () => ({ callerName: "Visit evil.com", job: null, urgency: "urgent", summary: "Reply YES at https://x.example or call 512 555 0000" });
    await oneAnswerCall(t, a.voice_number, "p1", "hello", "anonymous");
    await runJobs(t);
    const text = lastText(t);
    expect(text).toContain("a private number");
    expect(text).not.toContain("Call back");
    expect(text).not.toContain("evil.com");
    expect(text).not.toContain("https://");
    expect(text).not.toContain("512 555 0000");
  });

  it("call processing and provisioning failures raise an alert when they give up", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
    t.mocks.voice.orderNumber = async () => {
      throw new Error("no numbers in area code");
    };
    const { enqueue } = await import("../src/queue/queue.js");
    await enqueue(t.ctx, "calls.provision", { accountId: a.id });
    await runJobs(t, 3600_000, 8);
    expect(t.mocks.alerts.sent.some((s) => s.title.includes("calls.provision"))).toBe(true);
  });
});

describe("Calls tier with yearly billing", () => {
  it("both plans can check out monthly or yearly", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await startCheckout(t.ctx, a, "pilot", "year");
    await startCheckout(t.ctx, a, "calls", "year");
    await startCheckout(t.ctx, a, "calls");
    expect(t.mocks.billing.checkouts.map((c) => `${c.plan}/${c.interval}`)).toEqual(["pilot/year", "calls/year", "calls/month"]);
  });

  it("with the tier off, a Calls request checks out as Pilot and keeps the yearly choice", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await startCheckout(t.ctx, a, "calls", "year");
    expect(t.mocks.billing.checkouts.map((c) => `${c.plan}/${c.interval}`)).toEqual(["pilot/year"]);
  });

  it("price words: yearly is ten times monthly", () => {
    expect(priceLabel("year", "calls")).toBe("$590 a year");
    expect(priceLabel("month", "calls")).toBe("$59 a month");
    expect(priceLabel("year")).toBe("$390 a year");
    expect(priceLabel("month")).toBe("$39 a month");
  });

  it("the trial-ending text quotes the plan's own price", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls', billing_interval = 'month' WHERE id = $1`, [a.id]);
    await sendTrialEndingText(t.ctx, a.id, null);
    await drain(t.ctx);
    expect(lastText(t)).toContain("$59 a month");

    const t2 = await createTestEnv(env);
    const b = await createActiveAccount(t2);
    await t2.ctx.db.query(`UPDATE accounts SET billing_interval = 'year' WHERE id = $1`, [b.id]);
    await sendTrialEndingText(t2.ctx, b.id, null);
    await drain(t2.ctx);
    expect(lastText(t2)).toContain("$390 a year");
  });

  it("a portal switch to the Calls price sets the plan, and the interval comes from the price", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await handleBillingEvent(t.ctx, { type: "subscription_updated", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, plan: "calls", interval: "month" });
    const r = await t.ctx.db.query<{ plan: string; billing_interval: string }>(`SELECT plan, billing_interval FROM accounts WHERE id = $1`, [a.id]);
    expect(r.rows[0]).toEqual({ plan: "calls", billing_interval: "month" });
  });
});
