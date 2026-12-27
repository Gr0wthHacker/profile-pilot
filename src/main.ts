import { buildAdapters } from "./adapters/index.js";
import { loadConfig, mockModes } from "./config.js";
import { createContext } from "./context.js";
import { createPgDb, createPgliteDb } from "./db/db.js";
import { migrate } from "./db/migrate.js";
import { systemClock } from "./lib/time.js";
import { startWorker } from "./queue/worker.js";
import { verifyPrices } from "./services/billing.js";
import { buildServer } from "./web/server.js";

const config = loadConfig();
// Without DATABASE_URL (local dev only) we run on in-memory PGlite so the app starts with zero setup.
const db = config.DATABASE_URL ? createPgDb(config.DATABASE_URL) : await createPgliteDb();
await migrate(db);
const ctx = createContext({ config, db, adapters: buildAdapters(config), clock: systemClock });

const mocked = mockModes(config);
if (mocked.length) ctx.log.warn("running with mock adapters: nothing real is sent or posted for these", { mocked });

// `--worker-only` runs the job worker without the web server (the worker service in render.yaml).
const workerOnly = process.argv.includes("--worker-only");
const app = workerOnly ? null : await buildServer(ctx);
if (app) {
  await app.listen({ port: config.PORT, host: "0.0.0.0" });
  ctx.log.info("web listening", { port: config.PORT, modes: config.modes });
}

const worker = workerOnly || config.RUN_WORKER ? startWorker(ctx) : null;
if (worker) ctx.log.info("worker started");

// A wrong price id would charge people an amount our pages never mentioned: check once, and tell a person.
void verifyPrices(ctx).catch((e) => ctx.log.error("price check failed", { error: (e as Error).message }));

process.on("unhandledRejection", (e) => {
  ctx.log.error("unhandled rejection", { error: e instanceof Error ? e.message : String(e) });
  void ctx.adapters.alerts.send({ title: "unhandled rejection", detail: { error: e instanceof Error ? e.message : String(e) } }).catch(() => {});
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    ctx.log.info("shutting down");
    await app?.close();
    await worker?.stop();
    await db.close();
    process.exit(0);
  });
}
