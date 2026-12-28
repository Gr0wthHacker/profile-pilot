import { createPublicKey, type KeyObject, verify } from "node:crypto";

/** Telnyx publishes a raw 32-byte Ed25519 key; this is the fixed DER wrapping node:crypto wants around it. */
const SPKI = Buffer.from("302a300506032b6570032100", "hex");

/**
 * One key, or two with a comma between while Telnyx's signing key is being replaced: for up to an hour it may sign
 * with either (support.telnyx.com, article 8370064). A webhook we refuse is lost: Telnyx tries again at once and then never.
 */
export function telnyxKeys(setting: string): KeyObject[] {
  return setting
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean)
    .map((k) => {
      const raw = Buffer.from(k, "base64");
      // Said in words: this stops the app from starting, and OpenSSL's own message names no setting.
      if (raw.length !== 32) throw new Error("TELNYX_PUBLIC_KEY must be the public key from Telnyx's portal (Keys & Credentials), 32 bytes, base64");
      return createPublicKey({ key: Buffer.concat([SPKI, raw]), format: "der", type: "spki" });
    });
}

export function signedByTelnyx(keys: KeyObject[], timestamp: string, rawBody: string, signature: string): boolean {
  return keys.some((k) => verify(null, Buffer.from(`${timestamp}|${rawBody}`), k, Buffer.from(signature, "base64")));
}
