import { WebhookAuthError } from "../adapters/types.js";
import type { CallState, NumberOrderStatus, TranscriptionAdapter, VoiceAdapter, VoiceEvent } from "./types.js";

/** In-memory voice carrier. Tests drive calls by feeding VoiceEvents to handleVoiceEvent. */
export class MockVoice implements VoiceAdapter {
  commands: Array<{ callControlId: string; action: string; text?: string; state?: CallState; commandId?: string }> = [];
  deletedRecordings: string[] = [];
  private seenCommandIds = new Set<string>();
  placed: Array<{ from: string; to: string; state: CallState; callControlId: string }> = [];
  recordings = new Map<string, Buffer>();
  ordered: string[] = [];
  released: string[] = [];
  carrier: string | null = "Verizon Wireless";
  /** Set to make new orders come back pending; `orderStatus` is what a later check answers. */
  orderPending = false;
  orderStatus: NumberOrderStatus = "pending";
  /** Fresh links the carrier hands out by recording id (links in events expire). */
  freshUrls = new Map<string, string>();
  private nextNumber = 5550170;

  parseEvent(rawBody: string, headers: Record<string, string | string[] | undefined>): VoiceEvent | null {
    if (headers["x-mock-signature"] !== "ok") throw new WebhookAuthError("bad mock signature");
    return JSON.parse(rawBody) as VoiceEvent;
  }
  /** Like Telnyx, a command repeated with the same command_id on the same call is ignored. */
  private push(c: { callControlId: string; action: string; text?: string; state?: CallState; commandId?: string }) {
    if (c.commandId) {
      const k = `${c.callControlId}:${c.commandId}`;
      if (this.seenCommandIds.has(k)) return;
      this.seenCommandIds.add(k);
    }
    this.commands.push(c);
  }
  async answer(id: string, state: CallState, commandId?: string) {
    this.push({ callControlId: id, action: "answer", state, commandId });
  }
  async speak(id: string, text: string, state: CallState, commandId?: string) {
    this.push({ callControlId: id, action: "speak", text, state, commandId });
  }
  async record(id: string, _o: { maxSeconds: number; silenceSeconds: number }, state: CallState, commandId?: string) {
    this.push({ callControlId: id, action: "record", state, commandId });
  }
  async recordingUrl(recordingId: string) {
    return this.freshUrls.get(recordingId) ?? null;
  }
  async deleteRecording(recordingId: string) {
    this.deletedRecordings.push(recordingId);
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
  async orderNumber(areaCode: string | null, avoid: string[] = []): Promise<{ phoneNumber: string; pendingOrderId?: string }> {
    let phoneNumber = `+1${areaCode ?? "512"}${this.nextNumber++}`;
    while (avoid.includes(phoneNumber)) phoneNumber = `+1${areaCode ?? "512"}${this.nextNumber++}`;
    this.ordered.push(phoneNumber);
    return { phoneNumber, pendingOrderId: this.orderPending ? `order-${this.ordered.length}` : undefined };
  }
  async numberOrderStatus(_orderId: string) {
    return this.orderStatus;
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
