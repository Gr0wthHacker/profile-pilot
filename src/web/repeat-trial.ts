import type { FastifyInstance, FastifyReply } from "fastify";
import type { AppContext } from "../context.js";
import { HOUR } from "../lib/time.js";
import type { Account } from "../services/accounts.js";
import { alertOnce } from "../services/alerting.js";
import { priceLabel } from "../services/billing.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { payInstead, payTodayWords, repeatTrial, type RepeatTrial, TOOK_OVER_WORDS, tookOver, trialEnd } from "../services/repeat-trial.js";
import { cancelsUnfinished } from "../services/unfinished.js";
import { checkCsrf, csrfToken, currentAccount, fields } from "./session.js";
import { html, page } from "./views.js";

type Tools = {
  send: (reply: FastifyReply, body: string, code?: number) => FastifyReply;
  /** They haven't reached the permission step. */
  notYet: (a: Account) => boolean;
};

/** /onboarding/trial: this business has had its free trial. What they can do about it, with the price in plain sight (services/repeat-trial.ts). */
export function registerRepeatTrial(app: FastifyInstance, ctx: AppContext, { send, notYet }: Tools): void {
  const price = (a: Account) => `${priceLabel(a.billing_interval, a.plan).split(" ")[0]}${ctx.config.BILLING_AUTOMATIC_TAX ? " plus any sales tax" : ""}`;

  function trialPage(a: Account, r: RepeatTrial, error?: string): string {
    const csrf = html`<input type="hidden" name="csrf" value="${csrfToken(ctx, a.id, a.session_version)}">`;
    const ends = trialEnd(a);
    const nothing =
      a.status === "pending" && cancelsUnfinished(ctx)
        ? "Do nothing, and we cancel before your card is charged."
        : ends
          ? `Do nothing, and your card is charged on ${ends}, as we told you when you started.`
          : "";
    return page(
      "Your free trial",
      html`<h1>This business has had its free trial</h1><div class="card">
${error ? html`<p class="error" role="alert">${error}</p>` : ""}
<p><strong>${a.google_location_title ?? "This profile"}</strong> had a free trial of Profile Pilot on an earlier account, and there's one for each business. <strong>You haven't been charged.</strong> To carry on, pick one:</p>
<h2>Start paying today</h2>
<p>${payTodayWords(ctx, a)}</p>
<p class="muted">${ctx.config.REFUND_POLICY_TEXT}</p>
<form method="post" action="/onboarding/trial">${csrf}<input type="hidden" name="choice" value="pay"><button type="submit">Pay ${price(a)} and carry on</button></form>
${r.mayHaveTakenOver ? html`<h2>New owner?</h2>
<form method="post" action="/onboarding/trial">${csrf}<input type="hidden" name="choice" value="took_over"><p>${TOOK_OVER_WORDS}</p><button class="btn btn-quiet" type="submit">That's me, keep my free trial</button></form>` : ""}
<h2>Something else</h2>
<p><a href="/onboarding/location">Pick a different profile</a>, or <a href="/account/cancel">cancel and pay nothing</a>. ${nothing}</p>
<p class="muted">Think this is wrong? Write to ${ctx.config.SUPPORT_EMAIL}. ${ctx.config.SUPPORT_HOURS_TEXT}</p></div>`,
    );
  }

  app.get("/onboarding/trial", async (req, reply) => {
    const a = await currentAccount(ctx, req);
    if (!a) return reply.redirect("/login");
    const r = notYet(a) ? null : await repeatTrial(ctx, a);
    return r ? send(reply, trialPage(a, r)) : reply.redirect("/onboarding");
  });

  app.post("/onboarding/trial", async (req, reply) => {
    const a = await currentAccount(ctx, req);
    const b = fields(req.body);
    if (!a || !checkCsrf(ctx, a.id, a.session_version, b.csrf)) return reply.redirect("/login");
    const r = notYet(a) ? null : await repeatTrial(ctx, a);
    if (!r) return reply.redirect("/onboarding");
    if (b.choice === "took_over") return (await tookOver(ctx, a, `ip:${req.ip}`)) ? reply.redirect("/onboarding") : send(reply, trialPage(a, { mayHaveTakenOver: false }), 409);
    if (b.choice !== "pay") return send(reply, trialPage(a, r), 400);
    if (await hitRateLimit(ctx, `pay_now:${a.id}`, 6, 3600_000)) return send(reply, trialPage(a, r, "That's a lot of tries. Please wait an hour, or write to us."), 429);
    let result;
    try {
      result = await payInstead(ctx, a, `ip:${req.ip}`);
    } catch (e) {
      // It may have gone through all the same. Trying again looks at Stripe first, so it can't charge twice.
      ctx.log.error("ending a trial early failed", { accountId: a.id, error: (e as Error).message });
      ctx.errors.capture(e, { where: "end trial" });
      await alertOnce(ctx, "end_trial", HOUR, { title: "ending a trial early at an owner's request failed", detail: { accountId: a.id, error: (e as Error).message } });
      return send(reply, trialPage(a, r, "We couldn't reach the payment company just now. Please try again in a minute. You can't be charged twice."), 503);
    }
    if (result !== "declined") return reply.redirect("/onboarding");
    return send(
      reply,
      page(
        "Payment didn't go through",
        html`<h1>Your payment didn't go through</h1><div class="card"><p class="error" role="alert">Your bank turned the payment down, or wants you to confirm it first. Nothing was charged.</p>
<p>Use another card, then try again.</p>
<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrfToken(ctx, a.id, a.session_version)}"><button type="submit">Change my card</button></form>
<p><a class="btn btn-quiet" href="/onboarding/trial">Try again</a></p></div>`,
      ),
      402,
    );
  });
}
