import { describe, expect, it } from "vitest";
import { forgetCaller } from "../src/calls/forget.js";
import { checkForwarding, handleVoiceEvent, missedCallsWeek, onOwnerMobileChanged, provisionNumber, purgeRecordings, releaseExpiredHolds, startForwardingTest } from "../src/calls/service.js";
import { CallEndedError, type VoiceEvent } from "../src/calls/types.js";
import { hmac } from "../src/lib/crypto.js";
import { DAY } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, lastText, OWNER_MOBILE, type TestEnv, textsTo } from "./helpers.js";

const env = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };
const CALLER = "+15125550199";
let seq = 0;
function ev(e: Partial<VoiceEvent> & Pick<VoiceEvent, "type" | "callControlId">): VoiceEvent {
  return { eventId: `e2e-${++seq}`, direction: "incoming", from: CALLER, to: "", ...e };
}
async function callsAccount(t: TestEnv) {
  const a = await createActiveAccount(t);
  await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
  await provisionNumber(t.ctx, a.id);
  await drain(t.ctx);
  return requireAccount(t.ctx, a.id);
}
type Extra = Partial<VoiceEvent>;
/** Ring the line and answer the questions; `hangup: false` leaves the caller on the line. */
async function call(t: TestEnv, to: string, id: string, answers: string[], extra: Extra & { hangup?: boolean } = {}) {
  const { hangup = true, ...e } = extra;
  const v = t.mocks.voice;
  await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to, ...e }));
  await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: id, to, clientState: v.last(id)?.state }));
  for (const [i, words] of answers.entries()) {
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: id, to, clientState: v.last(id)?.state }));
    const url = `https://rec.example/${id}/${i}.mp3`;
    v.recordings.set(url, Buffer.from(words));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: id, to, clientState: v.last(id)?.state, recordingUrl: url, recordingId: `rec-${id}-${i}` }));
  }
  if (hangup) await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: id, to, ...e }));
}
async function run(t: TestEnv, ms = 6_000, n = 8) {
  for (let i = 0; i < n; i++) {
    t.clock.advance(ms);
    await drain(t.ctx);
  }
}
const missed = (t: TestEnv) => textsTo(t).filter((s) => /missed call/i.test(s) && !s.includes("To catch missed calls"));

describe("the owner gets the message, not just the call", () => {
  it("a recording saved long after the alert still reaches the owner", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    const to = a.voice_number!;
    await call(t, to, "late", [], { hangup: false });
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: "late", to, clientState: v.last("late")?.state }));
    const recState = v.last("late")?.state;
    await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: "late", to }));
    await run(t);
    expect(missed(t)).toHaveLength(1); // told about the call within the minute
    v.recordings.set("https://rec.example/late.mp3", Buffer.from("Burst pipe at 12 Oak St"));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: "late", to, clientState: recState, recordingUrl: "https://rec.example/late.mp3" }));
    await run(t);
    expect(missed(t)).toHaveLength(2);
    expect(lastText(t)).toContain("Message from your missed call at 10:");
    expect(lastText(t)).toContain("Burst pipe at 12 Oak St");
    await run(t, 3600_000, 8);
    expect(missed(t)).toHaveLength(2); // and only once
  });

  it("after a transcription outage the words follow, from our copy or a fresh link", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const real = t.mocks.transcriber.transcribe.bind(t.mocks.transcriber);
    let down = true;
    t.mocks.transcriber.transcribe = async (b: Buffer) => {
      if (down) throw new Error("Deepgram 503");
      return real(b);
    };
    await call(t, a.voice_number!, "out1", ["Dana Lee", "Gate is stuck at 9 Elm"]);
    await run(t);
    expect(lastText(t)).toContain("couldn't turn it into text yet");
    down = false;
    t.mocks.voice.recordings.clear(); // the event's links have expired
    await run(t, 60_000, 4);
    expect(lastText(t)).toContain("Message from your missed call");
    expect(lastText(t)).toContain("Gate is stuck at 9 Elm");
    expect(missed(t)).toHaveLength(2);
  });

  it("asks the carrier for a fresh link when the first has expired", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "exp", ["Sam"], { hangup: false });
    const v = t.mocks.voice;
    v.recordings.clear();
    v.freshUrls.set("rec-exp-0", "https://rec.example/fresh.mp3");
    v.recordings.set("https://rec.example/fresh.mp3", Buffer.from("Sam"));
    await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: "exp", to: a.voice_number! }));
    await run(t);
    expect(lastText(t)).toContain("Missed call from Sam");
  });

  it("storage being down costs the copy, not the words", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.mocks.storage.put = async () => {
      throw new Error("S3 down");
    };
    await call(t, a.voice_number!, "s3", ["Sam", "No hot water"]);
    await run(t);
    expect(lastText(t)).toContain("Missed call from Sam, (512) 555-0199: No hot water.");
  });

  it("with the AI down, the text carries the caller's own words and still says urgent", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.mocks.llm.summarizeVoicemail = async () => {
      throw new Error("overloaded");
    };
    await call(t, a.voice_number!, "ai", ["This is Dana Lee.", "I smell gas in the kitchen at 12 Oak St"]);
    await run(t);
    expect(lastText(t)).toBe('URGENT. Missed call from Dana Lee, (512) 555-0199: "I smell gas in the kitchen at 12 Oak St"\n\nCall back: (512) 555-0199');
  });

  it("someone who stayed but couldn't be understood isn't reported as a hang-up", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "mumble", ["", "", ""]);
    await run(t);
    expect(lastText(t)).toContain("stayed on the line but we couldn't make out any words");
  });
});

