import { formatLogLine } from "../context.js";
import { withTimeout } from "../lib/http.js";
import { redact } from "../lib/redact.js";
import type { AlertAdapter, EmailAdapter } from "./types.js";

type Alert = { title: string; detail?: Record<string, unknown> };

/** The detail lines, and the console page to open: the reader is on a phone and has only the alert to go by. */
function alertLines({ detail }: Alert, consoleUrl?: string): string[] {
  const lines = Object.entries(detail ?? {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${redact(String(v)).slice(0, 300)}`);
  const id = String(detail?.accountId ?? "");
  const page = /^[0-9a-f-]{36}$/.test(id) ? `/customers/${id}` : detail?.jobId ? "/jobs" : "";
  return consoleUrl ? [...lines, `Open: ${consoleUrl}${page}`] : lines;
}

/**
 * Posts alerts to a Slack-style incoming webhook ({"text": ...}). No account ids beyond our own
 * uuids and no customer content go in an alert: just what failed and where to look.
 */
export class WebhookAlerts implements AlertAdapter {
  constructor(
    private url: string,
    private fetchImpl: typeof fetch = withTimeout(fetch, 10_000),
    private consoleUrl?: string,
  ) {}

  async send(alert: Alert) {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: [`Profile Pilot: ${alert.title}`, ...alertLines(alert, this.consoleUrl)].join("\n") }),
    });
    if (!res.ok) throw new Error(`Alert webhook failed with ${res.status}`);
  }
}

/** To the operators' inboxes: all there is without a webhook, and the second way when the webhook doesn't take it. */
export class EmailAlerts implements AlertAdapter {
  constructor(
    private email: Pick<EmailAdapter, "send">,
    private to: string[],
    private consoleUrl?: string,
  ) {}

  async send(alert: Alert) {
    const mail = {
      subject: `Profile Pilot alert: ${alert.title}`.slice(0, 200),
      text: [alert.title, "", ...alertLines(alert, this.consoleUrl), "", "What it means and what to do is in RUNBOOK.md, under the same title."].join("\n"),
    };
    const sent = await Promise.allSettled(this.to.map((to) => this.email.send({ to, ...mail })));
    const failed = sent.find((r) => r.status === "rejected");
    if (failed && sent.every((r) => r.status === "rejected")) throw failed.reason; // one inbox that got it is enough
  }
}

/** Each way in turn, until one takes it. */
export class FirstThatWorks implements AlertAdapter {
  constructor(private ways: AlertAdapter[]) {}

  async send(alert: Alert) {
    let last: unknown;
    for (const way of this.ways) {
      try {
        return await way.send(alert);
      } catch (e) {
        last = e;
      }
    }
    throw last;
  }
}

/** With no webhook and no operator's inbox, alerts go to the error log only. */
export class LogAlerts implements AlertAdapter {
  constructor(private log: (msg: string, extra?: Record<string, unknown>) => void = (m, e) => console.error(formatLogLine("error", m, { alert: true, ...e }))) {}
  async send({ title, detail }: Alert) {
    this.log(title, detail);
  }
}
