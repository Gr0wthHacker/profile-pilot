import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TelnyxSms } from "../src/adapters/telnyx.js";
import { WebhookAuthError } from "../src/adapters/types.js";
import { loadConfig } from "../src/config.js";
import { DEV_TOKEN_KEY, TokenCipher } from "../src/lib/crypto.js";
import { sniffImage } from "../src/lib/image.js";
import { normalizeUsPhone, pickTextingLine } from "../src/lib/phone.js";
import { fakeJpeg } from "./helpers.js";

describe("token encryption", () => {
  it("round-trips and refuses tampered data", () => {
    const c = new TokenCipher(DEV_TOKEN_KEY);
    const enc = c.encrypt("1//refresh-token", "acct-1:refresh");
    expect(enc).not.toContain("refresh");
    expect(c.decrypt(enc, "acct-1:refresh")).toBe("1//refresh-token");
    const parts = enc.split(".");
    parts[3] = Buffer.from("x" + Buffer.from(parts[3]!, "base64url").toString("latin1")).toString("base64url");
    expect(() => c.decrypt(parts.join("."), "acct-1:refresh")).toThrow();
    // bound to its account and column
    expect(() => c.decrypt(enc, "acct-2:refresh")).toThrow();
    expect(() => c.decrypt(enc, "acct-1:access")).toThrow();
    // a truncated tag is refused
    const short = enc.split(".");
    short[2] = Buffer.from(short[2]!, "base64url").subarray(0, 4).toString("base64url");
    expect(() => c.decrypt(short.join("."), "acct-1:refresh")).toThrow();
  });
});

describe("phones", () => {
  it("normalizes US numbers", () => {
    expect(normalizeUsPhone("(512) 555-0142")).toBe("+15125550142");
    expect(normalizeUsPhone("1-512-555-0142")).toBe("+15125550142");
    expect(normalizeUsPhone("012-555-0142")).toBeNull();
    expect(normalizeUsPhone("555-0142")).toBeNull();
  });
  it("always gives an owner the same line", () => {
    const lines = ["+15555550100", "+15555550101", "+15555550102"];
    expect(pickTextingLine(lines, "+15125550142")).toBe(pickTextingLine(lines, "+15125550142"));
  });
});

describe("images", () => {
  it("reads JPEG and PNG sizes from the header", () => {
    expect(sniffImage(fakeJpeg(1200, 900))).toMatchObject({ type: "image/jpeg", width: 1200, height: 900 });
    const png = Buffer.alloc(100);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    expect(sniffImage(png)).toMatchObject({ type: "image/png", width: 640, height: 480 });
    expect(sniffImage(Buffer.from("GIF89a"))).toBeNull();
  });
});

describe("Telnyx webhook signatures", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  const sms = new TelnyxSms("key", raw);
  const body = JSON.stringify({ data: { event_type: "message.received", payload: { id: "m1", from: { phone_number: "+15125550142" }, to: [{ phone_number: "+15555550100" }], text: "YES", media: [] } } });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = sign(null, Buffer.from(`${ts}|${body}`), privateKey).toString("base64");

  it("accepts a valid signature", () => {
    const m = sms.parseInbound(body, { "telnyx-signature-ed25519": sig, "telnyx-timestamp": ts });
    expect(m).toMatchObject({ providerId: "m1", from: "+15125550142", text: "YES" });
  });
  it("rejects a changed body or a stale timestamp", () => {
    expect(() => sms.parseInbound(body.replace("YES", "SKIP"), { "telnyx-signature-ed25519": sig, "telnyx-timestamp": ts })).toThrow(WebhookAuthError);
    const old = String(Number(ts) - 3600);
    const oldSig = sign(null, Buffer.from(`${old}|${body}`), privateKey).toString("base64");
    expect(() => sms.parseInbound(body, { "telnyx-signature-ed25519": oldSig, "telnyx-timestamp": old })).toThrow(WebhookAuthError);
  });
});

describe("config", () => {
  it("refuses live mode without keys", () => {
    expect(() => loadConfig({ SMS_MODE: "live" })).toThrow(/TELNYX_API_KEY/);
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/DATABASE_URL/);
    expect(loadConfig({}).modes.google).toBe("mock");
  });
});