describe("a number to call back", () => {
  it("a withheld caller's spoken number reaches the owner", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "anon", ["Dana", "Water heater is out, call me on 512-555-0188"], { from: "anonymous" });
    await run(t);
    expect(lastText(t)).toContain("a private number");
    expect(lastText(t)).toContain("Number they gave: (512) 555-0188");
  });

  it("a card number a caller reads out is never stored, texted or emailed", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "card", ["Dana", "Charge 4242 4242 4242 4242 for the deposit"]);
    await run(t);
    const everything = JSON.stringify([
      (await t.ctx.db.query(`SELECT transcript FROM call_recordings`)).rows,
      (await t.ctx.db.query(`SELECT body, email_text FROM messages`)).rows,
      (await t.ctx.db.query(`SELECT job, summary FROM calls`)).rows,
    ]);
    expect(everything).not.toMatch(/4242[ -]?4242/);
    expect(everything).toContain("card number removed");
  });

  it("a caller from abroad has a number, not 'a private number'", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "mx", [], { from: "+525512345678" });
    await run(t);
    expect(lastText(t)).toContain("Missed call from +525512345678");
    expect(lastText(t)).toContain("Call back: +525512345678");
  });

  it("a carrier that shows the owner's own number for everyone doesn't fold different callers into one alert", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "own1", [], { from: OWNER_MOBILE });
    await run(t);
    await call(t, a.voice_number!, "own2", [], { from: OWNER_MOBILE });
    await run(t);
    expect(missed(t)).toHaveLength(2);
    expect(lastText(t)).toContain("from your own number");
    expect(lastText(t)).toContain("look in your phone's recent calls");
    expect(lastText(t)).not.toContain("Call back:");
  });
});

describe("spam", () => {
  it("a flagged number that says nothing isn't texted but is listed on Monday", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "sp1", [], { spamLikely: true });
    await run(t);
    expect(missed(t)).toHaveLength(0);
    const w = await missedCallsWeek(t.ctx, a, new Date(t.clock.now().getTime() - DAY), t.clock.now());
    expect(w.lines[0]).toContain("(likely spam)");
  });

  it("a flagged number that leaves a real job is always texted", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "sp2", ["Dana", "Water heater is out"], { spamLikely: true });
    await run(t);
    expect(lastText(t)).toContain("Likely spam. Missed call from Dana");
    expect(lastText(t)).toContain("Water heater is out");
  });

  it("a sales recording from an unflagged number is texted with a label; from a flagged one it isn't", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.mocks.llm.summarizeVoicemail = async () => ({ callerName: null, job: null, urgency: "unknown", summary: "Recorded offer about a Google listing.", spam: true });
    await call(t, a.voice_number!, "sp3", ["We are calling about your Google listing"]);
    await run(t);
    expect(lastText(t)).toContain("Likely spam. Missed call from");
    const n = missed(t).length;
    await call(t, a.voice_number!, "sp4", ["We are calling about your Google listing"], { spamLikely: true, from: "+12025550123" });
    await run(t);
    expect(missed(t)).toHaveLength(n);
  });
});

