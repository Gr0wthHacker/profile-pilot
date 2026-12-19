import type { TranscriptionAdapter } from "./types.js";

/** Deepgram pre-recorded speech-to-text (Nova-3, about $0.0048/min per the spec). */
export class DeepgramTranscriber implements TranscriptionAdapter {
  constructor(
    private apiKey: string,
    private model = "nova-3",
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async transcribe(audio: Buffer, contentType: string): Promise<string> {
    const q = new URLSearchParams({ model: this.model, smart_format: "true", language: "en-US", mip_opt_out: "true" });
    // mip_opt_out=true (Deepgram's documented per-request flag) keeps callers' recordings out of the Model
    // Improvement Program. Opting out gives up the program's discount, so check the bill against the spec's $0.0048/min.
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
