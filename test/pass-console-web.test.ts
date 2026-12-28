import { describe, expect, it } from "vitest";
import { DAY, HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { audit, needsYou, runAction, whyNotDelivered } from "../src/services/operator.js";
import { buildDigest } from "../src/services/ops-digest.js";
import { createInvite } from "../src/services/invite-console.js";
import { firstPayment } from "../src/services/refunds.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { wantsAnAnswer } from "../src/services/unanswered.js";
import { OPS_SESSION_MS } from "../src/web/operator.js";
import { createActiveAccount, createTestEnv, ownerTexts, type TestEnv, textsTo } from "./helpers.js";
import { browser, field, plain } from "./review1-web.js";

const OPERATOR = "founder@example.com";
const ops = (env: Record<string, string> = {}) => createTestEnv({ OPERATOR_EMAILS: OPERATOR, ...env });

async function signIn(t: TestEnv, b: Awaited<ReturnType<typeof browser>>, next = "") {
  t.mocks.google.identity = { sub: "op-1", email: OPERATOR, emailVerified: true };
  const start = await b.go("GET", `/ops/login${next}`);
  const back = new URL(String(start.headers.location));
  return b.go("GET", back.pathname + back.search);
}
async function console_(t: TestEnv) {
  const b = await browser(t);
  await signIn(t, b);
  return { b, csrf: field((await b.go("GET", "/ops")).body, "csrf") };
}
const act = (t: TestEnv, id: string, action: Parameters<typeof runAction>[2], reason = "a reason", more = {}) => runAction(t.ctx, id, action, { operator: OPERATOR, reason, ...more });

describe("getting to the right page", () => {
  it("a link in the morning email opens its own page, signed in or not", async () => {
    const t = await ops();
    const id = "3f0d3c1e-1111-4222-8333-444455556666";
    for (const path of [`/ops/notices/${id}`, `/ops/invites/${id}`, `/ops/jobs/${id}/retry`, `/ops/customers/${id}/close`]) {
      const b = await browser(t);
      expect((await signIn(t, b, `?next=${encodeURIComponent(path)}`)).body, path).toContain(`url=${path}"`);
    }
  });

  it("a press after the session ended says nothing was done, and leads back", async () => {
    const t = await ops();
    const a = await createActiveAccount(t);
    const { b, csrf } = await console_(t);
    t.clock.advance(OPS_SESSION_MS + 1);
    const late = await b.go("POST", `/ops/customers/${a.id}/hold`, { csrf, reason: "a call from the owner" });
    expect(late.statusCode).toBe(401);
    expect(late.body).toContain("nothing was done");
    expect(late.body).toContain(encodeURIComponent(`/ops/customers/${a.id}/hold`));
    expect((await requireAccount(t.ctx, a.id)).operator_hold_at).toBeNull();
  });

  it("the wrong Google account gets a way to try another", async () => {
    const t = await ops();
    const b = await browser(t);
    t.mocks.google.identity = { sub: "x", email: "someone@example.com", emailVerified: true };
    const start = await b.go("GET", "/ops/login");
    const back = new URL(String(start.headers.location));
    const res = await b.go("GET", back.pathname + back.search);
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('href="/ops/login"');
    expect(res.body).not.toContain(OPERATOR); // who may get in stays our business
  });
});

describe("a question the app can't answer", () => {
  it("knows a question from a thank you", () => {
    for (const s of ["can you change my number on google", "What does this cost?", "why?", "the last post is wrong"]) expect(wantsAnAnswer(s), s).toBe(true);
    for (const s of ["thanks!", "ok great thanks so much", "👍", "Sounds good.", "", "perfect thank you"]) expect(wantsAnAnswer(s), s).toBe(false);
  });

  it("reaches a person, on the console and in the morning email, until they note it is dealt with", async () => {
    const t = await ops();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "thanks!");
    expect((await needsYou(t.ctx)).filter((n) => n.kind === "question")).toEqual([]);
    t.clock.advance(HOUR);
    await ownerTexts(t, "can you change my phone number on google?");
    t.clock.advance(HOUR);
    await ownerTexts(t, "hello, is anyone there?"); // the stock answer goes once a day: this one gets silence
    const [q] = (await needsYou(t.ctx)).filter((n) => n.kind === "question");
    expect(q).toMatchObject({ accountId: a.id, daily: true });
    expect(q!.text).toContain("is anyone there?");
    expect(q!.text).toContain("and 1 more");
    t.clock.advance(20 * HOUR);
    const mail = (await buildDigest(t.ctx))!;
    expect(mail.text).toContain("Owners who asked something");
    expect(mail.text).toContain(`/ops/customers/${a.id}`);

    expect((await act(t, a.id, "note", "called them, no answer yet", { stillOpen: true })).ok).toBe(true);
    expect((await needsYou(t.ctx)).some((n) => n.kind === "question")).toBe(true);
    t.clock.advance(1000);
    expect((await act(t, a.id, "note", "called them back")).ok).toBe(true);
    expect((await needsYou(t.ctx)).some((n) => n.kind === "question")).toBe(false);
    // A new one comes back on the list.
    t.clock.advance(HOUR);
    await ownerTexts(t, "one more thing, who sees my reviews?");
    expect((await needsYou(t.ctx)).some((n) => n.kind === "question")).toBe(true);
  });

  it("counts while setup or the account is stuck too, and never an answer to a draft", async () => {
    const t = await ops();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET operator_hold_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    await ownerTexts(t, "why is my account on hold?");
    expect((await needsYou(t.ctx)).filter((n) => n.kind === "question")).toHaveLength(1);
    expect((await t.ctx.db.query(`SELECT 1 FROM messages WHERE kind = 'owner_question'`)).rowCount).toBe(1);
    await ownerTexts(t, "STOP");
    await ownerTexts(t, "HELP");
    expect((await t.ctx.db.query(`SELECT 1 FROM messages WHERE kind = 'owner_question'`)).rowCount).toBe(1);
  });

  it("a note takes a refund request off the list as well, from the page itself", async () => {
    const t = await ops();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "I want my money back");
    t.clock.advance(1000);
    const { b, csrf } = await console_(t);
    const page = await b.go("GET", `/ops/customers/${a.id}/note`);
    expect(page.body).toContain("Still to do");
    t.clock.advance(1000);
    expect((await b.go("POST", `/ops/customers/${a.id}/note`, { csrf, reason: "wrote back: not charged yet" })).statusCode).toBe(200);
    expect((await needsYou(t.ctx)).filter((n) => n.kind === "refund")).toEqual([]);
    expect((await b.go("GET", `/ops/customers/${a.id}`)).body).toContain("wrote back: not charged yet");
    expect((await b.go("POST", `/ops/customers/${a.id}/note`, { reason: "no token" })).statusCode).toBe(403);
  });
});