describe("a call in progress", () => {
  it("an event cut off by a restart is done again when Telnyx retries it", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const e = ev({ type: "initiated", callControlId: "crash", to: a.voice_number! });
    // The process died right after taking the event in.
    await t.ctx.db.query(`INSERT INTO voice_events (event_id, received_at) VALUES ($1, $2)`, [e.eventId, t.clock.now()]);
    await expect(handleVoiceEvent(t.ctx, e)).rejects.toThrow("still being handled"); // a 5xx, so Telnyx tries again
    t.clock.advance(11_000);
    await handleVoiceEvent(t.ctx, e);
    expect(t.mocks.voice.last("crash")?.action).toBe("answer");
    await handleVoiceEvent(t.ctx, e);
    expect(t.mocks.voice.commands.filter((c) => c.callControlId === "crash")).toHaveLength(1);
  });

  it("tells the owner about a call we could never answer, even if no other event arrives", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.mocks.voice.answer = async () => {
      throw new Error("Telnyx 503");
    };
    await expect(handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "noans", to: a.voice_number! }))).rejects.toThrow();
    await run(t, 60_000, 7);
    expect(missed(t)).toHaveLength(1);
  });

  it("a command that reaches a call after the caller hung up is not an error", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "gone", to: a.voice_number! }));
    v.speak = async () => {
      throw new CallEndedError("ended");
    };
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: "gone", to: a.voice_number!, clientState: v.last("gone")?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: "gone", to: a.voice_number! }));
    await run(t);
    expect(missed(t)).toHaveLength(1);
  });
});

describe("cost limits", () => {
  it("past the month's limit callers hear the notice, nothing is recorded, we're alerted once, and the owner still hears who called", async () => {
    const t = await createTestEnv({ ...env, CALLS_MINUTES_ALERT: "5", CALLS_MINUTES_MAX: "10" });
    const a = await callsAccount(t);
    const now = t.clock.now().getTime();
    await t.ctx.db.query(`INSERT INTO calls (account_id, call_control_id, caller, status, started_at, answered_at, ended_at) VALUES ($1, 'old', '+12025550100', 'processed', $2, $2, $3)`, [a.id, new Date(now - 3600_000), new Date(now - 3600_000 + 11 * 60_000)]);
    for (const [id, from] of [["m1", CALLER], ["m2", "+15125550111"]] as const) {
      await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to: a.voice_number!, from }));
      expect(t.mocks.voice.last(id)?.state).toEqual({ kind: "notice" });
      await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: id, to: a.voice_number!, from, clientState: { kind: "notice" } }));
    }
    await run(t);
    expect(t.mocks.alerts.sent.filter((s) => s.title.includes("monthly limit"))).toHaveLength(1);
    expect(missed(t)).toHaveLength(2);
    expect(missed(t)[0]).toContain("Missed call from (512) 555-0199. The line couldn't take a message this time.");
  });

  it("a flood of calls at once gets the notice after the tenth, and one number ringing nonstop isn't answered", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const ring = (id: string, from: string) => handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to: a.voice_number!, from }));
    for (let i = 0; i < 11; i++) await ring(`fl${i}`, `+1202555${1000 + i}`);
    expect(t.mocks.voice.last("fl9")?.state).toMatchObject({ kind: "voicemail" });
    expect(t.mocks.voice.last("fl10")?.state).toEqual({ kind: "notice" });
    t.clock.advance(6 * 60_000);
    await drain(t.ctx);
    for (let i = 0; i < 13; i++) {
      await ring(`rp${i}`, CALLER);
      await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: `rp${i}`, to: a.voice_number! }));
    }
    expect(t.mocks.voice.commands.filter((c) => c.callControlId === "rp12").map((c) => c.action)).toEqual(["hangup"]);
  });
});

