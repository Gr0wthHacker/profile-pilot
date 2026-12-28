import { describe, expect, it } from "vitest";
import { LiveGoogle } from "../src/adapters/google-live.js";
import { PostmarkEmail } from "../src/adapters/postmark.js";
import { sendTextsFailingEmail } from "../src/services/delivery.js";
import { assetUrl, siteAssets } from "../src/web/site/assets.js";
import { createActiveAccount, createTestEnv, drain, textsTo, type TestEnv } from "./helpers.js";
import { browser, field, plain, signIn, toTexting, useLink } from "./review1-web.js";

/** Every page and email an owner can reach: the next step is there, and nothing typed is lost. */

const token = (t: TestEnv) => decodeURIComponent(/resume\?t=(\S+)/.exec(t.mocks.email.sent.at(-1)!.text)![1]!);
const set = (t: TestEnv, sql: string) => t.ctx.db.query(`UPDATE accounts SET ${sql}`);

/** Signed up and in, with nothing else done. */
async function signedUp(t: TestEnv) {
  const b = await browser(t);
  const form = await b.go("GET", "/start");
  await b.go("POST", "/signup", { form_token: field(form.body, "form_token"), owner_name: "Maria Rivera", mobile: "(512) 555-0142", email: "maria@example.com", sms_consent: "yes" });
  await drain(t.ctx);
  return b;
}

describe("the emailed link", () => {
  it("opened again by someone already signed in takes them on instead of saying it expired", async () => {
    const t = await createTestEnv();
    const b = await signedUp(t);
    const used = token(t);
    await b.go("POST", "/resume", { t: used });
    expect((await b.go("GET", `/resume?t=${encodeURIComponent(used)}`)).headers.location).toBe("/onboarding");
    expect((await b.go("POST", "/resume", { t: used })).headers.location).toBe("/onboarding"); // Continue tapped twice
    // A spent link to another account of theirs says so, instead of quietly opening this one.
    expect((await b.go("GET", `/resume?t=${encodeURIComponent(used.replace(/^[^.]+/, "00000000-0000-4000-8000-000000000000"))}`)).statusCode).toBe(400);
    // On another device it is spent, and says how to get a new one.
    const other = await browser(t);
    const res = await other.go("GET", `/resume?t=${encodeURIComponent(used)}`);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('href="/login"');
    await other.close();
    await b.close();
  });

  it("the page after sign-up says back the email they typed, escaped", async () => {
    const t = await createTestEnv();
    const b = await browser(t);
    const form = await b.go("GET", "/start");
    const res = await b.go("POST", "/signup", { form_token: field(form.body, "form_token"), owner_name: "Maria", mobile: "(512) 555-0142", email: "maria<b>@exmaple.com" });
    expect(res.body).toContain("maria&lt;b&gt;@exmaple.com");
    await b.close();
  });
});

