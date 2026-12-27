import { formatLogLine } from "../context.js";
import { withTimeout } from "../lib/http.js";
import { redact } from "../lib/redact.js";
import type { AlertAdapter } from "./types.js";

/**
 * Posts alerts to a Slack-style incoming webhook ({"text": ...}). No account ids beyond our own
 * uuids and no customer content go in an alert: just what failed and where to look.
 */
export class WebhookAlerts implements AlertAdapter {
  constructor(
    private url: string,
    private fetchImpl: typeof fetch = withTimeout(fetch, 10_000),
  ) {}

  async send({ title, detail }: { title: string; detail?: Record<string, unknown> }) {
    const lines = Object.entries(detail ?? {}).map(([k, v]) => `${k}: ${redact(String(v)).slice(0, 300)}`);
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: [`Profile Pilot: ${title}`, ...lines].join("\n") }),
    });
    if (!res.ok) throw new Error(`Alert webhook failed with ${res.status}`);
  }
}

/** Without ALERT_WEBHOOK_URL, alerts go to the error log only. */
export class LogAlerts implements AlertAdapter {
  constructor(private log: (msg: string, extra?: Record<string, unknown>) => void = (m, e) => console.error(formatLogLine("error", m, { alert: true, ...e }))) {}
  async send({ title, detail }: { title: string; detail?: Record<string, unknown> }) {
    this.log(title, detail);
  }
}
