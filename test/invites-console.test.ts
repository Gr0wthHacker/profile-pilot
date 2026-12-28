import { describe, expect, it } from "vitest";
import { runOps } from "../scripts/ops.js";
import { hmac } from "../src/lib/crypto.js";
import { DAY, HOUR } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { saveLeaving } from "../src/services/feedback.js";
import { listInvites } from "../src/services/invite-console.js";
import { buildDigest } from "../src/services/ops-digest.js";
import { setupMessage, stuckInSetup } from "../src/services/setup-help.js";
import type { State } from "../src/services/operator.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, type TestEnv } from "./helpers.js";

const OP = "founder@example.com";
async function consoleFor(t: TestEnv) {
  const app = await buildServer(t.ctx);
  const value = `${Buffer.from(OP).toString("base64url")}.${t.clock.now().getTime()}`;
  const cookie = `__Host-pp_ops=${value}.${hmac(t.ctx.sessionSecret, `ops_session:${value}`)}`;
  const get = (url: string, as = cookie) => app.inject({ method: "GET", url, headers: { cookie: as } });
  const post = (url: string, form: Record<string, string>, as = cookie) => app.inject({ method: "POST", url, headers: { cookie: as, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(form).toString() });
  const csrf = /name="csrf" value="([^"]+)"/.exec((await get("/ops")).body)![1]!;
  return { get, post, csrf, close: () => app.close() };
}
const un = (s: string) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

describe("invites in the console", () => {
  it("makes one, shows the message to copy, and sends nothing itself", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: OP });
    const c = await consoleFor(t);
    const form = { csrf: c.csrf, first_name: "Maria", business_name: "Rivera <b>Plumbing", mobile: "512 555 0142", email: "Maria@Example.com", days: "30", note: "met at the supply house" };
    expect((await c.post("/ops/invites", { ...form })).statusCode).toBe(400); // a name that isn't one
    const bad: Array<[string, string]> = [["days", "91"], ["days", "7"], ["days", "x"], ["mobile", "12"], ["email", "nope"], ["first_name", ""]];
    for (const [k, v] of bad) expect((await c.post("/ops/invites", { ...form, business_name: "Rivera Plumbing", [k]: v })).statusCode, `${k}=${v}`).toBe(400);
    const made = await c.post("/ops/invites", { ...form, business_name: "Rivera Plumbing" });
    expect(made.statusCode).toBe(303);
    const page = un((await c.get(String(made.headers.location))).body);
    const [i] = await listInvites(t.ctx);
    expect(page).toContain("Hi Maria, here's your invite to try Profile Pilot for Rivera Plumbing.");
    expect(page).toContain("Your first 30 days are free.");
    expect(page).toContain(`works until Dec 16: https://pilot.test/start?invite=${i!.token}`);
    expect(page).toContain("sms:+15125550142?&body=Hi%20Maria");
    expect(page).toContain("mailto:maria%40example.com?subject=");
    expect(page).toContain("met at the supply house");
    // The note is never in what goes to them.
    const public_ = await c.get(`/start?invite=${i!.token}`, "");
    expect(public_.body).not.toContain("supply house");
    for (let d = 0; d < 20; d++) {
      await schedulerTick(t.ctx);
      await drain(t.ctx);
      t.clock.advance(DAY);
    }
    expect(t.mocks.sms.sent).toEqual([]);
    expect(t.mocks.email.sent.filter((m) => m.to !== OP)).toEqual([]);
    expect((await t.ctx.db.query(`SELECT 1 FROM operator_audit WHERE action = 'invite' AND detail NOT LIKE '%Maria%'`)).rowCount).toBe(1);
    await c.close();
  });

  it("withdraws one, deletes its details at once, and needs a real session for all of it", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: OP });
    const c = await consoleFor(t);
    const { headers } = await c.post("/ops/invites", { csrf: c.csrf, first_name: "Maria", business_name: "Rivera Plumbing", mobile: "(512) 555-0142" });
    const at = String(headers.location);
    expect((await c.get(at, "")).statusCode).toBe(401);
    expect((await c.get("/ops/invites", "")).statusCode).toBe(401);
    expect((await c.post(`${at}/withdraw`, { csrf: c.csrf }, "")).statusCode).toBe(401);
    expect((await c.post(`${at}/withdraw`, { csrf: "x" })).statusCode).toBe(403);
    expect((await c.post(`${at}/withdraw`, { csrf: c.csrf })).statusCode).toBe(200);
    const [i] = await listInvites(t.ctx);
    expect(i).toMatchObject({ status: "Withdrawn", first_name: null, business_name: null, mobile: null });
    expect((await c.get(`/start?invite=${i!.token}`, "")).statusCode).toBe(410);
    expect((await c.post(`${at}/withdraw`, { csrf: c.csrf })).statusCode).toBe(400);
    await c.close();
  });

  it("warns when the person already has an account, had a trial, or has another open invite", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: OP });
    const a = await createActiveAccount(t);
    const c = await consoleFor(t);
    const make = async () => un((await c.get(String((await c.post("/ops/invites", { csrf: c.csrf, first_name: "Maria", business_name: "Rivera Plumbing", mobile: "(512) 555-0142" })).headers.location))).body);
    expect(await make()).toContain("already has an account");
    await t.ctx.db.query(`UPDATE accounts SET status = 'deleted' WHERE id = $1`, [a.id]);
    t.clock.advance(2 * 60_000); // later than a second press of the same button, which makes no second invite
    const second = await make();
    expect(second).toContain("has had a free trial before");
    expect(second).toContain("another open invite");
    await c.close();
  });

  it("works from the command line, with the same message", async () => {
    const t = await createTestEnv();
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      return { code: await runOps(t.ctx, argv, (l) => out.push(l), "cli:test"), out: out.join("\n") };
    };
    expect((await run("invite", "new", "Maria")).code).toBe(2);
    const made = await run("invite", "new", "Maria", "Rivera Plumbing", "--mobile", "(512) 555-0142", "--days", "60", "--note", "cousin of Sam");
    expect(made.code).toBe(0);
    expect(made.out).toContain("Your first 60 days are free.");
    const [i] = await listInvites(t.ctx);
    expect((await run("invites")).out).toContain("Rivera Plumbing, Maria: Not opened. 60 free days. cousin of Sam");
    expect((await run("invite", "show", i!.id)).out).toContain(i!.token);
    expect((await run("invite", "withdraw", i!.id)).code).toBe(0);
    expect((await run("invite", "withdraw", i!.id)).code).toBe(1);
  });
});