describe("setup pages", () => {
  it("send someone who is signed out to sign in, not to the home page", async () => {
    const t = await createTestEnv();
    const b = await browser(t);
    for (const url of ["/onboarding/billing", "/onboarding/location", "/onboarding/consent", "/auth/google/start"]) expect((await b.go("GET", url)).headers.location, url).toBe("/login");
    expect((await b.go("POST", "/onboarding/consent", {})).headers.location).toBe("/login");
    await b.close();
  });

  it("say who is signed in and let them out, from the first step on", async () => {
    const t = await createTestEnv();
    const b = await signedUp(t);
    await useLink(t, b);
    const page = await b.follow("/onboarding");
    expect(plain(page.body)).toContain("setting up as Maria Rivera, mobile (***) ***-0142");
    await b.go("POST", "/logout", { csrf: field(page.body, "csrf") });
    expect((await b.go("GET", "/onboarding")).headers.location).toBe("/login");
    await b.close();
  });

  it("a wrong number keeps what was typed, the tick and the focus", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    const page = await b.follow("/onboarding");
    const res = await b.go("POST", "/onboarding/mobile", { csrf: field(page.body, "csrf"), mobile: '512-555-01"', sms_consent: "yes" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('value="512-555-01&quot;" aria-invalid="true" aria-describedby="texting_error" autofocus');
    expect(res.body).toContain('id="texting_error">Please enter a US mobile number.');
    expect(res.body).toContain('name="sms_consent" value="yes" checked');
    expect(res.body).toContain("<title>Error: Check your phone");
    expect(textsTo(t)).toHaveLength(1);
    await b.close();
  });

  it("forgetting the permission box doesn't untick the optional one", async () => {
    const t = await createTestEnv();
    const b = await signedUp(t);
    await useLink(t, b);
    await b.follow("/onboarding/billing");
    const page = await b.follow("/auth/google/start");
    const res = await b.go("POST", "/onboarding/consent", { csrf: field(page.body, "csrf"), auto_reply: "yes" });
    expect(res.body).toContain('name="auto_reply" value="yes" checked');
    expect(res.body).toContain('name="consent" value="yes" required aria-invalid="true" aria-describedby="consent_error" autofocus');
    await b.close();
  });

  it("two profiles with the same name can be told apart", async () => {
    const t = await createTestEnv();
    t.mocks.google.locations = [
      { accountName: "accounts/1", locationId: "1", title: "Rivera Plumbing", address: "12 Main St, Austin" },
      { accountName: "accounts/1", locationId: "2", title: "Rivera Plumbing", websiteUri: "https://www.rivera.example/" },
    ];
    const b = await signedUp(t);
    await useLink(t, b);
    await b.follow("/onboarding/billing");
    const page = plain((await b.follow("/auth/google/start")).body);
    expect(page).toContain("12 Main St, Austin");
    expect(page).toContain("rivera.example");
    expect(page).not.toContain("https://www.rivera.example");
    await b.close();
  });

  it("asks Google for the address of each profile", async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(String(url));
      const body = String(url).includes("/v1/accounts?") ? { accounts: [{ name: "accounts/1" }] } : { locations: [{ name: "locations/9", title: "R", storefrontAddress: { addressLines: ["12 Main St"], locality: "Austin" } }, { name: "locations/8", title: "S" }] };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const g = new LiveGoogle("id", "secret", "topic", fake);
    expect((await g.listLocations("tok")).map((l) => l.address)).toEqual(["12 Main St, Austin", undefined]);
    expect(decodeURIComponent(urls[1]!)).toContain("storefrontAddress");
  });

  it("picking a profile while Google is down is a page with a way back, not a crash", async () => {
    const t = await createTestEnv();
    t.mocks.google.locations.push({ accountName: "accounts/1001", locationId: "2003", title: "Second" });
    const b = await signedUp(t);
    await useLink(t, b);
    await b.follow("/onboarding/billing");
    const page = await b.follow("/auth/google/start");
    t.mocks.google.listLocations = async () => {
      throw new Error("503");
    };
    const res = await b.go("POST", "/onboarding/location", { csrf: field(page.body, "csrf"), location: "accounts/1001|2003" });
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain('href="/onboarding/location"');
    await b.close();
  });
});

describe("Google sign-ins that go wrong", () => {
  const start = async (b: Awaited<ReturnType<typeof browser>>, url: string) => new URL(String((await b.go("GET", url)).headers.location), "https://pilot.test").searchParams.get("state")!;

  it("a refusal while connecting offers Connect Google again", async () => {
    const t = await createTestEnv();
    const b = await signedUp(t);
    await useLink(t, b);
    await b.follow("/onboarding/billing");
    const res = await b.go("GET", `/auth/google/callback?error=access_denied&state=${await start(b, "/auth/google/start")}`);
    expect(plain(res.body)).toContain("Google isn't connected");
    expect(res.body).toContain('href="/auth/google/start"');
    expect(res.body).not.toContain("Something went wrong");
    await b.close();
  });

  it("a refusal while signing in leads back to sign-in", async () => {
    const t = await createTestEnv();
    const b = await browser(t);
    const res = await b.go("GET", `/auth/google/callback?error=access_denied&state=${await start(b, "/login/google")}`);
    expect(res.body).toContain('href="/login"');
    expect(res.body).not.toContain('href="/auth/google/start"');
    await b.close();
  });

  it("an account with no profile hears which account that was and what to do", async () => {
    const t = await createTestEnv();
    t.mocks.google.locations = [];
    const b = await signedUp(t);
    await useLink(t, b);
    await b.follow("/onboarding/billing");
    const res = await b.follow("/auth/google/start");
    expect(plain(res.body)).toContain("owner@example.com doesn't manage any business profiles");
    expect(res.body).toContain("Use a different Google account");
    expect(res.body).toContain("https://www.google.com/business/");
    await b.close();
  });

  it("Google's answer arriving twice carries on with setup", async () => {
    const t = await createTestEnv();
    const b = await signedUp(t);
    await useLink(t, b);
    await b.follow("/onboarding/billing");
    await b.follow("/auth/google/start");
    expect((await b.go("GET", "/auth/google/callback?code=x&state=already-used")).headers.location).toBe("/onboarding");
    await b.close();
  });
});

