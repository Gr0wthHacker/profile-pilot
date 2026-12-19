import { loadConfig } from "../config.js";
import { createPgDb } from "./db.js";
import { migrate } from "./migrate.js";

const config = loadConfig();
if (!config.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const db = createPgDb(config.DATABASE_URL);
const applied = await migrate(db);
console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date");
await db.close();
