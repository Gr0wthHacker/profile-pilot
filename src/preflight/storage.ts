import { randomBytes } from "node:crypto";
import { DeleteObjectCommand, GetBucketLifecycleConfigurationCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Config } from "../config.js";
import { checkPublicKey } from "../lib/sealed.js";
import { ask } from "./ask.js";
import type { Area, CheckInput } from "./types.js";

export type BucketSettings = { bucket: string; region: string; endpoint?: string; accessKeyId: string; secretAccessKey: string };
export type ExpiryRule = { prefix: string; days: number };
export interface Bucket {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /** Rules that delete files by age, or "hidden" when this key may not read the bucket's settings. */
  expiry(): Promise<ExpiryRule[] | "hidden">;
}
/** The full name of a setting for this bucket, for the sentences. */
type Setting = (field: "BUCKET" | "ENDPOINT" | "REGION" | "ACCESS_KEY_ID" | "SECRET_ACCESS_KEY") => string;
export type Buckets = (s: BucketSettings) => Bucket;

const codeOf = (e: unknown): string => (e as { name?: string; Code?: string }).Code ?? (e as Error).name ?? "";

export const liveBuckets: Buckets = (s) => {
  const client = new S3Client({
    region: s.region,
    endpoint: s.endpoint,
    forcePathStyle: Boolean(s.endpoint),
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 5000, requestTimeout: 10_000, throwOnRequestTimeout: true },
    credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey },
  });
  const Bucket = s.bucket;
  return {
    put: async (Key, Body) => void (await client.send(new PutObjectCommand({ Bucket, Key, Body, ContentType: "text/plain" }))),
    get: async (Key) => Buffer.from(await (await client.send(new GetObjectCommand({ Bucket, Key }))).Body!.transformToByteArray()),
    delete: async (Key) => void (await client.send(new DeleteObjectCommand({ Bucket, Key }))),
    expiry: async () => {
      try {
        const r = await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket }));
        return (r.Rules ?? []).filter((x) => x.Status === "Enabled" && x.Expiration?.Days).map((x) => ({ prefix: x.Filter?.Prefix ?? x.Filter?.And?.Prefix ?? x.Prefix ?? "", days: x.Expiration!.Days! }));
      } catch (e) {
        if (codeOf(e) === "NoSuchLifecycleConfiguration") return [];
        // A key that may only touch files (which is what we ask for) is refused here. So is a store without this call.
        if (["AccessDenied", "Forbidden", "Unauthorized", "NotImplemented", "MethodNotAllowed"].includes(codeOf(e))) return "hidden";
        throw e;
      }
    },
  };
};

