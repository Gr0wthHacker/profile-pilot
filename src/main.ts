import { buildAdapters } from "./adapters/index.js";
import { loadConfig } from "./config.js";
import { createContext } from "./context.js";
import { createPgDb, createPgliteDb } from "./db/db.js";
import { migrate } from "./db/migrate.js";
import { systemClock } from "./lib/time.js";
import { startWorker } from "./queue/worker.js";
import { buildServer } from "./web/server.js";

const config = loadConfig();
// Without DATABASE_URL (local dev only) we run on in-memory PGlite so the app starts with zero setup.
const db = config.DATABASE_URL ? createPgDb(config.DATABASE_URL) : await createPgliteDb();
await migrate(db);
const ctx = createContext({ config, db, adapters: buildAdapters(config), clock: systemClock });

const app = await buildServer(ctx);
await app.listen({ port: config.PORT, host: "0.0.0.0" });
ctx.log.info("web listening", { port: config.PORT, modes: config.modes });

const worker = config.RUN_WORKER ? startWorker(ctx) : null;

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    ctx.log.info("shutting down");
    await app.close();
    await worker?.stop();
    await db.close();
    process.exit(0);
  });
}
