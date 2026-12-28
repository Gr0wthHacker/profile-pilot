import { afterEach, describe, expect, it } from "vitest";
import { forwardingSteps } from "../src/calls/forwarding.js";
import { DAY } from "../src/lib/time.js";
import { createTestEnv } from "./helpers.js";
import { purgeExpired } from "../src/services/offboarding.js";
import { El, parse } from "./pass-site-dom.js";
import { browser, field, plain } from "./review1-web.js";

const CALLS = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };
const PAGES = ["/", "/how-it-works", "/pricing", "/questions", "/reply-to-google-reviews", "/start", "/terms", "/privacy"];
const open: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  for (const b of open.splice(0)) await b.close();
});

async function site(env: Record<string, string> = {}) {
  const t = await createTestEnv(env);
  const b = await browser(t);
  open.push(b);
  return { t, b, text: async (url: string) => plain((await b.go("GET", url)).body).replace(/\s+/g, " ") };
}

describe("every public page", () => {
  it("has headings in order, a name on every field and picture, and one main part", async () => {
    for (const env of [{}, CALLS, { SIGNUP_INVITE_CODE: "PLUMB-7" }] as Array<Record<string, string>>) {
      const { b } = await site(env);
      for (const url of [...PAGES, ...("CALLS_TIER_ENABLED" in env ? ["/missed-calls"] : [])]) {
        const doc = parse((await b.go("GET", url)).body);
        const all: El[] = [];
        const walk = (e: El) => e.children.forEach((c) => (all.push(c), walk(c)));
        walk(doc);
        let level = 0;
        for (const h of all.filter((e) => /^h[1-6]$/.test(e.tag))) {
          const n = Number(h.tag[1]);
          expect(n, `${url}: "${h.textContent}" after a heading of level ${level}`).toBeLessThanOrEqual(level + 1);
          level = n;
        }
        for (const i of all.filter((e) => e.tag === "img")) expect(i.getAttribute("alt"), url).toBeTruthy();
        for (const f of all.filter((e) => ["input", "select"].includes(e.tag) && e.getAttribute("type") !== "hidden"))
          expect(f.closest("label") !== null || all.some((l) => l.tag === "label" && l.getAttribute("for") === f.id), `${url}: ${f.id}`).toBe(true);
        expect(all.filter((e) => e.tag === "main")).toHaveLength(1);
        // Two of the same landmark need names to tell them apart.
        for (const n of all.filter((e) => e.tag === "nav")) expect(n.getAttribute("aria-label"), url).toBeTruthy();
      }
    }
  });

  it("says that sign-up is by invitation wherever it asks someone to start, and only then", async () => {
    const closed = await site({ ...CALLS, SIGNUP_INVITE_CODE: "PLUMB-7" });
    for (const url of ["/", "/how-it-works", "/pricing", "/questions", "/missed-calls", "/reply-to-google-reviews", "/start"]) expect(await closed.text(url), url).toContain("Sign-up is by invitation for now");
    expect(await closed.text("/questions")).toContain("so you also need an invite code");
    const opened = await site(CALLS);
    for (const url of [...PAGES, "/missed-calls"]) expect(await opened.text(url), url).not.toMatch(/by invitation|invite code/);
  });
});

describe("missed calls page", () => {
  it("lists what every phone needs once, and under a phone company only what is its own", async () => {
    const { b } = await site(CALLS);
    const page = plain((await b.go("GET", "/missed-calls")).body).replace(/&gt;/g, ">");
    for (const tip of forwardingSteps("AT&T", "+15125550170").tips) expect(page.split(tip), tip).toHaveLength(2);
    expect(page).toContain("Screen Unknown Callers to Never");
    expect(page).toContain("Verizon forwards after 3 to 6 rings");
    expect(page).toContain("Some Boost Mobile phones can't forward only the calls you miss");
  });
});

describe("sign-up", () => {
  it("shows the address typed, so a typo is noticed before the wait for an email that never comes", async () => {
    const { b } = await site();
    const form = await b.go("GET", "/start");
    const page = await b.go("POST", "/signup", { form_token: field(form.body, "form_token"), owner_name: "Maria", mobile: "(512) 555-0142", email: "maria+x@gmial.com" });
    expect(plain(page.body)).toContain("You gave us maria+x@gmial.com. Not right? Fill in the form again.");
    expect(page.headers["cache-control"]).toBe("no-store");
  });
});

describe("terms, privacy and prices against what the app does", () => {
  it("discloses the monthly limit on a call line, a disputed charge, and how to change plans", async () => {
    const on = await site({ ...CALLS, CALLS_MINUTES_MAX: "600" });
    const terms = await on.text("/terms");
    expect(terms).toContain("If your line gets more than 10 hours of calls in a calendar month, it takes no more messages until the next month. We still tell you who called.");
    expect(terms).toContain("If you dispute a charge with your bank, we stop drafting and posting while it's looked into.");
    expect(await on.text("/pricing")).toContain("Can I change plans later?");
    // STOP and the web page close the account there and then. Only Stripe's portal, set to cancel at the end of the period, keeps what was paid for.
    for (const url of ["/terms", "/questions"]) expect(await on.text(url), url).toContain("even if you've paid for more time");
    const off = await site();
    expect(await off.text("/terms")).not.toContain("hours of calls");
    expect(await off.text("/pricing")).toContain("Can I change between monthly and yearly later?");
    expect((await off.b.go("GET", "/pricing")).body).toContain("<title>Google review replies for $39 a month");
  });

  it("doesn't promise an email a week before the end of a trial too short to get one", async () => {
    expect(await (await site()).text("/pricing")).toContain("We email you a week before it ends and text you two days before, with the date");
    const short = await (await site({ TRIAL_DAYS: "7" })).text("/pricing");
    expect(short).toContain("We text you two days before it ends, with the date");
    expect(short).not.toMatch(/week before/);
  });

  it("says that the internet address stays with the record of agreement, as it does", async () => {
    const { t, b, text } = await site();
    const form = await b.go("GET", "/start");
    await b.go("POST", "/signup", { form_token: field(form.body, "form_token"), owner_name: "Maria", mobile: "(512) 555-0142", email: "maria@example.com" });
    await t.ctx.db.query(`UPDATE accounts SET billing_status = 'trialing'`); // a card was added, so the sign-up isn't swept away
    t.clock.advance(8 * DAY);
    await purgeExpired(t.ctx);
    expect((await t.ctx.db.query<{ source: string }>(`SELECT source FROM consent_records`)).rows[0]!.source).toMatch(/^ip:/);
    const privacy = await text("/privacy");
    expect(privacy).toContain("for up to 7 days to stop abuse, and the address you agreed from with the record of what you agreed to");
    expect(privacy).toContain("the record of what you agreed to, with the internet address it came from, for 5 years");
    // A personal invite sets its cookie whether or not sign-up is closed.
    expect(privacy).toContain("if you came by an invite link, one remembers it");
  });
});
