import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { carrierGroup, carrierLabel, forwardingSteps } from "../src/calls/forwarding.js";
import { checkForwarding, handleVoiceEvent, provisionNumber, startForwardingTest } from "../src/calls/service.js";
import { TelnyxVoice } from "../src/calls/telnyx-voice.js";
import type { VoiceEvent } from "../src/calls/types.js";
import { hmac } from "../src/lib/crypto.js";
import { DAY } from "../src/lib/time.js";
import { claim, enqueue } from "../src/queue/queue.js";
import { schedulerTick } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { sendTrialEndingText } from "../src/services/billing.js";
import { sendToOwner } from "../src/services/messaging.js";
import { formatSummary, sendWeeklySummary } from "../src/services/summary.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, lastText, type TestEnv, textsTo } from "./helpers.js";

const env = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };
const CALLER = "+15125550199";
let seq = 0;
function ev(e: Partial<VoiceEvent> & Pick<VoiceEvent, "type" | "callControlId">): VoiceEvent {
  return { eventId: `fin-${++seq}`, direction: "incoming", from: CALLER, to: "", ...e };
}

async function callsAccount(t: TestEnv) {
  const a = await createActiveAccount(t);
  await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
  await provisionNumber(t.ctx, a.id);
  await drain(t.ctx);
  return requireAccount(t.ctx, a.id);
}

async function guidedCall(t: TestEnv, to: string, answers: Array<string | null>, id: string, from = CALLER) {
  const v = t.mocks.voice;
  await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to, from }));
  await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: id, to, from, clientState: v.last(id)?.state }));
  for (let i = 0; i < answers.length; i++) {
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: id, to, from, clientState: v.last(id)?.state }));
    const a = answers[i] ?? null;
    if (a === null) break;
    const url = `https://rec.example/${id}/${i}.mp3`;
    v.recordings.set(url, Buffer.from(a));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: id, to, from, clientState: v.last(id)?.state, recordingUrl: url }));
  }
  await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: id, to, from, clientState: v.last(id)?.state }));
  for (let i = 0; i < 8; i++) {
    t.clock.advance(6_000);
    await drain(t.ctx);
  }
}

describe("Telnyx and Deepgram request shapes (checked against the public API reference)", () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  function stub(responses: Record<string, unknown>) {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      const key = Object.keys(responses).find((k) => url.includes(k));
      return new Response(JSON.stringify(key ? responses[key] : {}), { status: 200 });
    }) as unknown as typeof fetch;
    return { f, calls };
  }
  const state = { kind: "voicemail" as const, callId: "c1", step: "name" as const };

  it("speaks with a Provider.Model.VoiceId voice (\"female\" is only valid on the basic service level)", async () => {
    const s = stub({});
    await new TelnyxVoice("k", rawPub, "conn", s.f).speak("cc1", "Hello", state);
    expect(s.calls[0]?.body).toMatchObject({ payload: "Hello", payload_type: "text", voice: "AWS.Polly.Joanna-Neural" });
    const custom = stub({});
    await new TelnyxVoice("k", rawPub, "conn", custom.f, 300, "Telnyx.KokoroTTS.af").speak("cc1", "Hi", state);
    expect(custom.calls[0]?.body?.voice).toBe("Telnyx.KokoroTTS.af");
  });

  it("records the caller's side only, trims silence and stops on silence or the time limit", async () => {
    const s = stub({});
    await new TelnyxVoice("k", rawPub, "conn", s.f).record("cc1", { maxSeconds: 45, silenceSeconds: 4 }, state);
    expect(s.calls[0]?.url).toBe("https://api.telnyx.com/v2/calls/cc1/actions/record_start");
    expect(s.calls[0]?.body).toMatchObject({ format: "mp3", channels: "single", recording_track: "inbound", trim: "trim-silence", max_length: 45, timeout_secs: 4, play_beep: true });
  });

  it("reads the network's own carrier name from the lookup, not the ported SPID's legal name", async () => {
    const s = stub({ "/v2/number_lookup/": { data: { carrier: { name: "New Cingular Wireless PCS, LLC", normalized_carrier: "AT&T", type: "mobile" } } } });
    expect(await new TelnyxVoice("k", rawPub, "conn", s.f).lookupCarrier("+15125550142")).toBe("AT&T");
    expect(s.calls[0]?.url).toBe("https://api.telnyx.com/v2/number_lookup/%2B15125550142?type=carrier");
    const old = stub({ "/v2/number_lookup/": { data: { carrier: { name: "Cellco Partnership dba Verizon Wireless" } } } });
    expect(await new TelnyxVoice("k", rawPub, "conn", old.f).lookupCarrier("+15125550142")).toBe("Cellco Partnership dba Verizon Wireless");
  });

  it("searches local numbers only when buying a line", async () => {
    const s = stub({ "/v2/available_phone_numbers": { data: [{ phone_number: "+15125550170" }] }, "/v2/number_orders": { data: { id: "o1", status: "success" } } });
    expect(await new TelnyxVoice("k", rawPub, "conn", s.f).orderNumber("512")).toEqual({ phoneNumber: "+15125550170" });
    const q = new URL(s.calls[0]!.url).searchParams;
    expect(q.get("filter[phone_number_type]")).toBe("local");
    expect(q.get("filter[national_destination_code]")).toBe("512");
    expect(s.calls[1]?.body).toEqual({ phone_numbers: [{ phone_number: "+15125550170" }], connection_id: "conn" });
  });
});

