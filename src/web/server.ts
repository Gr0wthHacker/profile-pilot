import { isIP } from "node:net";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import Fastify, { type FastifyInstance } from "fastify";
import { registerCallsRoutes } from "../calls/web.js";
import { type AppContext, withLogFields } from "../context.js";
import { randomToken } from "../lib/crypto.js";
import { alertOnce } from "../services/alerting.js";
import { workerHealth } from "../services/health.js";
import { registerCardPage } from "./card.js";
import { registerOperator } from "./operator.js";
import { registerPages } from "./pages.js";
import { notFoundPage } from "./site/pages.js";
import { registerSite, siteFacts } from "./site/routes.js";
import { errorPage } from "./views.js";
import { registerWebhooks } from "./webhooks.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

/** Where forms may lead: us, and the Stripe and Google pages our own form posts redirect to. */
const CSP = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self' https://checkout.stripe.com https://billing.stripe.com https://accounts.google.com",
].join("; ");

/** Asked every few seconds by the host or a monitor: not worth a log line each. */
const QUIET_ROUTES = new Set(["/healthz", "/readyz", "/workerz"]);

export async function buildServer(ctx: AppContext): Promise<FastifyInstance> {
  // Trust only as many proxies as actually sit in front of us, so a client can't spoof its IP (used for rate limits and consent records).
  const app = Fastify({
    logger: false,
    trustProxy: (_addr: string, hop: number) => hop < ctx.config.TRUST_PROXY_HOPS,
    bodyLimit: 1024 * 1024,
    requestTimeout: 30_000,
    // Longer than the host keeps its own connections to us open. If we close first, a request already on its way gets a 502,
    // and Render's guide to 502s names this setting. A Telnyx webhook lost that way is an owner's text lost.
    keepAliveTimeout: 120_000,
    routerOptions: { ignoreTrailingSlash: true },
    // Render names each request; use its name so our log lines can be matched with theirs.
    genReqId: (req) => {
      const given = req.headers["rndr-id"];
      return typeof given === "string" && /^[\w-]{8,64}$/.test(given) ? given : randomToken(9);
    },
  });

  let ipChecked = false;
  app.addHook("onRequest", (req, reply, done) => {
    reply.header("x-request-id", req.id);
    const header = ctx.config.CLIENT_IP_HEADER?.toLowerCase();
    const fromEdge = header ? req.headers[header] : undefined;
    if (typeof fromEdge === "string" && isIP(fromEdge.trim())) Object.defineProperty(req, "ip", { value: fromEdge.trim() });
    // Rate limits are per address. With the wrong hop count every visitor looks like the proxy and they share one limit,
    // so say once what arrived (counts only, no addresses) for whoever sets this up.
    if (!ipChecked && req.headers["x-forwarded-for"]) {
      ipChecked = true;
      ctx.log.info("client address check", { forwardedEntries: String(req.headers["x-forwarded-for"]).split(",").length, trustedHops: ctx.config.TRUST_PROXY_HOPS, clientIpHeader: header ?? "none", headerPresent: !!fromEdge });
    }
    withLogFields({ reqId: req.id }, done);
  });
  // Reading a request body loses the async context, so enter it again for the handler.
  app.addHook("preValidation", (req, _reply, done) => withLogFields({ reqId: req.id }, done));
  app.addHook("onResponse", async (req, reply) => {
    // The route's pattern, never the address asked for: links carry sign-in tokens.
    const route = req.routeOptions.url ?? "(no such page)";
    if (!QUIET_ROUTES.has(route)) ctx.log.info("request", { method: req.method, route, status: reply.statusCode, ms: Math.round(reply.elapsedTime) });
  });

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
    reply.header("content-security-policy", CSP);
    // Pages show an owner's own texts and forms: no shared cache or back button after signing out should keep one.
    if (!reply.hasHeader("cache-control") && (reply.statusCode >= 300 || String(reply.getHeader("content-type") ?? "").startsWith("text/html"))) reply.header("cache-control", "no-store");
    if (ctx.config.PUBLIC_BASE_URL.startsWith("https://")) reply.header("strict-transport-security", "max-age=31536000");
  });

  app.setNotFoundHandler((req, reply) => {
    if (req.method === "GET" && String(req.headers.accept ?? "").includes("text/html")) {
      return reply.code(404).type("text/html; charset=utf-8").send(notFoundPage(siteFacts(ctx)));
    }
    return reply.code(404).send({ error: "not found" });
  });

  app.setErrorHandler(async (error, req, reply) => {
    const err = error as Error & { statusCode?: number };
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    const route = req.routeOptions.url ?? "(no such page)";
    ctx.log[status >= 500 ? "error" : "warn"]("request failed", { method: req.method, route, status, error: err.message, ...(status >= 500 ? { stack: err.stack?.split("\n").slice(1, 6).join(" | ") } : {}) });
    if (status >= 500) ctx.errors.capture(err, { where: `${req.method} ${route}`, tags: { reqId: req.id } });
    if (status >= 500) await alertOnce(ctx, `http:${route}`, 3600_000, { title: "a page or webhook failed", detail: { route, error: err.message, reqId: req.id } });
    // A body we can't read stays unreadable: only ask the sender to try again when the fault is ours.
    if (req.url.startsWith("/webhooks/")) return reply.code(status).send({ error: status >= 500 ? "internal error" : "bad request" });
    const words = status >= 500 ? `That's on our side, and nothing you did. Please try again in a minute. If it keeps happening, write to ${ctx.config.SUPPORT_EMAIL}.` : `We couldn't read what was sent. Please go back and try again. If it keeps happening, write to ${ctx.config.SUPPORT_EMAIL}.`;
    return reply.code(status).type("text/html; charset=utf-8").send(errorPage(words));
  });

  // /healthz: the process answers. /readyz: it can serve requests, which takes only the database. The host uses this
  // one to route traffic and restart us, so it must never depend on the worker: a slow queue would take the site and
  // every webhook down with it. /workerz: background work is getting done, for an outside uptime monitor.
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => {
    try {
      // The host gives up after five seconds; answer before that.
      await withDeadline(ctx.db.query(`SELECT 1`), 4000);
      return reply.send({ ok: true });
    } catch {
      return reply.code(503).send({ ok: false, db: "unreachable" });
    }
  });
  app.get("/workerz", async (_req, reply) => {
    try {
      const h = await withDeadline(workerHealth(ctx), 8000);
      return reply.code(h.ok ? 200 : 503).send({ ok: h.ok, problems: h.problems, queueLagSeconds: h.queueLagSeconds, workerSeenSecondsAgo: h.workerSeenSecondsAgo });
    } catch {
      return reply.code(503).send({ ok: false, problems: ["database unreachable"] });
    }
  });

  registerWebhooks(app, ctx);
  registerCallsRoutes(app, ctx);
  registerSite(app, ctx);
  registerPages(app, ctx);
  registerCardPage(app, ctx);
  registerOperator(app, ctx);
  return app;
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("too slow")), ms)))]).finally(() => clearTimeout(timer));
}
