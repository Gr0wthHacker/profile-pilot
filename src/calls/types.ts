/**
 * Calls tier ($39): missed-call catching through a guided voicemail.
 * Interfaces for the voice carrier (Telnyx Call Control) and speech-to-text (Deepgram).
 * Like every other adapter, each has a mock and a live implementation.
 */

export type VoiceEventType = "initiated" | "answered" | "speak_ended" | "recording_saved" | "hangup" | "other";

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
  hangupCause?: string;
};

/** What step of the guided voicemail a call is on. Sent with each command and echoed back in events. */
export type CallState =
  | { kind: "voicemail"; callId: string; step: VoicemailStep }
  | { kind: "test"; testId: string };

export type VoicemailStep = "name" | "job" | "urgency" | "end";

export interface VoiceAdapter {
  /** Authenticate and parse a Call Control webhook. Returns null for events we don't use. */
  parseEvent(rawBody: string, headers: Record<string, string | string[] | undefined>): VoiceEvent | null;
  answer(callControlId: string, state: CallState): Promise<void>;
  speak(callControlId: string, text: string, state: CallState): Promise<void>;
  /** Record one answer. Recording stops after `silenceSeconds` of quiet or `maxSeconds`. */
  record(callControlId: string, opts: { maxSeconds: number; silenceSeconds: number }, state: CallState): Promise<void>;
  hangup(callControlId: string): Promise<void>;
  /** Outbound call (used only for the forwarding test call to the owner). */
  placeCall(input: { from: string; to: string; state: CallState; timeoutSeconds: number }): Promise<{ callControlId: string }>;
  downloadRecording(url: string): Promise<{ data: Buffer; contentType: string }>;
  /** Buy a voice-only local number, preferring the owner's area code. */
  orderNumber(areaCode: string | null): Promise<{ phoneNumber: string }>;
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
  /** One sentence for the owner's text. */
  summary: string;
};

export type VoicemailInput = {
  businessName: string;
  answers: { name?: string; job?: string; urgency?: string };
};
