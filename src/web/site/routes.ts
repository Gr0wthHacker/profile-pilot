import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.js";
import { longDate } from "../../lib/time.js";
import { annualOffered } from "../../services/billing.js";
import { privacyPage, termsPage } from "../legal.js";
import { inviteCode } from "../session.js";
import { assetUrl, compressHtml, encodingFor, siteAssets } from "./assets.js";
import type { SiteFacts } from "./content.js";
import { callsPage, guidePage, howPage, plainPage, pricingPage, questionsPage, sitemap } from "./pages.js";

/** What the public pages may promise, taken from the running configuration so they can't drift from it. */
export function siteFacts(ctx: AppContext): SiteFacts {
  const c = ctx.config;
  const h = c.SUMMARY_LOCAL_HOUR;
  const [y, m, d] = c.LEGAL_EFFECTIVE_DATE.split("-");
  return {
    calls: c.CALLS_TIER_ENABLED,
    pilotYearly: annualOffered(ctx),
    callsYearly: c.CALLS_TIER_ENABLED && annualOffered(ctx, "calls"),
    trialDays: c.TRIAL_DAYS,
    retentionDays: c.API_CONTENT_RETENTION_DAYS,
    callRetentionDays: c.CALL_RECORDING_RETENTION_DAYS,
    callHoursMax: Math.floor(c.CALLS_MINUTES_MAX / 60),
    approvalHours: c.APPROVAL_WINDOW_HOURS,
    stopGraceDays: c.STOP_GRACE_DAYS,
    summaryHour: `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`,
    supportEmail: c.SUPPORT_EMAIL,
    baseUrl: c.PUBLIC_BASE_URL.replace(/\/+$/, ""),
    billingGraceDays: c.BILLING_GRACE_DAYS,
    consentYears: c.CONSENT_RETENTION_YEARS,
    copyDays: c.BACKUP_PUBLIC_KEY ? c.BACKUP_KEEP_DAYS : undefined,
    salesTax: c.BILLING_AUTOMATIC_TAX,
    refundPolicy: c.REFUND_POLICY_TEXT,
    unfinishedCancelled: c.UNFINISHED_SETUP === "cancel",
    supportHours: c.SUPPORT_HOURS_TEXT,
    legalDate: longDate({ year: Number(y), month: Number(m), day: Number(d) }),
    inviteOnly: Boolean(c.SIGNUP_INVITE_CODE),
    companyName: c.COMPANY_NAME,
    companyAddress: c.COMPANY_POSTAL_ADDRESS,
  };
}

/** Sends a public page, compressed when the browser takes it. */
export function sendSite(req: FastifyRequest, reply: FastifyReply, page: string, cache: string): FastifyReply {
  const { body, encoding } = compressHtml(req.headers["accept-encoding"], page);
  if (encoding) reply.header("content-encoding", encoding);
  return reply.header("cache-control", cache).header("vary", "accept-encoding").type("text/html; charset=utf-8").send(body);
}

/** The public site. "/" and "/start" carry the sign-up form and its token, so they live with the sign-up routes in ../pages.ts. */
export function registerSite(app: FastifyInstance, ctx: AppContext): void {
  const f = siteFacts(ctx);
  siteAssets(); // read the files now, so a missing one stops the start and not a visitor's page
  const pages: Record<string, () => string> = {
    "/how-it-works": () => howPage(f),
    "/pricing": () => pricingPage(f),
    "/reply-to-google-reviews": () => guidePage(f),
    "/questions": () => questionsPage(f),
    "/terms": () => plainPage(f, "/terms", "Terms of service", "The terms for using Profile Pilot.", termsPage(f)),
    "/privacy": () => plainPage(f, "/privacy", "Privacy policy", "What Profile Pilot keeps, for how long, and who it's shared with.", privacyPage(f)),
    ...(f.calls ? { "/missed-calls": () => callsPage(f) } : {}),
  };
  for (const [path, render] of Object.entries(pages)) {
    // Nothing on these pages depends on the visitor, so each is built once.
    let built: string | undefined;
    app.get(path, async (req, reply) => {
      // An invite link can point at any page. The page is the same for everyone, the cookie it sets isn't.
      const invited = (req.query as { invite?: unknown }).invite !== undefined && inviteCode(ctx, req, reply) !== undefined;
      return sendSite(req, reply, (built ??= render()), invited ? "private, no-store" : "public, max-age=300");
    });
  }

  app.get("/site/:file", async (req, reply) => {
    const a = siteAssets().get((req.params as { file: string }).file);
    if (!a) return reply.code(404).send({ error: "not found" });
    const current = (req.query as { v?: string }).v === a.hash;
    const enc = a.br ? encodingFor(req.headers["accept-encoding"]) : null;
    if (enc) reply.header("content-encoding", enc);
    return reply
      .header("cache-control", current ? "public, max-age=31536000, immutable" : "public, max-age=300")
      .header("vary", "accept-encoding")
      .type(a.type)
      .send(enc === "br" ? a.br : enc === "gzip" ? a.gz : a.body);
  });

  app.get("/favicon.ico", async (_req, reply) => reply.redirect(assetUrl("apple-touch-icon.png")));
  app.get("/robots.txt", async (_req, reply) =>
    reply.type("text/plain; charset=utf-8").send(["User-agent: *", ...["/onboarding", "/history", "/account", "/billing", "/calls", "/auth", "/login", "/resume", "/leaving", "/webhooks", "/dev"].map((p) => `Disallow: ${p}`), `Sitemap: ${f.baseUrl}/sitemap.xml`, ""].join("\n")),
  );
  app.get("/sitemap.xml", async (_req, reply) => reply.type("application/xml; charset=utf-8").send(sitemap(f)));
}