describe("getting and keeping a line", () => {
  it("doesn't give out a number until its order is finished, and buys another when it fails", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
    t.mocks.voice.orderPending = true;
    await provisionNumber(t.ctx, a.id);
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).voice_number).toBeNull();
    expect(textsTo(t).some((s) => s.includes("line is ready"))).toBe(false);
    t.mocks.voice.orderStatus = "failure";
    t.mocks.voice.orderPending = false;
    await run(t, 60_000, 6);
    expect(t.mocks.voice.ordered).toHaveLength(2);
    expect((await requireAccount(t.ctx, a.id)).voice_number).toBe(t.mocks.voice.ordered[1]);
    expect(textsTo(t).filter((s) => s.includes("line is ready"))).toHaveLength(1);
  });

  it("reuses a number whose first order failed, and gives back one bought for an account that then left", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
    const v = t.mocks.voice;
    v.orderNumber = async () => ({ phoneNumber: "+15125550170", pendingOrderId: "o1" });
    v.orderStatus = "failure";
    await expect(provisionNumber(t.ctx, a.id)).rejects.toThrow("order failed");
    v.orderStatus = "pending";
    await provisionNumber(t.ctx, a.id); // the same number offered again: taken, not bought and forgotten
    const row = async () => (await t.ctx.db.query<{ status: string }>(`SELECT status FROM voice_numbers WHERE phone_number = '+15125550170'`)).rows[0]?.status;
    expect(await row()).toBe("ordered");
    await t.ctx.db.query(`UPDATE accounts SET plan = 'pilot' WHERE id = $1`, [a.id]);
    t.clock.advance(2 * DAY);
    await releaseExpiredHolds(t.ctx);
    expect(v.released).toEqual(["+15125550170"]);
    expect(await row()).toBe("released");
  });

  it("a paying owner whose number couldn't be bought gets one when it can be", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
    const order = t.mocks.voice.orderNumber.bind(t.mocks.voice);
    t.mocks.voice.orderNumber = async () => {
      throw new Error("no numbers");
    };
    await schedulerTick(t.ctx);
    await run(t, 3600_000, 6);
    t.mocks.voice.orderNumber = order;
    t.clock.advance(DAY);
    await schedulerTick(t.ctx);
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).voice_number).toBeTruthy();
  });

  it("a forwarded call proves forwarding is on without the test", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "div", [], { forwardedFrom: OWNER_MOBILE });
    expect((await requireAccount(t.ctx, a.id)).forwarding_verified_at).not.toBeNull();
  });

  it("a new mobile number starts forwarding over: new carrier, new text, and how to stop the old phone", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t); // Verizon
    await t.ctx.db.query(`UPDATE accounts SET forwarding_verified_at = $2, carrier_chosen_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    await startForwardingTest(t.ctx, a);
    t.clock.advance(20 * DAY);
    t.mocks.voice.carrier = "T-Mobile";
    await t.ctx.db.query(`UPDATE accounts SET mobile = '+15125550177' WHERE id = $1`, [a.id]);
    await onOwnerMobileChanged(t.ctx, await requireAccount(t.ctx, a.id));
    await drain(t.ctx);
    const after = await requireAccount(t.ctx, a.id);
    expect(after).toMatchObject({ carrier: "T-Mobile", forwarding_verified_at: null, voice_number: a.voice_number });
    const text = lastText(t, "+15125550177");
    expect(text).toContain("https://pilot.test/calls/setup");
    expect(text).toContain("dial *73 on it");
    expect(await checkForwarding(t.ctx, a.id)).toBeNull(); // no nagging on day one
    t.clock.advance(3 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBe("setup_nudge");
  });

  it("changing the mobile on a Pilot account does nothing but clear the old carrier", async () => {
    const t = await createTestEnv(env);
    const a = await createActiveAccount(t);
    await onOwnerMobileChanged(t.ctx, a);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(0);
  });

  it("moving to a carrier with other codes clears the passed test; correcting the name doesn't", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET forwarding_verified_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    const app = await buildServer(t.ctx);
    const value = `${a.id}.0.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
    const cookie = `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`;
    const page = await app.inject({ method: "GET", url: "/calls/setup", headers: { cookie } });
    expect(page.body).toContain("Screen Unknown Callers");
    expect(page.body).toContain("(555) 555-0999");
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    const pick = (carrier: string) =>
      app.inject({ method: "POST", url: "/calls/carrier", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ csrf, carrier }).toString() });
    await pick("Visible");
    expect((await requireAccount(t.ctx, a.id)).forwarding_verified_at).not.toBeNull();
    await pick("AT&T");
    expect((await requireAccount(t.ctx, a.id)).forwarding_verified_at).toBeNull();
    await app.close();
  });
});

