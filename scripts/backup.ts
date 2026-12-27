/**
 * The weekly encrypted copy of the database (src/services/backup.ts), by hand. RUNBOOK.md, "Bring the database
 * back from a copy", has the whole procedure.
 *
 *   npm run backup -- new-key                    make the pair of keys, once
 *   npm run backup -- list                       the copies there are
 *   npm run backup -- check [latest | name]      open a copy with the private key and count its rows
 *   npm run backup -- restore [latest | name | ./file]   load it into the empty database at RESTORE_DATABASE_URL
 *   npm run backup -- run                        make a copy now (needs the app's settings and database)
 *   npm run backup -- catch-up                   after a restore: ask Stripe what happened since (the app's settings)
 *
 * In the production image: node dist/scripts/backup.js list
 * list, check and restore need only the storage settings (BACKUP_S3_... or S3_...), and the last two BACKUP_PRIVATE_KEY.
 */
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { backupStore, buildAdapters } from "../src/adapters/index.js";
import type { BackupStore } from "../src/adapters/types.js";
import { type Config, loadConfig } from "../src/config.js";
import { type AppContext, createContext } from "../src/context.js";
import { createPgDb } from "../src/db/db.js";
import { redact } from "../src/lib/redact.js";
import { newKeyPair, open } from "../src/lib/sealed.js";
import { systemClock } from "../src/lib/time.js";
import { catchUpWithStripe, checkCopy, type Counts, copyDate, restoreCopy, runBackup } from "../src/services/backup.js";

const print = (line = ""): void => console.log(line);
const total = (c: Counts): number => Object.values(c).reduce((t, n) => t + n, 0);

function showCounts(c: Counts): void {
  for (const [table, n] of Object.entries(c)) if (n) print(`  ${String(n).padStart(8)}  ${table}`);
  print(`  ${String(total(c)).padStart(8)}  in all`);
}

/** Only what reading the storage takes: a laptop has none of the app's other settings, and shouldn't. */
function storageConfig(): Config {
  const wanted = Object.entries(process.env).filter(([k]) => /^(BACKUP_)?S3_/.test(k));
  const c = loadConfig({ ...Object.fromEntries(wanted), ADAPTER_MODE: "mock" });
  if (!(c.BACKUP_S3_BUCKET ?? c.S3_BUCKET) || !(c.BACKUP_S3_ACCESS_KEY_ID ?? c.S3_ACCESS_KEY_ID) || !(c.BACKUP_S3_SECRET_ACCESS_KEY ?? c.S3_SECRET_ACCESS_KEY)) {
    throw new Error("Set BACKUP_S3_BUCKET, BACKUP_S3_ENDPOINT, BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY (or the S3_ ones, if copies share the photo bucket)");
  }
  return c;
}

function privateKey(): string {
  const k = process.env.BACKUP_PRIVATE_KEY;
  if (!k) throw new Error("Set BACKUP_PRIVATE_KEY to the private key from your password manager");
  return k;
}

async function find(which = "latest"): Promise<{ name: string; file: () => Promise<Readable> }> {
  if (/^[./]/.test(which)) return { name: which, file: async () => createReadStream(which) };
  const store: BackupStore = backupStore(storageConfig());
  const names = (await store.list()).filter((n) => copyDate(n));
  const name = which === "latest" ? names.at(-1) : names.find((n) => n === which);
  if (!name) throw new Error(which === "latest" ? "there are no copies" : `there is no copy called ${which}`);
  return { name, file: () => store.get(name) };
}

async function withApp<T>(name: string, fn: (ctx: AppContext) => Promise<T>): Promise<T> {
  const config = loadConfig();
  if (!config.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const db = createPgDb(config.DATABASE_URL, { ssl: config.DATABASE_SSL, max: 3, name: `profile-pilot ${name}` });
  try {
    return await fn(createContext({ config, db, adapters: buildAdapters(config), clock: systemClock }));
  } finally {
    await db.close();
  }
}

async function main([command, which]: string[]): Promise<number> {
  switch (command) {
    case "new-key": {
      const k = newKeyPair();
      print("On the host, as BACKUP_PUBLIC_KEY (not secret):");
      print(`  ${k.publicKey}`);
      print("In your password manager and nowhere else, as BACKUP_PRIVATE_KEY. Without it no copy can ever be opened:");
      print(`  ${k.privateKey}`);
      return 0;
    }
    case "list": {
      const names = (await backupStore(storageConfig()).list()).filter((n) => copyDate(n));
      for (const n of names) print(n);
      print(`${names.length} copies`);
      return 0;
    }
    case "check": {
      const c = await find(which);
      const r = await checkCopy(await c.file(), open({ privateKey: privateKey() }));
      print(`${c.name} opens, made ${r.made.toISOString()}:`);
      showCounts(r.counts);
      return 0;
    }
    case "restore": {
      const url = process.env.RESTORE_DATABASE_URL;
      if (!url) throw new Error("Set RESTORE_DATABASE_URL to a new, empty database. The app's own DATABASE_URL is never touched");
      const c = await find(which);
      const opener = open({ privateKey: privateKey() });
      const ssl = process.env.RESTORE_DATABASE_SSL ?? process.env.DATABASE_SSL;
      const db = createPgDb(url, { ssl: ssl === "require" || ssl === "verify" ? ssl : "off", max: 2, name: "profile-pilot restore" });
      try {
        const r = await restoreCopy(db, await c.file(), opener);
        print(`Restored ${c.name}, made ${r.made.toISOString()}:`);
        showCounts(r.counts);
        print(r.migrated.length ? `Then brought up to this version: ${r.migrated.join(", ")}` : "The copy was already at this version.");
        if (r.dropped) print(`${r.dropped} scheduled texts and emails that came due since the copy were dropped.`);
        print("Next: point the app at this database and run catch-up before the worker starts (RUNBOOK.md).");
        return 0;
      } finally {
        await db.close();
      }
    }
    case "run":
      return withApp("backup", async (ctx) => {
        if (!ctx.adapters.backups) throw new Error("Copies are off: set BACKUP_PUBLIC_KEY, and storage has to be live");
        const r = (await runBackup(ctx))!;
        print(`Copied to ${r.name}, read back and checked:`);
        showCounts(r.counts);
        return 0;
      });
    case "catch-up":
      return withApp("catch-up", async (ctx) => {
        if (ctx.config.modes.billing !== "live") throw new Error("Stripe isn't live in these settings, so there is nothing to ask");
        const r = await catchUpWithStripe(ctx);
        print(`Looked at ${r.looked} subscriptions. ${r.left} people left since the copy: their accounts close again once the worker runs.`);
        if (r.strangers.length) {
          print("Being charged with no account here, because they signed up after the copy was made. Write to them, or cancel and refund in Stripe:");
          for (const s of r.strangers) print(`  ${s}`);
        }
        if (r.unfinished.length) {
          print("Setup wasn't finished when the copy was made, and may be by now. Nothing cancels them by itself. Write to each and ask them to go through the last steps again (/ops/customers/ID):");
          for (const id of r.unfinished) print(`  ${id}`);
        }
        return 0;
      });
    default:
      print("Usage: npm run backup -- new-key | list | check [latest|name] | restore [latest|name|./file] | run | catch-up");
      return 2;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(redact((e as Error).message));
  process.exitCode = 1;
}