describe("who is stuck, and what to write to them", () => {
  it("lists people a day after their last step, with words for that step and nothing sent", async () => {
    const t = await createTestEnv({ OPERATOR_EMAILS: OP });
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", businessName: "Rivera Plumbing", mobile: "+15125550142", email: "maria@example.com" });
    t.clock.advance(23 * HOUR);
    expect(await stuckInSetup(t.ctx)).toEqual([]);
    t.clock.advance(2 * HOUR);
    expect((await stuckInSetup(t.ctx))[0]).toMatchObject({ name: "Rivera Plumbing", state: "setup_email" });
    // A step forward starts the day again.
    await t.ctx.db.query(`UPDATE accounts SET email_confirmed_at = $2, billing_status = 'trialing', stripe_subscription_id = 'sub_1', subscription_started_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    t.clock.advance(20 * HOUR);
    const { connectGoogle } = await import("../src/services/onboarding.js");
    await connectGoogle(t.ctx, a.id, { accessToken: "a", refreshToken: "r", expiresAt: new Date(t.clock.now().getTime() + HOUR), idToken: { sub: "g1", email: "g@example.com" } } as Parameters<typeof connectGoogle>[2]);
    t.clock.advance(20 * HOUR);
    expect(await stuckInSetup(t.ctx)).toEqual([]);
    t.clock.advance(5 * HOUR);
    const c = await consoleFor(t);
    const home = un((await c.get("/ops")).body);
    expect(home).toContain("Stuck in setup for over a day");
    expect(home).toMatch(/<textarea readonly[^>]*>Hi Maria, .*https:\/\/pilot\.test\/login/s);
    expect(home).toContain("sms:+15125550142?&body=");
    expect(un((await c.get(`/ops/customers/${a.id}`)).body)).toContain("Words you could send them");
    expect(t.mocks.sms.sent).toEqual([]);
    // Someone who texted STOP isn't written to.
    await t.ctx.db.query(`UPDATE accounts SET sms_opted_out_at = $2 WHERE id = $1`, [a.id, t.clock.now()]);
    expect(await stuckInSetup(t.ctx)).toEqual([]);
    await c.close();
  });

  it("has true, plain words for every step", async () => {
    const t = await createTestEnv();
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: "+15125550142", email: "maria@example.com" });
    await t.ctx.db.query(`UPDATE accounts SET trial_days = 30 WHERE id = $1`, [a.id]);
    const b = await requireAccount(t.ctx, a.id);
    const steps: State[] = ["setup_email", "setup_card", "setup_google", "setup_location", "setup_consent", "setup_texting"];
    const words = await Promise.all(steps.map((s) => setupMessage(t.ctx, b, s)));
    for (const w of words) {
      expect(w).toMatch(/^Hi Maria, /);
      expect(w!.length).toBeLessThan(420);
      expect(w).not.toMatch(/undefined|null|[–—]| - /);
    }
    expect(words[1]).toContain("Nothing is charged for 30 days");
    expect(await setupMessage(t.ctx, { ...b, stripe_subscription_id: "sub_old" }, "setup_card")).not.toContain("Nothing is charged");
    expect(await setupMessage(t.ctx, { ...b, sms_consent_at: null }, "setup_texting")).toContain("text START to (555) 555-0100");
    expect(await setupMessage(t.ctx, b, "trialing")).toBeNull();
  });
});

it("reasons are on the overview and the customer's page, and invites in the Monday email", async () => {
  const t = await createTestEnv({ OPERATOR_EMAILS: OP });
  const a = await createActiveAccount(t);
  await saveLeaving(t.ctx, a.id, "bother", `Too many steps <script>alert("x")</script>`);
  const c = await consoleFor(t);
  await c.post("/ops/invites", { csrf: c.csrf, first_name: "Sam", business_name: "Lee Roofing" });
  const home = (await c.get("/ops")).body;
  expect(home).toContain("Why people left, in 90 days");
  expect(home).toContain("Too much bother to set up or use");
  expect(home).not.toContain("<script>");
  expect(home).toContain("1 not opened, 0 opened, 0 in setup, 0 live");
  expect(un((await c.get(`/ops/customers/${a.id}`)).body)).toContain("Why they left: Too much bother");
  t.clock.set(new Date("2026-12-07T14:00:00Z"));
  expect((await buildDigest(t.ctx))!.text).toContain("- Invites: 1 not opened");
  await c.close();
});
