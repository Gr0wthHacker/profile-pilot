import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { cancelsUnfinished } from "../services/unfinished.js";
import { type AppContext, inTx } from "../context.js";
import { randomToken, safeEqual } from "../lib/crypto.js";
import { formatUsPhone, normalizeUsMobile } from "../lib/phone.js";
import { localParts, localTime, shortDate } from "../lib/time.js";
import { type Account, getAccount, isServiceable, needsCheckout, recordConsent, releaseMobile, saidStop, ValidationError } from "../services/accounts.js";
import { checkResumeToken, SIGN_IN_NEXT, type SignInNext, signInNext, startSignIn, startSignup, useResumeToken, validateSignup } from "../services/signup.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { allowedPlan, annualOffered, applyCheckoutReturn, handleBillingEvent, ownPrice, paidUntil, priceLabel, renewalWords, secondBusinessNote, startCheckout, trialDaysFor } from "../services/billing.js";
import { maskPhone } from "../services/messaging.js";
import { KEPT_AFTER_CLOSING, requestCancellation, undoScheduledCancellation } from "../services/offboarding.js";
import { AUTO_REPLY_TEXT, CONSENT_TEXT, connectGoogle, FREE_NOTICE, giveConsent, listLocationsFor, onboardingStep, selectLocation, NoProfilesError, sendOptInPrompt, startByTextLine, TEXTS_NEEDED, UserFacingError } from "../services/onboarding.js";
import {
  checkCsrf,
  checkFormToken,
  clearOAuthBinding,
  clearSession,
  crossSite,
  csrfToken,
  currentAccount,
  fields,
  formToken,
  inviteCode,
  oauthBindingMatches,
  setSession,
  startOAuthBinding,
} from "./session.js";
import { findInvite, noteInviteOpened } from "../services/invites.js";
import { invitedFacts, invitedValues, inviteOverPage, looksLikeAPerson } from "./invite.js";
import { checkEmailPage, homePage, startPage } from "./site/pages.js";
import { sendSite, siteFacts } from "./site/routes.js";
import { smsDisclosure } from "./legal.js";
import { leavingToken, noteAskedWhy } from "../services/feedback.js";
import { leavingForm, registerLeaving } from "./leaving.js";
import { registerAccountPages } from "./account.js";
import { repeatTrial } from "../services/repeat-trial.js";
import { registerRepeatTrial } from "./repeat-trial.js";
import { finishOperatorSignIn } from "./operator.js";
import { errorPage, html, page } from "./views.js";

type Body = Record<string, string | undefined>;

/** Texts shown on the history page. The download has them all. */
const HISTORY_TEXTS = 60;

