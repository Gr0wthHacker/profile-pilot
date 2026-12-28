import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, missingRecommended } from "../src/config.js";
import { forwardingFix, forwardingOff, forwardingSteps, carrierGroup } from "../src/calls/forwarding.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { schedulerTick } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { smsConsentText } from "../src/services/onboarding.js";
import { startSignup } from "../src/services/signup.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, lastText, OWNER_MOBILE, ownerTexts, textsTo, type TestEnv } from "./helpers.js";

type App = Awaited<ReturnType<typeof buildServer>>;
const apps: App[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

const field = (body: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(body)?.[1] ?? "";
const plain = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

async function browser(t: TestEnv) {
  const app = await buildServer(t.ctx);
  apps.push(app);
  const jar = new Map<string, string>();
  const go = async (method: "GET" | "POST", url: string, payload?: Record<string, string>) => {
    const res = await app.inject({
      method,
      url,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(payload ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      payload: payload ? new URLSearchParams(payload).toString() : undefined,
    });
    for (const c of ([] as string[]).concat((res.headers["set-cookie"] as string | string[] | undefined) ?? [])) jar.set(c.split("=")[0]!, c.split(";")[0]!.split("=").slice(1).join("="));
    return res;
  };
  const follow = async (url: string) => {
    let res = await go("GET", url);
    for (let i = 0; i < 10 && res.statusCode >= 300 && res.statusCode < 400; i++) {
      const u = new URL(String(res.headers.location), "https://pilot.test");
      res = await go("GET", u.pathname + u.search);
    }
    return res;
  };
  return { go, follow };
}

const who = { owner_name: "Maria Rivera", mobile: "(512) 555-0142", email: "maria@example.com" };

/** Sign up with or without the box, then do every step up to the texting one. */
async function toTexting(t: TestEnv, ticked: boolean) {
  const b = await browser(t);
  const home = await b.go("GET", "/start");
  const res = await b.go("POST", "/signup", { form_token: field(home.body, "form_token"), ...who, ...(ticked ? { sms_consent: "yes" } : {}) });
  expect(res.statusCode).toBe(200);
  await drain(t.ctx);
  const link = /resume\?t=(\S+)/.exec(t.mocks.email.sent.at(-1)!.text)![1]!;
  await b.go("POST", "/resume", { t: decodeURIComponent(link) });
  await b.follow("/onboarding/billing");
  let page = await b.follow("/auth/google/start");
  await b.go("POST", "/onboarding/location", { csrf: field(page.body, "csrf"), location: field(page.body, "location") });
  page = await b.follow("/onboarding");
  await b.go("POST", "/onboarding/consent", { csrf: field(page.body, "csrf"), consent: "yes" });
  await drain(t.ctx);
  return { ...b, page: await b.follow("/onboarding") };
}

const records = async (t: TestEnv) => (await t.ctx.db.query<{ kind: string; granted: boolean; text_shown: string; phone: string }>(`SELECT kind, granted, text_shown, phone FROM consent_records WHERE kind LIKE 'sms%' ORDER BY created_at, kind DESC`)).rows;

const WORDING =
  "I agree to receive account texts from Profile Pilot: review drafts, photo confirmations and reminders, questions about your hours, alerts about your Google profile, a weekly summary, a question about how it's working for you, and setup and billing notices. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out. Consent is not a condition of purchase.";

describe("the texting box on the sign-up form", () => {
  it("is optional, unticked, says what it's for, and names missed calls only while they're on sale", async () => {
    const b = await browser(await createTestEnv());
    for (const path of ["/", "/start"]) {
      const { body } = await b.go("GET", path);
      const box = /<input type="checkbox" name="sms_consent"[^>]*>/.exec(body)![0];
      expect(box).not.toMatch(/checked|required/);
      expect(plain(body)).toContain(WORDING);
      expect(plain(body)).toContain("Optional. Profile Pilot works by text. Without texts, there's no way for you to approve a reply or send us a photo.");
      expect(body).toMatch(/See our <a href="\/terms">Terms<\/a> and <a href="\/privacy">Privacy Policy<\/a>/);
    }
    expect(smsConsentText(false)).toBe(WORDING);
    expect(smsConsentText(true)).toContain("a weekly summary, missed-call alerts, a question about how it's working for you, and setup and billing notices.");
  });

  it("stays ticked when the form comes back with a mistake", async () => {
    const b = await browser(await createTestEnv());
    const home = await b.go("GET", "/start");
    const res = await b.go("POST", "/signup", { form_token: field(home.body, "form_token"), ...who, mobile: "123", sms_consent: "yes" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatch(/name="sms_consent" value="yes" checked/);
  });

  it("ticked: the last step sends one text asking for YES, and both answers are on record", async () => {
    const t = await createTestEnv();
    const { page } = await toTexting(t, true);
    expect(page.body).toContain("Reply <strong>YES</strong>");
    expect(textsTo(t)).toHaveLength(1);
    expect(await ownerTexts(t, "YES")).toBe("opt_in");
    const r = await records(t);
    expect(r).toMatchObject([{ kind: "sms_signup", granted: true, text_shown: WORDING, phone: OWNER_MOBILE }, { kind: "sms_opt_in", granted: true }]);
    expect(r[1]!.text_shown).toContain("Profile Pilot: Reply YES");
  });

  it("not ticked: nothing is texted, the page asks for START, and START turns texts on", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, false);
    const text = plain(b.page.body);
    expect(text).toContain("Turn on texts");
    expect(text).toContain("Text START to (555) 555-0100 from your phone to turn on texts.");
    expect(text).toContain(WORDING);
    expect(b.page.body).toContain('href="sms:+15555550100?&body=START"');
    // Neither a resend, nor two weeks of waiting, makes us text first.
    const again = await b.go("POST", "/onboarding/resend", { csrf: field(b.page.body, "csrf") });
    expect(again.headers.location).toBe("/onboarding?error=agree");
    for (let d = 0; d < 13; d++) {
      t.clock.advance(DAY);
      await schedulerTick(t.ctx);
      await drain(t.ctx);
    }
    expect(textsTo(t)).toEqual([]);

    expect(await ownerTexts(t, "Start")).toBe("opt_in");
    expect((await requireAccount(t.ctx, (await t.ctx.db.query<{ id: string }>(`SELECT id FROM accounts`)).rows[0]!.id)).status).toBe("active");
    expect(textsTo(t)[0]).toContain("you're all set, Maria");
    expect((await b.follow("/onboarding")).body).not.toContain("Turn on texts"); // the page moves on when it's reloaded
    const r = await records(t);
    expect(r).toMatchObject([{ kind: "sms_signup", granted: false, text_shown: WORDING }, { kind: "sms_opt_in", granted: true, text_shown: `${WORDING}\n\nText START to (555) 555-0100 from your phone to turn on texts.` }]);
  });

  it("not ticked: YES works too, and anything else gets a short answer about START", async () => {
    const t = await createTestEnv();
    await toTexting(t, false);
    expect(await ownerTexts(t, "hello?")).toBe("awaiting_opt_in");
    expect(textsTo(t)).toEqual(["Profile Pilot: reply START to get review drafts, photo confirmations and account notices here. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel."]);
    for (let i = 0; i < 5; i++) await ownerTexts(t, "hello?");
    expect(textsTo(t)).toHaveLength(3);
    expect(await ownerTexts(t, "yes")).toBe("opt_in");
  });

  it("STOP then START before finishing setup counts as turning texts on", async () => {
    const t = await createTestEnv();
    await toTexting(t, false);
    await ownerTexts(t, "STOP");
    expect(await ownerTexts(t, "START")).toBe("start");
    expect(lastText(t)).not.toContain("Reply YES to finish");
    expect((await t.ctx.db.query(`SELECT 1 FROM accounts WHERE status = 'active' AND sms_opt_in_at IS NOT NULL AND sms_consent_at IS NOT NULL`)).rowCount).toBe(1);
  });

  it("changing the number at the last step needs the box again", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    expect(b.page.body).toMatch(/<input type="checkbox" name="sms_consent" value="yes">/);
    t.clock.advance(60_000);
    let res = await b.go("POST", "/onboarding/mobile", { csrf: field(b.page.body, "csrf"), mobile: "512-555-0199" });
    await drain(t.ctx);
    expect(res.headers.location).toBe("/onboarding?updated=1");
    expect(textsTo(t, "+15125550199")).toEqual([]);
    const page = await b.follow("/onboarding?updated=1");
    expect(page.body).toContain("Number updated.");
    t.clock.advance(60_000);
    expect(page.body).toContain("Turn on texts");
    res = await b.go("POST", "/onboarding/mobile", { csrf: field(page.body, "csrf"), mobile: "512-555-0199", sms_consent: "yes" });
    await drain(t.ctx);
    expect(res.headers.location).toBe("/onboarding?sent=1");
    expect(lastText(t, "+15125550199")).toContain("Reply YES");
    expect((await records(t)).map((r) => [r.granted, r.phone])).toEqual([[true, OWNER_MOBILE], [false, "+15125550199"], [true, "+15125550199"]]);
  });

  it("signing up again before confirming replaces the answer", async () => {
    const t = await createTestEnv();
    const input = { ownerName: "Maria", mobile: OWNER_MOBILE, email: "maria@example.com" };
    const agreed = async () => (await t.ctx.db.query<{ sms_consent_at: Date | null }>(`SELECT sms_consent_at FROM accounts`)).rows[0]!.sms_consent_at !== null;
    await startSignup(t.ctx, { ...input, consent: { text: WORDING, source: "ip:1", granted: true } });
    expect(await agreed()).toBe(true);
    await startSignup(t.ctx, { ...input, consent: { text: WORDING, source: "ip:1", granted: false } });
    expect(await agreed()).toBe(false);
  });
});

describe("the welcome text", () => {
  it("says how often, what it costs, HELP and STOP, and stays within three parts", async () => {
    const t = await createTestEnv();
    await toTexting(t, true);
    await ownerTexts(t, "YES");
    const welcome = textsTo(t).find((m) => m.includes("you're all set"))!;
    expect(welcome).toContain("Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.");
    expect(welcome.length).toBeLessThanOrEqual(3 * 153);
    expect(welcome).toMatch(/^[\x20-\x7e\n]*$/); // plain characters, so it isn't sent at double the parts
  });
});

describe("terms and privacy", () => {
  async function pages(env: Record<string, string>) {
    const b = await browser(await createTestEnv(env));
    return { terms: plain((await b.go("GET", "/terms")).body), privacy: plain((await b.go("GET", "/privacy")).body), questions: plain((await b.go("GET", "/questions")).body) };
  }

  it("state the trial, renewal, refunds, providers and retention as they are, with no drafting notes", async () => {
    const { terms, privacy, questions } = await pages({});
    for (const s of ["In effect from December 26, 2026.", "Your plan renews automatically at the end of each month or year", "again 7 days before it ends", "we email you 35 days and 10 days before each renewal", "you have 14 days to restart it", "within 30 days of your first payment and we'll refund that payment in full, whether it was for a month or a year", "Read each draft before you answer YES", "we'll email you at least 30 days before the change takes effect", "We answer within one business day."]) expect(terms, s).toContain(s);
    for (const s of ["No mobile information will be sold or shared with third parties for promotional or marketing purposes.", "exclude text messaging originator opt-in data and consent", "Telnyx: text messages.", "Postmark", "Stripe", "Anthropic", "Render", "for 5 years, as proof", "download a copy of your data and change your name, email or mobile number", "do-not-track"]) expect(privacy, s).toContain(s);
    expect(questions).toContain("within 30 days of your first payment and we'll refund that payment in full");
    for (const p of [terms, privacy]) {
      expect(p).not.toMatch(/lawyer|draft for|attorney|not legal advice/i);
      expect(p).not.toMatch(/Deepgram|Missed calls/); // not on sale here
    }
  });

  it("cover callers when Calls is on, and carry the company and refund policy that are set", async () => {
    const { terms, privacy } = await pages({ CALLS_TIER_ENABLED: "true", COMPANY_NAME: "Example Co LLC", COMPANY_POSTAL_ADDRESS: "1 Main St, Austin, TX 78701", REFUND_POLICY_TEXT: "Ask within 30 days and we refund your last payment.", LEGAL_EFFECTIVE_DATE: "2027-02-01", BILLING_AUTOMATIC_TAX: "true" });
    expect(terms).toContain("Ask within 30 days and we refund your last payment.");
    expect(terms).not.toContain("within 30 days of your first payment");
    expect(terms).toContain("In effect from February 1, 2027.");
    expect(terms).toContain("Sales tax is added where it applies.");
    for (const p of [terms, privacy]) expect(p).toContain("Example Co LLC, 1 Main St, Austin, TX 78701.");
    for (const s of ["Deepgram", "deleted after 30 days", "with the phone number you called from"]) expect(privacy).toContain(s);
  });

  it("production start warns while the company's name and address are missing", () => {
    const env = { NODE_ENV: "production", ADAPTER_MODE: "live", PUBLIC_BASE_URL: "https://app.example.com" };
    const c = { ...loadConfig({ NODE_ENV: "test", ADAPTER_MODE: "mock" }), ...env } as ReturnType<typeof loadConfig>;
    expect(missingRecommended(c)).toEqual(expect.arrayContaining(["COMPANY_NAME", "COMPANY_POSTAL_ADDRESS"]));
    expect(missingRecommended({ ...c, COMPANY_NAME: "x", COMPANY_POSTAL_ADDRESS: "y" })).not.toContain("COMPANY_NAME");
    expect(() => loadConfig({ NODE_ENV: "test", ADAPTER_MODE: "mock", LEGAL_EFFECTIVE_DATE: "Feb 1" })).toThrow();
  });
});

describe("forwarding codes, as the carriers write them", () => {
  const codes = (c: string | null) => forwardingSteps(c, "+15125550170").dial.map((d) => d.code);
  it("puts a 1 before the number for T-Mobile and its brands, and not for AT&T or Cricket", () => {
    for (const c of ["T-Mobile", "Omnipoint Communications", "Metro by T-Mobile", "MetroPCS", "Mint Mobile"]) expect(codes(c), c).toEqual(["**61*15125550170**20#", "**67*15125550170#", "**62*15125550170#"]);
    for (const c of ["AT&T", "Cricket"]) expect(codes(c), c).toEqual(["**61*5125550170**20#", "**67*5125550170#", "**62*5125550170#"]);
    expect(codes(null)).toEqual(["**61*5125550170**20#", "**61*15125550170**20#", "*715125550170"]);
    expect(forwardingSteps("Verizon", "+15125550170").tips.join(" ")).toContain("3 to 6 rings");
  });

  it("shows Google Fi owners no codes, on the setup page or the site", async () => {
    const s = forwardingSteps("Google Fi", "+15125550170");
    expect(s).toMatchObject({ group: "none", dial: [], turnOff: null });
    for (const words of [s.tips.join(" "), forwardingFix(carrierGroup("Google Fi")), forwardingOff("none")]) {
      expect(words).toContain("Google Fi");
      expect(words).not.toMatch(/[*#]\d/);
    }
    const t = await createTestEnv({ CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" });
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'calls', voice_number = '+15125550170', carrier = 'Google Fi' WHERE id = $1`, [a.id]);
    const { sessionCookie } = await signedIn(t);
    const app = await buildServer(t.ctx);
    apps.push(app);
    const page = (await app.inject({ method: "GET", url: "/calls/setup", headers: { cookie: sessionCookie } })).body;
    expect(page).toContain("1. Ask Google Fi");
    expect(page).not.toMatch(/\*\*61|\*71/);
    const site = (await app.inject({ method: "GET", url: "/missed-calls" })).body;
    const card = /<h3>Google Fi<\/h3>[\s\S]*?<\/section>/.exec(site)![0];
    expect(card).toContain("no code for forwarding only the calls you miss");
    expect(card).not.toContain("<code>");
  });
});

/** A signed-in browser for the only account, through the emailed link. */
async function signedIn(t: TestEnv): Promise<{ sessionCookie: string }> {
  const { createResumeToken } = await import("../src/services/signup.js");
  const app = await buildServer(t.ctx);
  apps.push(app);
  const id = (await t.ctx.db.query<{ id: string }>(`SELECT id FROM accounts`)).rows[0]!.id;
  const res = await app.inject({ method: "POST", url: "/resume", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ t: await createResumeToken(t.ctx, { id }) }).toString() });
  return { sessionCookie: String(res.headers["set-cookie"]).split(";")[0]! };
}

describe("a reply Google turns down weeks later", () => {
  it("still reaches the owner after the checks that follow a post have ended", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Fixed our water heater same day.", createTime: t.clock.now() });
    await enqueue(t.ctx, "review.reconcile", { accountId: a.id });
    await drain(t.ctx);
    await ownerTexts(t, "YES");
    const reply = t.mocks.google.reviews.get(r.name)!.reply!;
    delete reply.state; // Google gives no state, so the checks stop after about a day
    for (let i = 0; i < 25; i++) {
      t.clock.advance(DAY);
      await schedulerTick(t.ctx);
      t.clock.advance(HOUR);
      await drain(t.ctx);
    }
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE type = 'review.check_state' AND status = 'queued'`)).rowCount).toBe(0);
    reply.state = "REJECTED";
    reply.policyReason = "OFF_TOPIC";
    for (let i = 0; i < 4; i++) {
      t.clock.advance(12 * HOUR);
      await schedulerTick(t.ctx);
      await drain(t.ctx);
    }
    expect(textsTo(t).filter((m) => m.startsWith("Google didn't accept the reply"))).toHaveLength(1);
  });
});