describe("pressing twice", () => {
  it("sends one sign-in email, so the first link still works", async () => {
    const t = await ops();
    const a = await createActiveAccount(t);
    const both = await Promise.all([act(t, a.id, "sign-in-email"), act(t, a.id, "sign-in-email")]);
    expect(both.every((r) => r.ok)).toBe(true);
    expect(t.mocks.email.sent).toHaveLength(1);
    t.clock.advance(2 * 60_000);
    await act(t, a.id, "sign-in-email");
    expect(t.mocks.email.sent).toHaveLength(2);
  });

  it("may try again at once after a failure", async () => {
    const t = await ops();
    const a = await createActiveAccount(t);
    const send = t.mocks.email.send.bind(t.mocks.email);
    t.mocks.email.send = async () => Promise.reject(new Error("Postmark is down"));
    expect((await act(t, a.id, "sign-in-email")).ok).toBe(false);
    t.mocks.email.send = send;
    expect((await act(t, a.id, "sign-in-email")).ok).toBe(true);
    expect(t.mocks.email.sent).toHaveLength(1);
  });

  it("makes one invite and one notice", async () => {
    const t = await ops();
    const invite = { firstName: "Maria", businessName: "Rivera Plumbing", email: "maria@example.com" };
    const [one, two] = await Promise.all([createInvite(t.ctx, OPERATOR, invite), createInvite(t.ctx, OPERATOR, invite)]);
    expect(two!.id).toBe(one!.id);
    expect((await createInvite(t.ctx, OPERATOR, { ...invite, firstName: "Ana", email: "ana@example.com" })).id).not.toBe(one!.id);

    const { b, csrf } = await console_(t);
    const notice = { csrf, audience: "all", effective_on: "2027-03-01", subject: "A new price from March", body: "From March the price is $45 a month instead of $39." };
    const at = (await b.go("POST", "/ops/notices", notice)).headers.location;
    expect((await b.go("POST", "/ops/notices", notice)).headers.location).toBe(at);
    expect((await t.ctx.db.query(`SELECT 1 FROM announcements`)).rowCount).toBe(1);
  });
});

