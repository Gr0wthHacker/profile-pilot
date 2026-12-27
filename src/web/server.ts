import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import Fastify, { type FastifyInstance } from "fastify";
import { registerCallsRoutes } from "../calls/web.js";
import type { AppContext } from "../context.js";
import { registerOperator } from "./operator.js";
import { registerPages } from "./pages.js";
import { errorPage, html, page } from "./views.js";
import { registerWebhooks } from "./webhooks.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

/** Due jobs waiting longer than this mean the worker is down or far behind. */
export const READY_MAX_QUEUE_LAG_S = 15 * 60;

export async function buildServer(ctx: AppContext): Promise<FastifyInstance> {
  // Trust only as many proxies as actually sit in front of us, so a client can't spoof its IP (used for rate limits and consent records).
  const app = Fastify({ logger: false, trustProxy: (_addr: string, hop: number) => hop < ctx.config.TRUST_PROXY_HOPS, bodyLimit: 1024 * 1024 });

  // Keep the raw body: Telnyx and Stripe sign the exact bytes.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const raw = body as string;
    req.rawBody = raw;
    try {
      done(null, raw ? JSON.parse(raw) : {});
    } catch (e) {
      (e as { statusCode?: number }).statusCode = 400;
      done(e as Error, undefined);
    }
  });
  await app.register(formbody);
  await app.register(cookie);

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-frame-options", "DENY");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "same-origin");
    reply.header("content-security-policy", "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
    if (ctx.config.PUBLIC_BASE_URL.startsWith("https://")) reply.header("strict-transport-security", "max-age=31536000");
  });

  app.setNotFoundHandler((req, reply) => {
    if (req.method === "GET" && String(req.headers.accept ?? "").includes("text/html")) {
      return reply.code(404).type("text/html; charset=utf-8").send(page("Page not found", html`<h1>Page not found</h1><div class="card"><p>That page doesn't exist.</p><a class="btn" href="/">Go to Profile Pilot</a></div>`));
    }
    return reply.code(404).send({ error: "not found" });
  });

  app.setErrorHandler((error, req, reply) => {
    const err = error as Error & { statusCode?: number };
    // Path only: query strings carry OAuth codes and states.
    ctx.log.error("request failed", { method: req.method, path: req.url.split("?")[0], error: err.message });
    if (req.url.startsWith("/webhooks/")) return reply.code(500).send({ error: "internal error" });
    return reply.code(err.statusCode ?? 500).type("text/html; charset=utf-8").send(errorPage("Please try again in a minute."));
  });

  // Liveness: the process answers. Readiness (the host's health check): the database answers
  // and the worker is keeping up, measured by how long the oldest due job has been waiting.
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => {
    try {
      const r = await ctx.db.query<{ lag: number | null }>(
        `SELECT EXTRACT(EPOCH FROM ($1::timestamptz - min(run_at)))::int AS lag FROM jobs WHERE status = 'queued' AND run_at <= $1`,
        [ctx.clock.now()],
      );
      const lag = Math.max(0, Number(r.rows[0]?.lag ?? 0));
      const ok = lag < READY_MAX_QUEUE_LAG_S;
      return reply.code(ok ? 200 : 503).send({ ok, queueLagSeconds: lag });
    } catch {
      return reply.code(503).send({ ok: false, db: "unreachable" });
    }
  });

  registerWebhooks(app, ctx);
  registerCallsRoutes(app, ctx);
  registerPages(app, ctx);
  registerOperator(app, ctx);
  return app;
}