describe("signed-in pages", () => {
  it("a reload of an address that only takes forms goes to the page the form is on", async () => {
    const t = await createTestEnv({ CALLS_TIER_ENABLED: "true" });
    const b = await browser(t);
    for (const [from, to] of [["/onboarding/mobile", "/onboarding"], ["/account/mobile", "/account"], ["/account/details", "/account"], ["/billing/portal", "/history"], ["/calls/test", "/calls/setup"]] as const) expect((await b.go("GET", from)).headers.location, from).toBe(to);
    await b.close();
  });

  it("a closing account sees only that it is closing", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const b = await signIn(t);
    await set(t, `status = 'cancelled'`);
    for (const url of ["/account", "/account/cancel", "/history", "/onboarding/location", "/auth/google/start"]) expect((await b.follow(url)).body, url).toContain("Your account is closing");
    await b.close();
  });

  it("the cancel page offers a download only where there is one", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    expect((await b.go("GET", "/account/cancel")).body).not.toContain("download it");
    await b.close();
  });

  it("history: a photo with no words, a text not sent yet, dated photos, and where older texts are", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const at = t.clock.now();
    const add = (dir: string, body: string, status: string, media: number, ago: number) =>
      t.ctx.db.query(`INSERT INTO messages (account_id, direction, kind, body, status, media_count, created_at) VALUES ($1, $2, 'info', $3, $4, $5, $6)`, [a.id, dir, body, status, media, new Date(at.getTime() - ago * 1000)]);
    await add("in", "", "logged", 1, 1);
    await add("out", "Held for the morning", "queued", 0, 2);
    await t.ctx.db.query(`INSERT INTO photos (account_id, status, caption, posted_at, created_at) VALUES ($1, 'posted', 'New heater', $2, $2)`, [a.id, new Date("2026-11-20T15:00:00Z")]);
    const b = await signIn(t);
    let page = await b.go("GET", "/history");
    expect(page.body).toContain('dir="auto">A photo</div>');
    expect(page.body).toMatch(/not sent yet<\/div><div class="text" dir="auto">Held/);
    expect(page.body).toContain("Nov 20, 10:00 AM");
    expect(page.body).not.toContain("your last 60 texts");
    for (let i = 0; i < 60; i++) await add("out", `n${i}`, "sent", 0, 10 + i);
    page = await b.go("GET", "/history");
    expect(page.body).toContain("your last 60 texts");
    expect(page.body.match(/class="text"/g)).toHaveLength(60);
    await b.close();
  });

  it("a crash says whose fault it is and who to write to", async () => {
    const t = await createTestEnv({ SUPPORT_EMAIL: "help@pilot.test" });
    await createActiveAccount(t);
    const b = await signIn(t);
    const q = t.ctx.db.query.bind(t.ctx.db);
    (t.ctx.db as { query: unknown }).query = async (sql: string, p?: unknown[]) => {
      if (/FROM photos/.test(sql)) throw new Error("connection reset");
      return q(sql, p);
    };
    const res = await b.go("GET", "/history");
    expect(res.statusCode).toBe(500);
    expect(res.body).toContain("help@pilot.test");
    expect(res.body).not.toContain("connection reset");
    await b.close();
  });

  it("every one of them loads the script that stops a form being sent twice", async () => {
    const t = await createTestEnv();
    const b = await browser(t);
    expect((await b.go("GET", "/login")).body).toContain(`<script src="${assetUrl("forms.js")}" defer>`);
    expect((await b.go("GET", assetUrl("forms.js"))).statusCode).toBe(200);
    await b.close();
  });
});

