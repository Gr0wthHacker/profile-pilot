import { WebhookAuthError } from "../adapters/types.js";
import type { CallState, TranscriptionAdapter, VoiceAdapter, VoiceEvent } from "./types.js";

/** In-memory voice carrier. Tests drive calls by feeding VoiceEvents to handleVoiceEvent. */
export class MockVoice implements VoiceAdapter {
  commands: Array<{ callControlId: string; action: string; text?: string; state?: CallState }> = [];
  placed: Array<{ from: string; to: string; state: CallState; callControlId: string }> = [];
  recordings = new Map<string, Buffer>();
  ordered: string[] = [];
  released: string[] = [];
  carrier: string | null = "Verizon Wireless";
  private nextNumber = 5550170;

  parseEvent(rawBody: string, headers: Record<string, string | string[] | undefined>): VoiceEvent | null {
    if (headers["x-mock-signature"] !== "ok") throw new WebhookAuthError("bad mock signature");
    return JSON.parse(rawBody) as VoiceEvent;
  }
  async answer(id: string, state: CallState) {
    this.commands.push({ callControlId: id, action: "answer", state });
  }
  async speak(id: string, text: string, state: CallState) {
    this.commands.push({ callControlId: id, action: "speak", text, state });
  }
  async record(id: string, _o: { maxSeconds: number; silenceSeconds: number }, state: CallState) {
    this.commands.push({ callControlId: id, action: "record", state });
  }
  async hangup(id: string) {
    this.commands.push({ callControlId: id, action: "hangup" });
  }
  async placeCall(input: { from: string; to: string; state: CallState }) {
    const callControlId = `out-${this.placed.length + 1}`;
    this.placed.push({ ...input, callControlId });
    return { callControlId };
  }
  async downloadRecording(url: string) {
    const data = this.recordings.get(url);
    if (!data) throw new Error(`No mock recording at ${url}`);
    return { data, contentType: "audio/mpeg" };
  }
  async orderNumber(areaCode: string | null) {
    const phoneNumber = `+1${areaCode ?? "512"}${this.nextNumber++}`;
    this.ordered.push(phoneNumber);
    return { phoneNumber };
  }
  async releaseNumber(phoneNumber: string) {
    this.released.push(phoneNumber);
  }
  async lookupCarrier() {
    return this.carrier;
  }
  last(id: string) {
    return [...this.commands].reverse().find((c) => c.callControlId === id);
  }
}

/** The mock "audio" is the transcript itself, as UTF-8. */
export class MockTranscriber implements TranscriptionAdapter {
  async transcribe(audio: Buffer) {
    return audio.toString("utf8");
  }
}
