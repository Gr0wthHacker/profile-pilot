import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runOps } from "../scripts/ops.js";
import { parsePostmarkEvent, PostmarkEmail } from "../src/adapters/postmark.js";
import { SendRejectedError } from "../src/adapters/types.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { announcementEmail, getAnnouncement, NOTICE_DAYS, progress } from "../src/services/announcements.js";
import { recordAddressEvent } from "../src/services/delivery.js";
import { offboard, requestCancellation } from "../src/services/offboarding.js";
import { needsYou, sendNotice, testNotice, timeline, writeNotice } from "../src/services/operator.js";
import { buildDigest } from "../src/services/ops-digest.js";
import { buildServer } from "../src/web/server.js";
import { createTestEnv, drain, peer, realPg, type TestEnv } from "./helpers.js";

const OP = "founder@example.com";
const env = (more: Record<string, string> = {}) => createTestEnv({ OPERATOR_EMAILS: OP, ...more });
/** Dec 2 in the tests: Jan 1 is exactly 30 days on. */
const INPUT = { subject: "Your price goes up on January 1", body: "From January 1, Pilot is $45 a month instead of $39. Nothing else changes.", audience: "all", effectiveOn: "2027-01-01" };

let seq = 0;
async function payer(t: TestEnv, over: { plan?: string; status?: string; billing?: string; email?: string } = {}) {
  const n = ++seq;
  const a = await createAccount(t.ctx, { ownerName: `Owner${n} Smith`, businessName: `Shop ${n}`, mobile: `+1512555${String(2000 + n)}`, email: over.email ?? `o${n}@example.com` });
  await t.ctx.db.query(`UPDATE accounts SET status = $2, plan = $3, billing_status = $4, stripe_subscription_id = $5 WHERE id = $1`, [a.id, over.status ?? "active", over.plan ?? "pilot", over.billing ?? "active", `sub_n${n}`]);
  return requireAccount(t.ctx, a.id);
}
/** Runs what is due, and what becomes due over the next while (jobs are spaced out and retried with a delay). */
async function run(t: TestEnv, ms = 5 * 60_000, step = 60_000) {
  for (let i = 0; i <= ms; i += step) {
    await drain(t.ctx);
    t.clock.advance(step);
  }
}
async function tested(t: TestEnv, over: Partial<typeof INPUT> = {}) {
  const r = await writeNotice(t.ctx, OP, { ...INPUT, ...over });
  expect(r.ok, r.message).toBe(true);
  await testNotice(t.ctx, r.id!, OP, OP);
  await drain(t.ctx);
  return r.id!;
}
const to = (t: TestEnv, subject = INPUT.subject) => t.mocks.email.sent.filter((m) => m.subject === subject).map((m) => m.to).sort();

describe("writing a notice", () => {
  it("refuses a day sooner than 30 days away, a nonsense day, and an empty message", async () => {
    const t = await env();
    const say = async (over: Partial<typeof INPUT>) => (await writeNotice(t.ctx, OP, { ...INPUT, ...over })).message;
    expect(await say({ effectiveOn: "2026-12-31" })).toBe("It has to start at least 30 days from today, as our terms promise. The earliest day is 2027-01-01.");
    for (const effectiveOn of ["", "2027-02-30", "tomorrow", "2027-1-5"]) expect(await say({ effectiveOn })).toContain("Give the day it starts");
    expect(await say({ effectiveOn: "2030-01-01" })).toContain("more than two years");
    expect(await say({ subject: " " })).toBe("Write a subject.");
    expect(await say({ body: "short" })).toContain("Write the message");
    expect(await say({ audience: "everyone" })).toContain("Pick who gets it");
    expect(await say({})).toContain("Saved");
    expect((await t.ctx.db.query(`SELECT 1 FROM announcements`)).rowCount).toBe(1);
  });

  it("needs a test of these very words before it can go, and the right words typed", async () => {
    const t = await env();
    await payer(t);
    await payer(t);
    const { id } = await writeNotice(t.ctx, OP, INPUT);
    expect(await sendNotice(t.ctx, id!, OP, "SEND 2")).toEqual({ ok: false, message: "Send yourself a test first and read it." });
    expect((await testNotice(t.ctx, id!, OP, "someone@else.com")).ok).toBe(false);
    await testNotice(t.ctx, id!, OP, OP);
    expect((await sendNotice(t.ctx, id!, OP, "SEND 2")).ok).toBe(false); // asked for, not sent yet
    await drain(t.ctx);
    expect(t.mocks.email.sent).toEqual([expect.objectContaining({ to: OP, subject: `[Test] ${INPUT.subject}` })]);
    await writeNotice(t.ctx, OP, { ...INPUT, body: `${INPUT.body} Sorry.` }, id);
    expect((await sendNotice(t.ctx, id!, OP, "SEND 2")).message).toContain("test first");
    await testNotice(t.ctx, id!, OP, OP);
    await drain(t.ctx);
    for (const wrong of ["", "SEND", "SEND 3", "yes"]) expect(await sendNotice(t.ctx, id!, OP, wrong)).toEqual({ ok: false, message: "Type SEND 2 to send it to 2 customers." });
    expect((await sendNotice(t.ctx, id!, OP, " send  2 ")).ok).toBe(true);
    expect((await writeNotice(t.ctx, OP, INPUT, id)).message).toContain("can't change");
    // Waiting too long to press send counts against the 30 days.
    const late = await tested(t, { subject: "Another change" });
    t.clock.advance(DAY);
    expect((await sendNotice(t.ctx, late, OP, "SEND 2")).message).toContain("at least 30 days");
  });
});

