import { createPublicKey, verify } from "node:crypto";
import type { InboundSms, SmsAdapter } from "./types.js";
import { WebhookAuthError } from "./types.js";

/**
 * Telnyx Messaging (v2). One shared texting line (or a few) for all owners;
 * inbound texts are matched to accounts by the owner's own mobile number.
 */
export class TelnyxSms implements SmsAdapter {
  private publicKey;

  constructor(
    private apiKey: string,
    publicKeyBase64: string,
    private messagingProfileId?: string,
    private fetchImpl: typeof fetch = fetch,
    private maxSkewSeconds = 300,
  ) {
    // Telnyx publishes a raw 32-byte Ed25519 key; wrap it in the SPKI DER prefix for node:crypto.
    const raw = Buffer.from(publicKeyBase64, "base64");
    const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
    this.publicKey = createPublicKey({ key: der, format: "der", type: "spki" });
  }

  async send({ from, to, text }: { from: string; to: string; text: string }) {
    const res = await this.fetchImpl("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to, text, ...(this.messagingProfileId ? { messaging_profile_id: this.messagingProfileId } : {}) }),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`Telnyx send failed with ${res.status}: ${body.slice(0, 300)}`);
    const j = JSON.parse(body) as { data?: { id?: string } };
    return { providerId: j.data?.id ?? "" };
  }

  parseInbound(rawBody: string, headers: Record<string, string | string[] | undefined>): InboundSms | null {
    const sig = header(headers, "telnyx-signature-ed25519");
    const ts = header(headers, "telnyx-timestamp");
    if (!sig || !ts) throw new WebhookAuthError("missing Telnyx signature headers");
    const age = Math.abs(Date.now() / 1000 - Number(ts));
    if (!Number.isFinite(age) || age > this.maxSkewSeconds) throw new WebhookAuthError("stale Telnyx webhook");
    const ok = verify(null, Buffer.from(`${ts}|${rawBody}`), this.publicKey, Buffer.from(sig, "base64"));
    if (!ok) throw new WebhookAuthError("bad Telnyx signature");

    const j = JSON.parse(rawBody) as {
      data?: {
        event_type?: string;
        payload?: {
          id?: string;
          from?: { phone_number?: string };
          to?: Array<{ phone_number?: string }>;
          text?: string;
          media?: Array<{ url: string; content_type?: string; size?: number }>;
        };
      };
    };
    if (j.data?.event_type !== "message.received" || !j.data.payload) return null;
    const p = j.data.payload;
    return {
      providerId: p.id ?? "",
      from: p.from?.phone_number ?? "",
      to: p.to?.[0]?.phone_number ?? "",
      text: p.text ?? "",
      media: (p.media ?? []).map((m) => ({ url: m.url, contentType: m.content_type, size: m.size })),
    };
  }

  async downloadMedia(url: string) {
    // Telnyx inbound media links are short-lived and public; refuse anything else.
    const u = new URL(url);
    if (u.protocol !== "https:") throw new Error("Refusing non-HTTPS media URL");
    const res = await this.fetchImpl(url);
    if (!res.ok) throw new Error(`Media download failed with ${res.status}`);
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > 8 * 1024 * 1024) throw new Error("Media too large");
    return { data: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? undefined };
  }
}

function header(h: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}
