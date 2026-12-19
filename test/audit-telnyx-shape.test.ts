import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TelnyxVoice, encodeState } from "../src/calls/telnyx-voice.js";

/**
 * Audit proofs against the live Telnyx adapter (no network: fetch is stubbed).
 * Each test states the behaviour we want; a failure is the finding.
 */
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");

function signed(body: object) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = sign(null, Buffer.from(`${ts}|${raw}`), privateKey).toString("base64");
  return { raw, headers: { "telnyx-signature-ed25519": sig, "telnyx-timestamp": ts } };
}

type Call = { url: string; method: string; body: Record<string, unknown> | null };
function stubFetch(responses: Record<string, unknown>) {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    const key = Object.keys(responses).find((k) => url.includes(k));
    return new Response(JSON.stringify(key ? responses[key] : {}), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const state = { kind: "voicemail" as const, callId: "c1", step: "name" as const };

describe("Calls audit: Telnyx adapter shape", () => {
  it("surfaces recording_id so the Telnyx-side copy can be deleted (retention promise)", () => {
    const tx = new TelnyxVoice("k", rawPub, "conn");
    const { raw, headers } = signed({
      data: {
        id: "e1",
        event_type: "call.recording.saved",
        payload: { call_control_id: "cc1", recording_id: "rec-123", recording_urls: { mp3: "https://s3.example/x.mp3" }, client_state: encodeState(state) },
      },
    });
    const ev = tx.parseEvent(raw, headers) as unknown as Record<string, unknown>;
    expect(ev.recordingId).toBe("rec-123");
    expect(typeof (tx as unknown as Record<string, unknown>).deleteRecording).toBe("function");
  });

  it("treats call.recording.error as a step that must move the caller on (not 'other')", () => {
    const tx = new TelnyxVoice("k", rawPub, "conn");
    const { raw, headers } = signed({ data: { id: "e2", event_type: "call.recording.error", payload: { call_control_id: "cc1", client_state: encodeState(state) } } });
    expect(tx.parseEvent(raw, headers)?.type).not.toBe("other");
  });

  it("passes speak.ended status through so a hangup-interrupted prompt isn't followed by record_start", () => {
    const tx = new TelnyxVoice("k", rawPub, "conn");
    const { raw, headers } = signed({ data: { id: "e3", event_type: "call.speak.ended", payload: { call_control_id: "cc1", status: "call_hangup", client_state: encodeState(state) } } });
    const ev = tx.parseEvent(raw, headers) as unknown as Record<string, unknown>;
    expect(ev.status ?? ev.endStatus).toBe("call_hangup");
  });

  it("sends a command_id with call commands so a retried webhook can't double-speak or double-record", async () => {
    const { f, calls } = stubFetch({});
    const tx = new TelnyxVoice("k", rawPub, "conn", f);
    await tx.speak("cc1", "hi", state);
    await tx.record("cc1", { maxSeconds: 45, silenceSeconds: 4 }, state);
    expect(calls.every((c) => typeof c.body?.command_id === "string")).toBe(true);
  });

  it("records only the caller's side (recording_track inbound) so prompts/beep aren't transcribed", async () => {
    const { f, calls } = stubFetch({});
    const tx = new TelnyxVoice("k", rawPub, "conn", f);
    await tx.record("cc1", { maxSeconds: 45, silenceSeconds: 4 }, state);
    expect(calls[0]?.body?.recording_track).toBe("inbound");
  });

  it("does not report a number as ours until the number order succeeded", async () => {
    const { f } = stubFetch({
      "/v2/available_phone_numbers": { data: [{ phone_number: "+15125550123" }] },
      "/v2/number_orders": { data: { id: "ord1", status: "failure", phone_numbers: [{ phone_number: "+15125550123", status: "failure" }] } },
    });
    const tx = new TelnyxVoice("k", rawPub, "conn", f);
    await expect(tx.orderNumber("512")).rejects.toThrow();
  });
});
