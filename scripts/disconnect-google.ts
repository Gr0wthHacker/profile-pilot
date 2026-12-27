/**
 * After a break-in (INCIDENT.md): withdraw our access to every customer's Google profile and ask each owner to
 * connect again. Counts by default; --all does it. Run it in the web service's shell, with the live settings:
 *   node dist/scripts/disconnect-google.js          (locally: npx tsx scripts/disconnect-google.ts)
 *   node dist/scripts/disconnect-google.js --all
 */
import { buildAdapters } from "../src/adapters/index.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/context.js";
import { createPgDb } from "../src/db/db.js";
import { systemClock } from "../src/lib/time.js";
import { disconnectAllGoogle } from "../src/services/keys.js";

const config = loadConfig();
if (!config.DATABASE_URL) throw new Error("DATABASE_URL is required");
const really = process.argv.includes("--all");
if (really && config.modes.google !== "live") throw new Error("Google isn't live in these settings, so nothing would be withdrawn");
const db = createPgDb(config.DATABASE_URL, { ssl: config.DATABASE_SSL, max: 2, name: "profile-pilot disconnect-google" });
const r = await disconnectAllGoogle(createContext({ config, db, adapters: buildAdapters(config), clock: systemClock }), { dryRun: !really });
if (!really) console.log(`${r.accounts} customers have Google connected. Run again with --all to withdraw every connection and text each of them to connect again.`);
else {
  console.log(`${r.accounts} connections removed here. Each owner gets one text, in their daytime, once the worker runs.`);
  if (r.notWithdrawn.length) console.log(`Google didn't confirm ${r.notWithdrawn.length} of them. Those tokens may still work, so change GOOGLE_CLIENT_SECRET too:\n${r.notWithdrawn.join("\n")}`);
}
await db.close();
process.exit(r.notWithdrawn.length ? 1 : 0);