describe("carrier detection and forwarding codes", () => {
  it("maps lookup names (often legal names) to the right codes and a name the owner knows", () => {
    expect(carrierGroup("New Cingular Wireless PCS, LLC")).toBe("gsm");
    expect(carrierLabel("New Cingular Wireless PCS, LLC")).toBe("AT&T");
    expect(carrierGroup("Omnipoint Communications")).toBe("gsm");
    expect(carrierLabel("Omnipoint Communications")).toBe("T-Mobile");
    expect(carrierGroup("Sprint Spectrum L.P.")).toBe("gsm");
    expect(carrierGroup("MetroPCS")).toBe("gsm");
    expect(carrierGroup("Cricket Wireless")).toBe("gsm");
    expect(carrierGroup("Mint Mobile")).toBe("gsm");
    expect(carrierGroup("Cellco Partnership dba Verizon Wireless")).toBe("verizon");
    expect(carrierLabel("Cellco Partnership dba Verizon Wireless")).toBe("Verizon");
    // Tracfone brands ride any network: show both sets of codes.
    expect(carrierGroup("Straight Talk")).toBe("unknown");
  });

  it("follows the spec's table: **61 with a 20 second ring, busy and unreachable on GSM; *71 and *73 on Verizon", () => {
    const g = forwardingSteps("AT&T", "+15125550170");
    expect(g.dial.map((d) => d.code)).toEqual(["**61*5125550170**20#", "**67*5125550170#", "**62*5125550170#"]);
    expect(g.turnOff).toBe("##004#");
    const v = forwardingSteps("Verizon", "+15125550170");
    expect(v.dial.map((d) => d.code)).toEqual(["*715125550170"]);
    expect(v.turnOff).toBe("*73");
    expect(v.tips.join(" ")).toContain("ring time can't be changed");
    expect(v.tips.join(" ")).toContain("phone is off");
    expect(v.tips[0]).toContain("Live Voicemail");
  });

  it("tells Boost owners to ask first, trusts Xfinity's *71, and shows both sets when the carrier is unknown", () => {
    const b = forwardingSteps("Boost Mobile", "+15125550170");
    expect(b.pickOne).toBe(true);
    expect(b.tips.join(" ")).toContain('Ask Boost Mobile support for "forward when unanswered"');
    const x = forwardingSteps("Xfinity Mobile", "+15125550170");
    expect(x.group).toBe("verizon");
    expect(x.dial[0]?.code).toBe("*715125550170");
    expect(x.tips.join(" ")).not.toContain("Xfinity");
  });
});

