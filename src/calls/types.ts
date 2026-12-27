/**
 * Calls tier ($59): missed-call catching through a guided voicemail.
 * Interfaces for the voice carrier (Telnyx Call Control) and speech-to-text (Deepgram).
 * Like every other adapter, each has a mock and a live implementation.
 */

export type VoiceEventType = "initiated" | "answered" | "speak_ended" | "recording_saved" | "recording_error" | "hangup" | "other";

export type VoiceEvent = {
  eventId: string;
  type: VoiceEventType;
  callControlId: string;
  direction: "incoming" | "outgoing";
  from: string;
  to: string;
  /** Our own state, echoed back by the carrier on every event of a command we sent. */
  clientState?: CallState;
  recordingUrl?: string;
  /** The carrier's id for a saved recording, so its copy can be deleted once we have ours. */
  recordingId?: string;
  /** call.speak.ended: "completed", or "call_hangup" when the caller hung up during the prompt. */
  status?: string;
  hangupCause?: string;
  /** The phone that forwarded the call here, when the carrier says so. */
  forwardedFrom?: string;
  /** The carrier's own call screening marked the caller as likely spam. */
  spamLikely?: boolean;
};

/** A command was sent to a call that is already over: nothing to retry. */
export class CallEndedError extends Error {}

export type NumberOrderStatus = "pending" | "success" | "failure";

/** What step of the guided voicemail a call is on. Sent with each command and echoed back in events. */
export type CallState =
  | { kind: "voicemail"; callId: string; step: VoicemailStep }
  | { kind: "test"; testId: string }
  /** A short spoken notice, then hang up (a closed or paused line). Nothing is recorded. */
  | { kind: "notice" };

export type VoicemailStep = "name" | "job" | "urgency" | "end";

export interface VoiceAdapter {
  /** Authenticate and parse a Call Control webhook. Returns null for events we don't use. */
  parseEvent(rawBody: string, headers: Record<string, string | string[] | undefined>): VoiceEvent | null;
  /** `commandId` makes a retried command a no-op at the carrier (a retried webhook must not speak or record twice). */
  answer(callControlId: string, state: CallState, commandId?: string): Promise<void>;
  speak(callControlId: string, text: string, state: CallState, commandId?: string): Promise<void>;
  /** Record one answer, caller's side only. Recording stops after `silenceSeconds` of quiet or `maxSeconds`. */
  record(callControlId: string, opts: { maxSeconds: number; silenceSeconds: number }, state: CallState, commandId?: string): Promise<void>;
  hangup(callControlId: string): Promise<void>;
  /** Outbound call (used only for the forwarding test call to the owner). */
  placeCall(input: { from: string; to: string; state: CallState; timeoutSeconds: number }): Promise<{ callControlId: string }>;
  downloadRecording(url: string): Promise<{ data: Buffer; contentType: string }>;
  /** A fresh link to a saved recording (the one in the event lasts minutes), or null if the carrier has none. */
  recordingUrl(recordingId: string): Promise<string | null>;
  /** Delete the carrier's copy of a recording (we keep our own for 30 days). */
  deleteRecording(recordingId: string): Promise<void>;
  /**
   * Buy a voice-only local number, preferring the owner's area code and skipping numbers in `avoid`. Throws if the
   * order fails. `pendingOrderId` means it is bought but not live yet: check numberOrderStatus before giving it out.
   */
  orderNumber(areaCode: string | null, avoid?: string[]): Promise<{ phoneNumber: string; pendingOrderId?: string }>;
  numberOrderStatus(orderId: string): Promise<NumberOrderStatus>;
  releaseNumber(phoneNumber: string): Promise<void>;
  /** Carrier name for a mobile number, used to show the right forwarding code. */
  lookupCarrier(phoneNumber: string): Promise<string | null>;
}

export interface TranscriptionAdapter {
  transcribe(audio: Buffer, contentType: string): Promise<string>;
}

export type VoicemailSummary = {
  callerName: string | null;
  job: string | null;
  urgency: "urgent" | "soon" | "flexible" | "unknown";
  /** One sentence for the owner's text, in English. */
  summary: string;
  /** The language the caller spoke, when it wasn't English. */
  language?: string | null;
  /** The message is plainly a recorded sales or scam call. */
  spam?: boolean;
};

export type VoicemailInput = {
  businessName: string;
  answers: { name?: string; job?: string; urgency?: string };
};
