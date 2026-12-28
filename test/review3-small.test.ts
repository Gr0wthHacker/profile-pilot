import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { safeMessage } from "../src/lib/error-report.js";
import { redact } from "../src/lib/redact.js";
import { isLooseYes, isYes } from "../src/lib/replies.js";
import { drain } from "../src/queue/worker.js";
import { draftForReview, promptNext } from "../src/services/reviews.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, ownerTexts, type TestEnv } from "./helpers.js";

const open: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of open.splice(0)) await a.close();
});

/** A browser with a cookie jar. */
async function browser(t: TestEnv) {
  const app = await buildServer(t.ctx);
  open.push(app);
  const jar = new Map<string, string>();
  const go = async (method: "GET" | "POST", url: string, form?: Record<string, string>) => {
    const r = await app.inject({
      method,
      url,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(form ? { payload: new URLSearchParams(form).toString() } : {}),
    });
    for (const c of r.cookies) c.maxAge === 0 ? jar.delete(c.name) : jar.set(c.name, c.value);
    return r;
  };
  return { go, jar };
}
const token = (body: string) => /name="form_token" value="([^"]+)"/.exec(body)![1]!;

describe("a yes in Spanish", () => {
  it.each(["Sí", "sí", "si", "SI", "Si.", "¡Sí!", "si\u0301", "Sí 👍", "sí, gracias", "Si por favor", "si, publícalo", "Sí, está bien", "si si"])("%s", (x) => {
    expect(isYes(x)).toBe(true);
    expect(isLooseYes(x)).toBe(false);
  });
  it.each(["Si necesita algo más, llámenos", "Sí señor, fue un placer", "si no", "sin", "Sid", "si, pero quita el precio", "Se", "Si vous voulez", "Sí, publícalo mañana", "siempre a la orden", "Si claro que no"])("not: %s", (x) => expect(isYes(x)).toBe(false));

  it("posts the draft, and a reply that opens with the word is read back instead", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const ask = async (name: string) => {
      const review = t.mocks.google.addReview({ reviewerName: name, starRating: 5, comment: "Muy buen trabajo" });
      await draftForReview(t.ctx, a, review, "x");
      await promptNext(t.ctx, a.id);
      await drain(t.ctx);
      t.clock.advance(10 * 60_000);
    };
    await ask("Ana Ruiz");
    await ownerTexts(t, "Sí");
    expect(t.mocks.google.replies).toHaveLength(1);
    await ask("Luis Paz");
    await ownerTexts(t, "Si necesita algo más, llámenos");
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(t.mocks.sms.sent.at(-1)!.text).toContain("I'll post this as your reply");
  });
});

describe("an invite link", () => {
  it.each(["/start?invite=PLUMB-7", "/?invite=PLUMB-7", "/pricing?invite=PLUMB-7"])("still fills in the code after a look around: %s", async (link) => {
    const t = await createTestEnv({ SIGNUP_INVITE_CODE: "PLUMB-7" });
    const b = await browser(t);
    const first = await b.go("GET", link);
    expect(first.headers["cache-control"]).toContain("private");
    await b.go("GET", "/how-it-works");
    const page = (await b.go("GET", "/start")).body;
    expect(page).toMatch(/id="invite"[^>]*value="PLUMB-7"/);
    const r = await b.go("POST", "/signup", { form_token: token(page), owner_name: "Maria Rivera", mobile: "(512) 555-0142", email: "maria@example.com", invite: "PLUMB-7" });
    expect(r.statusCode).toBe(200);
  });

  it("sets nothing when sign-up is open, and pages without a code stay the same for everyone", async () => {
    const free = await browser(await createTestEnv());
    await free.go("GET", "/pricing?invite=X");
    await free.go("GET", "/start?invite=X");
    expect([...free.jar.keys()].filter((k) => k.includes("invite"))).toEqual([]);
    const b = await browser(await createTestEnv({ SIGNUP_INVITE_CODE: "PLUMB-7" }));
    const r = await b.go("GET", "/pricing");
    expect(r.headers["cache-control"]).toBe("public, max-age=300");
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect((await b.go("GET", "/privacy")).body).toContain("one remembers your invite if a link brought you one");
  });
});

describe("the time zone at sign-up", () => {
  const zoneOf = async (mobile: string, timezone?: string) => {
    const t = await createTestEnv();
    const b = await browser(t);
    const page = (await b.go("GET", "/start")).body;
    const r = await b.go("POST", "/signup", { form_token: token(page), owner_name: "Maria Rivera", mobile, email: "maria@example.com", ...(timezone === undefined ? {} : { timezone }) });
    expect(r.statusCode).toBe(200);
    return (await t.ctx.db.query<{ timezone: string }>(`SELECT timezone FROM accounts`)).rows[0]!.timezone;
  };
  it("comes from the area code when the browser doesn't say, hides it or is abroad", async () => {
    expect(await zoneOf("(512) 555-0142", "")).toBe("America/Chicago");
    expect(await zoneOf("(415) 555-0142")).toBe("America/Los_Angeles");
    expect(await zoneOf("(602) 555-0142", "UTC")).toBe("America/Phoenix");
    expect(await zoneOf("(808) 555-0142", "Europe/Madrid")).toBe("Pacific/Honolulu");
    expect(await zoneOf("(212) 555-0142", "nonsense")).toBe("America/New_York");
  });
  it("is the browser's when that is in the US", async () => {
    expect(await zoneOf("(212) 555-0142", "America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(await zoneOf("(212) 555-0142", "America/Indiana/Indianapolis")).toBe("America/Indiana/Indianapolis");
  });
});

describe("the printed cards", () => {
  it("a very long business name gets smaller print and an end", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const b = await browser(t);
    const { hmac } = await import("../src/lib/crypto.js");
    const value = `${a.id}.${a.session_version}.${Date.now() + 3600_000}`;
    b.jar.set("__Host-pp_session", `${value}.${hmac(t.ctx.sessionSecret, `session:${value}`)}`);
    const page = async (title: string) => {
      await t.ctx.db.query(`UPDATE accounts SET google_location_title = $1`, [title]);
      return (await b.go("GET", "/card")).body;
    };
    expect(await page("Rivera Plumbing")).toContain('class="sheet s-card"');
    expect(await page("Rivera and Daughters Plumbing, Heating and Cooling")).toContain('class="sheet s-card long"');
    const huge = await page(`Rivera ${"Plumbing Heating Cooling Drains ".repeat(8)}`);
    expect(huge).toContain('class="sheet s-card longer"');
    expect(/<b>([^<]+)<\/b>/.exec(huge)![1]!.length).toBeLessThanOrEqual(150);
  });
});

describe("what leaves us in an error", () => {
  it("has no address in it, whatever letters it is written in, and nothing from a link's query", () => {
    expect(redact("Invalid To address: rené@exämple.com")).toBe("Invalid To address: [email]");
    expect(redact("GET /x?access_token=ya29.abcdef&client_secret=shh12345 refused")).toBe("GET /x?access_token=[hidden]&client_secret=[hidden] refused");
    expect(safeMessage("Got nothing from https://api.example.com/v4/find?name=Maria+Rivera in time")).toBe("Got nothing from https://api.example.com/v4/find in time");
  });
});
