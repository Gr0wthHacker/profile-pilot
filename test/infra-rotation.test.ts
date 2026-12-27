import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TelnyxSms } from "../src/adapters/telnyx.js";
import { TelnyxVoice } from "../src/calls/telnyx-voice.js";
import { loadConfig } from "../src/config.js";
import { type AppContext, createContext, signedByUs, silentLogger } from "../src/context.js";
import { hmac } from "../src/lib/crypto.js";
import { getAccount } from "../src/services/accounts.js";
import { disconnectAllGoogle, reencryptTokens } from "../src/services/keys.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain, type TestEnv, textsTo } from "./helpers.js";

/** INCIDENT.md says what happens when each secret is changed. These hold it to that. */

const key = (n: number) => Buffer.alloc(32, n).toString("base64");
function withEnv(t: TestEnv, env: Record<string, string>): AppContext {
  const config = loadConfig({ NODE_ENV: "test", PUBLIC_BASE_URL: "https://pilot.test", TELNYX_FROM_NUMBERS: "+15555550100", ...env });
  return createContext({ config, db: t.ctx.db, clock: t.clock, log: silentLogger, adapters: { ...t.mocks, pubsub: t.ctx.adapters.pubsub } });
}

describe("changing the app's own secrets", () => {
  it("TOKEN_ENCRYPTION_KEY: nobody reconnects, whichever step a process is at, and the old key ends up useless", async () => {
    const t = await createTestEnv({ TOKEN_ENCRYPTION_KEY: key(1) });
    const a = await createActiveAccount(t);
    const read = async (ctx: AppContext) => ctx.cipher.decrypt((await getAccount(ctx, a.id))!.google_refresh_token_enc!, `${a.id}:refresh`);
    const step1 = withEnv(t, { TOKEN_ENCRYPTION_KEY: key(1), TOKEN_ENCRYPTION_KEYS_OLD: key(2) });
    const step2 = withEnv(t, { TOKEN_ENCRYPTION_KEY: key(2), TOKEN_ENCRYPTION_KEYS_OLD: key(1) });
    expect([await read(step1), await read(step2)]).toEqual(["refresh-1", "refresh-1"]);
    expect(await reencryptTokens(step2)).toEqual({ rewritten: 2, unreadable: 0 });
    expect(await read(step1)).toBe("refresh-1"); // a process still at step 1 reads what step 3 wrote
    expect(await read(withEnv(t, { TOKEN_ENCRYPTION_KEY: key(2) }))).toBe("refresh-1");
    await expect(read(t.ctx)).rejects.toThrow();
  });

  it("SESSION_SECRET: with the old one kept everyone stays signed in, without it every cookie and link is dead", () => {
    const cookie = hmac("old-secret", "session:abc");
    const ctx = (now: string, old: string[]) => ({ sessionSecret: now, oldSessionSecrets: old });
    expect(signedByUs(ctx("new-secret", ["old-secret"]), "session:abc", cookie)).toBe(true);
    expect(signedByUs(ctx("new-secret", []), "session:abc", cookie)).toBe(false);
  });

  it("POSTMARK_WEBHOOK_SECRET: only the current one is accepted", async () => {
    const t = await createTestEnv();
    const app = await buildServer(withEnv(t, { POSTMARK_WEBHOOK_SECRET: "newpass" }));
    const post = (pass: string) => app.inject({ method: "POST", url: "/webhooks/postmark", headers: { authorization: `Basic ${Buffer.from(`postmark:${pass}`).toString("base64")}`, "content-type": "application/json" }, payload: `{"RecordType":"Open"}` });
    expect((await post("oldpass")).statusCode).toBe(401);
    expect((await post("newpass")).statusCode).toBeLessThan(300);
    await app.close();
  });
});

describe("Telnyx's signing key", () => {
  const pair = () => {
    const p = generateKeyPairSync("ed25519");
    return { pub: p.publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), priv: p.privateKey };
  };
  const [old, next, stranger] = [pair(), pair(), pair()];
  const body = JSON.stringify({ data: { event_type: "message.received", payload: { id: "m1", from: { phone_number: "+15125550142" }, to: [{ phone_number: "+15555550100" }], text: "STOP" } } });
  const signed = (by: ReturnType<typeof pair>) => {
    const ts = String(Math.floor(Date.now() / 1000));
    return { "telnyx-timestamp": ts, "telnyx-signature-ed25519": sign(null, Buffer.from(`${ts}|${body}`), by.priv).toString("base64") };
  };

  it("can be two at once, so no STOP is lost while Telnyx moves from one to the other", () => {
    for (const adapter of [new TelnyxSms("k", `${old.pub}, ${next.pub}`), new TelnyxVoice("k", `${old.pub}, ${next.pub}`, "c")]) {
      const parse = (h: Record<string, string>) => (adapter instanceof TelnyxSms ? adapter.parseWebhook(body, h) : adapter.parseEvent(body, h));
      expect(() => parse(signed(old))).not.toThrow();
      expect(() => parse(signed(next))).not.toThrow();
      expect(() => parse(signed(stranger))).toThrow("bad Telnyx signature");
    }
    expect(() => new TelnyxSms("k", next.pub).parseWebhook(body, signed(old))).toThrow("bad Telnyx signature");
  });
});

describe("withdrawing every Google connection after a theft", () => {
  it("counts first, then withdraws each token, forgets it and asks the owner once to connect again", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const b = await createActiveAccount(t, { mobile: "+15125550177", locationId: "3003" });
    expect(await disconnectAllGoogle(t.ctx, { dryRun: true })).toEqual({ accounts: 2, notWithdrawn: [] });
    expect(t.mocks.google.revoked).toEqual([]);
    const revoke = t.mocks.google.revoke.bind(t.mocks.google);
    let n = 0;
    t.mocks.google.revoke = async (token) => {
      if (n++ === 0) throw new Error("Google is down");
      return revoke(token);
    };
    const r = await disconnectAllGoogle(t.ctx);
    expect(r).toMatchObject({ accounts: 2 });
    expect(r.notWithdrawn).toHaveLength(1);
    await drain(t.ctx);
    for (const x of [a, b]) {
      const after = (await getAccount(t.ctx, x.id))!;
      expect(after).toMatchObject({ google_refresh_token_enc: null, google_access_token_enc: null });
      expect(after.google_disconnected_at).not.toBeNull();
      expect(textsTo(t, x.mobile).filter((m) => m.includes("Reconnect here"))).toHaveLength(1);
    }
    expect(await disconnectAllGoogle(t.ctx)).toEqual({ accounts: 0, notWithdrawn: [] });
  });
});

describe("the incident plan", () => {
  it("says how to change every secret the app has", () => {
    const plan = readFileSync("INCIDENT.md", "utf8");
    const all = [...readFileSync(".env.example", "utf8").matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]!);
    const secret = all.filter((k) => /SECRET|TOKEN|_KEY|PASSWORD|DATABASE_URL|WEBHOOK_URL|DSN|INVITE_CODE/.test(k) && !k.endsWith("_OLD"));
    expect(secret.length).toBeGreaterThan(15);
    expect(secret.filter((k) => !plan.includes(k))).toEqual([]);
  });
});
