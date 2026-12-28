import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebhookAuthError } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import type { Account } from "../services/accounts.js";
import { priceLabel } from "../services/billing.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { checkCsrf, csrfToken, currentAccount, fields } from "../web/session.js";
import { html, page } from "../web/views.js";
import { CARRIER_CHOICES, carrierGroup, forwardingSteps } from "./forwarding.js";
import { callsEnabled, displayPhone, handleVoiceEvent, latestForwardingTest, startForwardingTest } from "./service.js";

/** Calls tier pages and the voice webhook. Everything here 404s unless CALLS_TIER_ENABLED=true. */
export function registerCallsRoutes(app: FastifyInstance, ctx: AppContext): void {
  const send = (reply: FastifyReply, body: string, code = 200) => reply.code(code).type("text/html; charset=utf-8").send(body);
  const current = (req: FastifyRequest): Promise<Account | null> => currentAccount(ctx, req);
  const AT_TEST = "#test"; // the answer shows there, two screens down on a phone

  app.post("/webhooks/telnyx-voice", async (req, reply) => {
    if (!callsEnabled(ctx)) return reply.code(404).send({ error: "not found" });
    let ev;
    try {
      ev = ctx.adapters.voice.parseEvent(req.rawBody ?? "", req.headers);
    } catch (e) {
      if (e instanceof WebhookAuthError) return reply.code(401).send({ error: "unauthorized" });
      return reply.code(400).send({ error: "bad request" });
    }
    if (ev) await handleVoiceEvent(ctx, ev);
    return reply.code(200).send({ ok: true });
  });

  app.get("/calls/setup", async (req, reply) => {
    if (!callsEnabled(ctx)) return reply.callNotFound();
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    // Before setup is done there is no number to talk about, and the setup pages say what is left to do.
    if (a.status !== "active") return reply.redirect("/onboarding");
    const csrf = csrfToken(ctx, a.id, a.session_version);
    if (a.plan !== "calls") {
      return send(
        reply,
        page(
          "Missed-call catching",
          html`<h1>Missed-call catching</h1><div class="card"><p>When you can't pick up, your own Profile Pilot number answers, takes a message and texts you the caller's name, the job and how urgent it is.</p>
<p>It's part of <strong>Pilot + Calls</strong>, ${priceLabel("month", "calls")}. You're on Pilot. You can switch on Stripe's page. If you don't see how there, write to ${ctx.config.SUPPORT_EMAIL} and we'll switch you.</p>
<form method="post" action="/billing/portal"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Open my plan on Stripe</button></form></div>
<p class="muted"><a href="/history">Back to your history</a></p>`,
        ),
      );
    }
    if (!a.voice_number) {
      return send(reply, page("Setting up your call line", html`<h1>Setting up your call line</h1><div class="card"><p role="status">We're getting your Profile Pilot number. We'll text you when it's ready, usually within a few minutes.</p><a class="btn btn-quiet" href="/calls/setup">Check now</a><p class="muted">Still here tomorrow? Write to ${ctx.config.SUPPORT_EMAIL}.</p></div>
<p class="muted"><a href="/history">Back to your history</a></p>`));
    }
    const s = forwardingSteps(a.carrier, a.voice_number);
    const test = await latestForwardingTest(ctx, a.id);
    const q = fields(req.query);
    // While the call is out, the page looks again by itself, back at the same spot. (An address that differs only after the # wouldn't load anything.)
    if (test?.status === "calling" && !q.test) reply.header("refresh", `15; url=/calls/setup?look=${ctx.clock.now().getTime()}${AT_TEST}`);
    const status =
      q.test === "limit"
        ? html`<p class="error" role="alert">That's the most test calls for today. Try again tomorrow.</p>`
        : q.test === "error" || test?.status === "error"
          ? html`<p class="error" role="alert">We couldn't place the test call just now. Try again in a few minutes.</p>`
          : test?.status === "calling"
        ? html`<p role="status"><strong>Calling you now.</strong> Don't answer. Let it ring until it stops. This page shows the result by itself, in a minute or two.</p>`
        : a.forwarding_verified_at
          ? html`<p role="status"><strong>Forwarding works.</strong> Missed calls reach you as a text within a minute.</p>`
          : test?.status === "answered"
            ? html`<p class="error" role="alert">Your phone or voicemail picked up the test call. If you didn't answer it, forwarding isn't on yet: we've texted you what to try. If you did, try again and let it ring.</p>`
            : test?.status === "failed"
              ? html`<p class="error" role="alert">The test call didn't reach us. We texted you what to try.</p>`
              : html`<p>Once forwarding is on, place a test call. Don't answer it.</p>`;
    return send(
      reply,
      page(
        "Turn on missed-call catching",
        html`<h1>Turn on missed-call catching</h1>
<div class="card">
<p>Your Profile Pilot number: <strong>${displayPhone(a.voice_number)}</strong></p>
<form method="post" action="/calls/carrier"><input type="hidden" name="csrf" value="${csrf}">
<label>Your phone carrier <select name="carrier">
${(CARRIER_CHOICES as readonly string[]).includes(s.carrierLabel) ? "" : html`<option value="" selected>${a.carrier ? s.carrierLabel : "Not sure"}</option>`}
${CARRIER_CHOICES.map((c) => (c === s.carrierLabel ? html`<option selected>${c}</option>` : html`<option>${c}</option>`))}
</select></label> <button class="btn-quiet btn" type="submit">Show my codes</button></form>
<h2>1. ${!s.dial.length ? `Ask ${s.carrierLabel}` : s.pickOne ? "Dial the code for your carrier" : "Dial this on your phone"}</h2>
${s.dial.length ? html`<p class="muted">${s.pickOne ? "Copy the one for your carrier, or write it down." : s.dial.length > 1 ? "Copy a code, or write it down. Open your phone's keypad, put it in and press Call. Then do the next one." : "Copy the code, or write it down. Open your phone's keypad, put it in and press Call."}</p><ul class="log">${s.dial.map((d) => html`<li><strong class="code">${d.code}</strong><span class="muted">${d.what}</span><br><button type="button" class="btn btn-quiet copy" aria-live="polite" data-copy="${d.code}" hidden>Copy</button></li>`)}</ul>` : ""}
${s.turnOff ? html`<p class="muted">To turn it off later, dial ${s.turnOff}.</p>` : ""}
${s.tips.map((t) => html`<p class="muted">${t}</p>`)}
<h2 id="test">2. Test it</h2>
<p class="muted">The call comes from ${displayPhone(ctx.config.CALLS_TEST_FROM_NUMBER ?? "")} and rings ${displayPhone(a.mobile)}. If customers call a different number, dial the code on that phone or line instead. This test can't check it, so ask someone to ring it and let it go unanswered.</p>
${status}
<form method="post" action="/calls/test"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Place a test call</button></form>
</div>
<p class="muted">Callers hear a short greeting and three questions. The greeting starts by saying the call is recorded, and that an automated system writes the message down. We text and email you their name, the job and how urgent it is. We never text your callers.</p>
<p class="muted"><a href="/history">Back to your history</a></p>`,
      ),
    );
  });

  // A phone that reloads a tab asks again with GET.
  for (const path of ["/calls/test", "/calls/carrier"]) app.get(path, async (_req, reply) => (callsEnabled(ctx) ? reply.redirect("/calls/setup") : reply.callNotFound()));

  app.post("/calls/test", async (req, reply) => {
    if (!callsEnabled(ctx)) return reply.callNotFound();
    const a = await current(req);
    const b = fields(req.body);
    if (!a || !checkCsrf(ctx, a.id, a.session_version, b.csrf)) return reply.redirect("/login");
    if (a.plan !== "calls" || !a.voice_number) return reply.redirect("/calls/setup");
    // Each test is a real outbound call we pay for: a few a day is plenty.
    if (await hitRateLimit(ctx, `calls_test:${a.id}`, 6, 24 * 3600_000)) return reply.redirect(`/calls/setup?test=limit${AT_TEST}`);
    try {
      await startForwardingTest(ctx, a);
    } catch (e) {
      ctx.log.warn("forwarding test call failed to start", { accountId: a.id, error: (e as Error).message });
      return reply.redirect(`/calls/setup?test=error${AT_TEST}`);
    }
    return reply.redirect(`/calls/setup${AT_TEST}`);
  });

  // The owner corrects the carrier we looked up (or picks one when the lookup found none): the codes,
  // the test-call fix and the turn-off code all follow it.
  app.post("/calls/carrier", async (req, reply) => {
    if (!callsEnabled(ctx)) return reply.callNotFound();
    const a = await current(req);
    const b = fields(req.body);
    if (!a || !checkCsrf(ctx, a.id, a.session_version, b.csrf)) return reply.redirect("/login");
    const choice = (CARRIER_CHOICES as readonly string[]).find((c) => c === b.carrier);
    if (choice && a.plan === "calls") {
      // A move to a carrier with different codes takes forwarding with it, so an earlier passed test no longer counts.
      const was = carrierGroup(a.carrier);
      const moved = was !== "unknown" && was !== carrierGroup(choice);
      await ctx.db.query(`UPDATE accounts SET carrier = $2, carrier_chosen_at = $3, forwarding_verified_at = CASE WHEN $4::boolean THEN NULL ELSE forwarding_verified_at END WHERE id = $1`, [
        a.id,
        choice,
        ctx.clock.now(),
        moved,
      ]);
    }
    return reply.redirect("/calls/setup");
  });
}
