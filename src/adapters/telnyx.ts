import { createPublicKey, verify } from "node:crypto";
import { readCapped, RetryAfterError, retryAfterMs, withTimeout } from "../lib/http.js";
import type { InboundSms, SmsAdapter } from "./types.js";
import { OptedOutError, WebhookAuthError } from "./types.js";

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
    private fetchImpl: typeof fetch = withTimeout(fetch),
    private maxSkewSeconds = 300,
    /** Host suffixes inbound media may come from. VERIFY against a live MMS webhook. */
    private mediaHosts: string[] = [".telnyx.com", ".amazonaws.com"],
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
    if (res.status === 429) throw new RetryAfterError("Telnyx rate limit", retryAfterMs(res.headers.get("retry-after")));
    // 40300 "Blocked due to STOP message": Telnyx keeps its own opt-out list and no retry gets past it.
    if (!res.ok && /"code"\s*:\s*"?40300\b/.test(body)) throw new OptedOutError("Telnyx: this number opted out (40300)");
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
    // Telnyx inbound media links are short-lived and public. Only fetch them from Telnyx's own hosts,
    // never follow a redirect, and never buffer more than Google's photo limit.
    assertMediaUrl(url, this.mediaHosts);
    const res = await this.fetchImpl(url, { redirect: "manual" });
    if (res.status >= 300 && res.status < 400) throw new Error("Refusing redirected media URL");
    if (!res.ok) throw new Error(`Media download failed with ${res.status}`);
    const data = await readCapped(res, MAX_MEDIA_BYTES);
    return { data, contentType: res.headers.get("content-type") ?? undefined };
  }
}

export const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

export function assertMediaUrl(url: string, hostSuffixes: string[]): void {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("Refusing non-HTTPS media URL");
  if (u.username || u.password || (u.port && u.port !== "443")) throw new Error("Refusing unusual media URL");
  const host = u.hostname.toLowerCase();
  if (!hostSuffixes.some((s) => host.endsWith(s.toLowerCase()) || host === s.replace(/^\./, "").toLowerCase())) {
    throw new Error(`Refusing media URL on host ${host}`);
  }
}

function header(h: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}
