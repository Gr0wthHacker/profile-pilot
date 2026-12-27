import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parsePostmarkEvent, PostmarkEmail } from "../src/adapters/postmark.js";
import { TelnyxSms } from "../src/adapters/telnyx.js";
import { type DeliveryReceipt, SendRejectedError } from "../src/adapters/types.js";
import { RetryAfterError } from "../src/lib/http.js";
import { drain } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { sendToOwner } from "../src/services/messaging.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, failQueryOnce, OWNER_MOBILE, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => (async () => new Response(JSON.stringify(body), { status, headers })) as typeof fetch;
const telnyx = (f: typeof fetch = answer(200, {})) => new TelnyxSms("key", rawKey, "profile", f);

function signed(event: unknown) {
  const body = JSON.stringify(event);
  const ts = String(Math.floor(Date.now() / 1000));
  return [body, { "telnyx-timestamp": ts, "telnyx-signature-ed25519": sign(null, Buffer.from(`${ts}|${body}`), privateKey).toString("base64") }] as const;
}
/** The shape in Telnyx's "receiving webhooks" guide (Dec 2026). */
const finalized = (status: string, errors: unknown[] = []) => ({
  data: { event_type: "message.finalized", id: "ev-1", record_type: "event", payload: { id: "msg-1", direction: "outbound", from: { phone_number: "+15555550100" }, to: [{ phone_number: OWNER_MOBILE, status, carrier: "AT&T" }], text: "hi", errors } },
  meta: { attempt: 1 },
});

async function webhook(t: TestEnv, receipt: DeliveryReceipt) {
  const app = await buildServer(t.ctx);
  const res = await app.inject({ method: "POST", url: "/webhooks/telnyx", headers: { "content-type": "application/json", "x-mock-signature": "ok" }, payload: JSON.stringify({ receipt }) });
  await app.close();
  return res.statusCode;
}
const message = async (t: TestEnv, kind = "info") =>
  (await t.ctx.db.query<{ id: string; provider_id: string; status: string; delivery_status: string | null; delivery_code: string | null; error: string | null; email_copy_status: string }>(`SELECT * FROM messages WHERE kind = $1 ORDER BY created_at DESC LIMIT 1`, [kind])).rows[0]!;
const jobAttempts = async (t: TestEnv) => (await t.ctx.db.query<{ attempts: number; status: string }>(`SELECT attempts, status FROM jobs WHERE type = 'message.deliver' ORDER BY seq DESC LIMIT 1`)).rows[0]!;