describe("sending it", () => {
  it("reaches everyone with a running plan once, whether or not they take texts, and nobody else", async () => {
    const t = await env({ COMPANY_NAME: "Example Co LLC" });
    const paying = await payer(t);
    const trial = await payer(t, { billing: "trialing", status: "pending" }); // no texts, setup not even finished
    const calls = await payer(t, { plan: "calls", billing: "past_due" });
    const none = await payer(t, { billing: "none" });
    const lapsed = await payer(t, { billing: "canceled" });
    const leaving = await payer(t);
    await requestCancellation(t.ctx, leaving.id, "x");
    await t.ctx.db.query(`UPDATE jobs SET run_at = run_at + interval '1 day' WHERE type = 'account.offboard'`);
    const id = await tested(t);
    expect((await sendNotice(t.ctx, id, OP, "SEND 3")).message).toContain("3 customers");
    await run(t);
    expect(to(t)).toEqual([paying.email, trial.email, calls.email].sort());
    expect([none, lapsed, leaving].some((a) => to(t).includes(a.email))).toBe(false);
    expect(t.mocks.sms.sent).toEqual([]);
    const mail = t.mocks.email.sent.find((m) => m.to === paying.email)!;
    expect(mail.text).toBe(
      `Hi ${paying.owner_name.split(" ")[0]},\n\n${INPUT.body}\n\nThis starts on January 1, 2027. If you don't agree, you can cancel before then at https://pilot.test/account/cancel. If you're signed out, we'll email you a sign-in link first.\n\nQuestions? Write to help@example.com. We answer within one business day.\n\nProfile Pilot\nExample Co LLC`,
    );
    const p = await progress(t.ctx, id);
    expect(p).toMatchObject({ sent: 3, waiting: 0, left: 0, unreached: [] });
    expect(p.rows.every((r) => r.email && r.sent_at)).toBe(true);
    expect((await sendNotice(t.ctx, id, OP, "SEND 3")).message).toBe("Everyone it can reach has it.");
    expect((await timeline(t.ctx, paying)).items.find((i) => i.what === "Notice emailed")).toMatchObject({ body: INPUT.subject, note: "Sent" });
    const log = await t.ctx.db.query<{ action: string }>(`SELECT action FROM operator_audit ORDER BY at, action`);
    expect(log.rows.map((r) => r.action).sort()).toEqual(["notice-send", "notice-test", "notice-write"]);
    // One plan only.
    const pilot = await tested(t, { subject: "Calls change", audience: "calls", effectiveOn: "2027-02-01" });
    await sendNotice(t.ctx, pilot, OP, "SEND 1");
    await run(t);
    expect(to(t, "Calls change")).toEqual([calls.email]);
  });

  it("carries on after a crash and an outage without a second copy to anyone", async () => {
    const t = await env();
    const all = [];
    for (let i = 0; i < 6; i++) all.push(await payer(t));
    const id = await tested(t);
    await sendNotice(t.ctx, id, OP, "SEND 6");
    const real = t.mocks.email.send.bind(t.mocks.email);
    let n = 0;
    vi.spyOn(t.mocks.email, "send").mockImplementation(async (m) => {
      n++;
      if (n === 1) throw new Error("Postmark is down"); // never got there
      const r = await real(m);
      if (n === 2) throw new Error("socket hang up"); // got there, and we never heard
      return r;
    });
    // A worker died right after handing one over: its job is still "running" and the row says "sending".
    const [dead] = (await t.ctx.db.query<{ id: string; payload: { accountId: string } }>(`SELECT id, payload FROM jobs WHERE type = 'announcement.send' ORDER BY seq DESC LIMIT 1`)).rows;
    await real({ to: all.find((a) => a.id === dead!.payload.accountId)!.email, ...announcementEmail(t.ctx, (await getAnnouncement(t.ctx, id))!, "X"), notice: { ref: `${id}:${dead!.payload.accountId}:1` } });
    await t.ctx.db.query(`UPDATE announcement_sends SET status = 'sending' WHERE account_id = $1`, [dead!.payload.accountId]);
    await t.ctx.db.query(`UPDATE jobs SET status = 'running', attempts = 1, lock_token = 'gone', locked_at = $2 WHERE id = $1`, [dead!.id, t.clock.now()]);
    await run(t, 20 * 60_000);
    expect(to(t)).toEqual(all.map((a) => a.email).sort());
    expect(await progress(t.ctx, id)).toMatchObject({ sent: 6, waiting: 0, unreached: [] });
  });

  it.skipIf(!realPg)("the send button pressed twice at once sends one each", async () => {
    const t = await env();
    for (let i = 0; i < 5; i++) await payer(t);
    const id = await tested(t);
    const r = await Promise.all([sendNotice(t.ctx, id, OP, "SEND 5"), sendNotice(peer(t), id, OP, "SEND 5")]);
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    await run(t);
    expect(to(t)).toHaveLength(5);
  });

  it("lists bounced addresses, keeps nagging about them, and offers a mended one and late joiners", async () => {
    const t = await env();
    const [ok, dead, refused, later, gone] = [await payer(t), await payer(t), await payer(t), await payer(t), await payer(t)];
    await recordAddressEvent(t.ctx, { address: dead.email, dead: true, reason: "bounce" });
    const id = await tested(t);
    const real = t.mocks.email.send.bind(t.mocks.email);
    vi.spyOn(t.mocks.email, "send").mockImplementation(async (m) => {
      if (m.to === refused.email) throw new SendRejectedError("inactive", "bad_address", "406");
      return real(m);
    });
    await sendNotice(t.ctx, id, OP, "SEND 5");
    await requestCancellation(t.ctx, gone.id, "left before it went");
    await offboard(t.ctx, gone.id);
    await run(t);
    await recordAddressEvent(t.ctx, { address: later.email, dead: true, reason: "bounce" }); // accepted, then came back
    const p = await progress(t.ctx, id);
    expect(p).toMatchObject({ sent: 1, waiting: 0, left: 1 });
    expect(p.unreached.map((u) => u.email).sort()).toEqual([dead.email, refused.email, later.email].sort());
    // Refused by the notices stream alone: they may have unsubscribed there, and still get their billing mail.
    expect((await requireAccount(t.ctx, refused.id)) as unknown as { email_failed_address: string | null }).toMatchObject({ email_failed_address: null });
    const item = (await needsYou(t.ctx)).find((n) => n.kind === "notice")!;
    expect(item).toMatchObject({ daily: true, link: `/ops/notices/${id}`, text: expect.stringContaining("didn't reach 3 customers. It starts Jan 1") });
    expect((await buildDigest(t.ctx))!.text).toContain(`https://pilot.test/ops/notices/${id}`);
    // A new address for one, and someone new on the plan. Twenty days on it is too late for a first send, not for these.
    vi.mocked(t.mocks.email.send).mockRestore();
    t.clock.advance(20 * DAY);
    await t.ctx.db.query(`UPDATE accounts SET email = 'fixed@example.com' WHERE id = $1`, [dead.id]);
    const fresh = await payer(t);
    expect((await sendNotice(t.ctx, id, OP, "SEND 1")).message).toContain("Type SEND 3"); // the refused one is tried again too
    expect((await sendNotice(t.ctx, id, OP, "SEND 3")).ok).toBe(true);
    await run(t);
    expect(to(t)).toEqual([ok.email, later.email, "fixed@example.com", refused.email, fresh.email].sort());
    t.clock.advance(15 * DAY);
    await payer(t);
    expect((await sendNotice(t.ctx, id, OP, "SEND 1")).message).toContain("already started");
    expect((await needsYou(t.ctx)).filter((n) => n.kind === "notice")).toEqual([]);
  });

  it("an outage longer than its tries alerts us, and sending again asks first whether it went", async () => {
    const t = await env();
    const a = await payer(t);
    const id = await tested(t);
    const send = vi.spyOn(t.mocks.email, "send").mockRejectedValue(new Error("Postmark is down"));
    await sendNotice(t.ctx, id, OP, "SEND 1");
    await run(t, 6 * HOUR, 10 * 60_000);
    expect(t.mocks.alerts.sent.map((x) => x.title)).toContain("job announcement.send gave up");
    expect((await progress(t.ctx, id)).unreached).toMatchObject([{ account_id: a.id, why: "gave up after several tries" }]);
    send.mockRestore();
    const asked = vi.spyOn(t.mocks.email, "noticeWasSent");
    expect((await sendNotice(t.ctx, id, OP, "SEND 1")).ok).toBe(true);
    await run(t);
    expect(asked).toHaveBeenCalled();
    expect(to(t)).toEqual([a.email]);
  });
});

