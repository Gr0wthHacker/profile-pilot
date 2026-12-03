import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import Fastify, { type FastifyInstance } from "fastify";
import type { AppContext } from "../context.js";
import { registerPages } from "./pages.js";
import { errorPage } from "./views.js";
import { registerWebhooks } from "./webhooks.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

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

  app.setErrorHandler((error, req, reply) => {
    const err = error as Error & { statusCode?: number };
    // Path only: query strings carry OAuth codes and states.
    ctx.log.error("request failed", { method: req.method, path: req.url.split("?")[0], error: err.message });
    if (req.url.startsWith("/webhooks/")) return reply.code(500).send({ error: "internal error" });
    return reply.code(err.statusCode ?? 500).type("text/html; charset=utf-8").send(errorPage("Please try again in a minute."));
  });

  app.get("/healthz", async () => {
    await ctx.db.query("SELECT 1");
    return { ok: true };
  });

  registerWebhooks(app, ctx);
  registerPages(app, ctx);
  return app;
}