describe("forms.js", () => {
  /** Runs the real file against a stand-in page with one form and one copy button. */
  function run(clipboard: { writeText(s: string): Promise<void> } | undefined) {
    const on: Record<string, (e: { preventDefault(): void }) => unknown> = {};
    const timers: Array<() => void> = [];
    const form = { dataset: {} as Record<string, string>, addEventListener: (k: string, f: never) => (on[k] = f) };
    const button = { dataset: { copy: "**61*5125550188**20#" }, hidden: true, textContent: "Copy", addEventListener: (k: string, f: never) => (on[k] = f) };
    const document = { querySelectorAll: (s: string) => (s.startsWith("form") ? [form] : [button]) };
    const code = siteAssets().get("forms.js")!.body.toString();
    new Function("document", "navigator", "addEventListener", "setTimeout", code)(document, { clipboard }, (k: string, f: never) => (on[k] = f), (f: (x: unknown) => void, _ms: number, x: unknown) => timers.push(() => f(x)));
    const submit = () => {
      let stopped = false;
      on.submit!({ preventDefault: () => (stopped = true) });
      return stopped;
    };
    return { on, submit, timers, button };
  }

  it("sends once, and again after the back button or a while", () => {
    const p = run(undefined);
    expect([p.submit(), p.submit()]).toEqual([false, true]);
    p.on.pageshow!({ preventDefault: () => undefined });
    expect(p.submit()).toBe(false);
    p.timers.at(-1)!();
    expect(p.submit()).toBe(false);
    expect(p.button.hidden).toBe(true); // no clipboard: no button that does nothing
  });

  it("copies a code", async () => {
    let copied = "";
    const p = run({ writeText: async (s) => void (copied = s) });
    expect(p.button.hidden).toBe(false);
    await p.on.click!({ preventDefault: () => undefined });
    expect([copied, p.button.textContent]).toEqual(["**61*5125550188**20#", "Copied"]);
  });
});

describe("missed-call pages", () => {
  const calls = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };

  it("someone on Pilot finds the plan, its price and the button to switch", async () => {
    const t = await createTestEnv(calls);
    await createActiveAccount(t);
    const b = await signIn(t);
    expect((await b.go("GET", "/history")).body).toContain("See Pilot + Calls");
    const page = await b.go("GET", "/calls/setup");
    expect(page.body).toContain("$59 a month");
    expect(page.body).toContain('action="/billing/portal"');
    await b.close();
  });

  it("before setup is done it leads back to setup instead of promising a number", async () => {
    const t = await createTestEnv(calls);
    const b = await toTexting(t, true);
    await set(t, `plan = 'calls'`);
    expect((await b.go("GET", "/calls/setup")).headers.location).toBe("/onboarding");
    await b.close();
  });

  it("codes can be copied, and while the test call is out the page looks again by itself", async () => {
    const t = await createTestEnv(calls);
    await createActiveAccount(t);
    await set(t, `plan = 'calls', voice_number = '+15125550188', carrier = 'AT&T'`);
    const b = await signIn(t);
    let page = await b.go("GET", "/calls/setup");
    expect(page.body).toContain('data-copy="**61*5125550188**20#" hidden');
    expect(page.headers.refresh).toBeUndefined();
    expect((await b.go("POST", "/calls/test", { csrf: field(page.body, "csrf") })).headers.location).toBe("/calls/setup#test");
    page = await b.go("GET", "/calls/setup");
    expect(page.body).toContain("Calling you now");
    expect(String(page.headers.refresh)).toMatch(/^15; url=\/calls\/setup\?look=\d+#test$/);
    await b.close();
  });
});

describe("owner emails", () => {
  it("an answer to any of them goes to support", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fake = (async (_u: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await new PostmarkEmail("tok", "Pilot <p@pilot.test>", fake, "broadcasts", "help@pilot.test").send({ to: "a@b.test", subject: "s", text: "t" });
    expect(sent[0]).toMatchObject({ From: "Pilot <p@pilot.test>", ReplyTo: "help@pilot.test" });
  });

  it("a phone blocked by an old STOP during setup hears that START finishes it, and the cancel link cancels", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    const id = (await t.ctx.db.query<{ id: string }>(`SELECT id FROM accounts`)).rows[0]!.id;
    await sendTextsFailingEmail(t.ctx, id, "blocked");
    const text = t.mocks.email.sent.at(-1)!.text;
    expect(text).toContain("START finishes your setup");
    expect(text).not.toContain("when you answer YES");
    expect(text).toContain("https://pilot.test/account/cancel");
    await b.close();
  });
});
