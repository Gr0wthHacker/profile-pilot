import { loadConfig, readSettings } from "../src/config.js";
import { createPgDb } from "../src/db/db.js";
import { liveDns } from "../src/preflight/dns.js";
import { count, databaseAddress, runChecks } from "../src/preflight/index.js";
import { report } from "../src/preflight/report.js";
import { strangers } from "../src/preflight/settings.js";
import { liveBuckets } from "../src/preflight/storage.js";

/**
 * Is everything set up the way the app needs it? Reads the settings, asks each supplier, and says what to fix and where.
 *
 *   npm run doctor                  while you set things up (reads .env when there is one)
 *   npm run doctor -- --launch      just before you open: whatever is missing or in test mode counts as wrong
 *   npm run doctor -- --ai          also asks the AI model for one word, which costs a fraction of a cent
 *   node dist/scripts/doctor.js     the same on the host, best in the worker's shell
 *
 * It only reads (except one small test file in each storage bucket, deleted again), and never prints a secret.
 * Ends with code 1 when something needs fixing.
 */
const flags = process.argv.slice(2);
const unknown = flags.filter((f) => !["--launch", "--ai"].includes(f));
if (unknown.length) {
  console.error(`I don't know ${unknown.join(" ")}. The choices are --launch and --ai.`);
  process.exit(2);
}

const { config, unreadable } = readSettings();
const type = process.env.RENDER_SERVICE_TYPE;
const db = config.DATABASE_URL && databaseAddress(config.DATABASE_URL) ? createPgDb(config.DATABASE_URL, { max: 3, ssl: config.DATABASE_SSL, name: "profile-pilot setup check" }) : null;
const findings = await runChecks({
  config,
  unreadable,
  strangers: strangers(process.env),
  stage: flags.includes("--launch") ? "launch" : "setup",
  askAi: flags.includes("--ai"),
  now: new Date(),
  where: type === "web" || type === "worker" ? type : "elsewhere",
  db,
  fetch,
  dns: liveDns(),
  buckets: liveBuckets,
});
// The app's own check at start says no to a few things nothing above asks about. Only worth hearing once nothing is missing.
if (!findings.some((f) => f.status === "todo" || f.status === "fix")) {
  try {
    loadConfig({ DATABASE_URL: "postgres://unused", ...process.env, NODE_ENV: "production", ADAPTER_MODE: "live" });
  } catch (e) {
    findings.push({ area: "The app", name: "Start", status: "fix", text: `The app won't start with these settings: ${(e as Error).message}`, act: "Correct what it names." });
  }
}
console.log(report(findings));
await db?.close().catch(() => undefined);
process.exitCode = count(findings, "fix") ? 1 : 0;
