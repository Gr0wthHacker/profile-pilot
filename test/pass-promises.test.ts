import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LiveGoogle } from "../src/adapters/google-live.js";
import { HOLD_AFTER_CLOSE_DAYS, HOLD_AFTER_PLAN_CHANGE_DAYS } from "../src/calls/service.js";
import { loadConfig, readSettings } from "../src/config.js";
import { photoProblem, PHOTO_LIMITS } from "../src/lib/image.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { PLAN_PRICE, PLAN_YEARLY_PRICE, sendTrialEndingText } from "../src/services/billing.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { handleReviewNotification } from "../src/services/reviews.js";
import { checkResumeToken } from "../src/services/signup.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, textsTo } from "./helpers.js";
import { browser, field, plain, signIn, toTexting } from "./review1-web.js";

const read = (f: string) => readFileSync(f, "utf8");
const words = (s: string) => plain(s.replace(/<script[\s\S]*?<\/script>/g, " ")).replace(/\s+/g, " ");
const files = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.(?:ts|js|css)$/.test(f)).map((f) => `${dir}/${f}`);
const NIGHT = new Date("2026-12-03T04:30:00Z"); // 11:30 PM in New York, 10:30 PM in Texas

const settings = [...read("src/config.ts").split("const schema")[1]!.split("export type Mode")[0]!.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]!);
/** NAME=value lines, the way Node reads them. The mock token is there as a comment, since it is no secret to look after. */
const example = Object.fromEntries([...read(".env.example").matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!.replace(/^"(.*)"$/, "$1")]));

