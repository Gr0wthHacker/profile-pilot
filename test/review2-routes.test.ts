import { describe, expect, it } from "vitest";
import { hmac } from "../src/lib/crypto.js";
import { buildServer } from "../src/web/server.js";
import { csrfToken } from "../src/web/session.js";
import { createActiveAccount, createTestEnv } from "./helpers.js";

/** Every address the app answers on, read from the server itself so a new one is covered too. */
function routesOf(tree: string): Array<{ method: "GET" | "POST"; path: string }> {
  const out: Array<{ method: "GET" | "POST"; path: string }> = [];
  const parts: string[] = [];
  for (const line of tree.split("\n")) {
    const m = /^([│ ]*)[├└]── (\S*)(?: \(([A-Z, ]+)\))?/.exec(line);
    if (!m) continue;
    parts.length = Math.floor(m[1]!.length / 4);
    parts.push(m[2]!);
    for (const method of (m[3] ?? "").split(", ")) if (method === "GET" || method === "POST") out.push({ method, path: parts.join("") });
  }
  return out;
}

const FORM = { "content-type": "application/x-www-form-urlencoded" };
const JSON_TYPE = { "content-type": "application/json" };
const pubsub = (data: unknown) => JSON.stringify({ message: { data: typeof data === "string" ? Buffer.from(data).toString("base64") : data, messageId: "m1" } });

describe("nonsense sent to every address", () => {
  it("is refused or ignored, never an internal error or a page-the-operator alert", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: "founder@example.com", CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15125550100", POSTMARK_WEBHOOK_SECRET: "a-long-enough-secret" });
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls', voice_number = '+15125550177'`);
    const app = await buildServer(t.ctx);
    await app.ready();
    const session = `${a.id}.${a.session_version}.${Math.floor(t.clock.now().getTime() / 1000) + 3600}`;
    const cookie = `__Host-pp_session=${session}.${hmac(t.ctx.sessionSecret, `session:${session}`)}`;
    const token = csrfToken(t.ctx, a.id, a.session_version);
    const bodies: Array<[string | undefined, Record<string, string>]> = [
      [undefined, {}],
      ["csrf=a&csrf=b&email=x&email=y&t=1&t=2", FORM],
      [`csrf=${token}&mobile=%00&email=%00&name=%00&timezone=nowhere&location=x&plan=x&days=1e9`, FORM],
      ["__proto__[x]=1&constructor=1&toString=1", FORM],
      ["null", JSON_TYPE],
      ["{", JSON_TYPE],
      ["hello", { "content-type": "text/plain" }],
      ...["null", "[]", '"x"', '{"type":"NEW_REVIEW","review":5}', '{"type":"GOOGLE_UPDATE","location":""}', 5].map((d): [string, Record<string, string>] => [pubsub(d), JSON_TYPE]),
    ];
    const routes = routesOf(app.printRoutes({ commonPrefix: false }));
    expect(routes.length).toBeGreaterThan(55);
    const problems: string[] = [];
    // Signing out and closing the account would end the session the rest of this uses. The mock voice webhook isn't the live parser.
    const leaveOut = new Set(["POST /logout", "POST /account/cancel", "POST /webhooks/telnyx-voice", "GET /workerz"]);
    for (const { method, path } of routes) {
      if (leaveOut.has(`${method} ${path}`)) continue;
      for (const id of path.includes(":") ? ["x", "%00", a.id] : [""]) {
        const url = path.replace(/:\w+/g, id) + (method === "GET" ? "?t=%00&t=2&state=%00&next=//evil.example&before=zz&q=%00&error[]=1" : "");
        for (const [payload, type] of method === "GET" ? [[undefined, {}] as const] : bodies) {
          for (const signedIn of [cookie, ""]) {
            const auth = path === "/webhooks/postmark" ? `Basic ${Buffer.from("postmark:a-long-enough-secret").toString("base64")}` : `Bearer ${t.ctx.config.PUBSUB_MOCK_TOKEN}`;
            const headers = { ...type, cookie: signedIn, ...(path.startsWith("/webhooks/") ? { authorization: auth, "x-mock-signature": "ok", "stripe-signature": "ok" } : {}) };
            const res = await app.inject({ method, url, payload, headers });
            if (res.statusCode >= 500) problems.push(`${method} ${url} ${payload ?? ""}: ${res.statusCode}`);
            if (/^(?:https?:)?\/\/evil/.test(String(res.headers.location ?? ""))) problems.push(`${url} leads off the site`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
    expect(t.mocks.alerts.sent.filter((x) => x.title === "a page or webhook failed")).toEqual([]);
  });
});