describe("what the pages say", () => {
  it("says why a text didn't arrive without a code to look up", () => {
    expect(whyNotDelivered("not delivered: 40310 Invalid 'to' address")).toContain("can't get texts");
    expect(whyNotDelivered("not delivered: 40333 Messaging profile spend limit")).toContain("Look there today (Telnyx 40333)");
    expect(whyNotDelivered("blocked by the carrier: this number opted out")).toContain("START");
    expect(whyNotDelivered("not delivered: 40008 Undeliverable")).toContain("phone was off");
    expect(whyNotDelivered("socket hang up")).toBe("socket hang up");
    expect(whyNotDelivered(null)).toBe("no reason given");
  });

  it("every line under Needs you leads somewhere", async () => {
    const t = await ops();
    const now = t.clock.now();
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await createActiveAccount(t, { mobile: `+1512555${String(1000 + i)}`, name: `Owner ${String.fromCharCode(65 + i)}`, locationId: `locations/${i}` })).id);
    await t.ctx.db.query(`UPDATE accounts SET billing_status = 'past_due', billing_event_at = $1`, [now]);
    await t.ctx.db.query(`UPDATE accounts SET google_disconnected_at = $2 WHERE id = $1`, [ids[0], new Date(now.getTime() - 3 * DAY)]);
    await t.ctx.db.query(`UPDATE accounts SET disputed_at = $2 WHERE id = $1`, [ids[1], now]);
    await t.ctx.db.query(`INSERT INTO messages (account_id, direction, kind, body, status, error, created_at) VALUES ($1, 'out', 'info', 'hello', 'failed', 'not delivered: 40310 x', $2), ($1, 'out', 'reply_failed', 'hello', 'sent', NULL, $2)`, [ids[2], now]);
    const job = (await enqueue(t.ctx, "backup.run", {}))!;
    await t.ctx.db.query(`UPDATE jobs SET status = 'failed', finished_at = $2 WHERE id = $1`, [job, now]);
    const { b } = await console_(t);
    const list = (body: string) => /<h2>Needs you<\/h2><div class="card">([\s\S]*?)<\/div>/.exec(body)![1]!.split("<li>").slice(1);
    const short = list((await b.go("GET", "/ops")).body);
    expect(short.length).toBeGreaterThan(8);
    for (const line of short) expect(line).toMatch(/<a [^>]*href="\/ops/);
    expect(short.some((l) => l.includes("more like that") && l.includes("/ops?all=1"))).toBe(true);
    expect(list((await b.go("GET", "/ops?all=1")).body).filter((l) => l.includes("payment failed"))).toHaveLength(12);
    expect((await b.go("GET", "/ops/customers?google=off")).body).toContain("Google disconnected");
    expect((await b.go("GET", "/ops/customers?google=off")).body.match(/<li><a href="\/ops\/customers\//g)).toHaveLength(1);
  });

  it("day one, with nobody in it, reads as empty and not as broken", async () => {
    const t = await ops();
    const { b } = await console_(t);
    const home = plain((await b.go("GET", "/ops")).body);
    expect(home).toContain("Nothing. All clear.");
    expect(home).toContain("none yet");
    expect(home).not.toMatch(/NaN|undefined|null|Infinity/);
    expect((await b.go("GET", "/ops/customers")).body).toContain("No one has signed up yet.");
    expect((await b.go("GET", "/ops/customers?q=maria")).body).toContain("No one found.");
    for (const url of ["/ops/jobs", "/ops/notices", "/ops/invites", "/ops/setup", "/ops/audit"]) expect((await b.go("GET", url)).statusCode, url).toBe(200);
  });

  it("keeps the overview short when sixty people are stuck, and reaches every customer by page", async () => {
    const t = await ops();
    for (let i = 0; i < 60; i++) await createAccount(t.ctx, { ownerName: `Owner ${i}`, businessName: `Business number ${i}`, mobile: `+1512555${String(1000 + i)}`, email: `o${i}@example.com` });
    t.clock.advance(2 * DAY);
    const { b } = await console_(t);
    const home = (await b.go("GET", "/ops")).body;
    expect(home.match(/<textarea/g)).toHaveLength(8);
    expect(home).toContain("Show 42 more");
    const names = new Set<string>();
    for (const page of ["", "?page=2", "?page=3"]) for (const m of (await b.go("GET", `/ops/customers${page}`)).body.matchAll(/Business number \d+/g)) names.add(m[0]);
    expect(names.size).toBe(60);
    const first = (await b.go("GET", "/ops/customers?state=setup_email")).body;
    expect(first).toContain("state=setup_email&amp;page=2");
  });

  it("shows the whole log, page by page: it is evidence after a break-in", async () => {
    const t = await ops();
    for (let i = 0; i < 205; i++) {
      t.clock.advance(1000);
      await audit(t.ctx, { operator: OPERATOR, action: "searched", detail: `entry ${i}.` });
    }
    t.clock.advance(1000);
    const { b } = await console_(t);
    const first = (await b.go("GET", "/ops/audit")).body;
    expect(first).not.toContain("entry 0.");
    const older = /href="(\/ops\/audit\?before=[^"]+)"/.exec(first)![1]!;
    expect((await b.go("GET", older)).body).toContain("entry 0.");
    expect((await b.go("GET", "/ops/audit?before=nonsense")).statusCode).toBe(200);
  });

  it("a customer's page has the ways to reach them and says until when a refund is due", async () => {
    const t = await ops();
    const a = await createActiveAccount(t);
    const { b } = await console_(t);
    const page = async () => (await b.go("GET", `/ops/customers/${a.id}`)).body;
    expect(await page()).toContain(`href="sms:${a.mobile}"`);
    expect(await page()).not.toContain("First payment"); // still in trial
    await t.ctx.db.query(`UPDATE accounts SET billing_status = 'active', trial_ends_at = $2, first_paid_at = $3 WHERE id = $1`, [a.id, new Date(t.clock.now().getTime() - 5 * DAY), new Date(t.clock.now().getTime() - 4 * DAY)]);
    expect(plain(await page())).toContain("Refundable in full if they ask by December 27, 2026");
    await t.ctx.db.query(`UPDATE accounts SET trial_ends_at = $2, first_paid_at = $3 WHERE id = $1`, [a.id, new Date(t.clock.now().getTime() - 45 * DAY), new Date(t.clock.now().getTime() - 44 * DAY)]);
    expect(plain(await page())).toContain("The 30 days for a refund are over");
    // Someone who opted out isn't to be texted, from the operator's own phone either.
    await t.ctx.db.query(`UPDATE accounts SET sms_opted_out_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    expect(await page()).not.toContain('href="sms:');
    expect(textsTo(t)).toEqual([]);
  });

  it("dates a first payment that came late, or without a trial", async () => {
    const t = await ops();
    const a = await createActiveAccount(t);
    const now = t.clock.now();
    const ago = (d: number) => new Date(now.getTime() - d * DAY);
    const at = (more: object) => firstPayment({ ...a, billing_status: "active", trial_ends_at: null, first_paid_at: null, subscription_started_at: null, ...more }, now);
    expect(at({ trial_ends_at: ago(20), first_paid_at: ago(10) })).toEqual(ago(10)); // the card failed at first
    expect(at({ trial_ends_at: ago(20), first_paid_at: ago(19) })).toEqual(ago(20));
    expect(at({ subscription_started_at: ago(1) })).toEqual(ago(1));
    expect(at({ trial_ends_at: new Date(now.getTime() + DAY), subscription_started_at: ago(13) })).toBeNull();
    expect(at({ billing_status: "past_due", trial_ends_at: ago(1) })).toBeNull();
  });
});