export function registerPages(app: FastifyInstance, ctx: AppContext): void {
  const base = ctx.config.PUBLIC_BASE_URL;
  const redirectUri = `${base}/auth/google/callback`;
  const billingRequired = true;

  const current = (req: FastifyRequest) => currentAccount(ctx, req);
  const csrfFor = (a: Account) => csrfToken(ctx, a.id, a.session_version);
  const csrfOk = (a: Account, token: unknown) => checkCsrf(ctx, a.id, a.session_version, token);

  // These pages show an owner's own details: no shared cache, and no copy left for the back button after signing out.
  const send = (reply: FastifyReply, body: string, code = 200) => reply.code(code).header("cache-control", "no-store").type("text/html; charset=utf-8").send(body);

  // No form of ours is ever sent from another website. (Webhooks carry their own signatures.)
  app.addHook("preHandler", async (req, reply) => {
    if (req.method !== "GET" && req.method !== "HEAD" && !req.url.startsWith("/webhooks/") && crossSite(ctx, req)) {
      return send(reply, errorPage("That form was sent from another website, so nothing was changed. Please open Profile Pilot and try again."), 403);
    }
  });

  /** Stripe said no or didn't answer: the owner gets a plain page, and a person hears about it (a wrong price id or a portal that is off stops every customer). */
  async function stripeProblem(reply: FastifyReply, what: string, a: Account, e: unknown): Promise<FastifyReply> {
    const error = (e as Error).message;
    ctx.log.error(`${what} failed`, { accountId: a.id, error });
    ctx.errors.capture(e, { where: what });
    if (!(await hitRateLimit(ctx, `alert:${what}`, 1, 3600_000))) await ctx.adapters.alerts.send({ title: `${what} failed: customers may be unable to pay`, detail: { accountId: a.id, error } }).catch(() => undefined);
    return send(reply, errorPage(`We couldn't open the payment page just now, and nothing was charged. Please try again in a few minutes. If it keeps happening, write to ${ctx.config.SUPPORT_EMAIL}.`), 503);
  }

  // ---------- Landing and sign-up ----------

  /** The code in this very link, not one remembered from an earlier visit. */
  const inviteInLink = (req: FastifyRequest) => fields(req.query).invite;

  app.get("/", async (req, reply) => {
    if (await current(req)) return reply.redirect("/onboarding");
    if (await findInvite(ctx, inviteInLink(req))) return reply.redirect(`/start?invite=${encodeURIComponent(inviteInLink(req)!)}`);
    // A personal invite remembered from an earlier visit goes along with the form, unless it has been used or is over.
    const token = formToken(ctx, req, reply);
    const code = inviteCode(ctx, req, reply);
    const personal = await findInvite(ctx, code);
    if (personal?.state === "open") return sendSite(req, reply, homePage(invitedFacts(ctx, personal.invite), token, invitedValues(personal.invite)), "no-store");
    return sendSite(req, reply, homePage(siteFacts(ctx), token, { invite: personal ? undefined : code }), "private, no-cache");
  });

  app.get("/start", async (req, reply) => {
    if (await current(req)) return reply.redirect("/onboarding");
    // A personal invite. Opening the link changes nothing: previews, scanners and second thoughts must not use it up.
    const token = formToken(ctx, req, reply);
    const code = inviteCode(ctx, req, reply);
    const personal = await findInvite(ctx, code);
    if (personal && personal.state !== "open") {
      // Only the link itself says it's over. One remembered from an earlier visit is simply forgotten.
      if (inviteInLink(req)) return sendSite(req, reply.code(410), inviteOverPage(ctx, personal.state), "no-store");
      return sendSite(req, reply, startPage(siteFacts(ctx), token), "private, no-cache");
    }
    if (personal) {
      if (looksLikeAPerson(req)) await noteInviteOpened(ctx, personal.invite.id);
      return sendSite(req, reply, startPage(invitedFacts(ctx, personal.invite), token, undefined, invitedValues(personal.invite)), "no-store");
    }
    return sendSite(req, reply, startPage(siteFacts(ctx), token, undefined, { invite: code }), "private, no-cache");
  });

  // Someone reloading the address after an error on the form.
  app.get("/signup", async (_req, reply) => reply.redirect("/start"));

  app.post("/signup", async (req, reply) => {
    const b = fields(req.body);
    const token = formToken(ctx, req, reply);
    const personal = await findInvite(ctx, b.invite);
    if (personal && personal.state !== "open") return send(reply, inviteOverPage(ctx, personal.state), 410);
    /** The sign-up form again, with what went wrong and what they'd typed. */
    const signupPage = (token: string, error: string, values: Body) => startPage(personal ? invitedFacts(ctx, personal.invite) : siteFacts(ctx), token, error, values);
    if (!checkFormToken(ctx, req, b.form_token)) return send(reply, signupPage(token, "Your session expired. Please try again.", b), 400);
    const input = { ownerName: b.owner_name ?? "", businessName: b.business_name, mobile: b.mobile ?? "", email: b.email ?? "", timezone: b.timezone, consent: { text: smsDisclosure(siteFacts(ctx)), source: `ip:${req.ip}`, granted: b.sms_consent === "yes" } };
    try {
      const code = ctx.config.SIGNUP_INVITE_CODE;
      if (code && !personal) {
        if (await hitRateLimit(ctx, `invite:ip:${req.ip}`, 20, 3600_000)) return send(reply, signupPage(token, "Too many tries from this network. Please try again in an hour.", b), 429);
        if (!safeEqual((b.invite ?? "").trim().toLowerCase(), code.trim().toLowerCase())) throw new ValidationError("That invite code isn't right. Check it and try again.");
      }
      // Mistakes first, uncounted: three typos must not lock someone out until tomorrow.
      const { mobile } = validateSignup(input);
      if (await hitRateLimit(ctx, `signup:ip:${req.ip}`, 5, 3600_000)) return send(reply, signupPage(token, "Too many sign-ups from this network. Please try again in an hour.", b), 429);
      if (await hitRateLimit(ctx, `signup:mobile:${mobile}`, 3, 24 * 3600_000)) return send(reply, signupPage(token, "We've already sent a few links for that number today. Check your email and its spam folder, or try again tomorrow.", b), 429);
      // Same answer whether or not the number already has an account: the emailed link is the way in.
      if (!(await startSignup(ctx, input, personal?.invite))) return send(reply, inviteOverPage(ctx, "used"), 410);
    } catch (e) {
      if (e instanceof ValidationError) return send(reply, signupPage(token, e.message, b), 400);
      throw e;
    }
    return send(
      reply,
      checkEmailPage(siteFacts(ctx), personal ? `/start?invite=${personal.invite.token}` : undefined, input.email.trim()),
    );
  });

  const expiredLink = () =>
    page(
      "Link expired",
      html`<h1>That link has expired or was already used</h1><div class="card"><p>Links work once, for one hour. Get a new one with the email address or mobile number on your account.</p><a class="btn" href="/login">Email me a new link</a></div>`,
    );

  /** A spent link to the very account this browser is signed in to. (One to their other business still says it's spent.) */
  const alreadyIn = async (req: FastifyRequest, t: string) => (await current(req))?.id === t.split(".")[0];

  // Opening the link only shows a button: mail scanners that fetch links must not use it up or sign in.
  app.get("/resume", async (req, reply) => {
    const t = String(fields(req.query).t ?? "");
    const next = signInNext(fields(req.query).next);
    const found = await checkResumeToken(ctx, t);
    // The same email opened again to get back in: they are, so take them there.
    if (!found) return (await alreadyIn(req, t)) ? reply.redirect(next ? SIGN_IN_NEXT[next] : "/onboarding") : send(reply, expiredLink(), 400);
    // Say whose account this is: a link someone else forwards must not quietly sign you in to theirs.
    const title = found.a.status === "active" ? "Sign in" : "Continue setting up";
    return send(
      reply,
      page(
        title,
        html`<h1>${title}</h1><form class="card" method="post" action="/resume"><input type="hidden" name="t" value="${t}">${next ? html`<input type="hidden" name="next" value="${next}">` : ""}<p>This is the account of <strong>${found.a.owner_name}</strong>, mobile ${maskPhone(found.a.mobile)}.</p><button type="submit">Continue</button><p class="muted">Not you? Close this page.</p></form>`,
      ),
    );
  });

  app.post("/resume", async (req, reply) => {
    const t = String(fields(req.body).t ?? "");
    const next = signInNext(fields(req.body).next);
    const a = await useResumeToken(ctx, t);
    // A second tap on Continue: the first one signed them in.
    if (!a && !(await alreadyIn(req, t))) return send(reply, expiredLink(), 400);
    if (a) setSession(ctx, reply, a.id, a.session_version);
    return reply.redirect(next ? SIGN_IN_NEXT[next] : "/onboarding");
  });

  // ---------- Sign in ----------

  function loginPage(token: string, error?: string, typed = "", next?: SignInNext): string {
    return page(
      error ? "Error: Sign in" : "Sign in",
      html`<h1>Sign in</h1>
${next === "cancel" ? html`<p>Sign in to cancel your account. The link we email you opens the cancel page.</p>` : ""}
<form class="card" method="post" action="/login">
<input type="hidden" name="form_token" value="${token}">${next ? html`<input type="hidden" name="next" value="${next}">` : ""}
${error ? html`<p class="error" role="alert" id="login_error">${error}</p>` : ""}
<label for="who">Email or mobile number on your account</label>
<input id="who" name="who" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="254" required value="${typed}" ${error ? html`aria-invalid="true" aria-describedby="login_error" autofocus` : ""}>
<button type="submit">Email me a sign-in link</button>
<p class="muted">New phone, or lost your old one? This works without it: the link goes to your email.</p>
</form>
<div class="card"><p>Or use the Google account connected to your business profile.</p><a class="btn btn-quiet" href="/login/google">Sign in with Google</a></div>
<p class="muted">No account yet? <a href="/">Start a free trial</a></p>`,
    );
  }

  app.get("/login", async (req, reply) => {
    const next = signInNext(fields(req.query).next);
    if (await current(req)) return reply.redirect(next ? SIGN_IN_NEXT[next] : "/history");
    return send(reply, loginPage(formToken(ctx, req, reply), undefined, "", next));
  });

  app.post("/login", async (req, reply) => {
    const b = fields(req.body);
    const token = formToken(ctx, req, reply);
    const who = b.who ?? "";
    const next = signInNext(b.next);
    if (!checkFormToken(ctx, req, b.form_token)) return send(reply, loginPage(token, "Your session expired. Please try again.", who, next), 400);
    if (await hitRateLimit(ctx, `signin:ip:${req.ip}`, 10, 3600_000)) return send(reply, loginPage(token, "Too many sign-in links from this network. Please try again in an hour.", who, next), 429);
    try {
      await startSignIn(ctx, who, next);
    } catch (e) {
      if (e instanceof ValidationError) return send(reply, loginPage(token, e.message, who, next), 400);
      throw e;
    }
    // The same words whether or not there is an account.
    return send(
      reply,
      page(
        "Check your email",
        html`<h1>Check your email</h1><div class="card"><p>If that's on a Profile Pilot account, we've emailed a sign-in link to the address on it. It works once, for one hour.</p>
<p class="muted">Nothing after a few minutes? Check your spam folder, or <a href="${next ? `/login?next=${next}` : "/login"}">try again</a>. If you can't get into that email any more, write to ${ctx.config.SUPPORT_EMAIL}. ${ctx.config.SUPPORT_HOURS_TEXT}</p></div>`,
      ),
    );
  });

  // ---------- Onboarding state machine ----------

  // Each step's page and form is reachable only once the steps before it are done (the card first).
  const STEPS = ["billing", "google", "location", "consent", "texting", "done"] as const;
  const notYet = (a: Account, step: (typeof STEPS)[number]) => a.status === "cancelled" || STEPS.indexOf(onboardingStep(a, billingRequired)) < STEPS.indexOf(step);

  /** The way out of a setup page. Someone who hasn't finished can't open the history page, with its cancel button, yet; an owner changing profile or reconnecting can. */
  const leave = (a: Account) =>
    a.status === "active"
      ? html`<p class="muted"><a href="/history">Back to your history</a></p>`
      : html`${a.billing_status === "none" ? "" : html`<p class="muted">Changed your mind? <a href="/account/cancel">Cancel your account</a></p>`}
<form method="post" action="/logout"><input type="hidden" name="csrf" value="${csrfFor(a)}"><p class="muted">You're setting up as ${a.owner_name}, mobile ${maskPhone(a.mobile)}. Not you? <button class="link" type="submit">Sign out</button></p></form>`;
  /** Pick a plan and go to Stripe. What it says about today's charge must be true for this owner: a second sign-up gets no free days. */
  async function billingPage(a: Account, cancelled: boolean): Promise<string> {
    const days = await trialDaysFor(ctx, a);
    const trial = days > 0;
    const title = trial ? "Start your free trial" : a.stripe_subscription_id ? "Restart your subscription" : "Start your subscription";
    const today = renewalWords(ctx, days);
    const second = await secondBusinessNote(ctx, a);
    const finish = !cancelsUnfinished(ctx) ? "" : trial ? "If you don't finish setting up, we cancel your trial before it ends and you pay nothing." : a.status === "pending" ? "If you don't finish setting up, we cancel before your next payment." : "";
    const plans = ctx.config.CALLS_TIER_ENABLED ? (["pilot", "calls"] as const) : (["pilot"] as const);
    const what = {
      pilot: "Review replies you approve by text, photo posts, and a Monday report.",
      calls: "Everything in Pilot, plus missed calls caught by your own Profile Pilot number and texted to you with the caller's name, the job and how urgent it is.",
    };
    return page(
      title,
      html`<h1>${title}</h1><div class="card"><p>${today}${ctx.config.BILLING_AUTOMATIC_TAX ? " Sales tax is added where it applies." : ""}${finish ? ` ${finish}` : ""}</p>${second ? html`<p><strong>${second}</strong></p>` : ""}
${cancelled ? html`<p class="error" role="alert">Checkout was cancelled and nothing was charged. You can try again.</p>` : ""}
${plans.map((p) => {
  const name = p === "calls" ? "Pilot + Calls" : "Pilot";
  const label = (interval: "month" | "year") => (trial ? `Start ${plans.length > 1 ? `${name} ` : ""}trial, then ${priceLabel(interval, p)}` : `Start ${plans.length > 1 ? name : ""} for ${priceLabel(interval, p)}`.replace("  ", " "));
  return html`<h2>${name}, ${priceLabel("month", p)}${annualOffered(ctx, p) ? ` or ${priceLabel("year", p)} (two months free)` : ""}</h2><p>${what[p]}</p>
<a class="btn" href="/onboarding/billing?plan=${p}">${label("month")}</a>
${annualOffered(ctx, p) ? html`<p><a class="btn btn-quiet" href="/onboarding/billing?plan=${p}&interval=year">${label("year")}</a></p>` : ""}`;
})}<p class="muted">${ctx.config.REFUND_POLICY_TEXT}</p><p class="muted">You pay on Stripe's page. By starting, you agree to our <a href="/terms">Terms of service</a>. Our <a href="/privacy">Privacy policy</a> says what we keep.</p></div>${leave(a)}`,
    );
  }

  /** Back from Stripe before its webhook got here. Never offer the trial again at this point: a second checkout would charge twice. */
  async function backFromCheckout(a: Account, q: Body, reply: FastifyReply): Promise<FastifyReply> {
    try {
      if (q.session_id && (await applyCheckoutReturn(ctx, a, q.session_id))) return reply.redirect("/onboarding");
    } catch (e) {
      ctx.log.warn("reading a finished checkout failed; waiting for the webhook", { accountId: a.id, error: (e as Error).message });
    }
    const tries = Math.min(Number(q.n) || 0, 100);
    const next = `/onboarding?checkout=done${q.session_id ? `&session_id=${encodeURIComponent(q.session_id)}` : ""}&n=${tries + 1}`;
    if (tries < 20) reply.header("refresh", `3; url=${next}`); // works without JavaScript
    return send(
      reply,
      page(
        "Finishing up",
        html`<h1>Finishing up</h1><div class="card"><p role="status">${tries < 20 ? "Your card went through. This page moves on by itself in a few seconds." : "This is taking longer than it should. You don't need to pay again."}</p>
<a class="btn btn-quiet" href="${next}">Check now</a>
${tries < 20 ? "" : html`<p class="muted">If this doesn't change in a few minutes, write to ${ctx.config.SUPPORT_EMAIL}. ${ctx.config.SUPPORT_HOURS_TEXT}</p>`}</div>`,
      ),
    );
  }

  const closingPage = () =>
    page(
      "Your account is closing",
      html`<h1>Your account is closing</h1><div class="card"><p>We're ending your subscription, removing our access to your Google profile and deleting your data, and we'll email you when it's done, usually within a day.</p><p class="muted">Changed your mind? You can sign up again once it's closed. Questions: ${ctx.config.SUPPORT_EMAIL}. ${ctx.config.SUPPORT_HOURS_TEXT}</p></div>`,
    );

  const TEXTING_ERRORS: Record<string, string> = {
    limit: `You've asked for a few texts today already. Please try again tomorrow, or write to ${ctx.config.SUPPORT_EMAIL}.`,
    wait: "We just sent it. Texts can take a minute or two to arrive.",
    taken: "That number already has an account. Sign out below and sign in to that one, or use another number.",
    agree: "Tick the texting box first, or text START from your phone.",
    closing: "This account is already being closed, so its number can't be changed.",
  };

  /** The last step. With the texting box ticked at sign-up we have texted them; without it their own START turns texts on. */
  function textingPage(a: Account, q: Body, typed?: Body): string {
    const line = formatUsPhone(a.texting_line);
    // After a STOP from that phone we can't text it, whatever the box said: only its own START turns texts back on.
    const stopped = a.sms_opted_out_at !== null;
    const agreed = a.sms_consent_at !== null && !stopped;
    const message = q.error ? html`<p class="error" role="alert" id="texting_error">${TEXTING_ERRORS[q.error] ?? "Please enter a US mobile number."}</p>` : "";
    // A problem with the number they typed is said beside its box, with what they typed still in it.
    const error = typed ? "" : message;
    const wrongNumber = html`<h2>Wrong number?</h2>
<form method="post" action="/onboarding/mobile">${typed ? message : ""}<input type="hidden" name="csrf" value="${csrfFor(a)}">
<label for="new_mobile">Your mobile number</label><input id="new_mobile" name="mobile" type="tel" inputmode="tel" autocomplete="tel" maxlength="40" required value="${typed?.mobile ?? ""}"${typed ? html` aria-invalid="true" aria-describedby="texting_error" autofocus` : ""}>
<label class="check"><input type="checkbox" name="sms_consent" value="yes"${typed?.sms_consent === "yes" ? html` checked` : ""}> <span>${smsDisclosure(siteFacts(ctx))} <em>(Optional.)</em></span></label>
<button class="btn btn-quiet" type="submit">Update my number</button></form>`;
    if (!agreed) {
      return page(
        typed ? "Error: Turn on texts" : "Turn on texts",
        html`<h1>Turn on texts</h1><div class="card">
${q.updated === "1" ? html`<p role="status"><strong>Number updated.</strong></p>` : ""}${error}
${stopped ? html`<p role="status"><strong>That phone texted STOP</strong>, so we've stopped texting it${a.offboard_at ? `, and your account closes on ${shortDate(localParts(a.offboard_at, a.timezone))}` : ""}. To carry on, text START from it. If it's the wrong number, enter the right one below.</p>` : ""}
<p>${TEXTS_NEEDED}</p>
<p><strong>${startByTextLine(line)}</strong> We have your number as ${maskPhone(a.mobile)}.</p>
<p><a class="btn" href="sms:${a.texting_line}?&body=START">Text START</a></p>
<p>By texting START: ${smsDisclosure(siteFacts(ctx))} See our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.</p>
<p><a class="btn btn-quiet" href="/onboarding">I've sent it, check now</a></p>
${wrongNumber}</div>${leave(a)}`,
      );
    }
    return page(
      typed ? "Error: Check your phone" : "Check your phone",
      html`<h1>Check your phone</h1><div class="card">
${q.sent === "1" ? html`<p role="status"><strong>Sent again.</strong></p>` : ""}${error}
<p>We texted ${maskPhone(a.mobile)} from ${line}. Reply <strong>YES</strong> to finish setup.</p>
<p class="muted">Save ${line} as "Profile Pilot" so you know it's us.</p>
<form method="post" action="/onboarding/resend"><input type="hidden" name="csrf" value="${csrfFor(a)}"><button class="btn btn-quiet" type="submit">Text me again</button></form>
<p><a class="btn btn-quiet" href="/onboarding">I've answered, check now</a></p>
${wrongNumber}</div>${leave(a)}`,
    );
  }

  app.get("/onboarding", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    // Cancelled in Stripe's portal, say, and an outage holds up the closing: a new subscription would be charged and then ended with the account.
    if (a.status === "cancelled") return send(reply, closingPage());
    const q = fields(req.query);
    if (q.checkout === "done" && needsCheckout(a)) return backFromCheckout(a, q, reply);
    const step = onboardingStep(a, billingRequired);
    const lost = a.status === "active" && a.google_disconnected_at !== null;
    switch (step) {
      case "billing":
        return send(reply, await billingPage(a, q.checkout === "cancelled"));
      case "google":
        return send(
          reply,
          page(
            lost ? "Reconnect Google" : "Connect Google",
            html`<h1>${lost ? "Reconnect your Google profile" : "Connect your Google profile"}</h1><div class="card">
${lost ? html`<p><strong>We've lost access to your Google profile</strong>, so new reviews and photos are on hold. This happens when our permission is removed in your Google account.</p>` : ""}
<p>Sign in with the Google account that owns or manages your business profile, and allow Profile Pilot to manage it. If Google shows a box about your business profile, make sure it's ticked.</p>
<a class="btn" href="/auth/google/start">${lost ? "Reconnect Google" : "Connect Google"}</a></div>${leave(a)}`,
          ),
        );
      case "location":
        return reply.redirect("/onboarding/location");
      case "consent":
        return reply.redirect("/onboarding/consent");
      case "texting":
        return send(reply, textingPage(a, q));
      case "done":
        return reply.redirect("/history");
    }
  });

  app.get("/onboarding/billing", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    // One subscription per account: once checkout has completed, card changes go through the billing portal.
    if (!needsCheckout(a) || a.status === "cancelled") return reply.redirect("/onboarding");
    if (a.disputed_at) return send(reply, errorPage(`A card payment on this account is disputed, so a new subscription can't start yet and nothing was charged. Please write to ${ctx.config.SUPPORT_EMAIL}. ${ctx.config.SUPPORT_HOURS_TEXT}`), 409);
    const q = fields(req.query);
    const interval = q.interval === "year" ? "year" : "month";
    let url;
    try {
      url = await startCheckout(ctx, a, allowedPlan(ctx, q.plan), interval, `ip:${req.ip}`);
    } catch (e) {
      return stripeProblem(reply, "Stripe Checkout", a, e);
    }
    return reply.redirect(url);
  });

  // ---------- Google OAuth ----------

  app.get("/auth/google/start", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    if (notYet(a, "google")) return reply.redirect("/onboarding");
    const state = randomToken();
    const browserHash = startOAuthBinding(ctx, reply);
    await ctx.db.query(`INSERT INTO oauth_states (state, account_id, purpose, created_at, browser_hash) VALUES ($1, $2, 'connect', $3, $4)`, [state, a.id, ctx.clock.now(), browserHash]);
    return reply.redirect(ctx.adapters.google.authUrl({ state, redirectUri, purpose: "connect" }));
  });

  app.get("/login/google", async (req, reply) => {
    if (await hitRateLimit(ctx, `login:ip:${req.ip}`, 30, 3600_000)) return send(reply, errorPage("Too many sign-in attempts from this network. Please try again in an hour.", { href: "/login", label: "Back to sign in" }, "Please wait a while"), 429);
    const state = randomToken();
    const browserHash = startOAuthBinding(ctx, reply);
    await ctx.db.query(`INSERT INTO oauth_states (state, purpose, created_at, browser_hash) VALUES ($1, 'login', $2, $3)`, [state, ctx.clock.now(), browserHash]);
    return reply.redirect(ctx.adapters.google.authUrl({ state, redirectUri, purpose: "login" }));
  });

  /** A Google sign-in that didn't end well: what happened, and the button that starts it again. */
  const googlePage = (purpose: string, title: string, message: string) =>
    errorPage(message, purpose === "connect" ? { href: "/auth/google/start", label: "Connect Google" } : purpose === "operator" ? { href: "/ops/login", label: "Sign in again" } : { href: "/login", label: "Back to sign in" }, title);

  /** The wrong Google account, or a business that isn't on Google yet. Both happen, and the second one needs telling what to do first. */
  const noProfilesPage = (a: Account, used?: string | null) =>
    page(
      "No profiles found",
      html`<h1>No business profile on that Google account</h1><div class="card"><p>${used ? html`<strong>${used}</strong> doesn't` : "The Google account you used doesn't"} manage any business profiles. Often the profile belongs to another Google account, like a personal Gmail or the one of whoever set it up.</p>
<a class="btn" href="/auth/google/start">Use a different Google account</a>
<p>Does someone else own it? Ask them to add you as a manager, then try again.</p>
<p>Not on Google yet? <a href="https://www.google.com/business/" rel="noopener">Make a profile</a>. It's free. Verify it with Google, then come back here.</p></div>${leave(a)}`,
    );

  app.get("/auth/google/callback", async (req, reply) => {
    const q = fields(req.query);
    const st = await ctx.db.query<{ account_id: string | null; purpose: string; created_at: Date; browser_hash: string | null }>(
      `DELETE FROM oauth_states WHERE state = $1 RETURNING account_id, purpose, created_at, browser_hash`,
      [q.state ?? ""],
    );
    const row = st.rows[0];
    clearOAuthBinding(ctx, reply);
    const here = await current(req);
    const purpose = row?.purpose ?? (here ? "connect" : "login");
    // Google sent this twice (a double tap, or a reload on a slow line) and the first one did the job.
    if (!row && here?.status === "pending" && STEPS.indexOf(onboardingStep(here, billingRequired)) > STEPS.indexOf("google")) return reply.redirect("/onboarding");
    if (q.error) {
      if (purpose !== "connect") return send(reply, googlePage(purpose, "Not signed in", "The Google sign-in was cancelled. You can try again."), 400);
      return send(reply, googlePage(purpose, "Google isn't connected", "You didn't give the permission, so nothing was connected. Profile Pilot needs it to read your reviews, and it posts nothing without your say."), 400);
    }
    if (!row || ctx.clock.now().getTime() - row.created_at.getTime() > 3600_000) return send(reply, googlePage(purpose, "That took too long", "Google's page was open for more than an hour, or was used already. Please start again."), 400);
    // The flow must finish in the same browser that started it.
    if (!oauthBindingMatches(ctx, req, row.browser_hash)) return send(reply, googlePage(purpose, "Please start again", "This was started in another browser or another tab, so we stopped to be safe."), 400);
    let tokens;
    try {
      tokens = await ctx.adapters.google.exchangeCode(q.code ?? "", redirectUri);
    } catch (e) {
      ctx.log.warn("google code exchange failed", { error: (e as Error).message });
      return send(reply, googlePage(purpose, "That didn't finish", "Google didn't complete the sign-in. Please try again."), 400);
    }

    if (row.purpose === "operator") return finishOperatorSignIn(ctx, req, reply, tokens.idToken);

    if (row.purpose === "login") {
      const sub = tokens.idToken?.sub;
      const r = sub ? await ctx.db.query<{ id: string }>(`SELECT id FROM accounts WHERE google_sub = $1 AND status <> 'deleted'`, [sub]) : { rows: [] };
      const found = r.rows[0] ? await getAccount(ctx, r.rows[0].id) : null;
      if (!found) {
        return send(
          reply,
          page(
            "No account found",
            html`<h1>No account uses that Google login</h1><div class="card"><p>Profile Pilot knows the Google account that manages your business profile, which may not be the one you just used. You can also sign in with your email or mobile number.</p><a class="btn" href="/login">Email me a sign-in link</a><p class="muted">New here? <a href="/">Start a free trial</a></p></div>`,
          ),
          404,
        );
      }
      setSession(ctx, reply, found.id, found.session_version);
      return reply.redirect("/history");
    }

    // connect: the state must belong to the signed-in account
    const a = here;
    if (!a || a.id !== row.account_id) return send(reply, errorPage("You were signed out while Google's page was open, so nothing was connected. Sign in, then connect Google again.", { href: "/login", label: "Sign in" }, "Please sign in again"), 400);
    if (notYet(a, "google")) return reply.redirect("/onboarding");
    try {
      await connectGoogle(ctx, a.id, tokens);
    } catch (e) {
      if (e instanceof NoProfilesError) return send(reply, noProfilesPage(a, tokens.idToken?.email), 400);
      if (e instanceof UserFacingError) return send(reply, googlePage(purpose, "Google isn't connected", e.message), 400);
      ctx.log.error("google connect failed", { error: (e as Error).message });
      ctx.errors.capture(e, { where: "google connect" });
      return send(reply, googlePage(purpose, "Google isn't connected", `Google didn't answer us just now, so nothing was connected. Please try again in a minute. If it keeps happening, write to ${ctx.config.SUPPORT_EMAIL}.`), 400);
    }
    return reply.redirect("/onboarding");
  });

  // ---------- Profile picker and consent ----------

  app.get("/onboarding/location", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    if (notYet(a, "location")) return reply.redirect("/onboarding");
    let locations;
    try {
      locations = await listLocationsFor(ctx, a);
    } catch (e) {
      ctx.log.warn("listing profiles failed", { accountId: a.id, error: (e as Error).message });
      return send(reply, errorPage("We couldn't load your Google profiles just now. Please try again in a minute.", { href: "/onboarding/location", label: "Try again" }), 503);
    }
    if (locations.length === 0) return send(reply, noProfilesPage(a, a.google_email));
    return send(
      reply,
      page(
        "Pick your profile",
        html`<h1>Which business profile?</h1>
<form class="card" method="post" action="/onboarding/location">
<input type="hidden" name="csrf" value="${csrfFor(a)}">
<p class="muted">Profile Pilot runs one profile per account.</p>
${a.google_location_id ? html`<p class="muted">Switching to a different profile drops any drafts waiting for this one, and we'll ask for your permission again.</p>` : ""}
<fieldset><legend>Your profiles</legend>
${locations.map(
  (l, i) =>
    html`<label class="check"><input type="radio" name="location" value="${l.accountName}|${l.locationId}" ${(a.google_location_id ? l.locationId === a.google_location_id : i === 0) ? html`checked` : ""} required> <span>${l.title}${l.address || l.websiteUri ? html`<br><span class="muted">${l.address ?? l.websiteUri!.replace(/^https?:\/\/(?:www\.)?|\/$/g, "")}</span>` : ""}</span></label>`,
)}</fieldset>
<button type="submit">Use this profile</button></form>
<p class="muted">Your business isn't in the list? <a href="/auth/google/start">Use a different Google account</a></p>${leave(a)}`,
      ),
    );
  });

  app.post("/onboarding/location", async (req, reply) => {
    const a = await current(req);
    const b = fields(req.body);
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    if (notYet(a, "location")) return reply.redirect("/onboarding");
    const [accountName, locationId] = (b.location ?? "").split("|");
    let loc;
    try {
      loc = (await listLocationsFor(ctx, a)).find((l) => l.accountName === accountName && l.locationId === locationId);
    } catch (e) {
      ctx.log.warn("listing profiles failed", { accountId: a.id, error: (e as Error).message });
      return send(reply, errorPage("Google didn't answer just now, so your choice wasn't saved. Please try again in a minute.", { href: "/onboarding/location", label: "Try again" }), 503);
    }
    if (!loc) return send(reply, errorPage("That profile isn't on your Google account any more. Please pick another one.", { href: "/onboarding/location", label: "Pick a profile" }, "Pick a profile"), 400);
    try {
      await selectLocation(ctx, a.id, loc);
    } catch (e) {
      if (e instanceof UserFacingError) return send(reply, errorPage(e.message, { href: "/onboarding/location", label: "Pick a different profile" }, "That profile is taken"), 409);
      throw e;
    }
    return reply.redirect("/onboarding");
  });

  app.get("/onboarding/consent", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    if (notYet(a, "consent")) return reply.redirect("/onboarding");
    if (await repeatTrial(ctx, a)) return reply.redirect("/onboarding/trial");
    return send(reply, consentPage(a));
  });

  registerRepeatTrial(app, ctx, { send, notYet: (a) => notYet(a, "consent") });

  function consentPage(a: Account, error?: string, autoReply = false): string {
    return page(
      error ? "Error: Your permission" : "Your permission",
      html`<h1>Your permission</h1>
<form class="card" method="post" action="/onboarding/consent">
<input type="hidden" name="csrf" value="${csrfFor(a)}">
${error ? html`<p class="error" role="alert" id="consent_error">${error}</p>` : ""}
<p>Profile: <strong>${a.google_location_title ?? ""}</strong></p>
<p class="muted">Not your business? <a href="/onboarding/location">Pick a different profile</a></p>
<label class="check"><input type="checkbox" name="consent" value="yes" required${error ? html` aria-invalid="true" aria-describedby="consent_error" autofocus` : ""}> <span>${CONSENT_TEXT}</span></label>
<label class="check"><input type="checkbox" name="auto_reply" value="yes"${autoReply ? html` checked` : ""}> <span>${AUTO_REPLY_TEXT} <em>(Optional.)</em></span></label>
<p class="muted">${FREE_NOTICE}</p>
<p class="muted">After each post or reply we text you to confirm what changed.</p>
<button type="submit">Agree and continue</button></form>${leave(a)}`,
    );
  }

  app.post("/onboarding/consent", async (req, reply) => {
    const a = await current(req);
    const b = fields(req.body);
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    if (notYet(a, "consent")) return reply.redirect("/onboarding");
    if (await repeatTrial(ctx, a)) return reply.redirect("/onboarding/trial");
    if (b.consent !== "yes") return send(reply, consentPage(a, "Please tick the first box to continue.", b.auto_reply === "yes"), 400);
    try {
      await giveConsent(ctx, a.id, `ip:${req.ip}`, { autoReply: b.auto_reply === "yes" });
    } catch (e) {
      if (e instanceof UserFacingError) return send(reply, consentPage(a, e.message, b.auto_reply === "yes"), 409);
      throw e;
    }
    return reply.redirect("/onboarding");
  });

  // ---------- Fixing setup by text ----------

  app.post("/onboarding/resend", async (req, reply) => {
    const a = await current(req);
    const b = fields(req.body);
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    if (a.status === "cancelled" || onboardingStep(a, billingRequired) !== "texting") return reply.redirect("/onboarding");
    if (a.sms_opted_out_at) return reply.redirect("/onboarding"); // the page says what a STOP means and what undoes it
    if (!a.sms_consent_at) return reply.redirect("/onboarding?error=agree");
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
    const b = fields(req.body);
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    if (a.status === "cancelled" || onboardingStep(a, billingRequired) !== "texting") return reply.redirect("/onboarding");
    const again = (error: string, code: number) => send(reply, textingPage(a, { error }, b), code);
    const mobile = normalizeUsMobile(b.mobile ?? "");
    if (!mobile) return again("invalid", 400);
    if (await hitRateLimit(ctx, `optin_resend:${a.id}`, 3, 24 * 3600_000)) return again("limit", 429);
    // Agreeing to texts goes with the number: a different one needs the box again. The same number keeps the answer it has.
    const ticked = b.sms_consent === "yes";
    // A phone that told us to stop stays stopped until it texts START, whoever ticks a box here.
    const refused = await saidStop(ctx, a.id, mobile);
    const agreedAt = refused ? null : ticked ? ctx.clock.now() : mobile === a.mobile ? a.sms_consent_at : null;
    if (mobile !== a.mobile) {
      // Their own half-finished sign-up under the right number is the usual reason it is taken.
      if (!(await releaseMobile(ctx, mobile, a.id))) return again("taken", 409);
      // Whoever has the mistyped number may have answered STOP. That was about their phone, not this owner's
      // account: the opt-out stays on record for that number, and the closing it scheduled is off.
      const moved = await inTx(ctx, async (tc) => {
        if (a.sms_opted_out_at && a.offboard_at && !(await undoScheduledCancellation(tc, a.id))) return false;
        await tc.db.query(`UPDATE accounts SET mobile = $2, opt_in_prompted_at = NULL, sms_opted_out_at = NULL WHERE id = $1`, [a.id, mobile]);
        return true;
      });
      if (!moved) return again("closing", 409);
    }
    await ctx.db.query(`UPDATE accounts SET sms_consent_at = $2 WHERE id = $1`, [a.id, agreedAt]);
    if (ticked || mobile !== a.mobile) await recordConsent(ctx, a.id, "sms_signup", ticked, smsDisclosure(siteFacts(ctx)), `ip:${req.ip}`, ctx.db, mobile);
    await sendOptInPrompt(ctx, { ...a, mobile, sms_consent_at: agreedAt, opt_in_prompted_at: null });
    return reply.redirect(agreedAt ? "/onboarding?sent=1" : "/onboarding?updated=1");
  });

  // ---------- History, billing, cancel ----------

  function billingLabel(a: Account): string {
    const day = (d: Date | null) => (d ? shortDate(localParts(d, a.timezone)) : null);
    if (a.billing_status === "paused" || (a.billing_paused_at && ["trialing", "active", "past_due"].includes(a.billing_status))) return "Paused";
    if (a.subscription_ends_at && ["trialing", "active", "past_due"].includes(a.billing_status)) return `Ends ${day(a.subscription_ends_at)}`;
    switch (a.billing_status) {
      case "trialing":
        return a.trial_ends_at ? `Free trial until ${day(a.trial_ends_at)}` : "Free trial";
      case "active":
        return `${a.plan === "calls" ? "Pilot + Calls" : "Pilot"}, ${ownPrice(a)}`;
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
        html`<div class="banner" role="status"><strong>You texted STOP.</strong> We've stopped texting you, and your account closes on ${shortDate(localParts(a.offboard_at, a.timezone))}. To keep it, text START to ${formatUsPhone(a.texting_line)} before then. If that phone isn't yours any more, <a href="/account">move your account to your new number</a> instead.</div>`,
      );
    } else if (a.sms_opted_out_at) {
      out.push(html`<div class="banner" role="status"><strong>Texts to your phone are off.</strong> Profile Pilot works by text, so nothing is posted until you text START to ${formatUsPhone(a.texting_line)}.</div>`);
    }
    // While a dispute is open work stays on hold, so a restart would charge the card for nothing: the dispute banner says who to ask.
    if (a.billing_ended_at && needsCheckout(a) && !a.disputed_at) {
      const by = a.offboard_at ? shortDate(localParts(a.offboard_at, a.timezone)) : null;
      out.push(
        html`<div class="banner" role="status"><strong>Your subscription has ended.</strong> Review replies and posts are on hold.${by ? ` Restart by ${by} to keep your account. After that we close it and delete its data.` : ""}<p><a class="btn" href="/onboarding/billing?plan=${a.plan}&interval=${a.billing_interval}">Restart for ${priceLabel(a.billing_interval, a.plan)}</a></p><p class="muted">Your card is charged today, and again every ${a.billing_interval === "year" ? "year" : "month"} until you cancel. There's no second free trial.</p></div>`,
      );
    } else if (a.subscription_ends_at) {
      out.push(
        html`<div class="banner" role="status"><strong>Your subscription ends on ${shortDate(localParts(a.subscription_ends_at, a.timezone))}.</strong> Your account closes then and its data is deleted. Changed your mind?<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Keep my subscription</button></form></div>`,
      );
    }
    if (a.disputed_at) {
      out.push(
        html`<div class="banner" role="status"><strong>A card payment on this account is disputed.</strong> Review replies and posts are on hold while it's looked into. Questions: <a href="mailto:${ctx.config.SUPPORT_EMAIL}">${ctx.config.SUPPORT_EMAIL}</a>. ${ctx.config.SUPPORT_HOURS_TEXT}</div>`,
      );
    } else if (a.billing_paused_at) {
      out.push(
        html`<div class="banner" role="status"><strong>Your subscription is paused.</strong> Review drafts and photo posts are on hold until you resume it.<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Resume</button></form></div>`,
      );
    }
    const step = onboardingStep(a, billingRequired);
    if (step === "google" || step === "location" || step === "consent") {
      const [what, until, todo] =
        step === "consent"
          ? ["We need your permission for this profile.", "you give it", "Give permission"]
          : step === "location"
            ? ["Pick which business profile to use.", "you do", "Pick a profile"]
            : ["We've lost access to your Google profile.", "you reconnect it", "Reconnect Google"];
      out.push(html`<div class="banner" role="status"><strong>${what}</strong> New reviews and photos are on hold until ${until}.<p><a class="btn" href="/onboarding">${todo}</a></p></div>`);
    }
    if (a.operator_hold_at) {
      out.push(
        html`<div class="banner" role="status"><strong>Your account is on hold.</strong> Review replies and posts are paused for now. Questions: <a href="mailto:${ctx.config.SUPPORT_EMAIL}">${ctx.config.SUPPORT_EMAIL}</a>. ${ctx.config.SUPPORT_HOURS_TEXT}</div>`,
      );
    }
    if (a.payment_action_url && a.billing_status === "past_due") {
      out.push(
        html`<div class="banner" role="status"><strong>Your bank wants you to confirm your payment.</strong> It takes a minute on Stripe's page, and your card stays the same.<p><a class="btn" href="${a.payment_action_url}" rel="noreferrer">Confirm payment</a></p></div>`,
      );
    } else if (a.billing_status === "past_due" || a.billing_status === "unpaid") {
      out.push(
        html`<div class="banner" role="status"><strong>Your last payment didn't go through.</strong> Update your card to keep replies and posts going.<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Update card</button></form></div>`,
      );
    }
    return out;
  }

  app.get("/history", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    // Once they've finished setup this page stays open to them, whatever happens to Google or the card: it says what is wrong and holds the way to fix it.
    if (a.status !== "active") return reply.redirect("/onboarding");
    const msgs = await ctx.db.query<{ direction: string; kind: string; body: string; created_at: Date; status: string; media_count: number }>(
      `SELECT direction, kind, body, created_at, status, media_count FROM messages WHERE account_id = $1 ORDER BY created_at DESC LIMIT ${HISTORY_TEXTS + 1}`,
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
    const working = isServiceable(a); // on hold, a photo would only get "not active" back
    const count = (n: number | undefined, one: string, many: string) => `${n ?? 0} ${n === 1 ? one : many}`;
    const csrf = csrfFor(a);
    return send(
      reply,
      page(
        "History",
        html`<h1>${a.google_location_title ?? "Your profile"}</h1>
${banners(a, csrf)}
<p class="muted">${billing} · ${count(replies.rows[0]?.n, "reply", "replies")} posted · ${count(photoCount.rows[0]?.n, "photo", "photos")} posted</p>
<p class="muted">Your texting line: <strong><a href="sms:${a.texting_line}">${formatUsPhone(a.texting_line)}</a></strong>.${working ? " Text it a job photo any time, or HELP for what else you can text." : ""}</p>
${working ? html`<p class="muted"><a href="/card">Print a QR code for reviews</a></p>` : ""}
${ctx.config.CALLS_TIER_ENABLED && a.plan === "calls" ? html`<p class="muted">Missed-call line: ${a.voice_number ? html`<strong>${formatUsPhone(a.voice_number)}</strong>. ${a.forwarding_verified_at ? "Call forwarding works." : "Call forwarding isn't on yet."} <a href="/calls/setup">Call forwarding setup</a>` : working ? "being set up." : "on hold with the rest of your account."}</p>` : ""}
${ctx.config.CALLS_TIER_ENABLED && a.plan === "pilot" && working ? html`<p class="muted">Miss calls while you're on a job? <a href="/calls/setup">See Pilot + Calls</a></p>` : ""}
<h2>Texts</h2><div class="card"><ul class="log">
${msgs.rows.length ? msgs.rows.slice(0, HISTORY_TEXTS).map((m) => html`<li><div class="tag">${m.direction === "out" ? "Profile Pilot" : "You"} · ${when(m.created_at)}${m.status === "failed" ? " · not delivered" : m.direction === "out" && m.status === "queued" ? " · not sent yet" : ""}</div><div class="text" dir="auto">${m.body || (m.media_count ? (m.media_count > 1 ? `${m.media_count} photos` : "A photo") : "An empty text")}</div></li>`) : html`<li class="muted">No texts yet.</li>`}
</ul>${msgs.rows.length > HISTORY_TEXTS ? html`<p class="muted">These are your last ${HISTORY_TEXTS} texts. For all of them, <a href="/account#data">download your data</a>.</p>` : ""}</div>
${photos.rows.length ? html`<h2>Photos posted</h2><div class="card"><ul class="log">${photos.rows.map((p) => html`<li><div class="tag">${when(p.posted_at)}</div><span dir="auto">${p.caption ?? ""}</span> ${p.post_url ? html`<a href="${p.post_url}" rel="noopener">View on Google</a>` : ""}</li>`)}</ul></div>` : ""}
<h2>Account</h2><div class="card">
<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button class="btn-quiet btn" type="submit">Manage billing</button></form>
<p><a class="btn btn-quiet" href="/account">Account settings</a></p>
<p class="muted">Change your number, email, name or Google profile, or download your data.</p>
<p><a class="btn btn-quiet danger" href="/account/cancel">Cancel account</a></p>
<form method="post" action="/logout"><input type="hidden" name="csrf" value="${csrf}"><button class="btn-quiet btn" type="submit">Sign out everywhere</button></form>
</div>`,
      ),
    );
  });

  app.post("/billing/portal", async (req, reply) => {
    const a = await current(req);
    const b = fields(req.body);
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    if (!a.stripe_customer_id) return reply.redirect("/onboarding/billing");
    let url;
    try {
      ({ url } = await ctx.adapters.billing.createPortal({ customerId: a.stripe_customer_id, returnUrl: `${base}/history` }));
    } catch (e) {
      return stripeProblem(reply, "Stripe billing portal", a, e);
    }
    return reply.redirect(url);
  });

  app.get("/account/cancel", async (req, reply) => {
    const a = await current(req);
    if (!a) return reply.redirect("/login?next=cancel");
    if (a.status === "cancelled") return reply.redirect("/onboarding"); // closing already
    const keeps = paidUntil(ctx, a);
    return send(
      reply,
      page(
        "Cancel Profile Pilot",
        html`<h1>Cancel Profile Pilot?</h1><div class="card">
<p>We'll stop texting you, cancel your subscription, remove our access to your Google profile, and delete the photos and review text we stored. Replies and photos already on Google stay there.</p>
${a.billing_status === "none" || a.billing_status === "trialing" ? "" : html`<p>${ctx.config.REFUND_POLICY_TEXT}</p>`}
<p>This happens straight away and can't be undone.${keeps ? html` You've paid until ${keeps}, and that time is lost. To keep it, cancel under Manage billing on <a href="/history">your history page</a> instead.` : ""}${a.status === "active" ? html` If you want a copy of your data first, <a href="/account#data">download it</a>.` : ""}</p>
<p class="muted">We keep ${KEPT_AFTER_CLOSING} for ${ctx.config.CONSENT_RETENTION_YEARS} years, as proof that we had your permission to text you and of what was paid. Then we delete those too.</p>
<form method="post" action="/account/cancel"><input type="hidden" name="csrf" value="${csrfFor(a)}"><button class="btn danger btn-quiet" type="submit">Yes, cancel my account</button></form>
<p><a class="btn btn-quiet" href="${a.status === "active" ? "/history" : "/onboarding"}">Keep my account</a></p></div>`,
      ),
    );
  });

  app.post("/account/cancel", async (req, reply) => {
    const a = await current(req);
    const b = fields(req.body);
    if (!a || !csrfOk(a, b.csrf)) return reply.redirect("/login");
    await requestCancellation(ctx, a.id, "cancelled on the web");
    await ctx.db.query(`UPDATE accounts SET session_version = session_version + 1 WHERE id = $1`, [a.id]);
    clearSession(ctx, reply);
    // The question comes after everything is done, and they can close the page: it must never stand between someone and the way out.
    await noteAskedWhy(ctx, a.id);
    return send(reply, page("Cancelled", html`<h1>You're cancelled</h1><div class="card"><p>We're removing our access to your Google profile and deleting your data now, and we'll email you when it's done. Thanks for trying Profile Pilot.</p><p class="muted">Changed your mind later? You can sign up again any time.</p></div>${leavingForm(leavingToken(ctx, a.id))}`));
  });

  // Signing out ends every session for the account (on every device), so a lost phone can be signed out from a laptop.
  app.post("/logout", async (req, reply) => {
    const a = await current(req);
    const b = fields(req.body);
    if (a && csrfOk(a, b.csrf)) await ctx.db.query(`UPDATE accounts SET session_version = session_version + 1 WHERE id = $1`, [a.id]);
    clearSession(ctx, reply);
    return reply.redirect("/");
  });

  // A phone that reloads a tab asks again with GET, and these addresses only take forms: go to the page the form is on.
  const FORMS: Record<string, string> = {
    "/onboarding/mobile": "/onboarding", "/onboarding/resend": "/onboarding", "/billing/portal": "/history", "/logout": "/", "/account/details": "/account", "/account/mobile": "/account",
    "/account/mobile/cancel": "/account", "/account/export": "/account", "/account/email/confirm": "/account",
  };
  for (const [from, to] of Object.entries(FORMS)) app.get(from, async (_req, reply) => reply.redirect(to));

  registerLeaving(app, ctx, send);
  registerAccountPages(app, ctx, send);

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
      const accountId = fields(req.query).account ?? "";
      const a = await current(req);
      if (!a || a.id !== accountId) return reply.code(404).send("unknown account");
      if (!needsCheckout(a)) return reply.redirect("/onboarding");
      const days = await trialDaysFor(ctx, a);
      const trialEnd = days ? new Date(ctx.clock.now().getTime() + days * 86400_000) : null;
      const plan = allowedPlan(ctx, fields(req.query).plan);
      const subscriptionId = `sub_mock_${a.id.slice(0, 8)}${a.stripe_subscription_id ? `_${randomToken(4)}` : ""}`;
      const interval = fields(req.query).interval === "year" ? "year" : "month";
      await handleBillingEvent(ctx, { type: "checkout_completed", accountId, customerId: `cus_mock_${a.id.slice(0, 8)}`, subscriptionId, plan });
      await handleBillingEvent(ctx, { type: "subscription_updated", accountId, customerId: `cus_mock_${a.id.slice(0, 8)}`, subscriptionId, status: days ? "trialing" : "active", trialEnd, plan, interval });
      return reply.redirect("/onboarding?checkout=done");
    });
  }
}
