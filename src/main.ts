import { buildAdapters } from "./adapters/index.js";
import { type Config, loadConfig, missingRecommended, mockModes, poolSize } from "./config.js";
import { consoleLogger, createContext, withLogFields } from "./context.js";
import { ANSWER_WITHIN_MS, createPgDb, createPgliteDb } from "./db/db.js";
import { migrate } from "./db/migrate.js";
import { type ErrorReporter, noReports, SentryReporter } from "./lib/error-report.js";
import { systemClock } from "./lib/time.js";
import { startWorker } from "./queue/worker.js";
import { alertOnce } from "./services/alerting.js";
import { startWatchdog } from "./services/health.js";
import { verifyPrices } from "./services/billing.js";
import { buildServer } from "./web/server.js";

/** A wrong SENTRY_DSN is worth a line in the log, never a service that won't start. */
function errorReporter(c: Config, service: string): ErrorReporter {
  if (!c.SENTRY_DSN) return noReports;
  const commit = process.env.RENDER_GIT_COMMIT; // Render sets it on every service
  try {
    return new SentryReporter(c.SENTRY_DSN, {
      environment: c.NODE_ENV,
      release: commit ? `profile-pilot@${commit}` : undefined,
      service,
      onProblem: (why) => consoleLogger.warn("an error report didn't reach Sentry", { why }),
    });
  } catch {
    consoleLogger.warn("SENTRY_DSN isn't a Sentry address, so errors are only logged");
    return noReports;
  }
}

const config = loadConfig();
// `--worker-only` runs the job worker without the web server (the worker service in render.yaml).
const workerOnly = process.argv.includes("--worker-only");
const runsWorker = workerOnly || config.RUN_WORKER;
const service = workerOnly ? "worker" : runsWorker ? "web+worker" : "web";

// Without DATABASE_URL (local dev only) we run on in-memory PGlite so the app starts with zero setup.
const db = config.DATABASE_URL
  ? createPgDb(config.DATABASE_URL, { max: poolSize(config, runsWorker, !workerOnly), ssl: config.DATABASE_SSL, name: `profile-pilot ${service}`, answerWithinMs: ANSWER_WITHIN_MS })
  : await createPgliteDb();

await withLogFields({ service }, async () => {
  // On a connection of its own: waiting for the other service's migration, or building an index, can take longer than the app's queries may.
  const migrations = config.DATABASE_URL ? createPgDb(config.DATABASE_URL, { max: 1, ssl: config.DATABASE_SSL, name: `profile-pilot ${service} start` }) : db;
  const applied = await migrate(migrations);
  if (migrations !== db) await migrations.close();
  const ctx = createContext({ config, db, adapters: buildAdapters(config), clock: systemClock, errors: errorReporter(config, service) });
  if (applied.length) ctx.log.info("database migrated", { applied: applied.join(", ") });
  // A wrong price id would charge people an amount our pages never mentioned: check once, and tell a person.
  void verifyPrices(ctx).catch((e) => ctx.log.error("price check failed", { error: (e as Error).message }));

  const mocked = mockModes(config);
  if (mocked.length) ctx.log.warn("running with mock adapters: nothing real is sent or posted for these", { mocked });
  const missing = missingRecommended(config);
  if (missing.length) ctx.log.warn("not set, and production should have them", { missing });

  const app = workerOnly ? null : await buildServer(ctx);
  if (app) {
    await app.listen({ port: config.PORT, host: "0.0.0.0" });
    ctx.log.info("web listening", { port: config.PORT, modes: config.modes });
  }
  const worker = runsWorker ? startWorker(ctx) : null;
  if (worker) ctx.log.info("worker started", { concurrency: config.WORKER_CONCURRENCY });
  // The web process keeps an eye on the worker, which can't report its own death.
  const watchdog = app ? startWatchdog(ctx) : null;

  process.on("unhandledRejection", (e) => {
    const error = e instanceof Error ? e.message : String(e);
    ctx.log.error("unhandled rejection", { error });
    ctx.errors.capture(e, { where: "unhandled rejection" });
    void alertOnce(ctx, "unhandled rejection", 3600_000, { title: "unhandled rejection", detail: { error } });
  });
  // State is unknown after this: say so and let the host start a fresh process. Jobs in hand are retaken when their lock runs out.
  process.on("uncaughtException", (e) => {
    ctx.log.error("crash", { error: e.message, stack: e.stack?.split("\n").slice(1, 6).join(" | ") });
    ctx.errors.capture(e, { where: "crash", level: "fatal" });
    setTimeout(() => process.exit(1), 5000);
    void Promise.allSettled([
      alertOnce(ctx, "crash", 15 * 60_000, { title: `the ${service} process crashed and is restarting`, detail: { error: e.message } }),
      ctx.errors.flush(4000),
    ]).finally(() => process.exit(1));
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    ctx.log.info("shutting down", { graceSeconds: config.SHUTDOWN_GRACE_SECONDS });
    // Whatever hangs, exit on our own terms before the host kills us.
    setTimeout(() => process.exit(1), config.SHUTDOWN_GRACE_SECONDS * 1000 + 3000).unref();
    watchdog?.stop();
    await Promise.all([app?.close(), worker?.stop(config.SHUTDOWN_GRACE_SECONDS * 1000)]);
    ctx.log.info("stopped");
    await Promise.all([Promise.race([db.close(), new Promise((r) => setTimeout(r, 1000))]), ctx.errors.flush(2000)]);
    process.exit(0);
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void shutdown());
});
