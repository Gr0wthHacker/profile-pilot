import { describe, expect, it } from "vitest";
import { DAY } from "../src/lib/time.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { buildServer } from "../src/web/server.js";
import { createTestEnv, drain, textsTo } from "./helpers.js";

type App = Awaited<ReturnType<typeof buildServer>>;

function browser(app: App) {
  const jar = new Map<string, string>();
  const go = async (method: "GET" | "POST", url: string, payload?: Record<string, string>) => {
    const res = await app.inject({
      method,
      url,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(payload ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      payload: payload ? new URLSearchParams(payload).toString() : undefined,
    });
    for (const c of ([] as string[]).concat((res.headers["set-cookie"] as string | string[] | undefined) ?? [])) {
      const [k, v] = (c.split(";")[0] ?? "").split("=");
      if (k) jar.set(k, v ?? "");
    }
    return res;
  };
  const follow = async (url: string) => {
    let res = await go("GET", url);
    for (let i = 0; i < 10 && res.statusCode >= 300 && res.statusCode < 400; i++) {
      const loc = String(res.headers.location);
      res = await go("GET", loc.startsWith("http") ? new URL(loc).pathname + new URL(loc).search : loc);
    }
    return res;
  };
  return { go, follow };
}

const field = (body: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(body)?.[1] ?? "";

describe("audit: each onboarding step needs the ones before it", () => {
  it("without a card, a sign-up can connect Google, consent, make us text any number, and squat it forever", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const b = browser(app);
    const VICTIM = "+12145550123";
    const home = await b.go("GET", "/");
    await b.go("POST", "/signup", { form_token: field(home.body, "form_token"), owner_name: "X", mobile: VICTIM, email: "attacker@example.com", sms_consent: "yes" });

    // Skip /onboarding/billing entirely.
    await b.follow("/auth/google/start");
    const consent = await b.go("GET", "/onboarding/consent");
    await b.go("POST", "/onboarding/consent", { csrf: field(consent.body, "csrf"), consent: "yes" });
    await drain(t.ctx);

    const acct = await t.ctx.db.query<{ billing_status: string; id: string }>(`SELECT id, billing_status FROM accounts`);
    expect(acct.rows[0]!.billing_status).toBe("none");
    const smsSent = textsTo(t, VICTIM).length;

    // And the pending, card-less account is never purged, so the real owner of that number can't sign up.
    t.clock.advance(30 * DAY);
    await purgeExpired(t.ctx);
    const stillThere = await t.ctx.db.query(`SELECT 1 FROM accounts WHERE id = $1`, [acct.rows[0]!.id]);
    await app.close();

    expect({ smsSent, stillThere: stillThere.rowCount }).toEqual({ smsSent: 0, stillThere: 0 });
  });
});