describe("forwarding test call", () => {
  it("counts a forwarded test call that shows the owner's own number, and ends our outbound leg", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await startForwardingTest(t.ctx, a);
    const out = t.mocks.voice.placed[0]!.callControlId;
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "fwd-own", from: a.mobile, to: a.voice_number! }));
    await drain(t.ctx);
    expect(t.mocks.voice.last("fwd-own")?.action).toBe("hangup");
    expect(t.mocks.voice.last(out)?.action).toBe("hangup");
    expect(lastText(t)).toContain("Call forwarding works");
    expect((await requireAccount(t.ctx, a.id)).forwarding_verified_at).not.toBeNull();
  });

  it("treats the owner calling their own line outside a test as an ordinary call", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "self", from: a.mobile, to: a.voice_number! }));
    expect(t.mocks.voice.last("self")?.action).toBe("answer");
  });
});

describe("weekly check that calls arrive", () => {
  it("nudges an owner who never finished forwarding, twice at most, and never places a call itself", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    expect(await checkForwarding(t.ctx, a.id)).toBeNull(); // the line is brand new
    t.clock.advance(3 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBe("setup_nudge");
    await drain(t.ctx);
    expect(lastText(t)).toContain("Missed-call catching isn't on yet");
    expect(lastText(t)).toContain("https://pilot.test/calls/setup");
    t.clock.advance(7 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBe("setup_nudge");
    t.clock.advance(7 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBeNull();
    expect(t.mocks.voice.placed).toHaveLength(0);
  });

  it("doesn't nudge an untested line that is already catching calls", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    t.clock.advance(1 * DAY);
    await guidedCall(t, a.voice_number!, [null], "c-untested");
    t.clock.advance(3 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBeNull();
  });

  it("asks the owner to re-test a working line that went quiet, at most once a month", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET forwarding_verified_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    t.clock.advance(10 * DAY);
    await guidedCall(t, a.voice_number!, [null], "c-quiet");
    t.clock.advance(10 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBeNull(); // last call 10 days ago
    t.clock.advance(5 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBe("quiet_nudge");
    await drain(t.ctx);
    expect(lastText(t)).toContain("No missed calls have reached your Profile Pilot line in 14 days");
    t.clock.advance(7 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBeNull();
    t.clock.advance(24 * DAY);
    expect(await checkForwarding(t.ctx, a.id)).toBe("quiet_nudge");
  });

  it("is queued by the scheduler once a week per line, and not at all with the flag off", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    for (let i = 0; i < 3; i++) await schedulerTick(t.ctx);
    const n = await t.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE type = 'calls.check' AND payload->>'accountId' = $1`, [a.id]);
    expect(n.rows[0]?.n).toBe(1);
    t.clock.advance(7 * DAY);
    await schedulerTick(t.ctx);
    const m = await t.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE type = 'calls.check'`);
    expect(m.rows[0]?.n).toBe(2);

    const off = await createTestEnv();
    const b = await createActiveAccount(off);
    await off.ctx.db.query(`UPDATE accounts SET plan = 'calls', voice_number = '+15125557777' WHERE id = $1`, [b.id]);
    await schedulerTick(off.ctx);
    const none = await off.ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs WHERE type = 'calls.check'`);
    expect(none.rows[0]?.n).toBe(0);
  });
});

describe("missed calls in the Monday summary and the day-12 text", () => {
  it("counts the week's missed calls, says how many left a message, and lists them in the email", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET forwarding_verified_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    await guidedCall(t, a.voice_number!, ["This is Dana Lee.", "Burst pipe at 12 Oak St", "Urgent"], "m1");
    await guidedCall(t, a.voice_number!, [null], "m2", "+15125550111");
    await sendWeeklySummary(t.ctx, a.id, "2026-W49");
    await drain(t.ctx);
    expect(lastText(t)).toContain("Missed calls we caught (last 7 days): 2, 1 left a message");
    const email = t.mocks.email.sent.find((e) => e.subject === "Profile Pilot: Your Monday Google summary")!;
    expect(email.text).toContain("Missed calls we caught:");
    expect(email.text).toMatch(/Dana Lee, \(512\) 555-0199: URGENT\. Burst pipe/);
    expect(email.text).toContain("(512) 555-0111: hung up without a message");
  });

  it("says forwarding isn't set up rather than reporting zero calls on a line that never worked", () => {
    const base = { range: { start: { year: 2026, month: 11, day: 26 }, end: { year: 2026, month: 12, day: 2 } }, newReviews: 0, repliesPosted: 0, photosPosted: 0 };
    const zero = { CALL_CLICKS: 0, WEBSITE_CLICKS: 0, BUSINESS_DIRECTION_REQUESTS: 0 };
    const { text } = formatSummary({ ...base, current: zero, previous: zero, missedCalls: 0, calls: { withMessage: 0, notSetUp: true, lines: [] } });
    expect(text).toContain("Missed calls: none yet, call forwarding isn't set up");
  });

  it("names the calls caught in the trial-ending text on Pilot + Calls", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await guidedCall(t, a.voice_number!, [null], "t1");
    await guidedCall(t, a.voice_number!, ["Sam", "Gate is stuck", "This week"], "t2", "+15125550122");
    await sendTrialEndingText(t.ctx, a.id, null);
    await drain(t.ctx);
    expect(lastText(t)).toContain("So far we've posted 0 replies and 0 photos and caught 2 missed calls for you.");
  });
});

describe("missed-call alerts jump the queue", () => {
  it("runs a missed-call text ahead of routine jobs that were due earlier, and emails it alongside the text", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await drain(t.ctx);
    const early = new Date(t.clock.now().getTime() - 60_000);
    for (let i = 0; i < 3; i++) await enqueue(t.ctx, "summary.send", { accountId: a.id, weekKey: `x${i}` }, { runAt: early });
    await sendToOwner(t.ctx, a, { kind: "missed_call", body: "Missed call from (512) 555-0199." });
    const first = await claim(t.ctx);
    expect(first?.type).toBe("message.deliver");
    const second = await claim(t.ctx);
    expect(second?.type).toBe("message.email_copy");
  });
});

describe("setup page", () => {
  async function signedIn(t: TestEnv, accountId: string) {
    const app = await buildServer(t.ctx);
    const exp = Math.floor(t.clock.now().getTime() / 1000) + 3600;
    const value = `${accountId}.0.${exp}`;
    const cookie = `__Host-pp_session=${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`;
    const get = (url: string) => app.inject({ method: "GET", url, headers: { cookie } });
    const post = (url: string, form: Record<string, string>) =>
      app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(form).toString() });
    const csrf = (body: string) => /name="csrf" value="([^"]+)"/.exec(body)?.[1] ?? "";
    return { app, get, post, csrf };
  }

  it("lets the owner pick their carrier, which changes the codes and later texts", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t); // mock lookup says Verizon
    const b = await signedIn(t, a.id);
    let page = await b.get("/calls/setup");
    expect(page.body).toContain("*71");
    await b.post("/calls/carrier", { csrf: b.csrf(page.body), carrier: "T-Mobile" });
    page = await b.get("/calls/setup");
    expect(page.body).toContain("**61*");
    expect(page.body).toContain("##004#");
    expect((await requireAccount(t.ctx, a.id)).carrier).toBe("T-Mobile");
    await b.post("/calls/carrier", { csrf: b.csrf(page.body), carrier: "<script>" }); // not a choice: ignored
    expect((await requireAccount(t.ctx, a.id)).carrier).toBe("T-Mobile");
    await b.app.close();
  });

  it("says so when a test call can't be placed or the day's tests are used up", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const b = await signedIn(t, a.id);
    const page = await b.get("/calls/setup");
    const csrf = b.csrf(page.body);
    t.mocks.voice.placeCall = async () => {
      throw new Error("carrier down");
    };
    const r = await b.post("/calls/test", { csrf });
    expect(r.headers.location).toBe("/calls/setup?test=error#test");
    expect((await b.get("/calls/setup?test=error")).body).toContain("couldn't place the test call");
    for (let i = 0; i < 6; i++) await b.post("/calls/test", { csrf });
    expect((await b.post("/calls/test", { csrf })).headers.location).toBe("/calls/setup?test=limit#test");
    await b.app.close();
  });

  it("links the setup page from the history page", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const b = await signedIn(t, a.id);
    const page = await b.get("/history");
    expect(page.body).toContain('href="/calls/setup"');
    expect(page.body).toContain("Call forwarding isn&#39;t on yet.");
    expect(textsTo(t).length).toBeGreaterThan(0);
    await b.app.close();
  });
});
