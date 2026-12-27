import { RetryAfterError, retryAfterMs, withTimeout } from "../lib/http.js";
import { type EmailAdapter, SendRejectedError } from "./types.js";

/** Postmark's ErrorCode for an address it won't send to: 406 bounced, complained or was suppressed; 300 isn't valid. */
const DEAD_ADDRESS = new Set([300, 406]);

/** Postmark transactional email. Plain text only: every email is a copy of a text or the Monday summary. */
export class PostmarkEmail implements EmailAdapter {
  constructor(
    private serverToken: string,
    private from: string,
    private fetchImpl: typeof fetch = withTimeout(fetch),
  ) {}

  async send({ to, subject, text }: { to: string; subject: string; text: string }) {
    const res = await this.fetchImpl("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: { "x-postmark-server-token": this.serverToken, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ From: this.from, To: to, Subject: subject, TextBody: text, MessageStream: "outbound" }),
    });
    const body = await res.text();
    if (res.ok) return { providerId: (JSON.parse(body) as { MessageID?: string }).MessageID };
    if (res.status === 429) throw new RetryAfterError("Postmark rate limit", retryAfterMs(res.headers.get("retry-after")));
    const code = errorCode(body);
    // 300 also covers a bad From or body, so it only counts as the recipient's address when Postmark says so.
    if (DEAD_ADDRESS.has(code ?? -1) && (code === 406 || /'To'|invalid.*(email|address)/i.test(body)) && !/'From'/i.test(body)) {
      throw new SendRejectedError(`Postmark won't send to this address: ${code}`, "bad_address", String(code));
    }
    throw new Error(`Postmark send failed with ${res.status}: ${body.slice(0, 300)}`);
  }
}

function errorCode(body: string): number | undefined {
  try {
    return (JSON.parse(body) as { ErrorCode?: number }).ErrorCode;
  } catch {
    return undefined;
  }
}

/** What a Postmark webhook tells us about an address: it is dead, or it works again. Null for anything that changes nothing. */
export type AddressEvent = { address: string; dead: true; reason: "bounce" | "complaint" } | { address: string; dead: false };

export function parsePostmarkEvent(body: unknown): AddressEvent | null {
  const b = (body ?? {}) as { RecordType?: string; Email?: string; Recipient?: string; Inactive?: boolean; SuppressSending?: boolean; SuppressionReason?: string };
  if (b.RecordType === "SpamComplaint" && b.Email) return { address: b.Email, dead: true, reason: "complaint" };
  // A soft bounce (full mailbox, server down) leaves the address active, and Postmark tries it again next time.
  if (b.RecordType === "Bounce" && b.Email && b.Inactive) return { address: b.Email, dead: true, reason: "bounce" };
  if (b.RecordType === "SubscriptionChange" && b.Recipient) {
    if (!b.SuppressSending) return { address: b.Recipient, dead: false };
    return { address: b.Recipient, dead: true, reason: b.SuppressionReason === "HardBounce" ? "bounce" : "complaint" };
  }
  return null;
}
