import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseVoicemail } from "../src/adapters/anthropic.js";
import { DeepgramTranscriber } from "../src/calls/deepgram.js";
import { TelnyxVoice } from "../src/calls/telnyx-voice.js";
import { CallEndedError } from "../src/calls/types.js";
import { maskSensitive, plainSummary, spokenNumber, urgencyOf } from "../src/calls/words.js";

/** The live Telnyx and Deepgram clients against what their references say (fetch is stubbed). */
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
const state = { kind: "voicemail" as const, callId: "c1", step: "name" as const };

type Req = { url: URL; method: string; body: Record<string, unknown> | null };
function stub(answer: (r: Req, n: number) => { status?: number; json: unknown }) {
  const reqs: Req[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const r = { url: new URL(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : null };
    reqs.push(r);
    const a = answer(r, reqs.length);
    return new Response(JSON.stringify(a.json), { status: a.status ?? 200 });
  }) as unknown as typeof fetch;
  return { reqs, voice: new TelnyxVoice("k", rawPub, "conn", f), f };
}
function event(type: string, payload: Record<string, unknown>) {
  const raw = JSON.stringify({ data: { id: "e1", event_type: type, payload: { call_control_id: "cc1", ...payload } } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = sign(null, Buffer.from(`${ts}|${raw}`), privateKey).toString("base64");
  return new TelnyxVoice("k", rawPub, "conn").parseEvent(raw, { "telnyx-signature-ed25519": sig, "telnyx-timestamp": ts })!;
}

describe("Telnyx: giving numbers back and buying them", () => {
  it("looks a number up by digits only (a + finds nothing), and deletes the exact match, not a partial one", async () => {
    const s = stub((r) => {
      if (r.method === "DELETE") return { json: {} };
      // As documented: "Non-numerical characters will result in no values being returned."
      if (/\D/.test(r.url.searchParams.get("filter[phone_number]")!)) return { json: { data: [] } };
      return { json: { data: [{ id: "other", phone_number: "+151255501701" }, { id: "right", phone_number: "+15125550170" }] } };
    });
    await s.voice.releaseNumber("+15125550170");
    expect(s.reqs.filter((r) => r.method === "DELETE").map((r) => r.url.pathname)).toEqual(["/v2/phone_numbers/right"]);
  });

  it("with no number in the owner's area code, asks for the nearest before taking any US number", async () => {
    const s = stub((r) => {
      if (r.url.pathname.endsWith("/number_orders")) return { json: { data: { id: "o1", status: "success" } } };
      return { json: { data: r.url.searchParams.get("filter[best_effort]") ? [{ phone_number: "+17375550100" }] : [] } };
    });
    expect((await s.voice.orderNumber("512")).phoneNumber).toBe("+17375550100");
    expect(s.reqs[0]!.url.searchParams.getAll("filter[features][]")).toEqual(["voice"]);
  });

  it("says when an order isn't finished, and reads a cancelled one as failed", async () => {
    const s = stub((r) => (r.url.pathname.includes("/number_orders") ? { json: { data: { id: "o1", status: r.method === "POST" ? "pending" : "cancelled" } } } : { json: { data: [{ phone_number: "+15125550100" }] } }));
    expect(await s.voice.numberOrderStatus("o1")).toBe("failure");
    await expect(s.voice.orderNumber("512")).rejects.toThrow("failed");
  });
});

describe("Telnyx: commands on a live call", () => {
  it("tries a command once more after a server error, with the same command_id", async () => {
    const s = stub((_r, n) => (n === 1 ? { status: 503, json: {} } : { json: {} }));
    await s.voice.speak("cc1", "Hi", state);
    expect(s.reqs).toHaveLength(2);
    expect(s.reqs[1]!.body!.command_id).toBe(s.reqs[0]!.body!.command_id);
  });

  it("knows a call that has already ended (422, 90018) from a real error, and hanging it up is fine", async () => {
    const s = stub(() => ({ status: 422, json: { errors: [{ code: "90018", title: "Call has already ended" }] } }));
    await expect(s.voice.speak("cc1", "Hi", state)).rejects.toBeInstanceOf(CallEndedError);
    expect(s.reqs).toHaveLength(1);
    await s.voice.hangup("cc1");
    const bad = stub(() => ({ status: 422, json: { errors: [{ code: "10015", title: "Bad Request" }] } }));
    await expect(bad.voice.speak("cc1", "Hi", state)).rejects.toThrow("failed with 422");
  });

  it("gives up on a command that hangs instead of holding the webhook open", async () => {
    let signal: AbortSignal | null | undefined;
    const f = (async (_u: string, init?: RequestInit) => {
      signal = init?.signal;
      return new Response("{}");
    }) as unknown as typeof fetch;
    await new TelnyxVoice("k", rawPub, "conn", f).speak("cc1", "Hi", state);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("gets a fresh link to a recording", async () => {
    const s = stub(() => ({ json: { data: { download_urls: { mp3: "https://x.example/new.mp3" } } } }));
    expect(await s.voice.recordingUrl("rec 1")).toBe("https://x.example/new.mp3");
    expect(s.reqs[0]!.url.pathname).toBe("/v2/recordings/rec%201");
  });
});

describe("Telnyx: call.initiated", () => {
  it("reads spam screening in either documented shape, and nothing when screening is off", () => {
    expect(event("call.initiated", { call_screening_result: "spam_likely" }).spamLikely).toBe(true);
    expect(event("call.initiated", { call_screening_result: { action: "flag_calls", reputation: "SPAM LIKELY" } }).spamLikely).toBe(true);
    expect(event("call.initiated", {}).spamLikely).toBeUndefined();
  });

  it("reads the forwarding phone from Diversion, and numbers however they are written", () => {
    const e = event("call.initiated", { from: "sip:+15125550199@carrier.example", to: "5125550170", sip_headers: [{ name: "Diversion", value: "<sip:+15125550142@carrier.example>;reason=no-answer" }] });
    expect(e).toMatchObject({ from: "+15125550199", to: "+15125550170", forwardedFrom: "+15125550142" });
    expect(event("call.initiated", { from: "anonymous", to: "+15125550170" }).from).toBe("anonymous");
  });
});

describe("Deepgram", () => {
  it("writes down English and Spanish, and stays out of model training", async () => {
    const s = stub(() => ({ json: { results: { channels: [{ alternatives: [{ transcript: " Se rompió una tubería. " }] }] } } }));
    expect(await new DeepgramTranscriber("k", "nova-3", s.f).transcribe(Buffer.from("x"), "audio/mpeg")).toBe("Se rompió una tubería.");
    const q = s.reqs[0]!.url.searchParams;
    expect(q.get("language")).toBe("multi");
    expect(q.getAll("language_hint")).toEqual(["en", "es"]);
    expect(q.get("mip_opt_out")).toBe("true");
  });
});

describe("what a caller said", () => {
  it("masks card and social security numbers but keeps addresses and phone numbers", () => {
    expect(maskSensitive("my card is 4242 4242 4242 4242, ok")).toBe("my card is [card number removed], ok");
    expect(maskSensitive("social 123-45-6789")).toBe("social [number removed]");
    expect(maskSensitive("12450 Research Blvd 78759, call 512-555-0188")).toBe("12450 Research Blvd 78759, call 512-555-0188");
  });

  it("finds a callback number that isn't the one they rang from", () => {
    expect(spokenNumber({ job: "Call my wife on 512-555-0188 please" }, [])).toBe("+15125550188");
    expect(spokenNumber({ job: "I'm at (512) 555-0199" }, ["+15125550199"])).toBeNull();
    expect(spokenNumber({ job: "order 4242424242424242" }, [])).toBeNull();
  });

  it("marks danger as urgent whatever the AI says, and a detector or 'not an emergency' as not", () => {
    expect(urgencyOf({ job: "I can smell gas in the kitchen" }, "flexible")).toBe("urgent");
    expect(urgencyOf({ job: "Huele a gas en la cocina" }, "unknown")).toBe("urgent");
    expect(urgencyOf({ job: "Install a carbon monoxide detector" }, "flexible")).toBe("flexible");
    expect(urgencyOf({ job: "Leaky tap", urgency: "It's not an emergency" }, "unknown")).toBe("unknown");
    expect(urgencyOf({ job: "No heat", urgency: "today please" }, "unknown")).toBe("urgent");
  });

  it("uses a short first answer as the name, and a long one as the message", () => {
    expect(plainSummary({ name: "Hi, this is Dana Lee.", job: "Gate is stuck" })).toMatchObject({ callerName: "Dana Lee", summary: '"Gate is stuck"' });
    const all = plainSummary({ name: "This is Dana, my basement drain backed up and I need someone at 12 Oak St" });
    expect(all.callerName).toBeNull();
    expect(all.summary).toContain("12 Oak St");
  });

  it("reads the language and spam marks from the AI, and only a clear true counts as spam", () => {
    const j = (o: object) => parseVoicemail(JSON.stringify({ caller_name: "Ana", job: "x", urgency: "soon", summary: "x", ...o }), {});
    expect(j({ language: "Spanish", spam: true })).toMatchObject({ language: "Spanish", spam: true });
    expect(j({ language: "English", spam: "maybe" })).toMatchObject({ language: null, spam: false });
  });
});
