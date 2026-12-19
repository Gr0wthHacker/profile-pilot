import { createPublicKey, verify } from "node:crypto";
import { WebhookAuthError } from "../adapters/types.js";
import type { CallState, VoiceAdapter, VoiceEvent, VoiceEventType } from "./types.js";

/**
 * Telnyx Call Control (v2). Each Calls-tier owner gets a voice-only local number on one
 * Call Control application (TELNYX_CONNECTION_ID); the owner forwards unanswered calls to it.
 *
 * Checked against Telnyx's API reference (Dec 2026): the ed25519 webhook signature over "timestamp|body",
 * call.recording.saved carrying recording_id and recording_urls (Telnyx-hosted links last 10 minutes),
 * call.recording.error, record_start's options, DELETE /v2/recordings/{id}, number order statuses
 * (pending | success | failure, on the order and on each number), and command_id making a repeated
 * command on the same call a no-op. What's still marked VERIFY needs a live account to confirm.
 */
export class TelnyxVoice implements VoiceAdapter {
  private publicKey;

  constructor(
    private apiKey: string,
    publicKeyBase64: string,
    private connectionId: string,
    private fetchImpl: typeof fetch = fetch,
    private maxSkewSeconds = 300,
    /** Telnyx's speak command takes a `Provider.Model.VoiceId` voice; Polly voices ignore `language`. */
    private ttsVoice = DEFAULT_TTS_VOICE,
  ) {
    const raw = Buffer.from(publicKeyBase64, "base64");
    this.publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
  }

  parseEvent(rawBody: string, headers: Record<string, string | string[] | undefined>): VoiceEvent | null {
    const sig = header(headers, "telnyx-signature-ed25519");
    const ts = header(headers, "telnyx-timestamp");
    if (!sig || !ts) throw new WebhookAuthError("missing Telnyx signature headers");
    const age = Math.abs(Date.now() / 1000 - Number(ts));
    if (!Number.isFinite(age) || age > this.maxSkewSeconds) throw new WebhookAuthError("stale Telnyx webhook");
    if (!verify(null, Buffer.from(`${ts}|${rawBody}`), this.publicKey, Buffer.from(sig, "base64"))) throw new WebhookAuthError("bad Telnyx signature");

    const j = JSON.parse(rawBody) as {
      data?: {
        id?: string;
        event_type?: string;
        payload?: {
          call_control_id?: string;
          direction?: string;
          from?: string;
          to?: string;
          client_state?: string;
          hangup_cause?: string;
          status?: string; // call.speak.ended: completed | call_hangup
          recording_id?: string; // call.recording.saved
          recording_urls?: { mp3?: string; wav?: string }; // Telnyx-hosted links expire after 10 minutes
        };
      };
    };
    const d = j.data;
    const p = d?.payload;
    if (!d?.id || !p?.call_control_id) return null;
    const map: Record<string, VoiceEventType> = {
      "call.initiated": "initiated",
      "call.answered": "answered",
      "call.speak.ended": "speak_ended",
      "call.recording.saved": "recording_saved",
      "call.recording.error": "recording_error",
      "call.hangup": "hangup",
    };
    return {
      eventId: d.id,
      type: map[d.event_type ?? ""] ?? "other",
      callControlId: p.call_control_id,
      direction: p.direction === "outgoing" ? "outgoing" : "incoming",
      from: p.from ?? "",
      to: p.to ?? "",
      clientState: decodeState(p.client_state),
      recordingUrl: p.recording_urls?.mp3 ?? p.recording_urls?.wav,
      recordingId: p.recording_id,
      status: p.status,
      hangupCause: p.hangup_cause,
    };
  }

  // Telnyx ignores a command repeated with the same command_id on the same call, so a retried
  // webhook (we return 5xx when a step fails) can't make the caller hear a prompt twice.
  answer(id: string, state: CallState, commandId = "answer") {
    return this.action(id, "answer", { client_state: encodeState(state), command_id: commandId });
  }

  speak(id: string, text: string, state: CallState, commandId = `speak:${stateKey(state)}`) {
    // "female" only works on the basic service level; the documented form is Provider.Model.VoiceId.
    return this.action(id, "speak", { payload: text, payload_type: "text", voice: this.ttsVoice, language: "en-US", client_state: encodeState(state), command_id: commandId });
  }

  record(id: string, opts: { maxSeconds: number; silenceSeconds: number }, state: CallState, commandId = `record:${stateKey(state)}`) {
    // timeout_secs ends the recording after that much silence, counted only once the caller has spoken
    // (so a silent caller runs to max_length). Telnyx bills the speech detection behind it.
    return this.action(id, "record_start", {
      format: "mp3",
      channels: "single",
      // Only the caller's side, so our own prompt and the beep aren't sent for transcription.
      recording_track: "inbound",
      play_beep: true,
      // Less dead air sent for transcription.
      trim: "trim-silence",
      max_length: opts.maxSeconds,
      timeout_secs: opts.silenceSeconds,
      client_state: encodeState(state),
      command_id: commandId,
    });
  }

  async hangup(id: string) {
    await this.action(id, "hangup", { command_id: "hangup" });
  }