describe("callers' data", () => {
  it("one stored file that won't delete doesn't keep the rest past 30 days", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "p1", ["Dana", "Leak at 12 Oak St"]);
    await run(t);
    t.clock.advance(31 * DAY);
    const del = t.mocks.storage.delete.bind(t.mocks.storage);
    t.mocks.storage.delete = async (k: string) => {
      if (k.endsWith("/name.mp3")) throw new Error("S3 500");
      return del(k);
    };
    expect(await purgeRecordings(t.ctx)).toBe(1);
    expect((await t.ctx.db.query(`SELECT 1 FROM call_recordings WHERE transcript IS NOT NULL`)).rowCount).toBe(0);
    expect((await t.ctx.db.query(`SELECT 1 FROM calls WHERE summary IS NOT NULL`)).rowCount).toBe(0);
    t.mocks.storage.delete = del;
    expect(await purgeRecordings(t.ctx)).toBe(1); // the next day's purge finishes it
    expect(t.mocks.storage.objects.size).toBe(0);
  });

  it("forgets one caller on every owner's line and leaves everyone else alone", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const b = await createActiveAccount(t, { mobile: "+15125550177", locationId: "locations/2" });
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [b.id]);
    await provisionNumber(t.ctx, b.id);
    const bLine = (await requireAccount(t.ctx, b.id)).voice_number!;
    await call(t, a.voice_number!, "f1", ["Dana Lee", "Leak at 12 Oak St"]);
    await call(t, bLine, "f2", ["Dana Lee", "Leak at 12 Oak St"]);
    await call(t, bLine, "f3", ["Dana", "Call me on 512-555-0199"], { from: "anonymous" });
    await call(t, a.voice_number!, "f4", ["Sam Hill", "Gate"], { from: "+15125550111" });
    await run(t);

    const would = await forgetCaller(t.ctx, "(512) 555-0199", { dryRun: true });
    expect(would).toMatchObject({ accounts: 2, calls: 3, recordings: 6, messages: 3, failed: 0 });
    expect(t.mocks.storage.objects.size).toBe(8); // nothing touched yet
    expect(await forgetCaller(t.ctx, "(512) 555-0199")).toEqual(would);
    expect(t.mocks.storage.objects.size).toBe(2);
    const left = JSON.stringify([
      (await t.ctx.db.query(`SELECT caller, caller_name, job, summary FROM calls`)).rows,
      (await t.ctx.db.query(`SELECT transcript FROM call_recordings`)).rows,
      (await t.ctx.db.query(`SELECT body, email_text FROM messages`)).rows,
    ]);
    expect(left).not.toMatch(/Dana|555-0199|5125550199|12 Oak/);
    expect(left).toContain("Sam Hill");
    expect(await forgetCaller(t.ctx, "5125550199")).toEqual({ accounts: 0, calls: 0, recordings: 0, messages: 0, failed: 0 });
    await expect(forgetCaller(t.ctx, a.voice_number!)).rejects.toThrow("our own lines");
    await expect(forgetCaller(t.ctx, "555")).rejects.toThrow("area code");
  });

  it("a file that won't delete is counted, and a second run finishes it", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await call(t, a.voice_number!, "g1", ["Dana Lee"]);
    await run(t);
    const del = t.mocks.storage.delete.bind(t.mocks.storage);
    t.mocks.storage.delete = async () => {
      throw new Error("S3 500");
    };
    expect((await forgetCaller(t.ctx, CALLER)).failed).toBe(1);
    t.mocks.storage.delete = del;
    expect(await forgetCaller(t.ctx, CALLER)).toMatchObject({ calls: 1, failed: 0 });
    expect(t.mocks.storage.objects.size).toBe(0);
    expect((await t.ctx.db.query<{ caller: string }>(`SELECT caller FROM calls`)).rows[0]?.caller).toBe("");
  });
});
