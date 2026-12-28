import type { FastifyInstance, FastifyReply } from "fastify";
import type { AppContext } from "../context.js";
import { formatUsPhone } from "../lib/phone.js";
import { localParts, isoDate } from "../lib/time.js";
import { type Account, ValidationError } from "../services/accounts.js";
import { cancelMobileChange, checkEmailToken, confirmEmailChange, pendingMobileLabel, requestEmailChange, requestMobileChange, TIME_ZONES, updateDetails } from "../services/details.js";
import { exportAccount } from "../services/export.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { checkCsrf, csrfToken, currentAccount, fields } from "./session.js";
import { errorPage, html, page } from "./views.js";

type Send = (reply: FastifyReply, body: string, code?: number) => FastifyReply;

/** Account settings: who and where the owner is, their Google connection, and a copy of their data. */
export function registerAccountPages(app: FastifyInstance, ctx: AppContext, send: Send): void {
  type Problem = { section: "details" | "mobile" | "email" | "export"; message: string; typed?: string; timezone?: string };

  const DONE: Record<string, string> = {
    details: "Saved.",
    mobile: "Almost done. We texted your new number: reply YES from that phone and it takes over. Until then nothing changes.",
    mobile_start: "That phone told us to stop texting it, so we haven't. If it's yours, text START from it to {line} and it takes over. Until then nothing changes.",
    mobile_cancelled: "Your number stays as it was.",
    email: "Almost done. We emailed a link to the new address: open it to switch over. Until then nothing changes.",
    email_changed: "Your email is changed.",
  };

  function accountPage(a: Account, done?: string, problem?: Problem): string {
    const csrf = html`<input type="hidden" name="csrf" value="${csrfToken(ctx, a.id, a.session_version)}">`;
    const err = (section: Problem["section"]) => (problem?.section === section ? html`<p class="error" role="alert" id="${section}_error">${problem.message}</p>` : "");
    const bad = (section: Problem["section"]) => (problem?.section === section ? html`aria-invalid="true" aria-describedby="${section}_error" autofocus` : "");
    const typed = (section: Problem["section"], otherwise = "") => (problem?.section === section ? (problem.typed ?? otherwise) : otherwise);
    const waiting = pendingMobileLabel(ctx, a);
    const known = TIME_ZONES.some(([z]) => z === a.timezone);
    return page(
      problem ? "Error: Account settings" : "Account settings",
      html`<h1>Account settings</h1>
<p><a href="/history">Back to your history</a></p>
${done && DONE[done] ? html`<div class="banner ok" role="status">${DONE[done].replace("{line}", formatUsPhone(a.texting_line))}</div>` : ""}
${a.operator_hold_at ? html`<div class="banner" role="status"><strong>Your account is on hold.</strong> Review replies and posts are paused for now. Questions: <a href="mailto:${ctx.config.SUPPORT_EMAIL}">${ctx.config.SUPPORT_EMAIL}</a>. ${ctx.config.SUPPORT_HOURS_TEXT}</div>` : ""}
<h2 id="mobile">Mobile number</h2>
<form class="card" method="post" action="/account/mobile">${csrf}${err("mobile")}
<p>${a.sms_opted_out_at ? html`Texts to <strong>${formatUsPhone(a.mobile)}</strong> are off, because that phone texted STOP.` : html`We text <strong>${formatUsPhone(a.mobile)}</strong>.`} Whoever has this phone can approve posts and close the account.</p>
${waiting ? html`<p>Waiting for a YES from <strong>${waiting}</strong>.</p>` : ""}
<label for="new_mobile">New mobile number</label>
<input id="new_mobile" name="mobile" type="tel" inputmode="tel" autocomplete="tel" maxlength="40" required value="${typed("mobile")}" ${bad("mobile")}>
<p class="muted">We'll text the new number to confirm. By asking, you agree to get account texts there: review drafts, photo confirmations and reminders, questions about your hours, alerts about your Google profile, a weekly summary,${a.plan === "calls" ? " missed-call alerts," : ""} a question about how it's working for you, and setup and billing notices. Msg frequency varies. Msg &amp; data rates may apply. Reply HELP for help, STOP to cancel.</p>
<button type="submit">Text my new number</button></form>
${waiting ? html`<form method="post" action="/account/mobile/cancel">${csrf}<button class="btn btn-quiet" type="submit">Keep my old number</button></form>` : ""}
<h2 id="email">Email</h2>
<form class="card" method="post" action="/account/email">${csrf}${err("email")}
<p>Sign-in links, receipts and copies of your texts go to <strong>${a.email}</strong>.</p>
<label for="new_email">New email</label>
<input id="new_email" name="email" type="email" autocomplete="email" maxlength="254" required value="${typed("email")}" ${bad("email")}>
<button type="submit">Email me a link to confirm</button></form>
<h2 id="details">Your name and time zone</h2>
<form class="card" method="post" action="/account/details">${csrf}${err("details")}
<label for="owner_name">Your name</label>
<input id="owner_name" name="owner_name" type="text" autocomplete="name" maxlength="80" required value="${typed("details", a.owner_name)}" ${bad("details")}>
<p class="muted">Your first name signs the review replies we draft.</p>
<label for="timezone">Time zone</label>
<select id="timezone" name="timezone">
${known ? "" : html`<option value="${a.timezone}" selected>${a.timezone.replace(/_/g, " ")}</option>`}
${TIME_ZONES.map(([z, label]) => html`<option value="${z}" ${z === (problem?.timezone ?? a.timezone) ? html`selected` : ""}>${label}</option>`)}
</select>
<p class="muted">We don't text you between 9 p.m. and 8 a.m. here, unless you've just texted us${a.plan === "calls" ? " or missed a call" : ""}.</p>
<button type="submit">Save</button></form>
<h2 id="google">Google profile</h2>
<div class="card"><p>${a.google_location_title ? html`Connected: <strong>${a.google_location_title}</strong>${a.google_email ? html`, through ${a.google_email}` : ""}.` : "Not connected."}</p>
<p><a class="btn btn-quiet" href="/onboarding/location">Pick a different profile</a></p>
<p><a class="btn btn-quiet" href="/auth/google/start">Use a different Google account</a></p>
<p class="muted">For a new profile we ask for your permission again before posting anything.</p></div>
<h2 id="data">Your data</h2>
<form class="card" method="post" action="/account/export">${csrf}${err("export")}
<p>Everything we have on your account in one file: your details, permissions, texts, review replies, photo posts${a.plan === "calls" ? ", missed calls" : ""}.</p>
<button class="btn btn-quiet" type="submit">Download my data</button></form>
<h2 id="close">Close your account</h2>
<div class="card"><p>Stops the texts, cancels your subscription, removes our access to Google and deletes your data.</p><a class="btn btn-quiet danger" href="/account/cancel">Cancel account</a></div>`,
    );
  }

  app.get("/account", async (req, reply) => {
    const a = await currentAccount(ctx, req);
    if (!a) return reply.redirect("/login");
    // Before setup is done, the setup pages cover all of this.
    if (a.status !== "active") return reply.redirect("/onboarding");
    return send(reply, accountPage(a, fields(req.query).done));
  });

  /** Every form here: signed in, with this session's token, and a mistake is shown beside the field it belongs to. */
  function form(path: string, section: Problem["section"], run: (a: Account, b: Record<string, string | undefined>) => Promise<string>, typedField?: string): void {
    app.post(path, async (req, reply) => {
      const a = await currentAccount(ctx, req);
      const b = fields(req.body);
      if (!a || !checkCsrf(ctx, a.id, a.session_version, b.csrf)) return reply.redirect("/login");
      if (a.status !== "active") return reply.redirect("/onboarding");
      try {
        return reply.redirect(`/account?done=${await run(a, b)}`);
      } catch (e) {
        if (e instanceof ValidationError) return send(reply, accountPage(a, undefined, { section, message: e.message, typed: typedField ? b[typedField] : undefined, timezone: b.timezone }), 400);
        throw e;
      }
    });
  }

  form(
    "/account/details",
    "details",
    async (a, b) => {
      await updateDetails(ctx, a, { ownerName: b.owner_name ?? "", timezone: b.timezone ?? "" });
      return "details";
    },
    "owner_name",
  );
  form(
    "/account/mobile",
    "mobile",
    async (a, b) => {
      return (await requestMobileChange(ctx, a, b.mobile ?? "")) === "start" ? "mobile_start" : "mobile";
    },
    "mobile",
  );
  form("/account/mobile/cancel", "mobile", async (a) => {
    await cancelMobileChange(ctx, a.id);
    return "mobile_cancelled";
  });
  form(
    "/account/email",
    "email",
    async (a, b) => {
      await requestEmailChange(ctx, a, b.email ?? "");
      return "email";
    },
    "email",
  );

  const expired = () => errorPage("That link has expired or was already used. You can ask for a new one under Account settings.", { href: "/account", label: "Account settings" });

  // Like the sign-in link: opening it only shows a button, so a mail scanner can't use it up.
  app.get("/account/email", async (req, reply) => {
    const t = fields(req.query).t ?? "";
    const a = await checkEmailToken(ctx, t);
    if (!a) return send(reply, expired(), 400);
    return send(
      reply,
      page("Confirm your new email", html`<h1>Confirm your new email</h1><form class="card" method="post" action="/account/email/confirm"><input type="hidden" name="t" value="${t}"><p>Use <strong>${a.pending_email}</strong> for the Profile Pilot account of ${a.owner_name}.</p><button type="submit">Confirm</button></form>`),
    );
  });

  app.post("/account/email/confirm", async (req, reply) => {
    if (!(await confirmEmailChange(ctx, fields(req.body).t ?? ""))) return send(reply, expired(), 400);
    const a = await currentAccount(ctx, req);
    if (a) return reply.redirect("/account?done=email_changed");
    return send(reply, page("Email changed", html`<h1>Your email is changed</h1><div class="card"><p>Sign-in links and copies of your texts go to the new address now.</p><a class="btn" href="/login">Sign in</a></div>`));
  });

  app.post("/account/export", async (req, reply) => {
    const a = await currentAccount(ctx, req);
    if (!a || !checkCsrf(ctx, a.id, a.session_version, fields(req.body).csrf)) return reply.redirect("/login");
    if (await hitRateLimit(ctx, `export:${a.id}`, 10, 3600_000)) return send(reply, accountPage(a, undefined, { section: "export", message: "You've downloaded this a few times already. Please try again in an hour." }), 429);
    const day = isoDate(localParts(ctx.clock.now(), a.timezone));
    return reply
      .header("cache-control", "no-store")
      .header("content-disposition", `attachment; filename="profile-pilot-data-${day}.json"`)
      .type("application/json; charset=utf-8")
      .send(JSON.stringify(await exportAccount(ctx, a), null, 2));
  });
}
