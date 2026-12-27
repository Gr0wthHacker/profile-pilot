import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from "node:crypto";
import { Transform } from "node:stream";

/**
 * Encrypts a stream so that only the holder of a private key can read it back. The server keeps the public key
 * and can make copies but not open old ones: someone who breaks in there, or into the storage, gets nothing.
 *
 * File: "PPCOPY1\n", a one-time X25519 public key (32 bytes), the AES-256-GCM ciphertext, its tag (16 bytes).
 * The AES key comes from the two X25519 keys through HKDF-SHA256. Each file has its own, so a fixed nonce is
 * safe. The tag covers everything: a file that was changed or cut short fails when its end is reached, so
 * nothing read from it may be kept until then (restore does it all in one transaction).
 */
const MAGIC = Buffer.from("PPCOPY1\n");
const HEADER = MAGIC.length + 32;
const TAG = 16;
const NONCE = Buffer.alloc(12);

// The fixed DER wrapping around a raw X25519 key.
const SPKI = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");

export const WONT_OPEN = "the copy doesn't open: it was changed or cut short, or this is not its key";

const raw = (base64: string, what: string): Buffer => {
  const b = Buffer.from(base64.trim(), "base64");
  if (b.length !== 32) throw new Error(`${what} must be 32 bytes, base64`);
  return b;
};
const publicKey = (key: Buffer): KeyObject => createPublicKey({ key: Buffer.concat([SPKI, key]), format: "der", type: "spki" });
const rawPublic = (k: KeyObject): Buffer => k.export({ format: "der", type: "spki" }).subarray(SPKI.length);

export function newKeyPair(): { publicKey: string; privateKey: string } {
  const p = generateKeyPairSync("x25519");
  return { publicKey: rawPublic(p.publicKey).toString("base64"), privateKey: p.privateKey.export({ format: "der", type: "pkcs8" }).subarray(PKCS8.length).toString("base64") };
}

/** Throws when it isn't a usable public key. */
export function checkPublicKey(base64: string): void {
  publicKey(raw(base64, "BACKUP_PUBLIC_KEY"));
}

function fileKey(mine: KeyObject, theirs: KeyObject, oneTime: Buffer, recipient: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: mine, publicKey: theirs }), Buffer.concat([oneTime, recipient]), "profile-pilot database copy", 32));
}

/** `key` opens this one file: kept in memory just long enough to check the upload. */
export function seal(recipientBase64: string): { stream: Transform; key: Buffer } {
  const recipient = raw(recipientBase64, "BACKUP_PUBLIC_KEY");
  const pair = generateKeyPairSync("x25519");
  const oneTime = rawPublic(pair.publicKey);
  const key = fileKey(pair.privateKey, publicKey(recipient), oneTime, recipient);
  const header = Buffer.concat([MAGIC, oneTime]);
  const cipher = createCipheriv("aes-256-gcm", key, NONCE, { authTagLength: TAG });
  cipher.setAAD(header);
  const stream = new Transform({
    transform(chunk: Buffer, _enc, done) {
      done(null, cipher.update(chunk));
    },
    flush(done) {
      this.push(cipher.final());
      this.push(cipher.getAuthTag());
      done();
    },
  });
  stream.push(header);
  return { stream, key };
}

export function open(secret: { privateKey: string } | { fileKey: Buffer }): Transform {
  let held = Buffer.alloc(0);
  let decipher: ReturnType<typeof createDecipheriv> | undefined;
  const begin = (header: Buffer) => {
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("this isn't one of our database copies");
    const oneTime = header.subarray(MAGIC.length);
    let key: Buffer;
    if ("fileKey" in secret) key = secret.fileKey;
    else {
      const mine = createPrivateKey({ key: Buffer.concat([PKCS8, raw(secret.privateKey, "BACKUP_PRIVATE_KEY")]), format: "der", type: "pkcs8" });
      key = fileKey(mine, publicKey(oneTime), oneTime, rawPublic(createPublicKey(mine)));
    }
    const d = createDecipheriv("aes-256-gcm", key, NONCE, { authTagLength: TAG });
    d.setAAD(header);
    return d;
  };
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      try {
        held = Buffer.concat([held, chunk]);
        if (!decipher) {
          if (held.length < HEADER) return done();
          decipher = begin(held.subarray(0, HEADER));
          held = held.subarray(HEADER);
        }
        // The last 16 bytes are the tag, and any chunk may be the last.
        const ready = held.length - TAG;
        if (ready <= 0) return done();
        const out = decipher.update(held.subarray(0, ready));
        held = held.subarray(ready);
        done(null, out);
      } catch (e) {
        done(e as Error);
      }
    },
    flush(done) {
      try {
        if (!decipher || held.length !== TAG) throw new Error("too short");
        (decipher as ReturnType<typeof createDecipheriv> & { setAuthTag(t: Buffer): void }).setAuthTag(held);
        this.push(decipher.final());
        done();
      } catch {
        done(new Error(WONT_OPEN));
      }
    },
  });
}
