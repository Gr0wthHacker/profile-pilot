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
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 1024 * 1024 });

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

  app.setErrorHandler((error, req, reply) => {
    const err = error as Error & { statusCode?: number };
    ctx.log.error("request failed", { url: req.url, error: err.message });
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
