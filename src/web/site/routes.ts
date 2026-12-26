import type { FastifyInstance, FastifyReply } from "fastify";
import type { AppContext } from "../../context.js";
import { annualOffered } from "../../services/billing.js";
import { privacyPage, termsPage } from "../legal.js";
import { siteAssets } from "./assets.js";
import type { SiteFacts } from "./content.js";
import { callsPage, howPage, plainPage, pricingPage, questionsPage, sitemap } from "./pages.js";

/** What the public pages may promise, taken from the running configuration so they can't drift from it. */
export function siteFacts(ctx: AppContext): SiteFacts {
  const c = ctx.config;
  const h = c.SUMMARY_LOCAL_HOUR;
  return {
    calls: c.CALLS_TIER_ENABLED,
    pilotYearly: annualOffered(ctx),
    callsYearly: c.CALLS_TIER_ENABLED && annualOffered(ctx, "calls"),
    trialDays: c.TRIAL_DAYS,
    retentionDays: c.API_CONTENT_RETENTION_DAYS,
    callRetentionDays: c.CALL_RECORDING_RETENTION_DAYS,
    approvalHours: c.APPROVAL_WINDOW_HOURS,
    stopGraceDays: c.STOP_GRACE_DAYS,
    summaryHour: `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`,
    supportEmail: c.SUPPORT_EMAIL,
    baseUrl: c.PUBLIC_BASE_URL.replace(/\/+$/, ""),
  };
}

/** The public site. "/" and "/start" carry the sign-up form and its token, so they live with the sign-up routes in ../pages.ts. */
export function registerSite(app: FastifyInstance, ctx: AppContext): void {
  const f = siteFacts(ctx);
  const send = (reply: FastifyReply, body: string) => reply.header("cache-control", "public, max-age=300").type("text/html; charset=utf-8").send(body);
  const pages: Record<string, () => string> = {
    "/how-it-works": () => howPage(f),
    "/pricing": () => pricingPage(f),
    "/questions": () => questionsPage(f),
    "/terms": () => plainPage(f, "/terms", "Terms of service", "The terms for using Profile Pilot.", termsPage(f)),
    "/privacy": () => plainPage(f, "/privacy", "Privacy policy", "What Profile Pilot keeps, for how long, and who it's shared with.", privacyPage(f)),
    ...(f.calls ? { "/missed-calls": () => callsPage(f) } : {}),
  };
  for (const [path, render] of Object.entries(pages)) {
    // Nothing on these pages depends on the visitor, so each is built once.
    let built: string | undefined;
    app.get(path, async (_req, reply) => send(reply, (built ??= render())));
  }

  app.get("/site/:file", async (req, reply) => {
    const a = siteAssets().get((req.params as { file: string }).file);
    if (!a) return reply.code(404).send({ error: "not found" });
    const current = (req.query as { v?: string }).v === a.hash;
    const accepts = String(req.headers["accept-encoding"] ?? "");
    const enc = a.br && /\bbr\b/.test(accepts) ? "br" : a.gz && /\bgzip\b/.test(accepts) ? "gzip" : null;
    if (enc) reply.header("content-encoding", enc);
    return reply
      .header("cache-control", current ? "public, max-age=31536000, immutable" : "public, max-age=300")
      .header("vary", "accept-encoding")
      .type(a.type)
      .send(enc === "br" ? a.br : enc === "gzip" ? a.gz : a.body);
  });

  app.get("/favicon.ico", async (_req, reply) => reply.redirect("/site/favicon.svg"));
  app.get("/robots.txt", async (_req, reply) =>
    reply.type("text/plain; charset=utf-8").send(["User-agent: *", ...["/onboarding", "/history", "/account", "/billing", "/calls", "/auth", "/login", "/resume", "/webhooks", "/dev"].map((p) => `Disallow: ${p}`), `Sitemap: ${f.baseUrl}/sitemap.xml`, ""].join("\n")),
  );
  app.get("/sitemap.xml", async (_req, reply) => reply.type("application/xml; charset=utf-8").send(sitemap(f)));
}