describe("Telnyx receipts and refusals", () => {
  it("reads message.finalized, and ignores message.sent", () => {
    expect(telnyx().parseWebhook(...signed(finalized("delivered")))).toEqual({ type: "receipt", receipt: { providerId: "msg-1", status: "delivered" } });
    expect(telnyx().parseWebhook(...signed(finalized("delivery_failed", [{ code: "40001", title: "Not routable", detail: "to +15125550142" }])))).toEqual({
      type: "receipt",
      receipt: { providerId: "msg-1", status: "failed", code: "40001", detail: "Not routable", reason: "bad_number" },
    });
    expect(telnyx().parseWebhook(...signed(finalized("sending_failed", [{ code: 40010, title: "Not 10DLC registered" }])))).toMatchObject({ receipt: { code: "40010", reason: "sender" } });
    expect(telnyx().parseWebhook(...signed(finalized("delivery_unconfirmed")))).toMatchObject({ receipt: { status: "unconfirmed" } });
    expect(telnyx().parseWebhook(...signed({ data: { event_type: "message.sent", payload: finalized("sent").data.payload } }))).toEqual({ type: "ignored" });
    expect(telnyx().parseInbound(...signed(finalized("delivered")))).toBeNull();
  });

  it("tells a block, a dead number, a busy queue and an outage apart, without quoting phone numbers", async () => {
    const refuse = (status: number, code: string, title = "x") => telnyx(answer(status, { errors: [{ code, title, detail: "from +15555550100 to +15125550142" }] })).send({ from: "a", to: "b", text: "c" });
    await expect(refuse(400, "40300", "Blocked due to STOP message")).rejects.toMatchObject({ reason: "blocked", code: "40300", message: "Telnyx refused the text: 40300 Blocked due to STOP message" });
    await expect(refuse(400, "40310")).rejects.toMatchObject({ reason: "bad_number" });
    await expect(refuse(403, "40333")).rejects.toMatchObject({ reason: "sender" });
    await expect(refuse(400, "40318")).rejects.toBeInstanceOf(RetryAfterError);
    await expect(refuse(429, "10011")).rejects.toBeInstanceOf(RetryAfterError);
    const odd = await refuse(500, "99999").catch((e: Error) => e);
    expect(odd).not.toBeInstanceOf(SendRejectedError);
    expect((odd as Error).message).not.toContain("5125550142");
  });

  it("marks a text delivered or failed when the carrier says so, once", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await sendToOwner(t.ctx, a, { kind: "info", body: "one" });
    await drain(t.ctx);
    const id = (await message(t)).provider_id;
    expect(await webhook(t, { providerId: id, status: "delivered" })).toBe(200);
    expect(await message(t)).toMatchObject({ status: "sent", delivery_status: "delivered" });
    // A late contradiction doesn't undo it.
    await webhook(t, { providerId: id, status: "failed", code: "40008", reason: "carrier" });
    expect(await message(t)).toMatchObject({ status: "sent", delivery_status: "delivered" });
  });

  it("a receipt that beats our own update is applied a moment later; one for a stranger is dropped quietly", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await webhook(t, { providerId: "mock-sms-1", status: "failed", code: "40001", reason: "bad_number" });
    await webhook(t, { providerId: "someone-elses", status: "delivered" });
    await drain(t.ctx);
    await sendToOwner(t.ctx, a, { kind: "info", body: "one" });
    for (let i = 0; i < 4; i++) {
      await drain(t.ctx);
      t.clock.advance(3 * 60_000);
    }
    expect(await message(t)).toMatchObject({ status: "failed", delivery_code: "40001" });
    expect((await t.ctx.db.query(`SELECT 1 FROM jobs WHERE status <> 'done'`)).rows).toHaveLength(0);
    expect(t.mocks.alerts.sent).toHaveLength(0);
  });

  it("emails an owner whose number can't get texts, once a week, not once per text", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    for (let i = 0; i < 3; i++) {
      await sendToOwner(t.ctx, a, { kind: "info", body: `text ${i}` });
      await drain(t.ctx);
      await webhook(t, { providerId: `mock-sms-${i + 1}`, status: "failed", code: "40001", detail: "Not routable", reason: "bad_number" });
      await drain(t.ctx);
      t.clock.advance(1000);
    }
    const told = t.mocks.email.sent.filter((m) => m.subject.includes("aren't reaching you"));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("can't get texts");
    expect(told[0]!.text).not.toContain("5125550142");
  });

  it("someone who signed up with a landline is told where to enter a mobile", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET status = 'pending', sms_opt_in_at = NULL`);
    t.mocks.sms.send = async () => {
      throw new SendRejectedError("Telnyx refused the text: 40001 Not routable", "bad_number", "40001");
    };
    await sendToOwner(t.ctx, a, { kind: "opt_in_prompt", body: "Reply YES" });
    await drain(t.ctx);
    expect(t.mocks.email.sent.find((m) => m.subject.includes("aren't reaching you"))?.text).toContain("https://pilot.test/onboarding");
  });

  it("one lost text is not a pattern; two in a row are", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const send = async (n: number, status: "delivered" | "failed") => {
      await sendToOwner(t.ctx, a, { kind: "info", body: `text ${n}` });
      await drain(t.ctx);
      await webhook(t, { providerId: `mock-sms-${n}`, status, code: status === "failed" ? "40008" : undefined, reason: "carrier" });
      await drain(t.ctx);
      t.clock.advance(60_000);
    };
    const told = () => t.mocks.email.sent.filter((m) => m.subject.includes("aren't reaching you")).length;
    await send(1, "failed");
    await send(2, "delivered");
    await send(3, "failed");
    expect(told()).toBe(0);
    await send(4, "failed");
    expect(told()).toBe(1);
  });

  it("alerts us when several owners' texts fail (filtering), and at once when it is our number", async () => {
    const t = await createTestEnv();
    for (let i = 0; i < 6; i++) {
      const a = await createActiveAccount(t, { mobile: `+1512555${2000 + i}`, locationId: String(5000 + i) });
      await sendToOwner(t.ctx, a, { kind: "info", body: "hi" });
      await drain(t.ctx);
      await webhook(t, { providerId: `mock-sms-${i + 1}`, status: "failed", code: "40002", reason: "carrier" });
      expect(t.mocks.alerts.sent.length).toBe(i < 4 ? 0 : 1);
    }
    expect(t.mocks.alerts.sent[0]).toMatchObject({ detail: { failedLastHour: 5, owners: 5, codes: "40002" } });
    const b = await createActiveAccount(t, { mobile: "+15125553000", locationId: "6000" });
    await sendToOwner(t.ctx, b, { kind: "info", body: "hi" });
    await drain(t.ctx);
    await webhook(t, { providerId: "mock-sms-7", status: "failed", code: "40010", reason: "sender" });
    expect(t.mocks.alerts.sent.at(-1)!.title).toContain("our number, campaign or account");
  });
});

describe("Telnyx's own STOP block", () => {
  const blocked = () => new SendRejectedError("Telnyx refused the text: 40300 Blocked due to STOP message", "blocked", "40300");

  it("the STOP confirmation being refused is final and quiet: no retries, no page, and the email copy still goes", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.sms.send = async () => {
      throw blocked();
    };
    await ownerTexts(t, "STOP");
    expect(await message(t, "stop_confirm")).toMatchObject({ status: "failed", email_copy_status: "sent" });
    expect(await jobAttempts(t)).toMatchObject({ attempts: 1, status: "done" });
    expect(t.mocks.alerts.sent).toHaveLength(0);
    expect(t.mocks.email.sent).toHaveLength(1);
    expect(t.mocks.email.sent[0]!.text).toContain("Reply START before then");
    expect(t.mocks.email.sent[0]!.text).toContain("We couldn't get this to (***) ***-0142 as a text");
  });

  it("START's confirmation waits for the block to lift; if it never does the owner is told to text START", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await ownerTexts(t, "STOP");
    const orig = t.mocks.sms.send.bind(t.mocks.sms);
    let refusals = 1;
    t.mocks.sms.send = async (m) => {
      if (refusals-- > 0) throw blocked();
      return orig(m);
    };
    await ownerTexts(t, "START");
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(textsTo(t).at(-1)).toContain("you're back on");

    // "Yes" after STOP counts for us, but only START lifts Telnyx's block.
    await ownerTexts(t, "STOP");
    refusals = 100;
    await ownerTexts(t, "YES");
    for (let i = 0; i < 4; i++) {
      t.clock.advance(10 * 60_000);
      await drain(t.ctx);
    }
    const told = t.mocks.email.sent.filter((m) => m.subject.includes("aren't reaching you"));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("text the word START");
    expect(t.mocks.alerts.sent).toHaveLength(0);
  });

  it("our own number being refused pages a person on the first try and keeps retrying", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.sms.send = async () => {
      throw new SendRejectedError("Telnyx refused the text: 40333 Spend limit reached", "sender", "40333");
    };
    await sendToOwner(t.ctx, a, { kind: "info", body: "hi" });
    await drain(t.ctx);
    expect(t.mocks.alerts.sent).toHaveLength(1);
    expect(await jobAttempts(t)).toMatchObject({ status: "queued" });
  });
});

describe("an inbound text is not lost to a passing database error", () => {
  it("tries again inside the webhook, because Telnyx won't", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    failQueryOnce(t, (sql) => sql.includes("SELECT * FROM accounts WHERE mobile"));
    const app = await buildServer(t.ctx);
    const res = await app.inject({ method: "POST", url: "/webhooks/telnyx", headers: { "content-type": "application/json", "x-mock-signature": "ok" }, payload: JSON.stringify({ providerId: "in-x", from: OWNER_MOBILE, to: "+15555550100", text: "STOP" }) });
    expect(res.statusCode).toBe(200);
    expect((await t.ctx.db.query(`SELECT 1 FROM accounts WHERE sms_opted_out_at IS NOT NULL`)).rows).toHaveLength(1);
    await app.close();
  });
});

describe("the database going away halfway through an inbound text", () => {
  it("doesn't leave the text looking handled", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    // Logged, then the connection drops: neither the STOP nor the clean-up gets through the first time.
    let down = 0;
    const query = t.ctx.db.query.bind(t.ctx.db);
    const tx = t.ctx.db.tx.bind(t.ctx.db);
    t.ctx.db.tx = (async (fn: Parameters<typeof tx>[0]) => {
      if (down++ === 0) throw new Error("connection lost");
      return tx(fn);
    }) as typeof tx;
    let cleanups = 0;
    t.ctx.db.query = (async (sql: string, p?: unknown[]) => {
      if (sql.includes("owner_text_failed") && cleanups++ === 0) throw new Error("connection lost");
      return query(sql, p);
    }) as typeof query;
    const app = await buildServer(t.ctx);
    const res = await app.inject({ method: "POST", url: "/webhooks/telnyx", headers: { "content-type": "application/json", "x-mock-signature": "ok" }, payload: JSON.stringify({ providerId: "in-y", from: OWNER_MOBILE, to: "+15555550100", text: "STOP" }) });
    expect(res.statusCode).toBe(200);
    expect((await query(`SELECT 1 FROM accounts WHERE sms_opted_out_at IS NOT NULL`)).rows).toHaveLength(1);
    await app.close();
  });
});

describe("dead email addresses", () => {
  it("Postmark's inactive recipient is final, a bad token is not", async () => {
    const send = (status: number, body: unknown) => new PostmarkEmail("k", "Pilot <p@x.test>", answer(status, body)).send({ to: "maria@example.com", subject: "s", text: "t" });
    await expect(send(422, { ErrorCode: 406, Message: "You tried to send to recipient(s) that have been marked as inactive." })).rejects.toMatchObject({ reason: "bad_address", code: "406" });
    await expect(send(422, { ErrorCode: 300, Message: "Error parsing 'To': Illegal email address 'x'." })).rejects.toMatchObject({ reason: "bad_address" });
    await expect(send(422, { ErrorCode: 300, Message: "Invalid 'From' address: 'x'." })).rejects.not.toBeInstanceOf(SendRejectedError);
    await expect(send(401, { ErrorCode: 10, Message: "bad token" })).rejects.not.toBeInstanceOf(SendRejectedError);
    await expect(send(429, {})).rejects.toBeInstanceOf(RetryAfterError);
  });

  it("reads bounces, complaints and reactivations, and leaves soft bounces alone", () => {
    expect(parsePostmarkEvent({ RecordType: "Bounce", Type: "HardBounce", Email: "a@b.co", Inactive: true })).toEqual({ address: "a@b.co", dead: true, reason: "bounce" });
    expect(parsePostmarkEvent({ RecordType: "Bounce", Type: "SoftBounce", Email: "a@b.co", Inactive: false })).toBeNull();
    expect(parsePostmarkEvent({ RecordType: "SpamComplaint", Email: "a@b.co" })).toMatchObject({ dead: true, reason: "complaint" });
    expect(parsePostmarkEvent({ RecordType: "SubscriptionChange", Recipient: "a@b.co", SuppressSending: true, SuppressionReason: "ManualSuppression" })).toMatchObject({ reason: "complaint" });
    expect(parsePostmarkEvent({ RecordType: "SubscriptionChange", Recipient: "a@b.co", SuppressSending: false, SuppressionReason: null })).toEqual({ address: "a@b.co", dead: false });
    expect(parsePostmarkEvent({ RecordType: "Delivery", Recipient: "a@b.co" })).toBeNull();
    expect(parsePostmarkEvent(null)).toBeNull();
  });

  it("the webhook needs its password; a bounce stops the copies and tells the owner once by text", async () => {
    const t = await createTestEnv({ POSTMARK_WEBHOOK_SECRET: "hook-password-1234567890" });
    const a = await createActiveAccount(t);
    const app = await buildServer(t.ctx);
    const post = (body: unknown, password?: string) =>
      app.inject({ method: "POST", url: "/webhooks/postmark", headers: { "content-type": "application/json", ...(password === undefined ? {} : { authorization: `Basic ${Buffer.from(`postmark:${password}`).toString("base64")}` }) }, payload: JSON.stringify(body) });
    const bounce = { RecordType: "Bounce", Type: "HardBounce", Email: "Maria@Example.com", Inactive: true };
    expect((await post(bounce)).statusCode).toBe(401);
    expect((await post(bounce, "wrong")).statusCode).toBe(401);
    expect((await requireAccount(t.ctx, a.id)) as object).toMatchObject({ email_failed_address: null });

    expect((await post(bounce, "hook-password-1234567890")).statusCode).toBe(200);
    expect((await post({ RecordType: "SubscriptionChange", Recipient: "maria@example.com", SuppressSending: true, SuppressionReason: "HardBounce" }, "hook-password-1234567890")).statusCode).toBe(200);
    await drain(t.ctx);
    expect(textsTo(t).filter((x) => x.includes("are bouncing"))).toHaveLength(1);
    expect(t.mocks.email.sent).toHaveLength(0);

    // Back in Postmark's good books: copies start again.
    await post({ RecordType: "SubscriptionChange", Recipient: "maria@example.com", SuppressSending: false }, "hook-password-1234567890");
    await sendToOwner(t.ctx, a, { kind: "info", body: "hello" });
    await drain(t.ctx);
    expect(t.mocks.email.sent).toHaveLength(1);
    await app.close();
  });

  it("is off without a password, and someone who marked us as spam isn't texted about it", async () => {
    const off = await createTestEnv();
    const app = await buildServer(off.ctx);
    expect((await app.inject({ method: "POST", url: "/webhooks/postmark", payload: {} })).statusCode).toBe(404);
    await app.close();

    const { recordAddressEvent } = await import("../src/services/delivery.js");
    await createActiveAccount(off);
    await recordAddressEvent(off.ctx, { address: "maria@example.com", dead: true, reason: "complaint" });
    await drain(off.ctx);
    expect(textsTo(off)).toHaveLength(0);
  });

  it("a send refused for a dead address is not retried and doesn't page anyone", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    let tries = 0;
    t.mocks.email.send = async () => {
      tries++;
      throw new SendRejectedError("Postmark won't send to this address: 406", "bad_address", "406");
    };
    await sendToOwner(t.ctx, a, { kind: "info", body: "hello" });
    for (let i = 0; i < 3; i++) {
      await drain(t.ctx);
      t.clock.advance(3600_000);
    }
    expect(tries).toBe(1);
    expect(textsTo(t).at(-1)).toContain("are bouncing");
    expect(t.mocks.alerts.sent).toHaveLength(0);
  });
});
