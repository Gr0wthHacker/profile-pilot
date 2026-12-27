import { createCipheriv, createHash, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * AES-256-GCM encryption for Google tokens at rest.
 * Format: v1.<iv b64url>.<tag b64url>.<ciphertext b64url>
 *
 * `context` is bound in as additional authenticated data (e.g. "<accountId>:refresh"), so a
 * ciphertext copied into another account's row, or another column, fails to decrypt.
 */
export class TokenCipher {
  /** The first key encrypts. The others only decrypt, while a key is being replaced. */
  private readonly keys: [Buffer, ...Buffer[]];

  constructor(keyBase64: string, oldKeysBase64: string[] = []) {
    const load = (k: string) => {
      const key = Buffer.from(k, "base64");
      if (key.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes, base64 encoded");
      return key;
    };
    this.keys = [load(keyBase64), ...oldKeysBase64.map(load)];
  }

  encrypt(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keys[0], iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(context, "utf8"));
    const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ["v1", iv.toString("base64url"), tag.toString("base64url"), ct.toString("base64url")].join(".");
  }

  decrypt(token: string, context: string): string {
    return this.open(token, context).plain;
  }

  /** The same value under the current key, or null when it already is (used after changing the key). */
  reencrypt(token: string, context: string): string | null {
    const { plain, keyIndex } = this.open(token, context);
    return keyIndex === 0 ? null : this.encrypt(plain, context);
  }

  private open(token: string, context: string): { plain: string; keyIndex: number } {
    const [v, iv, tag, ct] = token.split(".");
    if (v !== "v1" || !iv || !tag || !ct) throw new Error("Unrecognised encrypted token format");
    const tagBuf = Buffer.from(tag, "base64url");
    if (tagBuf.length !== 16) throw new Error("Bad authentication tag length");
    let failure: unknown;
    // The tag proves which key it was, so a wrong key fails cleanly and we try the next.
    for (const [keyIndex, key] of this.keys.entries()) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: 16 });
        decipher.setAAD(Buffer.from(context, "utf8"));
        decipher.setAuthTag(tagBuf);
        return { plain: Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8"), keyIndex };
      } catch (e) {
        failure ??= e;
      }
    }
    throw failure;
  }
}

export function hmac(secret: string, value: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

/** Development fallback keys so the app runs locally without setup. Production requires real ones (see config). */
export const DEV_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");
export const DEV_SESSION_SECRET = "dev-session-secret-not-for-production";
