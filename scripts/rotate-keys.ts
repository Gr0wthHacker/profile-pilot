/**
 * Step 3 of changing TOKEN_ENCRYPTION_KEY (see "Changing a secret" in the README): rewrites stored Google
 * tokens under the current key. Needs the same environment as the app, with the old key in TOKEN_ENCRYPTION_KEYS_OLD.
 *   npm run rotate-keys        (in production: node dist/scripts/rotate-keys.js)
 */
import { buildAdapters } from "../src/adapters/index.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/context.js";
import { createPgDb } from "../src/db/db.js";
import { systemClock } from "../src/lib/time.js";
import { reencryptTokens } from "../src/services/keys.js";

const config = loadConfig();
if (!config.DATABASE_URL) throw new Error("DATABASE_URL is required");
const db = createPgDb(config.DATABASE_URL, { ssl: config.DATABASE_SSL, max: 2, name: "profile-pilot rotate-keys" });
const r = await reencryptTokens(createContext({ config, db, adapters: buildAdapters(config), clock: systemClock }));
console.log(`${r.rewritten} tokens rewritten, ${r.unreadable} unreadable`);
await db.close();
process.exit(r.unreadable ? 1 : 0);