describe("in the console", () => {
  it("walks from writing to sent, escapes what was typed, and exists only for operators", async () => {
    const t = await env();
    await payer(t);
    const app = await buildServer(t.ctx);
    expect((await app.inject({ method: "GET", url: "/ops/notices" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/ops/notices", payload: {} })).statusCode).toBe(401);
    t.mocks.google.identity = { sub: "op", email: OP, emailVerified: true };
    const jar = new Map<string, string>();
    const go = async (method: "GET" | "POST", url: string, form?: Record<string, string>) => {
      const res = await app.inject({ method, url, headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, payload: form ? new URLSearchParams(form).toString() : undefined });
      for (const c of ([] as string[]).concat(res.headers["set-cookie"] ?? [])) jar.set(c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1).split(";")[0]!);
      return res;
    };
    const back = new URL(String((await go("GET", "/ops/login")).headers.location));
    await go("GET", back.pathname + back.search);
    const form = await go("GET", "/ops/notices/new");
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    expect(form.body).toContain('min="2027-01-01"');
    const fields = { csrf, subject: "Price <b>change</b>", body: "From January 1, Pilot is $27 a month. <script>alert(1)</script>", audience: "all" };
    const early = await go("POST", "/ops/notices", { ...fields, effective_on: "2026-12-20" });
    expect(early.statusCode).toBe(400);
    expect(early.body).toContain("at least 30 days from today");
    expect(early.body).toContain("Price &lt;b&gt;change"); // what they typed is still there
    const saved = await go("POST", "/ops/notices", { ...fields, effective_on: "2027-01-01" });
    expect(saved.statusCode).toBe(303);
    const at = String(saved.headers.location);
    const page = await go("GET", at);
    expect(page.body).not.toMatch(/<script|<b>change/);
    expect(page.body).toContain("This starts on January 1, 2027.");
    expect(page.body).toContain("It would go to 1 customer.");
    expect(page.body).not.toContain(`action="${at}/send"`);
    expect((await go("POST", `${at}/send`, { csrf, words: "SEND 1" })).statusCode).toBe(400);
    expect((await go("POST", `${at}/test`, { csrf: "wrong" })).statusCode).toBe(403);
    expect((await go("POST", `${at}/test`, { csrf })).body).toContain(`A test is on its way to ${OP}`);
    await drain(t.ctx);
    expect((await go("GET", at)).body).toContain("Type SEND 1 to send it");
    expect((await go("POST", `${at}/send`, { csrf, words: "send" })).statusCode).toBe(400);
    expect((await go("POST", `${at}/send`, { csrf, words: "send 1" })).body).toContain("On its way to 1 customer.");
    await run(t);
    expect((await go("GET", at)).body).toContain("Everyone it can reach has it.");
    expect((await go("GET", `${at}/edit`)).statusCode).toBe(302);
    expect((await go("GET", "/ops/notices")).body).toContain("Price &lt;b&gt;change");
    expect((await go("GET", "/ops/notices/nope")).statusCode).toBe(404);
    await app.close();
  });

  it("does the same from the command line", async () => {
    const t = await env();
    await payer(t);
    const cli = async (...argv: string[]) => {
      const lines: string[] = [];
      const code = await runOps(t.ctx, argv, (l) => lines.push(l), "cli:test");
      return { code, out: lines.join("\n") };
    };
    const file = join(tmpdir(), `notice-${process.pid}.txt`);
    writeFileSync(file, INPUT.body);
    expect((await cli("notices")).out).toBe("None.");
    expect(await cli("notice")).toMatchObject({ code: 2 });
    expect(await cli("notice", "new", "all", "2026-12-05", INPUT.subject, file)).toMatchObject({ code: 1, out: expect.stringContaining("at least 30 days") });
    expect(await cli("notice", "new", "all", "2027-01-01", INPUT.subject, `${file}.missing`)).toMatchObject({ code: 1 });
    const made = await cli("notice", "new", "all", "2027-01-01", INPUT.subject, file);
    expect(made.code).toBe(0);
    const id = /Saved as ([0-9a-f-]{36})/.exec(made.out)![1]!;
    expect((await cli("notice", "show", id)).out).toContain("Send yourself a test first");
    expect(await cli("notice", "test", id, OP)).toMatchObject({ code: 0 });
    await drain(t.ctx);
    expect((await cli("notice", "show", id)).out).toContain(`To send it to 1 customer: notice send ${id} SEND 1`);
    expect(await cli("notice", "send", id, "SEND", "9")).toMatchObject({ code: 1 });
    expect(await cli("notice", "send", id, "SEND", "1")).toMatchObject({ code: 0 });
    await run(t);
    expect((await cli("notice", "show", id)).out).toContain("1 sent, 0 waiting");
    expect((await cli("notices")).out).toContain(INPUT.subject);
  });
});

describe("Postmark", () => {
  it("sends notices on their own stream with a mark, and can find one again", async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    let total = 0;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined });
      return new Response(JSON.stringify(init?.body ? { MessageID: "m1" } : { TotalCount: total, Messages: [] }));
    }) as typeof fetch;
    const pm = new PostmarkEmail("k", "Pilot <p@x.test>", fetchImpl, "broadcasts");
    await pm.send({ to: "a@b.test", subject: "s", text: "t" });
    expect(calls[0]!.body).toEqual({ From: "Pilot <p@x.test>", To: "a@b.test", Subject: "s", TextBody: "t", MessageStream: "outbound" });
    const ref = `${"a".repeat(36)}:${"b".repeat(36)}:12`;
    expect(ref.length).toBeLessThanOrEqual(80); // Postmark's limit for a metadata value
    await pm.send({ to: "a@b.test", subject: "s", text: "t", notice: { ref } });
    expect(calls[1]!.body).toMatchObject({ MessageStream: "broadcasts", Metadata: { notice: ref } });
    expect(await pm.noticeWasSent(ref)).toBe(false);
    total = 1;
    expect(await pm.noticeWasSent(ref)).toBe(true);
    const q = new URL(calls[2]!.url);
    expect(q.pathname).toBe("/messages/outbound");
    expect(Object.fromEntries(q.searchParams)).toEqual({ count: "1", offset: "0", messagestream: "broadcasts", metadata_notice: ref });
  });

  it("an unsubscribe from notices doesn't stop billing mail, and a bounce there counts", () => {
    const e = { Email: "a@b.test", Recipient: "a@b.test", Inactive: true, SuppressSending: true, SuppressionReason: "ManualSuppression", MessageStream: "broadcasts" };
    expect(parsePostmarkEvent({ ...e, RecordType: "SubscriptionChange" })).toBe(null);
    expect(parsePostmarkEvent({ ...e, RecordType: "SpamComplaint" })).toBe(null);
    expect(parsePostmarkEvent({ ...e, RecordType: "Bounce" })).toEqual({ address: "a@b.test", dead: true, reason: "bounce" });
    expect(parsePostmarkEvent({ ...e, RecordType: "SubscriptionChange", MessageStream: "outbound" })).toMatchObject({ dead: true });
  });
});

describe("the terms", () => {
  it("promise what this does", async () => {
    const t = await env();
    const app = await buildServer(t.ctx);
    expect((await app.inject({ method: "GET", url: "/terms" })).body.replace(/&#39;/g, "'")).toContain(`we'll email you at least ${NOTICE_DAYS} days before the change takes effect`);
    await app.close();
  });
});
