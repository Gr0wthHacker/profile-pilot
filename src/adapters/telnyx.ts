import { readCapped, RetryAfterError, retryAfterMs, withTimeout } from "../lib/http.js";
import { signedByTelnyx, telnyxKeys } from "../lib/telnyx-signature.js";
import type { InboundSms, SmsAdapter, SmsEvent, TextFailure } from "./types.js";
import { SendRejectedError, WebhookAuthError } from "./types.js";

/**
 * Telnyx's messaging error codes (developers.telnyx.com, "error codes", checked Dec 2026), the same whether the
 * send is refused at once or a receipt reports it later. A code we don't know counts as "carrier": worth a retry.
 */
const REASONS: Record<string, TextFailure> = {
  // The owner texted STOP: Telnyx blocks the number on our whole messaging profile until they text START or UNSTOP.
  "40300": "blocked",
  // Landline, switched off for texts, or not a number.
  "40001": "bad_number",
  "40012": "bad_number",
  "40309": "bad_number",
  "40310": "bad_number",
  "40319": "bad_number",
  // This one message.
  "40009": "content",
  "40302": "content",
  "40316": "content",
  "40322": "content",
  // Our number, campaign, profile or balance: every text is failing.
  "40003": "sender",
  "40010": "sender",
  "40013": "sender",
  "40015": "sender",
  "40019": "sender",
  "40100": "sender",
  "40305": "sender",
  "40311": "sender",
  "40312": "sender",
  "40313": "sender",
  "40314": "sender",
  "40315": "sender",
  "40321": "sender",
  "40329": "sender",
  "40330": "sender",
  "40331": "sender",
  "40333": "sender",
};
/** Over a rate limit, or a queue is full: the same text will go a little later. */
const SLOW_DOWN = new Set(["40011", "40014", "40016", "40018", "40318"]);

export function textFailureReason(code: string | undefined): TextFailure {
  return REASONS[code ?? ""] ?? "carrier";
}

type TelnyxError = { code?: string | number; title?: string; detail?: string };

function firstError(body: string): { code?: string; title?: string } {
  try {
    const e = (JSON.parse(body) as { errors?: TelnyxError[] }).errors?.[0];
    return { code: e?.code === undefined ? undefined : String(e.code), title: e?.title };
  } catch {
    return {};
  }
}

/**
 * Telnyx Messaging (v2). One shared texting line (or a few) for all owners;
 * inbound texts are matched to accounts by the owner's own mobile number.
 */
export class TelnyxSms implements SmsAdapter {
  private publicKeys;

  constructor(
    private apiKey: string,
    publicKeyBase64: string,
    private messagingProfileId?: string,
    private fetchImpl: typeof fetch = withTimeout(fetch),
    private maxSkewSeconds = 300,
    /** Host suffixes inbound media may come from. VERIFY against a live MMS webhook. */
    private mediaHosts: string[] = [".telnyx.com", ".amazonaws.com"],
  ) {
    this.publicKeys = telnyxKeys(publicKeyBase64);
  }

