import { migrations } from "../db/migrations.js";
import type { Db } from "../db/db.js";
import { checkAnthropic } from "./anthropic.js";
import { checkApp } from "./app.js";
import { whyNot } from "./ask.js";
import { checkDns } from "./dns.js";
import { checkGoogle } from "./google.js";
import { checkPostmark } from "./postmark.js";
import { checkStorage } from "./storage.js";
import { checkStripe } from "./stripe.js";
import { checkCalls, checkTelnyx } from "./telnyx.js";
import { Area, type Check, type CheckInput, type Finding } from "./types.js";

export type { CheckInput, Finding, FromWeb, Stage, Status } from "./types.js";

/** In the order of the launch checklist. */
const AREAS: Array<[string, Check]> = [
  ["The app", checkApp],
  ["Domain and DNS", checkDns],
  ["Google", checkGoogle],
  ["Telnyx (texts)", checkTelnyx],
  ["Postmark (email)", checkPostmark],
  ["Storage", checkStorage],
  ["Anthropic (drafts)", checkAnthropic],
  ["Stripe (payments)", checkStripe],
  ["Pilot + Calls", checkCalls],
];

/** One supplier hanging must not keep the rest of the answers from the reader. */
const AREA_LIMIT_MS = 60_000;

export async function runChecks(input: CheckInput): Promise<Finding[]> {
  const database = new Area("Database", input.stage);
  // Until every table is there, the checks that look for proof in it go without.
  const i: CheckInput = { ...input, db: await usableDatabase(input, database) };
  const parts = await Promise.all(
    AREAS.map(async ([name, check]) => {
      const a = new Area(name, i.stage);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([check(i, a), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("too slow")), AREA_LIMIT_MS)))]);
      } catch (e) {
        a.look("The rest", `This part of the check stopped: ${(e as Error).message.slice(0, 200)}.`, "Run it again. If it stops here every time, check this supplier by hand with the README.");
      } finally {
        clearTimeout(timer);
      }
      return [...a.findings]; // a copy: a check we gave up on may still be adding to its own list
    }),
  );
  const seen = new Set<string>();
  return [...parts[0]!, ...database.findings, ...parts.slice(1).flat()]
    .filter((f) => {
      const key = `${f.area}|${f.name}|${f.text}`;
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .map((f) => ({ ...f, text: hide(i, f.text), ...(f.act ? { act: hide(i, f.act) } : {}) }));
}

/** postgres://user:password@host/name. A password with a # or a / in it that isn't written as %23 or %2F breaks the address too. */
export function databaseAddress(v: string): boolean {
  try {
    const u = new URL(v);
    return /^postgres(?:ql)?:$/.test(u.protocol) && Boolean(u.hostname) && u.pathname.length > 1;
  } catch {
    return false;
  }
}

async function usableDatabase({ db, config }: CheckInput, a: Area): Promise<Db | null> {
  if (config.DATABASE_URL && !databaseAddress(config.DATABASE_URL)) {
    a.fix("Connection", "DATABASE_URL isn't a database address. It looks like postgres://user:password@host/name", "On Render it is filled in by itself. Anywhere else, copy the whole connection string the host shows.");
    return null;
  }
  if (!db) {
    a.look("Connection", "No DATABASE_URL here, so nothing in the database could be looked at.", "Run this again on the host: /ops/setup, or the worker's shell.");
    return null;
  }
  let applied: Set<string>;
  try {
    const t = await db.query<{ there: boolean }>(`SELECT to_regclass('schema_migrations') IS NOT NULL AS there`);
    applied = new Set(t.rows[0]?.there ? (await db.query<{ id: string }>(`SELECT id FROM schema_migrations`)).rows.map((r) => r.id) : []);
  } catch (e) {
    a.look("Connection", `Couldn't reach the database (${whyNot(e)}).`, "Render's database only answers from inside Render. In a shell there: check DATABASE_URL and DATABASE_SSL, and that the database is running.");
    return null;
  }
  const missing = migrations.filter((m) => !applied.has(m.id));
  if (missing.length) {
    a.fix("Tables", `${applied.size ? `${missing.length} changes to the tables haven't been made` : "The tables haven't been made"} yet.`, "Deploy: they are made before the new version starts. Or in the web service's shell: node dist/src/db/migrate-cli.js");
    return null;
  }
  a.ok("Tables", "Up to date.");
  return db;
}

const SECRETS = [
  "TOKEN_ENCRYPTION_KEY", "TOKEN_ENCRYPTION_KEYS_OLD", "SESSION_SECRET", "SESSION_SECRETS_OLD", "TRIAL_HASH_SECRET", "DATABASE_URL", "GOOGLE_CLIENT_SECRET", "TELNYX_API_KEY", "POSTMARK_SERVER_TOKEN",
  "POSTMARK_WEBHOOK_SECRET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "BACKUP_S3_ACCESS_KEY_ID", "BACKUP_S3_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET",
  "ALERT_WEBHOOK_URL", "SENTRY_DSN", "DEEPGRAM_API_KEY", "SIGNUP_INVITE_CODE",
] as const;

/** Takes any secret out of a sentence, in case a supplier quoted one back at us. */
function hide(i: CheckInput, text: string): string {
  let out = text;
  for (const name of SECRETS) {
    const v = i.config[name];
    if (v && v.length >= 6) out = out.replaceAll(v, "[hidden]");
  }
  return out.replace(/\b(?:(?:sk|rk|whsec)_(?:test_|live_)?|KEY(?=[0-9A-F]))[A-Za-z0-9*_-]{8,}/g, "[hidden]");
}

export const count = (f: Finding[], status: Finding["status"]): number => f.filter((x) => x.status === status).length;

/** "2 need fixing, 1 still to set up, 4 to look at by hand, 30 fine." */
export function summary(f: Finding[]): string {
  const [fix, todo, look, ok] = (["fix", "todo", "look", "ok"] as const).map((x) => count(f, x)) as [number, number, number, number];
  return [fix && `${fix} ${fix === 1 ? "needs" : "need"} fixing`, todo && `${todo} still to set up`, look && `${look} to look at by hand`, `${ok} fine`].filter(Boolean).join(", ") + ".";
}
