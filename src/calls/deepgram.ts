import { withTimeout } from "../lib/http.js";
import type { TranscriptionAdapter } from "./types.js";

/** The alert is promised within a minute: one slow answer is given up on, and the words follow in a later text. */
const TIMEOUT_MS = 15_000;

/**
 * Deepgram pre-recorded speech-to-text. Nova-3 with language=multi writes down English, Spanish and calls that mix
 * both, each in its own language ($0.0058 a minute, against $0.0048 for English only, Deepgram's price page Dec 2026).
 * With en-US alone a Spanish-speaking caller came out as nonsense or as nothing, and nothing reads as a hang-up.
 */
export class DeepgramTranscriber implements TranscriptionAdapter {
  constructor(
    private apiKey: string,
    private model = "nova-3",
    private fetchImpl: typeof fetch = withTimeout(fetch, TIMEOUT_MS),
  ) {}

  async transcribe(audio: Buffer, contentType: string): Promise<string> {
    const q = new URLSearchParams({ model: this.model, smart_format: "true", language: "multi", mip_opt_out: "true" });
    // Hints only lean the guess on a two-word answer; other languages are still written down. Nova-3 with multi only.
    for (const l of ["en", "es"]) q.append("language_hint", l);
    // mip_opt_out=true (Deepgram's documented per-request flag) keeps callers' recordings out of the Model
    // Improvement Program. Opting out gives up the program's discount, so check the first bill.
    const res = await this.fetchImpl(`https://api.deepgram.com/v1/listen?${q}`, {
      method: "POST",
      headers: { authorization: `Token ${this.apiKey}`, "content-type": contentType },
      body: new Uint8Array(audio),
    });
    if (!res.ok) throw new Error(`Deepgram failed with ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const j = (await res.json()) as { results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> } };
    return (j.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "").trim();
  }
}