  async deleteRecording(recordingId: string) {
    await this.api("DELETE", `/v2/recordings/${encodeURIComponent(recordingId)}`);
  }

  async placeCall(input: { from: string; to: string; state: CallState; timeoutSeconds: number }) {
    const j = await this.api<{ data: { call_control_id: string } }>("POST", "/v2/calls", {
      connection_id: this.connectionId,
      from: input.from,
      to: input.to,
      timeout_secs: input.timeoutSeconds,
      client_state: encodeState(input.state),
    });
    return { callControlId: j.data.call_control_id };
  }

  async downloadRecording(url: string) {
    // Recording links are signed and short-lived; only fetch Telnyx-hosted URLs over https.
    const u = new URL(url);
    if (u.protocol !== "https:") throw new Error("Refusing non-https recording URL");
    const res = await this.fetchImpl(url);
    if (!res.ok) throw new Error(`Recording download failed with ${res.status}`);
    return { data: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? "audio/mpeg" };
  }

  async orderNumber(areaCode: string | null, avoid: string[] = []) {
    const search = async (ndc: string | null) => {
      // VERIFY: filter[features] is an array in the reference; a single value is assumed to be accepted as-is.
      const q = new URLSearchParams({ "filter[country_code]": "US", "filter[phone_number_type]": "local", "filter[features]": "voice", "filter[limit]": "10" });
      if (ndc) q.set("filter[national_destination_code]", ndc);
      const j = await this.api<{ data: Array<{ phone_number: string }> }>("GET", `/v2/available_phone_numbers?${q}`);
      return j.data.map((d) => d.phone_number).find((n) => !avoid.includes(n)) ?? null;
    };
    const phoneNumber = (areaCode ? await search(areaCode) : null) ?? (await search(null));
    if (!phoneNumber) throw new Error("No phone numbers available to order");
    type Order = { data?: { id?: string; status?: string; phone_numbers?: Array<{ phone_number?: string; status?: string }> } };
    let order = await this.api<Order>("POST", "/v2/number_orders", { phone_numbers: [{ phone_number: phoneNumber }], connection_id: this.connectionId });
    for (let i = 0; i < 5 && orderStatus(order) === "pending" && order.data?.id; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      order = await this.api<Order>("GET", `/v2/number_orders/${encodeURIComponent(order.data.id)}`);
    }
    if (orderStatus(order) === "failure") throw new Error(`Telnyx number order for ${phoneNumber} failed`);
    // Still pending after a few seconds: the number is reserved for us and normally completes, so keep it.
    return { phoneNumber };

    function orderStatus(o: Order): string | undefined {
      const n = o.data?.phone_numbers?.[0]?.status;
      return n === "failure" || o.data?.status === "failure" ? "failure" : (o.data?.status ?? n);
    }
  }

  async releaseNumber(phoneNumber: string) {
    // VERIFY: the numbers list filter and the id used by DELETE /v2/phone_numbers/{id}.
    const q = new URLSearchParams({ "filter[phone_number]": phoneNumber });
    const j = await this.api<{ data: Array<{ id: string }> }>("GET", `/v2/phone_numbers?${q}`);
    const id = j.data[0]?.id;
    if (id) await this.api("DELETE", `/v2/phone_numbers/${encodeURIComponent(id)}`);
  }

  async lookupCarrier(phoneNumber: string) {
    try {
      // carrier.name is the ported-to SPID name ("New Cingular Wireless PCS" for AT&T); normalized_carrier is
      // the network's own name ("AT&T") when Telnyx knows it, which is what the codes depend on and what the owner recognises.
      const j = await this.api<{ data?: { carrier?: { name?: string; normalized_carrier?: string } } }>("GET", `/v2/number_lookup/${encodeURIComponent(phoneNumber)}?type=carrier`);
      const c = j.data?.carrier;
      return c?.normalized_carrier?.trim() || c?.name?.trim() || null;
    } catch {
      return null; // the setup page then shows every carrier's codes
    }
  }

  private async action(id: string, name: string, body: Record<string, unknown>) {
    await this.api("POST", `/v2/calls/${encodeURIComponent(id)}/actions/${name}`, body);
  }

  private async api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`https://api.telnyx.com${path}`, {
      method,
      headers: { authorization: `Bearer ${this.apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Telnyx ${method} ${path.split("?")[0]} failed with ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
}

export const DEFAULT_TTS_VOICE = "AWS.Polly.Joanna-Neural"; // VERIFY: the exact Polly voice id Telnyx accepts

export function encodeState(s: CallState): string {
  return Buffer.from(JSON.stringify(s)).toString("base64");
}

export function decodeState(s: string | undefined): CallState | undefined {
  if (!s) return undefined;
  try {
    const v = JSON.parse(Buffer.from(s, "base64").toString("utf8")) as CallState;
    if (v && (v.kind === "voicemail" || v.kind === "test" || v.kind === "notice")) return v;
  } catch {
    /* not ours */
  }
  return undefined;
}

function stateKey(s: CallState): string {
  return s.kind === "voicemail" ? `${s.callId}:${s.step}` : s.kind === "test" ? `test:${s.testId}` : "notice";
}

function header(h: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}
