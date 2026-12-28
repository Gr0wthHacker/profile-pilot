import { describe, expect, it } from "vitest";
import { EmailAlerts, FirstThatWorks, LogAlerts, WebhookAlerts } from "../src/adapters/alerts.js";
import { alertAdapter } from "../src/adapters/index.js";
import { MockEmail } from "../src/adapters/mocks.js";
import { SendRejectedError } from "../src/adapters/types.js";
import { loadConfig } from "../src/config.js";
import { enqueue } from "../src/queue/queue.js";
import { drain } from "../src/queue/worker.js";
import { goodEnv } from "./preflight-world.js";
import { createTestEnv } from "./helpers.js";

/** Does a person hear about it? Without a webhook, or with one that is down, alerts used to end in a log nobody reads. */

const ACCOUNT = "3f0d3c1e-1111-4222-8333-444455556666";
const CONSOLE = "https://pilot.test/ops";

describe("where an alert goes", () => {
  const config = (more: Record<string, string> = {}) => loadConfig({ ...goodEnv(), DATABASE_URL: "postgres://u:p@h/d", ...more });

  it("goes by email when there is no webhook", async () => {
    const email = new MockEmail();
    await alertAdapter(config({ ALERT_WEBHOOK_URL: "", OPERATOR_EMAILS: "a@pilot-shop.net, b@pilot-shop.net" }), email).send({ title: "queue far behind", detail: { waiting: 12 } });
    expect(email.sent.map((m) => m.to)).toEqual(["a@pilot-shop.net", "b@pilot-shop.net"]);
    expect(email.sent[0]).toMatchObject({ subject: "Profile Pilot alert: queue far behind" });
    expect(email.sent[0]!.text).toContain("waiting: 12");
    expect(email.sent[0]!.text).toContain("RUNBOOK.md");
  });

  it("goes by email when the webhook doesn't take it, and only then", async () => {
    const email = new MockEmail();
    let status = 200;
    const hook = new WebhookAlerts("https://hooks.test/x", (async () => new Response("", { status })) as typeof fetch, CONSOLE);
    const both = new FirstThatWorks([hook, new EmailAlerts(email, ["a@pilot-shop.net"], CONSOLE)]);
    await both.send({ title: "x" });
    expect(email.sent).toHaveLength(0);
    status = 404; // the Slack app was removed
    await both.send({ title: "x" });
    expect(email.sent).toHaveLength(1);
  });

  it("fails out loud when no way works, so the caller logs it and tries again next time", async () => {
    const down = { send: async () => Promise.reject(new Error("down")) };
    await expect(new FirstThatWorks([down, new EmailAlerts(down, ["a@pilot-shop.net"])]).send({ title: "x" })).rejects.toThrow("down");
    // One of two inboxes is enough.
    let n = 0;
    const half = { send: async () => (n++ ? Promise.reject(new Error("down")) : {}) };
    await new EmailAlerts(half, ["a@pilot-shop.net", "b@pilot-shop.net"]).send({ title: "x" });
  });

  it("only logs on a developer's computer", () => {
    expect(alertAdapter(loadConfig({ OPERATOR_EMAILS: "a@pilot-shop.net" }), new MockEmail())).toBeInstanceOf(LogAlerts);
  });

  it("links to the page that deals with it, and leaves phone numbers out", async () => {
    const said: string[] = [];
    const hook = new WebhookAlerts("https://hooks.test/x", (async (_u: unknown, init?: RequestInit) => (said.push((JSON.parse(String(init!.body)) as { text: string }).text), new Response(""))) as typeof fetch, CONSOLE);
    await hook.send({ title: "card dispute", detail: { accountId: ACCOUNT, error: "for +15125550142" } });
    await hook.send({ title: "job x gave up", detail: { jobId: "1" } });
    await hook.send({ title: "queue far behind" });
    expect(said[0]).toContain(`Open: ${CONSOLE}/customers/${ACCOUNT}`);
    expect(said[0]).not.toContain("5550142");
    expect(said[1]).toContain(`Open: ${CONSOLE}/jobs`);
    expect(said[2]).toMatch(/Open: https:\/\/pilot\.test\/ops$/);
  });
});

describe("a morning email that can't be sent", () => {
  it("alerts, because no email means all clear to its reader, also when their own address is the one refused", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: "founder@example.com" });
    t.clock.advance(5 * 86400_000); // a Monday, so there is something to send
    const day = "2026-12-07";
    t.mocks.email.send = async () => {
      throw new SendRejectedError("Postmark won't send to this address: 406", "bad_address", "406");
    };
    await enqueue(t.ctx, "ops.digest", { day, to: "founder@example.com" });
    await drain(t.ctx);
    expect(t.mocks.alerts.sent.map((a) => a.title)).toEqual(["job ops.digest gave up"]);
  });
});