describe("settings and their documents", () => {
  it("are all in .env.example and the README, with the default the app uses", () => {
    expect(settings.length).toBeGreaterThan(80);
    expect(Object.keys(example).sort()).toEqual([...settings].sort());
    const readme = read("README.md");
    expect(settings.filter((s) => !new RegExp(`\\b${s}\\b`).test(readme))).toEqual([]);

    // Someone who copies the file and changes nothing gets the app's own defaults. Only made-up addresses differ.
    const copied = readSettings(example).config as unknown as Record<string, unknown>;
    const bare = readSettings({}).config as unknown as Record<string, unknown>;
    const madeUp = ["GOOGLE_PUBSUB_TOPIC", "GOOGLE_PUBSUB_AUDIENCE", "GOOGLE_PUBSUB_SERVICE_ACCOUNT", "EMAIL_FROM", "SUPPORT_EMAIL", "REFUND_POLICY_TEXT"];
    for (const s of settings) if (!madeUp.includes(s)) expect(copied[s], s).toEqual(bare[s]);
  });

  it("are in render.yaml, unless the README's rule about defaults is meant for them", () => {
    const yaml = read("render.yaml");
    const left = settings.filter((s) => !new RegExp(`key: ${s}\\b`).test(yaml));
    // Each of these runs on its default on the host. A new setting has to be put in render.yaml, or here on purpose.
    expect(left.sort()).toEqual(
      ["API_CONTENT_RETENTION_DAYS", "APPROVAL_WINDOW_HOURS", "CALLS_QUIET_DAYS", "CALL_RECORDING_RETENTION_DAYS", "DATABASE_POOL_MAX", "PHOTO_LINK_TTL_SECONDS", "PORT", "PUBSUB_MOCK_TOKEN", "SESSION_SECRETS_OLD",
        "STOP_GRACE_DAYS", "SUMMARY_LOCAL_HOUR", "TELNYX_MEDIA_HOSTS", "TELNYX_TTS_VOICE", "TOKEN_ENCRYPTION_KEYS_OLD", "TRIAL_DAYS", "WORKER_POLL_MS",
        "BILLING_MODE", "EMAIL_MODE", "GOOGLE_MODE", "LLM_MODE", "SMS_MODE", "STORAGE_MODE", "TRANSCRIBE_MODE", "VOICE_MODE"].sort(),
    );
  });

  it("the README names everything the app refuses to start without", () => {
    const deploying = read("README.md").split("### Deploying to Render")[1]!.split("\n2. ")[0]!;
    const env = { NODE_ENV: "production", ADAPTER_MODE: "live" };
    const refused = (e: Record<string, string>) => {
      try {
        loadConfig(e);
        return "";
      } catch (x) {
        return (x as Error).message;
      }
    };
    const missing = refused(env).split(": ")[1]!.split(", ");
    // Render makes or fills these itself.
    const own = ["DATABASE_URL", "TOKEN_ENCRYPTION_KEY", "SESSION_SECRET"];
    for (const m of missing.filter((x) => !own.includes(x))) expect(deploying, m).toContain(`\`${m}\``);
    const filled = { ...env, ...Object.fromEntries(missing.map((m) => [m, "x"])), TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"), SESSION_SECRET: "s".repeat(40) };
    expect(refused(filled)).toContain("PUBLIC_BASE_URL");
    const examples = refused({ ...filled, PUBLIC_BASE_URL: "https://pilot.test" }).split(": ")[1]!.split(", ");
    expect(examples).toEqual(["SUPPORT_EMAIL", "EMAIL_FROM", "TELNYX_FROM_NUMBERS"]);
    for (const m of ["PUBLIC_BASE_URL", ...examples]) expect(deploying, m).toContain(`\`${m}\``);
  });

  it("no page, script or document names a price other than today's", () => {
    const now = [PLAN_PRICE.pilot, PLAN_PRICE.calls];
    const nowYearly = [PLAN_YEARLY_PRICE.pilot, PLAN_YEARLY_PRICE.calls];
    const wrong: string[] = [];
    const all = ["README.md", "INCIDENT.md", ".env.example", "render.yaml", ...files("src"), ...files("scripts"), ...files("public/site")].filter((f) => f !== "src/db/migrations.ts");
    for (const f of all) {
      for (const m of read(f).matchAll(/\$(\d+)(\.\d+)?(?:\/| an? | )(mo|month|yr|year)/g)) {
        if (m[2]) continue; // the preview's example of a mistake in Stripe: $309.00
        if (!(m[3]!.startsWith("m") ? now : nowYearly).includes(Number(m[1]))) wrong.push(`${f}: ${m[0]}`);
      }
      for (const m of read(f).matchAll(/(Pilot|Calls)(?: tier)? \(\*{0,2}\$(\d+)/g)) if (Number(m[2]) !== (m[1] === "Pilot" ? now[0] : now[1])) wrong.push(`${f}: ${m[0]}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe("what the site says about photos and lines", () => {
  it("states Google's photo limits as the app applies them", async () => {
    const b = await browser(await createTestEnv());
    const how = words((await b.go("GET", "/how-it-works")).body);
    const answers = words((await b.go("GET", "/questions")).body);
    await b.close();
    expect(how).toContain(`${PHOTO_LIMITS.minBytes / 1024} KB to ${PHOTO_LIMITS.maxBytes / 1024 / 1024} MB`);
    expect(how).toContain(`${PHOTO_LIMITS.minSide} pixels`);
    expect(answers).toContain(`JPG or PNG, up to ${PHOTO_LIMITS.maxBytes / 1024 / 1024} MB and at least ${PHOTO_LIMITS.minSide} pixels on each side`);
    const fine = { type: "image/jpeg" as const, width: PHOTO_LIMITS.minSide, height: PHOTO_LIMITS.minSide, bytes: PHOTO_LIMITS.minBytes };
    expect(photoProblem(fine)).toBeNull();
    expect(photoProblem({ ...fine, bytes: PHOTO_LIMITS.maxBytes })).toBeNull();
    for (const bad of [{ width: PHOTO_LIMITS.minSide - 1 }, { height: PHOTO_LIMITS.minSide - 1 }, { bytes: PHOTO_LIMITS.minBytes - 1 }, { bytes: PHOTO_LIMITS.maxBytes + 1 }]) expect(photoProblem({ ...fine, ...bad })).not.toBeNull();
  });

  it("a photo goes to Google as a post with a Call button", async () => {
    let sent: Record<string, unknown> = {};
    const f = (async (_u: unknown, init: RequestInit = {}) => {
      sent = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ name: "p/1" }), { status: 200 });
    }) as typeof fetch;
    await new LiveGoogle("id", "secret", "projects/p/topics/t", f).createLocalPost("t", "accounts/1", "2", { summary: "New heater", photoUrl: "https://x.test/a.jpg" });
    expect(sent).toMatchObject({ topicType: "STANDARD", summary: "New heater", callToAction: { actionType: "CALL" }, media: [{ mediaFormat: "PHOTO", sourceUrl: "https://x.test/a.jpg" }] });
  });

  it("holds a call line for as long as the pages say", async () => {
    const b = await browser(await createTestEnv({ CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" }));
    expect(words((await b.go("GET", "/how-it-works")).body)).toContain(`after ${HOLD_AFTER_CLOSE_DAYS} days we give the number up`);
    expect(words((await b.go("GET", "/missed-calls")).body)).toContain(`hold your line for ${HOLD_AFTER_PLAN_CHANGE_DAYS} days`);
    await b.close();
  });
});

describe("promises about the night", () => {
  it("someone who finishes setup late is welcomed at once and gets the first draft in the morning", async () => {
    const t = await createTestEnv();
    t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great", createTime: new Date(t.clock.now().getTime() - DAY) });
    const b = await toTexting(t, true);
    t.clock.set(NIGHT);
    await ownerTexts(t, "YES");
    expect(lastText(t)).toContain("you're all set");
    const before = textsTo(t).length;
    t.clock.set(new Date("2026-12-03T13:59:00Z")); // 7:59 AM in Texas
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(before);
    t.clock.set(new Date("2026-12-03T14:01:00Z"));
    await drain(t.ctx);
    expect(lastText(t)).toContain("5-star review from Sam C.");
    await b.close();
  });

  it("an automatic thank-you is posted at night too, and the text about it waits for the morning", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET auto_reply_at = $2, timezone = 'America/New_York' WHERE id = $1`, [a.id, t.clock.now()]);
    t.clock.set(NIGHT);
    const r = t.mocks.google.addReview({ reviewerName: "Ben Kim", starRating: 5, comment: "", createTime: t.clock.now() });
    await handleReviewNotification(t.ctx, { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(textsTo(t)).toEqual([]);
    t.clock.set(new Date("2026-12-03T13:01:00Z")); // 8:01 AM in New York
    await drain(t.ctx);
    expect(textsTo(t)).toEqual([expect.stringContaining("Auto-reply: posted")]);
  });
});

describe("promises about privacy and signing in", () => {
  it("an emailed link works for an hour and no longer", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const b = await browser(t);
    const form = await b.go("GET", "/login");
    await b.go("POST", "/login", { form_token: field(form.body, "form_token"), who: "maria@example.com" });
    await drain(t.ctx);
    const link = decodeURIComponent(/resume\?t=(\S+)/.exec(t.mocks.email.sent.at(-1)!.text)![1]!);
    t.clock.advance(HOUR - 60_000);
    expect(await checkResumeToken(t.ctx, link)).toBeTruthy();
    t.clock.advance(2 * 60_000);
    expect(await checkResumeToken(t.ctx, link)).toBeFalsy();
    await b.close();
  });

  it("the privacy page counts every cookie, one from a personal invite while sign-up is open included", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const b = await signIn(t);
    await b.go("GET", "/login/google");
    const seen = new Set<string>();
    const fresh = await browser(t);
    for (const [who, urls] of [[fresh, ["/", `/start?invite=${"abcdefgh23".repeat(2)}`, "/privacy"]], [b, ["/history"]]] as const) {
      for (const u of urls) for (const c of [(await who.go("GET", u)).headers["set-cookie"] ?? []].flat()) seen.add(String(c).split("=")[0]!);
    }
    const privacy = words((await fresh.go("GET", "/privacy")).body);
    expect(privacy).toContain("Up to four, all needed for the site to work");
    expect(privacy).toContain("one remembers your invite if a link brought you one");
    expect([...seen].filter((c) => c.includes("invite"))).toHaveLength(1); // sign-up is open to everyone here
    expect(seen.size).toBeLessThanOrEqual(4);
    await b.close();
    await fresh.close();
  });

  it("a visitor's address goes after 7 days, and stays only with a permission they gave, as the page says", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    const privacy = words((await b.go("GET", "/privacy")).body);
    expect(privacy).toContain("kept for up to 7 days to stop abuse. The one you gave a permission from stays with the record of it.");
    expect((await t.ctx.db.query(`SELECT 1 FROM rate_events WHERE bucket LIKE '%:ip:%'`)).rowCount).toBeGreaterThan(0);
    t.clock.advance(7 * DAY + HOUR);
    await purgeExpired(t.ctx);
    expect((await t.ctx.db.query(`SELECT 1 FROM rate_events WHERE bucket LIKE '%:ip:%'`)).rowCount).toBe(0);
    expect((await t.ctx.db.query(`SELECT 1 FROM consent_records WHERE source LIKE 'ip:%'`)).rowCount).toBeGreaterThan(0);
    await b.close();
  });
});

describe("sales tax, once it is switched on", () => {
  it("is named wherever a price is agreed to or announced by text, and nowhere before", async () => {
    for (const on of [true, false]) {
      const t = await createTestEnv(on ? { BILLING_AUTOMATIC_TAX: "true" } : {});
      const a = await createActiveAccount(t);
      await sendTrialEndingText(t.ctx, a.id, new Date(t.clock.now().getTime() + 2 * DAY));
      await drain(t.ctx);
      expect(lastText(t)).toContain(on ? "then it's $39 a month plus any sales tax." : "then it's $39 a month.");
      await t.ctx.db.query(`UPDATE accounts SET status = 'pending', billing_status = 'none', stripe_subscription_id = NULL, sms_opt_in_at = NULL WHERE id = $1`, [a.id]);
      const b = await signIn(t);
      const card = words((await b.follow("/onboarding")).body);
      expect(card).toContain("Start your free trial");
      expect(card.includes("Sales tax is added where it applies.")).toBe(on);
      await b.close();
    }
  });
});
