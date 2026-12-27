/**
 * A caller asked us to delete what we hold about them. They aren't a customer: this looks across every owner's line.
 *   npx tsx scripts/forget-caller.ts "(512) 555-0199"            counts what would go
 *   npx tsx scripts/forget-caller.ts "(512) 555-0199" --delete   deletes it
 * In the deployed image: node dist/scripts/forget-caller.js ...
 * Prints counts only. Texts and emails already sent are on the owner's phone and in their inbox, out of our reach.
 */
import { buildAdapters } from "../src/adapters/index.js";
import { forgetCaller } from "../src/calls/forget.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/context.js";
import { createPgDb } from "../src/db/db.js";
import { systemClock } from "../src/lib/time.js";

const args = process.argv.slice(2);
const phone = args.find((a) => !a.startsWith("--"));
const config = loadConfig();
if (!phone || !config.DATABASE_URL) {
  console.error(phone ? "DATABASE_URL is not set" : 'Usage: forget-caller "<phone number>" [--delete]');
  process.exit(2);
}
const dryRun = !args.includes("--delete");
// With a mock in place of storage or Telnyx the files would stay where they are while our record of them went: nobody could delete them later.
if (!dryRun && (config.modes.storage !== "live" || config.modes.voice !== "live")) {
  console.error("Deleting needs the live storage and Telnyx settings. Run this in the web service's shell.");
  process.exit(2);
}
const db = createPgDb(config.DATABASE_URL, { ssl: config.DATABASE_SSL, max: 2 });
try {
  const counts = await forgetCaller(createContext({ config, db, adapters: buildAdapters(config), clock: systemClock }), phone, { dryRun });
  console.log(JSON.stringify({ deleted: !dryRun, ...counts }));
  if (counts.failed) process.exitCode = 1;
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.close();
}