  async send({ from, to, text }: { from: string; to: string; text: string }) {
    const res = await this.fetchImpl("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to, text, ...(this.messagingProfileId ? { messaging_profile_id: this.messagingProfileId } : {}) }),
    });
    const body = await res.text();
    if (!res.ok) {
      const { code, title } = firstError(body);
      if (res.status === 429 || (code && SLOW_DOWN.has(code))) throw new RetryAfterError(`Telnyx rate limit ${code ?? ""}`.trim(), retryAfterMs(res.headers.get("retry-after")));
      const reason = textFailureReason(code);
      // Telnyx's detail quotes both phone numbers; the code and title say as much.
      const message = `Telnyx refused the text: ${code ?? res.status} ${title ?? ""}`.trim();
      if (reason !== "carrier") throw new SendRejectedError(message, reason, code);
      throw new Error(code ? message : `Telnyx send failed with ${res.status}: ${body.slice(0, 300)}`);
    }
    const j = JSON.parse(body) as { data?: { id?: string } };
    return { providerId: j.data?.id ?? "" };
  }

  parseInbound(rawBody: string, headers: Record<string, string | string[] | undefined>): InboundSms | null {
    const e = this.parseWebhook(rawBody, headers);
    return e.type === "inbound" ? e.sms : null;
  }

  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): SmsEvent {
    const sig = header(headers, "telnyx-signature-ed25519");
    const ts = header(headers, "telnyx-timestamp");
    if (!sig || !ts) throw new WebhookAuthError("missing Telnyx signature headers");
    const age = Math.abs(Date.now() / 1000 - Number(ts));
    if (!Number.isFinite(age) || age > this.maxSkewSeconds) throw new WebhookAuthError("stale Telnyx webhook");
    if (!signedByTelnyx(this.publicKeys, ts, rawBody, sig)) throw new WebhookAuthError("bad Telnyx signature");

    const j = JSON.parse(rawBody) as {
      data?: {
        event_type?: string;
        payload?: {
          id?: string;
          from?: { phone_number?: string };
          to?: Array<{ phone_number?: string; status?: string }>;
          errors?: TelnyxError[];
          text?: string;
          media?: Array<{ url: string; content_type?: string; size?: number }>;
        };
      };
    };
    const p = j.data?.payload;
    if (!p) return { type: "ignored" };
    // message.sent only says a carrier took it. message.finalized is the last word on it.
    if (j.data?.event_type === "message.finalized") return receipt(p.id, p.to?.[0]?.status, p.errors?.[0]);
    if (j.data?.event_type !== "message.received") return { type: "ignored" };
    const sms = {
      providerId: p.id ?? "",
      from: p.from?.phone_number ?? "",
      to: p.to?.[0]?.phone_number ?? "",
      text: p.text ?? "",
      media: (p.media ?? []).map((m) => ({ url: m.url, contentType: m.content_type, size: m.size })),
    };
    return { type: "inbound", sms };
  }

  /**
   * A photo an owner texted us. Telnyx's guide wants our key for its own media links ("Media URLs require
   * authentication", developers.telnyx.com receive-message, checked Dec 2026), while links to a storage bucket are
   * signed already and are refused with a key on top. So the key goes to Telnyx's own hosts and nowhere else. One
   * redirect is followed, and only to a host on the same short list. Never buffers more than Google's photo limit.
   */
  async downloadMedia(url: string) {
    let res = await this.fetchMedia(url);
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      await res.body?.cancel();
      if (!next) throw new Error("Media link redirects nowhere");
      res = await this.fetchMedia(new URL(next, url).toString());
      if (res.status >= 300 && res.status < 400) throw new Error("Refusing a second redirect for a media URL");
    }
    if (!res.ok) throw new Error(`Media download failed with ${res.status}`);
    const data = await readCapped(res, MAX_MEDIA_BYTES);
    return { data, contentType: res.headers.get("content-type") ?? undefined };
  }

  private fetchMedia(url: string): Promise<Response> {
    assertMediaUrl(url, this.mediaHosts);
    const ours = new URL(url).hostname.toLowerCase().endsWith(".telnyx.com");
    return this.fetchImpl(url, { redirect: "manual", ...(ours ? { headers: { authorization: `Bearer ${this.apiKey}` } } : {}) });
  }
}

function receipt(id: string | undefined, status: string | undefined, error: TelnyxError | undefined): SmsEvent {
  if (!id) return { type: "ignored" };
  if (status === "delivered") return { type: "receipt", receipt: { providerId: id, status: "delivered" } };
  if (status === "sending_failed" || status === "delivery_failed") {
    const code = error?.code === undefined ? undefined : String(error.code);
    return { type: "receipt", receipt: { providerId: id, status: "failed", code, detail: error?.title, reason: textFailureReason(code) } };
  }
  if (status === "delivery_unconfirmed") return { type: "receipt", receipt: { providerId: id, status: "unconfirmed" } };
  return { type: "ignored" };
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