export async function checkStorage(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  if (!c.S3_BUCKET || !c.S3_ACCESS_KEY_ID || !c.S3_SECRET_ACCESS_KEY) {
    const missing = (["S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const).filter((k) => !c[k]);
    a.todo("Photo bucket", `Not set up yet (${missing.join(", ")} blank).`, "Make a private bucket (on Cloudflare: R2) and a key that may read and write only that bucket.");
  } else await bucket(i, a, "Photo bucket", (f) => `S3_${f}`, { bucket: c.S3_BUCKET, region: c.S3_REGION, endpoint: c.S3_ENDPOINT, accessKeyId: c.S3_ACCESS_KEY_ID, secretAccessKey: c.S3_SECRET_ACCESS_KEY }, "");
  await copies(i, a);
}

/** Copies of the database: the key they are locked with, the bucket they go to, and whether one has worked. */
async function copies(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  if (!c.BACKUP_PUBLIC_KEY) return a.todo("Database copies", "Off (BACKUP_PUBLIC_KEY is blank): if the host or the account there is lost, so is everything.", 'Run npm run backup -- new-key and follow README, "Copies of the database".');
  try {
    checkPublicKey(c.BACKUP_PUBLIC_KEY);
  } catch {
    return a.fix("Database copies", "BACKUP_PUBLIC_KEY isn't a key we can use.", "Run npm run backup -- new-key again. The public one goes there, the private one in your password manager.");
  }
  const own = Boolean(c.BACKUP_S3_BUCKET);
  if (!own && i.where === "web") a.look("Copies bucket", "Only the worker has these settings.", "Run this from /ops/setup, or in the worker's shell.");
  else if (!own) a.look("Copies bucket", "BACKUP_S3_BUCKET is blank, so copies go to the photo bucket, with the same key.", "It works, but one stolen key then reaches both. Make a second bucket with a key of its own (README, Copies of the database).");
  else {
    const s = copySettings(c);
    // A blank one is the photo bucket's, and that is the one to correct then.
    if (s) await bucket(i, a, "Copies bucket", (f) => (c[`BACKUP_S3_${f}`] ? `BACKUP_S3_${f}` : `S3_${f}`), s, "backups/");
    else a.fix("Copies bucket", "BACKUP_S3_BUCKET is set without a key to open it.", "Set BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY on the worker.");
  }
  const proof = "In the worker's shell: node dist/scripts/backup.js run. Then on your own computer: npm run backup -- check latest, with the private key. Only that proves a copy opens.";
  if (!i.db) return a.look("Last copy", "No database here to ask.", proof);
  const last = (await i.db.query<{ at: Date | null }>(`SELECT max(started_at) AS at FROM backups WHERE finished_at IS NOT NULL AND error IS NULL`)).rows[0]?.at;
  if (!last) return a.todo("Last copy", "No copy has been made yet.", proof);
  const days = Math.floor((i.now.getTime() - new Date(last).getTime()) / 86400_000);
  if (days > 8) a.fix("Last copy", `The last good copy is ${days} days old.`, 'Look at the failed jobs in /ops, then RUNBOOK.md, "no good copy of the database".');
  else a.ok("Last copy", `Made and checked ${days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`}.`);
}

function copySettings(c: Config): BucketSettings | null {
  const accessKeyId = c.BACKUP_S3_ACCESS_KEY_ID ?? c.S3_ACCESS_KEY_ID;
  const secretAccessKey = c.BACKUP_S3_SECRET_ACCESS_KEY ?? c.S3_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) return null;
  return { bucket: c.BACKUP_S3_BUCKET!, region: c.BACKUP_S3_REGION ?? c.S3_REGION, endpoint: c.BACKUP_S3_ENDPOINT ?? c.S3_ENDPOINT, accessKeyId, secretAccessKey };
}

async function bucket(i: CheckInput, a: Area, name: string, setting: Setting, s: BucketSettings, folder: string): Promise<void> {
  if (s.endpoint) {
    let u: URL | null = null;
    try {
      u = new URL(s.endpoint);
    } catch {
      // Said below.
    }
    if (!u || u.protocol !== "https:") return a.fix(name, `${setting("ENDPOINT")} isn't a web address that starts with https://.`, "On Cloudflare R2 it is https://ACCOUNT-ID.r2.cloudflarestorage.com");
    if (u.pathname.replace(/\/+$/, "")) return a.fix(name, `${setting("ENDPOINT")} has something after the host name. Cloudflare shows it with the bucket's name at the end, and it must be without.`, `Set it to ${u.origin}`);
  } else if (s.region === "auto") return a.fix(name, `${setting("ENDPOINT")} is blank and ${setting("REGION")} is "auto", which only Cloudflare R2 understands.`, `On R2 set ${setting("ENDPOINT")}. On Amazon S3 set ${setting("REGION")} to the bucket's region.`);

  const b = i.buckets(s);
  // Never in backups/: a lock that keeps copies from being deleted would keep this too.
  const key = `setup-check/${randomBytes(6).toString("hex")}.txt`;
  const data = Buffer.from("Profile Pilot setup check. Safe to delete.");
  try {
    await b.put(key, data);
  } catch (e) {
    return refused(a, name, setting, e);
  }
  let open = false;
  let readable = false;
  try {
    readable = (await b.get(key)).equals(data);
    const address = s.endpoint ? `${s.endpoint.replace(/\/+$/, "")}/${s.bucket}/${key}` : `https://${s.bucket}.s3.${s.region}.amazonaws.com/${key}`;
    const anyone = await ask(i.fetch, address);
    open = anyone.got && anyone.status === 200;
  } catch {
    // Reported below as not readable.
  }
  try {
    await b.delete(key);
  } catch {
    a.fix(name, `Files can't be deleted, so photos and old copies would stay past the time we promise. Our test file ${key} is still there.`, "Give the key permission to delete. If the bucket has a lock, limit it to backups/.");
    return;
  }
  if (!readable) return a.fix(name, "We can save a file there but not read it back.", "Give the key permission to read as well as write.");
  if (open) a.fix(name, "Anyone on the internet can open files in it.", "Make the bucket private at the storage provider. Photos are shared with Google through links that expire.");
  else a.ok(name, "Saved, read and deleted a test file. A stranger can't open one.");
  if (s.endpoint?.includes("r2.cloudflarestorage.com")) a.look(`${name}, public address`, "Cloudflare can also open a bucket through an address of its own, which this key can't see.", "In Cloudflare: R2, open the bucket > Settings. Public Development URL must be off and there must be no custom domain.");

  const byHand = `At the storage provider, open the bucket's settings (on Cloudflare: R2, the bucket > Settings > Object lifecycle rules). There must be a rule that deletes every file 35 days after it was uploaded.`;
  let rules: ExpiryRule[] | "hidden";
  try {
    rules = await b.expiry();
  } catch {
    return a.look(`${name}, deletion rule`, "The storage provider didn't answer when asked for the rule.", byHand);
  }
  if (rules === "hidden") return a.look(`${name}, deletion rule`, "This key may only touch files, which is right, so it can't see the rule.", byHand);
  const days = rules.filter((r) => !r.prefix || (folder && folder.startsWith(r.prefix))).map((r) => r.days);
  if (!days.length) a.todo(`${name}, deletion rule`, "No rule deletes old files, so anything the app misses would stay for good.", byHand);
  else if (Math.min(...days) < 31) a.fix(`${name}, deletion rule`, `Files are deleted after ${Math.min(...days)} days. The app still uses them up to day 30.`, byHand);
  else if (Math.min(...days) > 45) a.fix(`${name}, deletion rule`, `Files are only deleted after ${Math.min(...days)} days. We promise about 30.`, byHand);
  else a.ok(`${name}, deletion rule`, `Deletes files after ${Math.min(...days)} days.`);
}

function refused(a: Area, name: string, setting: Setting, e: unknown): void {
  const code = codeOf(e);
  if (code === "NoSuchBucket") return a.fix(name, `There is no bucket with the name in ${setting("BUCKET")}.`, "Copy the name again. Small and capital letters count.");
  if (["InvalidAccessKeyId", "SignatureDoesNotMatch", "Unauthorized", "InvalidArgument"].includes(code)) return a.fix(name, `The storage provider refuses the key in ${setting("ACCESS_KEY_ID")} and ${setting("SECRET_ACCESS_KEY")}.`, "Make a new key and paste both halves whole. On Cloudflare: R2 > API tokens, and use the S3 values, not the token itself.");
  if (["AccessDenied", "Forbidden"].includes(code)) return a.fix(name, `The key may not write to the bucket in ${setting("BUCKET")}.`, "Give the key read and write on exactly this bucket (on Cloudflare: Object Read & Write).");
  const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  if (status && status >= 400 && status < 500) return a.fix(name, `The storage provider refused a test file (${status}).`, `Check ${setting("BUCKET")}, ${setting("ENDPOINT")}, ${setting("REGION")} and the key.`);
  a.look(name, "Couldn't reach the storage provider, so this isn't checked. That doesn't mean it is wrong.", `Check that ${setting("ENDPOINT")} is spelled right, then run this again in a few minutes.`);
}
