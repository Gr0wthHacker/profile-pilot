import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../context.js";
import { randomToken } from "../lib/crypto.js";
import { normalizeUsPhone } from "../lib/phone.js";
import { localParts, shortDate } from "../lib/time.js";
import { type Account, createAccount, getAccount, ValidationError } from "../services/accounts.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { allowedPlan, handleBillingEvent, startCheckout } from "../services/billing.js";
import { maskPhone } from "../services/messaging.js";
import { requestCancellation } from "../services/offboarding.js";
import { CONSENT_TEXT, connectGoogle, FREE_NOTICE, giveConsent, listLocationsFor, onboardingStep, selectLocation, UserFacingError } from "../services/onboarding.js";
import {
  checkCsrf,
  checkFormToken,
  clearOAuthBinding,
  clearSession,
  csrfToken,
  formToken,
  oauthBindingMatches,
  readSession,
  setSession,
  startOAuthBinding,
} from "./session.js";
import { privacyPage, SIGNUP_SMS_DISCLOSURE, termsPage } from "./legal.js";
import { errorPage, html, page } from "./views.js";

type Body = Record<string, string | undefined>;

export function registerPages(app: FastifyInstance, ctx: AppContext): void {
  const base = ctx.config.PUBLIC_BASE_URL;
  const redirectUri = `${base}/auth/google/callback`;
  const billingRequired = true;

  async function current(req: FastifyRequest): Promise<Account | null> {
    const s = readSession(ctx, req);
    if (!s) return null;
    const a = await getAccount(ctx, s.accountId);
    return a && a.status !== "deleted" && a.session_version === s.version ? a : null;
  }
  const csrfFor = (a: Account) => csrfToken(ctx, a.id, a.session_version);
  const csrfOk = (a: Account, token: unknown) => checkCsrf(ctx, a.id, a.session_version, token);

  const send = (reply: FastifyReply, body: string, code = 200) => reply.code(code).type("text/html; charset=utf-8").send(body);

  // ---------- Landing and sign-up ----------

  app.get("/", async (req, reply) => {
    if (await current(req)) return reply.redirect("/onboarding");
    return send(reply, signupPage(formToken(ctx, req, reply)));
  });

  app.get("/terms", async (_req, reply) => send(reply, termsPage(ctx.config.SUPPORT_EMAIL)));
  app.get("/privacy", async (_req, reply) => send(reply, privacyPage(ctx.config.SUPPORT_EMAIL, ctx.config.API_CONTENT_RETENTION_DAYS)));

  function signupPage(token: string, error?: string, values: Body = {}): string {
    return page(
      "Profile Pilot",
      html`<h1>Your Google profile, run by text.</h1>
<p>New review? We text you a reply to approve with YES. Text us a job photo and we post it. Every Monday you get your numbers. $24 a month after a 14-day free trial.</p>
<form class="card" method="post" action="/signup">
  <input type="hidden" name="form_token" value="${token}">
  ${error ? html`<p class="error">${error}</p>` : ""}
  <label for="owner_name">Your name</label><input id="owner_name" name="owner_name" type="text" autocomplete="name" required value="${values.owner_name ?? ""}">
  <label for="business_name">Business name</label><input id="business_name" name="business_name" type="text" value="${values.business_name ?? ""}">
  <label for="mobile">Mobile number (we text this number)</label><input id="mobile" name="mobile" type="tel" autocomplete="tel" required value="${values.mobile ?? ""}">
  <label for="email">Email (copies of every text)</label><input id="email" name="email" type="email" autocomplete="email" required value="${values.email ?? ""}">
  <input type="hidden" name="timezone" id="tz">
  <p class="muted">${SIGNUP_SMS_DISCLOSURE} See our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.</p>
  <button type="submit">Start free trial</button>
  <p class="muted">Card required for the trial. Cancel any time by texting CANCEL.</p>
</form>
<p class="muted">Already signed up? <a href="/login">Sign in with Google</a></p>
<script>try{document.getElementById('tz').value=Intl.DateTimeFormat().resolvedOptions().timeZone}catch(e){}</script>`,
    );
  }

  app.post("/signup", async (req, reply) => {
    const b = req.body as Body;
    const token = formToken(ctx, req, reply);
    if (!checkFormToken(req, b.form_token)) return send(reply, signupPage(token, "Your session expired. Please try again.", b), 400);
    if (await hitRateLimit(ctx, `signup:ip:${req.ip}`, 5, 3600_000)) return send(reply, signupPage(token, "Too many sign-ups from this network. Please try again in an hour.", b), 429);
    const mobile = normalizeUsPhone(b.mobile ?? "");
    if (mobile && (await hitRateLimit(ctx, `signup:mobile:${mobile}`, 3, 24 * 3600_000))) return send(reply, signupPage(token, "Please try again tomorrow.", b), 429);
    try {
      const a = await createAccount(ctx, { ownerName: b.owner_name ?? "", businessName: b.business_name, mobile: b.mobile ?? "", email: b.email ?? "", timezone: b.timezone });
      setSession(ctx, reply, a.id, a.session_version);
      return reply.redirect("/onboarding");
    } catch (e) {
      if (e instanceof ValidationError) return send(reply, signupPage(token, e.message, b), 400);
      throw e;
    }
  });

  // ---------- Onboarding state machine ----------

  app.get("/onboarding", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/");
    const step = onboardingStep(a, billingRequired);
    const q = req.query as Body;
    switch (step) {
      case "billing":
        return send(
          reply,
          page(
            "Start your trial",
            ctx.config.CALLS_TIER_ENABLED
              ? html`<h1>Start your free trial</h1><div class="card"><p>14 days free on either plan. You won't be charged today.</p>
${q.checkout === "cancelled" ? html`<p class="error">Checkout was cancelled. You can try again.</p>` : ""}
<h2>Pilot, $24 a month</h2><p>Review replies you approve by text, photo posts, and a Monday report.</p>
<a class="btn" href="/onboarding/billing?plan=pilot">Start Pilot trial</a>
<h2>Pilot + Calls, $39 a month</h2><p>Everything in Pilot, plus missed calls caught by your own Profile Pilot number and texted to you with the caller's name, the job and how urgent it is.</p>
<a class="btn" href="/onboarding/billing?plan=calls">Start Pilot + Calls trial</a></div>`
              : html`<h1>Start your free trial</h1><div class="card"><p>14 days free, then $24 a month. You won't be charged today.</p>
${q.checkout === "cancelled" ? html`<p class="error">Checkout was cancelled. You can try again.</p>` : ""}
<a class="btn" href="/onboarding/billing">Add card and start trial</a></div>`,
          ),
        );
      case "google":
        return send(
          reply,
          page(
            "Connect Google",
            html`<h1>Connect your Google profile</h1><div class="card">
<p>Sign in with the Google account that owns or manages your business profile, and allow Profile Pilot to manage it.</p>
<a class="btn" href="/auth/google/start">Connect Google</a></div>`,
          ),
        );
      case "location":
        return reply.redirect("/onboarding/location");
      case "consent":
        return reply.redirect("/onboarding/consent");
      case "texting":
        return send(
          reply,
          page(
            "Check your phone",
            html`<h1>Check your phone</h1><div class="card">
<p>We texted ${maskPhone(a.mobile)} from ${a.texting_line}. Reply <strong>YES</strong> to finish setup.</p>
<p class="muted">Save this number as "Profile Pilot" so you know it's us.</p></div>`,
          ),
        );
      case "done":
        return reply.redirect("/history");
    }
  });

  app.get("/onboarding/billing", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/");
    // One subscription per account: once checkout has completed, card changes go through the billing portal.
    if (a.billing_status !== "none") return reply.redirect("/onboarding");
    return reply.redirect(await startCheckout(ctx, a, allowedPlan(ctx, (req.query as Body).plan)));
  });

  // ---------- Google OAuth ----------

  app.get("/auth/google/start", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/");
    const state = randomToken();
    const browserHash = startOAuthBinding(ctx, reply);
    await ctx.db.query(`INSERT INTO oauth_states (state, account_id, purpose, created_at, browser_hash) VALUES ($1, $2, 'connect', $3, $4)`, [state, a.id, ctx.clock.now(), browserHash]);
    return reply.redirect(ctx.adapters.google.authUrl({ state, redirectUri, purpose: "connect" }));
  });

  app.get("/login", async (req, reply) => {
    if (await hitRateLimit(ctx, `login:ip:${req.ip}`, 30, 3600_000)) return send(reply, errorPage("Too many sign-in attempts. Please try again later."), 429);
    const state = randomToken();
    const browserHash = startOAuthBinding(ctx, reply);
    await ctx.db.query(`INSERT INTO oauth_states (state, purpose, created_at, browser_hash) VALUES ($1, 'login', $2, $3)`, [state, ctx.clock.now(), browserHash]);
    return reply.redirect(ctx.adapters.google.authUrl({ state, redirectUri, purpose: "login" }));
  });

  app.get("/auth/google/callback", async (req, reply) => {
    const q = req.query as Body;
    if (q.error) return send(reply, errorPage("Google sign-in was cancelled. You can try again."), 400);
    const st = await ctx.db.query<{ account_id: string | null; purpose: string; created_at: Date; browser_hash: string | null }>(
      `DELETE FROM oauth_states WHERE state = $1 RETURNING account_id, purpose, created_at, browser_hash`,
      [q.state ?? ""],
    );
    const row = st.rows[0];
    clearOAuthBinding(reply);
    if (!row || ctx.clock.now().getTime() - row.created_at.getTime() > 3600_000) return send(reply, errorPage("That sign-in link expired. Please try again."), 400);
    // The flow must finish in the same browser that started it.
    if (!oauthBindingMatches(req, row.browser_hash)) return send(reply, errorPage("Please start sign-in again from this browser."), 400);
    let tokens;
    try {
      tokens = await ctx.adapters.google.exchangeCode(q.code ?? "", redirectUri);
    } catch (e) {
      ctx.log.warn("google code exchange failed", { error: (e as Error).message });
      return send(reply, errorPage("Google sign-in didn't complete. Please try again."), 400);
    }

    if (row.purpose === "login") {
      const sub = tokens.idToken?.sub;
      const r = sub ? await ctx.db.query<{ id: string }>(`SELECT id FROM accounts WHERE google_sub = $1 AND status <> 'deleted'`, [sub]) : { rows: [] };
      const found = r.rows[0] ? await getAccount(ctx, r.rows[0].id) : null;
      if (!found) return send(reply, errorPage("We couldn't find a Profile Pilot account for that Google account. Sign up first."), 404);
      setSession(ctx, reply, found.id, found.session_version);
      return reply.redirect("/history");
    }

    // connect: the state must belong to the signed-in account
    const a = await current(req);
    if (!a || a.id !== row.account_id) return send(reply, errorPage("Please sign in again and reconnect Google."), 400);
    try {
      const locations = await connectGoogle(ctx, a.id, tokens);
      if (locations.length === 0) return send(reply, errorPage("That Google account doesn't manage any business profiles. Sign in with the account that owns your profile."), 400);
    } catch (e) {
      if (e instanceof UserFacingError) return send(reply, errorPage(e.message), 400);
      ctx.log.error("google connect failed", { error: (e as Error).message });
      return send(reply, errorPage("We couldn't connect your Google profile. Please try again in a minute."), 400);
    }
    return reply.redirect("/onboarding");
  });

  // ---------- Profile picker and consent ----------

  app.get("/onboarding/location", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/");
    const locations = await listLocationsFor(ctx, a);
    return send(
      reply,
      page(
        "Pick your profile",
        html`<h1>Which business profile?</h1>
<form class="card" method="post" action="/onboarding/location">
<input type="hidden" name="csrf" value="${csrfFor(a)}">
<p class="muted">Profile Pilot runs one profile per account.</p>
${locations.map(
  (l, i) =>
    html`<label class="check"><input type="radio" name="location" value="${l.accountName}|${l.locationId}" ${i === 0 ? html`checked` : ""} required> ${l.title}</label>`,
)}
<button type="submit">Use this profile</button></form>`,
      ),
    );
  });

  app.post("/onboarding/location", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/");
    const [accountName, locationId] = (b.location ?? "").split("|");
    const loc = (await listLocationsFor(ctx, a)).find((l) => l.accountName === accountName && l.locationId === locationId);
    if (!loc) return send(reply, errorPage("Please pick one of your profiles."), 400);
    await selectLocation(ctx, a.id, loc);
    return reply.redirect("/onboarding");
  });

  app.get("/onboarding/consent", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/");
    return send(reply, consentPage(a));
  });

  function consentPage(a: Account, error?: string): string {
    return page(
      "Your permission",
      html`<h1>Your permission</h1>
<form class="card" method="post" action="/onboarding/consent">
<input type="hidden" name="csrf" value="${csrfFor(a)}">
${error ? html`<p class="error">${error}</p>` : ""}
<p>Profile: <strong>${a.google_location_title ?? ""}</strong></p>
<label class="check"><input type="checkbox" name="consent" value="yes" required> <span>${CONSENT_TEXT}</span></label>
<p class="muted">${FREE_NOTICE}</p>
<p class="muted">After each post or reply we text you to confirm what changed.</p>
<button type="submit">Agree and continue</button></form>`,
    );
  }

  app.post("/onboarding/consent", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/");
    if (b.consent !== "yes") return send(reply, consentPage(a, "Please tick the box to continue."), 400);
    await giveConsent(ctx, a.id, `ip:${req.ip}`);
    return reply.redirect("/onboarding");
  });

  // ---------- History, billing, cancel ----------

  app.get("/history", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    if (onboardingStep(a, billingRequired) !== "done") return reply.redirect("/onboarding");
    const msgs = await ctx.db.query<{ direction: string; kind: string; body: string; created_at: Date; status: string }>(
      `SELECT direction, kind, body, created_at, status FROM messages WHERE account_id = $1 ORDER BY created_at DESC LIMIT 60`,
      [a.id],
    );
    const replies = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM review_drafts WHERE account_id = $1 AND status = 'posted'`, [a.id]);
    const photos = await ctx.db.query<{ caption: string | null; post_url: string | null; posted_at: Date }>(
      `SELECT caption, post_url, posted_at FROM photos WHERE account_id = $1 AND status = 'posted' ORDER BY posted_at DESC LIMIT 20`,
      [a.id],
    );
    const when = (d: Date) => {
      const p = localParts(d, a.timezone);
      return `${shortDate(p)}, ${String(p.hour).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    };
    const trial = a.billing_status === "trialing" && a.trial_ends_at ? html` · trial ends ${shortDate(localParts(a.trial_ends_at, a.timezone))}` : "";
    const csrf = csrfFor(a);
    return send(
      reply,
      page(
        "History",
        html`<h1>${a.google_location_title ?? "Your profile"}</h1>
<p class="muted">Plan: Pilot, ${a.billing_status}${trial} · ${replies.rows[0]?.n ?? 0} replies posted · ${photos.rows.length} photos posted</p>
<h2>Texts</h2><div class="card"><ul class="log">
${msgs.rows.length ? msgs.rows.map((m) => html`<li><div class="tag">${m.direction === "out" ? "Profile Pilot" : "You"} · ${when(m.created_at)}${m.status === "failed" ? " · not delivered" : ""}</div><div>${m.body}</div></li>`) : html`<li class="muted">No texts yet.</li>`}
</ul></div>
${photos.rows.length ? html`<h2>Photos posted</h2><div class="card"><ul class="log">${photos.rows.map((p) => html`<li>${p.caption ?? ""} ${p.post_url ? html`<a href="${p.post_url}" rel="noopener">View on Google</a>` : ""}</li>`)}</ul></div>` : ""}
<h2>Account</h2><div class="card">
<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button class="btn-quiet btn" type="submit">Manage billing</button></form>
<form method="post" action="/account/cancel" onsubmit="return confirm('Cancel Profile Pilot? We will remove our Google access and delete your data.')"><input type="hidden" name="csrf" value="${csrf}"><button class="btn-quiet btn danger" type="submit">Cancel account</button></form>
<form method="post" action="/logout"><input type="hidden" name="csrf" value="${csrf}"><button class="btn-quiet btn" type="submit">Sign out everywhere</button></form>
</div>`,
      ),
    );
  });

  app.post("/billing/portal", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    if (!a.stripe_customer_id) return reply.redirect("/onboarding/billing");
    const { url } = await ctx.adapters.billing.createPortal({ customerId: a.stripe_customer_id, returnUrl: `${base}/history` });
    return reply.redirect(url);
  });

  app.post("/account/cancel", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    await requestCancellation(ctx, a.id, "cancelled on the web");
    await ctx.db.query(`UPDATE accounts SET session_version = session_version + 1 WHERE id = $1`, [a.id]);
    clearSession(reply);
    return send(reply, page("Cancelled", html`<h1>You're cancelled</h1><div class="card"><p>We're removing our access to your Google profile and deleting your data now. Thanks for trying Profile Pilot.</p></div>`));
  });

  // Signing out ends every session for the account (on every device), so a lost phone can be signed out from a laptop.
  app.post("/logout", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (a && csrfOk(a, b.csrf)) await ctx.db.query(`UPDATE accounts SET session_version = session_version + 1 WHERE id = $1`, [a.id]);
    clearSession(reply);
    return reply.redirect("/");
  });

  // ---------- Local development only ----------

  if (ctx.config.modes.billing === "mock" && (ctx.config.NODE_ENV === "development" || ctx.config.NODE_ENV === "test")) {
    /** Stands in for Stripe Checkout: marks the trial as started, like the real webhooks would. Only for the signed-in account. */
    app.get("/dev/mock-checkout", async (req, reply) => {
      const accountId = (req.query as Body).account ?? "";
      const a = await current(req);
      if (!a || a.id !== accountId) return reply.code(404).send("unknown account");
      if (a.billing_status !== "none") return reply.redirect("/onboarding");
      const trialEnd = new Date(ctx.clock.now().getTime() + ctx.config.TRIAL_DAYS * 86400_000);
      const plan = allowedPlan(ctx, (req.query as Body).plan);
      await handleBillingEvent(ctx, { type: "checkout_completed", accountId, customerId: `cus_mock_${a.id.slice(0, 8)}`, subscriptionId: `sub_mock_${a.id.slice(0, 8)}`, plan });
      await handleBillingEvent(ctx, { type: "subscription_updated", accountId, customerId: `cus_mock_${a.id.slice(0, 8)}`, subscriptionId: `sub_mock_${a.id.slice(0, 8)}`, status: "trialing", trialEnd, plan });
      return reply.redirect("/onboarding?checkout=done");
    });
  }
}
