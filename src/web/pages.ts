import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Plan } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { randomToken } from "../lib/crypto.js";
import { formatUsPhone, normalizeUsPhone } from "../lib/phone.js";
import { localParts, localTime, shortDate } from "../lib/time.js";
import { type Account, findByMobile, getAccount, ValidationError } from "../services/accounts.js";
import { checkResumeToken, startSignup, useResumeToken } from "../services/signup.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { allowedPlan, annualOffered, handleBillingEvent, priceLabel, startCheckout } from "../services/billing.js";
import { maskPhone } from "../services/messaging.js";
import { requestCancellation } from "../services/offboarding.js";
import { trialUsedBefore } from "../services/trials.js";
import { AUTO_REPLY_TEXT, CONSENT_TEXT, connectGoogle, FREE_NOTICE, giveConsent, listLocationsFor, onboardingStep, selectLocation, sendOptInPrompt, UserFacingError } from "../services/onboarding.js";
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
  ${error ? html`<p class="error" role="alert">${error}</p>` : ""}
  <label for="owner_name">Your name</label><input id="owner_name" name="owner_name" type="text" autocomplete="name" required value="${values.owner_name ?? ""}">
  <label for="business_name">Business name</label><input id="business_name" name="business_name" type="text" value="${values.business_name ?? ""}">
  <label for="mobile">Mobile number (we text this number)</label><input id="mobile" name="mobile" type="tel" inputmode="tel" autocomplete="tel" required value="${values.mobile ?? ""}">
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
      // Same answer whether or not the number already has an account: the emailed link is the way in.
      await startSignup(ctx, { ownerName: b.owner_name ?? "", businessName: b.business_name, mobile: b.mobile ?? "", email: b.email ?? "", timezone: b.timezone });
    } catch (e) {
      if (e instanceof ValidationError) return send(reply, signupPage(token, e.message, b), 400);
      throw e;
    }
    return send(
      reply,
      page(
        "Check your email",
        html`<h1>Check your email</h1><div class="card"><p>We've emailed you a link to continue setting up Profile Pilot. It works once, for one hour.</p>
<p class="muted">If that mobile number already has a Profile Pilot account, the link goes to the email address on that account instead. Nothing arrived after a few minutes? Check your spam folder, or sign up again.</p></div>`,
      ),
    );
  });

  const expiredLink = () => errorPage("That link has expired or was already used. Sign up again with the same mobile number to get a new one.");

  // Opening the link only shows a button: mail scanners that fetch links must not use it up or sign in.
  app.get("/resume", async (req, reply) => {
    const t = String((req.query as Body).t ?? "");
    if (!(await checkResumeToken(ctx, t))) return send(reply, expiredLink(), 400);
    return send(
      reply,
      page("Continue setup", html`<h1>Continue setting up</h1><form class="card" method="post" action="/resume"><input type="hidden" name="t" value="${t}"><button type="submit">Continue</button></form>`),
    );
  });

  app.post("/resume", async (req, reply) => {
    const t = String((req.body as Body).t ?? "");
    const a = await useResumeToken(ctx, t);
    if (!a) return send(reply, expiredLink(), 400);
    setSession(ctx, reply, a.id, a.session_version);
    return reply.redirect("/onboarding");
  });

  // ---------- Onboarding state machine ----------

  // Each step's page and form is reachable only once the steps before it are done (the card first).
  const STEPS = ["billing", "google", "location", "consent", "texting", "done"] as const;
  const notYet = (a: Account, step: (typeof STEPS)[number]) => STEPS.indexOf(onboardingStep(a, billingRequired)) < STEPS.indexOf(step);

  /** The way out for someone who added a card and hasn't finished setting up: the history page, with its cancel button, isn't open to them yet. */
  const leave = (a: Account) => (a.billing_status === "none" ? "" : html`<p class="muted">Changed your mind? <a href="/account/cancel">Cancel your account</a></p>`);

  app.get("/onboarding", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/");
    const step = onboardingStep(a, billingRequired);
    const q = req.query as Body;
    switch (step) {
      case "billing":
        // Someone who has had their trial is charged at checkout, so the page has to say so.
        if (await trialUsedBefore(ctx, a)) {
          const buy = (plan: Plan, name: string) => html`<h2>${name}, ${priceLabel("month", plan)}${annualOffered(ctx, plan) ? ` or ${priceLabel("year", plan)}` : ""}</h2>
<a class="btn" href="/onboarding/billing?plan=${plan}">Start ${name}, ${priceLabel("month", plan)}</a>
${annualOffered(ctx, plan) ? html`<p><a class="btn btn-quiet" href="/onboarding/billing?plan=${plan}&interval=year">Start ${name}, ${priceLabel("year", plan)}</a></p>` : ""}`;
          return send(
            reply,
            page(
              "Start your plan",
              html`<h1>Welcome back</h1><div class="card"><p>You've already had your free trial, so your card is charged today. You can cancel any time by texting CANCEL.</p>
${q.checkout === "cancelled" ? html`<p class="error">Checkout was cancelled. You can try again.</p>` : ""}
${buy("pilot", "Pilot")}${ctx.config.CALLS_TIER_ENABLED ? buy("calls", "Pilot + Calls") : ""}</div>`,
            ),
          );
        }
        return send(
          reply,
          page(
            "Start your trial",
            ctx.config.CALLS_TIER_ENABLED
              ? html`<h1>Start your free trial</h1><div class="card"><p>14 days free on either plan. You won't be charged today, and you can cancel any time by texting CANCEL.</p>
${q.checkout === "cancelled" ? html`<p class="error">Checkout was cancelled. You can try again.</p>` : ""}
<h2>Pilot, ${annualOffered(ctx) ? "$24 a month or $240 a year" : "$24 a month"}</h2><p>Review replies you approve by text, photo posts, and a Monday report.</p>
<a class="btn" href="/onboarding/billing?plan=pilot">Start Pilot trial, then $24 a month</a>
${annualOffered(ctx) ? html`<p><a class="btn btn-quiet" href="/onboarding/billing?plan=pilot&interval=year">Start Pilot trial, then $240 a year</a></p>` : ""}
<h2>Pilot + Calls, ${annualOffered(ctx, "calls") ? "$39 a month or $390 a year" : "$39 a month"}</h2><p>Everything in Pilot, plus missed calls caught by your own Profile Pilot number and texted to you with the caller's name, the job and how urgent it is.</p>
<a class="btn" href="/onboarding/billing?plan=calls">Start Pilot + Calls trial, then $39 a month</a>
${annualOffered(ctx, "calls") ? html`<p><a class="btn btn-quiet" href="/onboarding/billing?plan=calls&interval=year">Start Pilot + Calls trial, then $390 a year</a></p>` : ""}</div>`
              : html`<h1>Start your free trial</h1><div class="card"><p>14 days free, then ${annualOffered(ctx) ? "$24 a month, or $240 a year (two months free)" : "$24 a month"}. You won't be charged today, and you can cancel any time by texting CANCEL.</p>
${q.checkout === "cancelled" ? html`<p class="error">Checkout was cancelled. You can try again.</p>` : ""}
<a class="btn" href="/onboarding/billing">Start trial, then $24 a month</a>
${annualOffered(ctx) ? html`<p><a class="btn btn-quiet" href="/onboarding/billing?interval=year">Start trial, then $240 a year</a></p>` : ""}</div>`,
          ),
        );
      case "google":
        return send(
          reply,
          page(
            "Connect Google",
            html`<h1>Connect your Google profile</h1><div class="card">
<p>Sign in with the Google account that owns or manages your business profile, and allow Profile Pilot to manage it.</p>
<a class="btn" href="/auth/google/start">Connect Google</a></div>${leave(a)}`,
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
${q.sent === "1" ? html`<p role="status"><strong>Sent again.</strong></p>` : ""}
${q.error ? html`<p class="error" role="alert">${q.error === "limit" ? "You've asked for a few texts already. Please try again later." : q.error === "wait" ? "We just sent it. Texts can take a minute or two to arrive." : q.error === "taken" ? "That number already has an account." : "Please enter a US mobile number."}</p>` : ""}
<p>We texted ${maskPhone(a.mobile)} from ${formatUsPhone(a.texting_line)}. Reply <strong>YES</strong> to finish setup.</p>
<p class="muted">Save ${formatUsPhone(a.texting_line)} as "Profile Pilot" so you know it's us.</p>
<form method="post" action="/onboarding/resend"><input type="hidden" name="csrf" value="${csrfFor(a)}"><button class="btn btn-quiet" type="submit">Text me again</button></form>
<h2>Wrong number?</h2>
<form method="post" action="/onboarding/mobile" class="inline"><input type="hidden" name="csrf" value="${csrfFor(a)}">
<div style="flex:1 1 200px"><label for="new_mobile">Your mobile number</label><input id="new_mobile" name="mobile" type="tel" inputmode="tel" autocomplete="tel" required></div>
<button class="btn btn-quiet" type="submit">Update and text me</button></form></div>${leave(a)}`,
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
    const q = req.query as Body;
    const interval = q.interval === "year" ? "year" : "month";
    return reply.redirect(await startCheckout(ctx, a, allowedPlan(ctx, q.plan), interval));
  });

  // ---------- Google OAuth ----------

  app.get("/auth/google/start", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/");
    if (notYet(a, "google")) return reply.redirect("/onboarding");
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
    if (notYet(a, "google")) return reply.redirect("/onboarding");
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
    if (notYet(a, "location")) return reply.redirect("/onboarding");
    let locations;
    try {
      locations = await listLocationsFor(ctx, a);
    } catch (e) {
      ctx.log.warn("listing profiles failed", { accountId: a.id, error: (e as Error).message });
      return send(reply, errorPage("We couldn't load your Google profiles just now. Please try again in a minute."), 503);
    }
    if (locations.length === 0) {
      return send(
        reply,
        page(
          "No profiles found",
          html`<h1>No business profiles found</h1><div class="card"><p>The Google account you connected doesn't manage any business profiles. Connect the Google account that owns your profile.</p><a class="btn" href="/auth/google/start">Connect a different Google account</a></div>${leave(a)}`,
        ),
      );
    }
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
<button type="submit">Use this profile</button></form>${leave(a)}`,
      ),
    );
  });

  app.post("/onboarding/location", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/");
    if (notYet(a, "location")) return reply.redirect("/onboarding");
    const [accountName, locationId] = (b.location ?? "").split("|");
    const loc = (await listLocationsFor(ctx, a)).find((l) => l.accountName === accountName && l.locationId === locationId);
    if (!loc) return send(reply, errorPage("Please pick one of your profiles."), 400);
    try {
      await selectLocation(ctx, a.id, loc);
    } catch (e) {
      if (e instanceof UserFacingError) return send(reply, errorPage(e.message), 409);
      throw e;
    }
    return reply.redirect("/onboarding");
  });

  app.get("/onboarding/consent", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/");
    if (notYet(a, "consent")) return reply.redirect("/onboarding");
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
<label class="check"><input type="checkbox" name="auto_reply" value="yes"> <span>${AUTO_REPLY_TEXT} <em>(Optional.)</em></span></label>
<p class="muted">${FREE_NOTICE}</p>
<p class="muted">After each post or reply we text you to confirm what changed.</p>
<button type="submit">Agree and continue</button></form>${leave(a)}`,
    );
  }

  app.post("/onboarding/consent", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/");
    if (notYet(a, "consent")) return reply.redirect("/onboarding");
    if (b.consent !== "yes") return send(reply, consentPage(a, "Please tick the box to continue."), 400);
    await giveConsent(ctx, a.id, `ip:${req.ip}`, { autoReply: b.auto_reply === "yes" });
    return reply.redirect("/onboarding");
  });

  // ---------- Fixing setup by text ----------

  app.post("/onboarding/resend", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/");
    if (onboardingStep(a, billingRequired) !== "texting") return reply.redirect("/onboarding");
    // Texts can take a minute to arrive; don't send a second one straight away.
    if (a.opt_in_prompted_at && ctx.clock.now().getTime() - a.opt_in_prompted_at.getTime() < 2 * 60_000) return reply.redirect("/onboarding?error=wait");
    if (await hitRateLimit(ctx, `optin_resend:${a.id}`, 3, 24 * 3600_000)) return reply.redirect("/onboarding?error=limit");
    await ctx.db.query(`UPDATE accounts SET opt_in_prompted_at = NULL WHERE id = $1`, [a.id]);
    await sendOptInPrompt(ctx, { ...a, opt_in_prompted_at: null });
    return reply.redirect("/onboarding?sent=1");
  });

  // A typo in the mobile number would otherwise leave the owner stuck waiting for a text that went elsewhere.
  app.post("/onboarding/mobile", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/");
    if (onboardingStep(a, billingRequired) !== "texting") return reply.redirect("/onboarding");
    const mobile = normalizeUsPhone(b.mobile ?? "");
    if (!mobile) return reply.redirect("/onboarding?error=invalid");
    if (await hitRateLimit(ctx, `optin_resend:${a.id}`, 3, 24 * 3600_000)) return reply.redirect("/onboarding?error=limit");
    if (mobile !== a.mobile) {
      const other = await findByMobile(ctx, mobile);
      if (other) return reply.redirect("/onboarding?error=taken");
      await ctx.db.query(`UPDATE accounts SET mobile = $2, opt_in_prompted_at = NULL WHERE id = $1`, [a.id, mobile]);
    }
    await sendOptInPrompt(ctx, { ...a, mobile, opt_in_prompted_at: null });
    return reply.redirect("/onboarding?sent=1");
  });

  // ---------- History, billing, cancel ----------

  function billingLabel(a: Account): string {
    const day = (d: Date | null) => (d ? shortDate(localParts(d, a.timezone)) : null);
    if (a.billing_paused_at && ["trialing", "active", "past_due"].includes(a.billing_status)) return "Paused";
    switch (a.billing_status) {
      case "trialing":
        return a.trial_ends_at ? `Free trial until ${day(a.trial_ends_at)}` : "Free trial";
      case "active":
        return `${a.plan === "calls" ? "Pilot + Calls" : "Pilot"}, ${priceLabel(a.billing_interval, a.plan)}`;
      case "past_due":
      case "unpaid":
        return "Payment overdue";
      case "canceled":
      case "incomplete_expired":
        return "Subscription ended";
      default:
        return "Not started";
    }
  }

  /** Things the owner needs to act on, shown above the history. */
  function banners(a: Account, csrf: string) {
    const out = [];
    if (a.sms_opted_out_at && a.offboard_at) {
      out.push(
        html`<div class="banner" role="status"><strong>You texted STOP.</strong> We've stopped texting you, and your account closes on ${shortDate(localParts(a.offboard_at, a.timezone))}. To keep it, text START to ${formatUsPhone(a.texting_line)} before then.</div>`,
      );
    }
    if (a.disputed_at) {
      out.push(
        html`<div class="banner" role="status"><strong>A card payment on this account is disputed.</strong> Review replies and posts are on hold while it's looked into. Questions: <a href="mailto:${ctx.config.SUPPORT_EMAIL}">${ctx.config.SUPPORT_EMAIL}</a></div>`,
      );
    } else if (a.billing_paused_at) {
      out.push(
        html`<div class="banner" role="status"><strong>Your subscription is paused.</strong> Review drafts and photo posts are on hold until you resume it.<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Resume</button></form></div>`,
      );
    }
    if (a.billing_status === "past_due" || a.billing_status === "unpaid") {
      out.push(
        html`<div class="banner" role="status"><strong>Your last payment didn't go through.</strong> Update your card to keep replies and posts going.<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Update card</button></form></div>`,
      );
    }
    return out;
  }

  app.get("/history", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    if (onboardingStep(a, billingRequired) !== "done") return reply.redirect("/onboarding");
    const msgs = await ctx.db.query<{ direction: string; kind: string; body: string; created_at: Date; status: string }>(
      `SELECT direction, kind, body, created_at, status FROM messages WHERE account_id = $1 ORDER BY created_at DESC LIMIT 60`,
      [a.id],
    );
    const replies = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM review_drafts WHERE account_id = $1 AND status = 'posted'`, [a.id]);
    const photoCount = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM photos WHERE account_id = $1 AND status = 'posted'`, [a.id]);
    const photos = await ctx.db.query<{ caption: string | null; post_url: string | null; posted_at: Date }>(
      `SELECT caption, post_url, posted_at FROM photos WHERE account_id = $1 AND status = 'posted' ORDER BY posted_at DESC LIMIT 20`,
      [a.id],
    );
    const when = (d: Date) => `${shortDate(localParts(d, a.timezone))}, ${localTime(d, a.timezone)}`;
    const billing = billingLabel(a);
    const csrf = csrfFor(a);
    return send(
      reply,
      page(
        "History",
        html`<h1>${a.google_location_title ?? "Your profile"}</h1>
${banners(a, csrf)}
<p class="muted">${billing} · ${replies.rows[0]?.n ?? 0} replies posted · ${photoCount.rows[0]?.n ?? 0} photos posted</p>
<p class="muted">Your texting line: <strong>${formatUsPhone(a.texting_line)}</strong>. Text it a job photo any time.</p>
${ctx.config.CALLS_TIER_ENABLED && a.plan === "calls" ? html`<p class="muted">Missed-call line: ${a.voice_number ? html`<strong>${formatUsPhone(a.voice_number)}</strong>. ${a.forwarding_verified_at ? "Call forwarding works." : "Call forwarding isn't on yet."} <a href="/calls/setup">Call forwarding setup</a>` : "being set up."}</p>` : ""}
<h2>Texts</h2><div class="card"><ul class="log">
${msgs.rows.length ? msgs.rows.map((m) => html`<li><div class="tag">${m.direction === "out" ? "Profile Pilot" : "You"} · ${when(m.created_at)}${m.status === "failed" ? " · not delivered" : ""}</div><div>${m.body}</div></li>`) : html`<li class="muted">No texts yet.</li>`}
</ul></div>
${photos.rows.length ? html`<h2>Photos posted</h2><div class="card"><ul class="log">${photos.rows.map((p) => html`<li>${p.caption ?? ""} ${p.post_url ? html`<a href="${p.post_url}" rel="noopener">View on Google</a>` : ""}</li>`)}</ul></div>` : ""}
<h2>Account</h2><div class="card">
<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button class="btn-quiet btn" type="submit">Manage billing</button></form>
<p><a class="btn btn-quiet danger" href="/account/cancel">Cancel account</a></p>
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

  app.get("/account/cancel", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    return send(
      reply,
      page(
        "Cancel Profile Pilot",
        html`<h1>Cancel Profile Pilot?</h1><div class="card">
<p>We'll stop texting you, cancel your subscription, remove our access to your Google profile, and delete the photos and review text we stored. Replies and photos already on Google stay there.</p>
<form method="post" action="/account/cancel"><input type="hidden" name="csrf" value="${csrfFor(a)}"><button class="btn danger btn-quiet" type="submit">Yes, cancel my account</button></form>
<p><a href="/history">Keep my account</a></p></div>`,
      ),
    );
  });

  app.post("/account/cancel", async (req, reply) => {
    const a = await current(req);
    const b = req.body as Body;
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    await requestCancellation(ctx, a.id, "cancelled on the web");
    await ctx.db.query(`UPDATE accounts SET session_version = session_version + 1 WHERE id = $1`, [a.id]);
    clearSession(reply);
    return send(reply, page("Cancelled", html`<h1>You're cancelled</h1><div class="card"><p>We're removing our access to your Google profile and deleting your data now. Thanks for trying Profile Pilot.</p><p class="muted">Changed your mind later? You can sign up again any time.</p></div>`));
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

  if (ctx.config.modes.email === "mock" && (ctx.config.NODE_ENV === "development" || ctx.config.NODE_ENV === "test")) {
    /** Sign-up links arrive by email; with mock email this shows what would have been sent. */
    app.get("/dev/outbox", async (_req, reply) => {
      const sent = (ctx.adapters.email as { sent?: Array<{ to: string; subject: string; text: string }> }).sent ?? [];
      return send(
        reply,
        page("Dev outbox", html`<h1>Mock emails</h1>${sent.slice(-20).reverse().map((m) => html`<div class="card"><p><strong>${m.subject}</strong> to ${m.to}</p><pre style="white-space:pre-wrap">${m.text}</pre></div>`)}`),
      );
    });
  }

  if (ctx.config.modes.billing === "mock" && (ctx.config.NODE_ENV === "development" || ctx.config.NODE_ENV === "test")) {
    /** Stands in for Stripe Checkout: marks the trial as started, like the real webhooks would. Only for the signed-in account. */
    app.get("/dev/mock-checkout", async (req, reply) => {
      const accountId = (req.query as Body).account ?? "";
      const a = await current(req);
      if (!a || a.id !== accountId) return reply.code(404).send("unknown account");
      if (a.billing_status !== "none") return reply.redirect("/onboarding");
      const trialEnd = new Date(ctx.clock.now().getTime() + ctx.config.TRIAL_DAYS * 86400_000);
      const plan = allowedPlan(ctx, (req.query as Body).plan);
      const interval = (req.query as Body).interval === "year" ? "year" : "month";
      await handleBillingEvent(ctx, { type: "checkout_completed", accountId, customerId: `cus_mock_${a.id.slice(0, 8)}`, subscriptionId: `sub_mock_${a.id.slice(0, 8)}`, plan });
      await handleBillingEvent(ctx, { type: "subscription_updated", accountId, customerId: `cus_mock_${a.id.slice(0, 8)}`, subscriptionId: `sub_mock_${a.id.slice(0, 8)}`, status: "trialing", trialEnd, plan, interval });
      return reply.redirect("/onboarding?checkout=done");
    });
  }
}
