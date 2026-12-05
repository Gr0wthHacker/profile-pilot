import { withTimeout } from "../lib/http.js";
import type { EmailAdapter } from "./types.js";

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
    if (!res.ok) throw new Error(`Postmark send failed with ${res.status}: ${body.slice(0, 300)}`);
    return { providerId: (JSON.parse(body) as { MessageID?: string }).MessageID };
  }
}
