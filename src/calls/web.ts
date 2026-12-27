import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WebhookAuthError } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { type Account, getAccount } from "../services/accounts.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { checkCsrf, csrfToken, fields, readSession } from "../web/session.js";
import { html, page } from "../web/views.js";
import { CARRIER_CHOICES, carrierGroup, forwardingSteps } from "./forwarding.js";
import { callsEnabled, displayPhone, handleVoiceEvent, latestForwardingTest, startForwardingTest } from "./service.js";

/** Calls tier pages and the voice webhook. Everything here 404s unless CALLS_TIER_ENABLED=true. */
export function registerCallsRoutes(app: FastifyInstance, ctx: AppContext): void {
  const send = (reply: FastifyReply, body: string, code = 200) => reply.code(code).type("text/html; charset=utf-8").send(body);
  async function current(req: FastifyRequest): Promise<Account | null> {
    const s = readSession(ctx, req);
    const a = s ? await getAccount(ctx, s.accountId) : null;
    // Same rule as the main pages: a signed-out (bumped) session version no longer counts.
    return a && a.status !== "deleted" && a.session_version === s?.version ? a : null;
  }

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
    if (!callsEnabled(ctx)) return reply.code(404).send("Not found");
    const a = await current(req);
    if (!a) return reply.redirect("/login");
    if (a.plan !== "calls") return send(reply, page("Missed-call catching", html`<h1>Missed-call catching</h1><div class="card"><p>This is part of Pilot + Calls ($39 a month). To switch plans, open Manage billing on <a href="/history">your history page</a>.</p></div>`));
    if (!a.voice_number) {
      return send(reply, page("Setting up your call line", html`<h1>Setting up your call line</h1><div class="card"><p>We're getting your Profile Pilot number. We'll text you when it's ready.</p><p class="muted">This page refreshes when you reload it.</p></div>`));
    }
    const s = forwardingSteps(a.carrier, a.voice_number);
    const test = await latestForwardingTest(ctx, a.id);
    const q = fields(req.query);
    const csrf = csrfToken(ctx, a.id, a.session_version);
    const status =
      q.test === "limit"
        ? html`<p class="error">That's the most test calls for today. Try again tomorrow.</p>`
        : q.test === "error" || test?.status === "error"
          ? html`<p class="error">We couldn't place the test call just now. Try again in a few minutes.</p>`
          : a.forwarding_verified_at
        ? html`<p><strong>Forwarding works.</strong> Missed calls reach you as a text within a minute.</p>`
        : test?.status === "calling"
          ? html`<p><strong>Calling you now.</strong> Don't answer. Let it ring until it stops, then reload this page.</p>`
          : test?.status === "answered"
            ? html`<p class="error">Your phone or voicemail picked up the test call. If you didn't answer it, forwarding isn't on yet: we've texted you what to try. If you did, try again and let it ring.</p>`
            : test?.status === "failed"
              ? html`<p class="error">The test call didn't reach us. We texted you what to try.</p>`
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
${s.dial.length ? html`<ul class="log">${s.dial.map((d) => html`<li><strong>${d.code}</strong> then Call<br><span class="muted">${d.what}</span></li>`)}</ul>` : ""}
${s.turnOff ? html`<p class="muted">To turn it off later, dial ${s.turnOff}.</p>` : ""}
${s.tips.map((t) => html`<p class="muted">${t}</p>`)}
<h2>2. Test it</h2>
<p class="muted">The call comes from ${displayPhone(ctx.config.CALLS_TEST_FROM_NUMBER ?? "")} and rings ${displayPhone(a.mobile)}. If customers call a different number, dial the code on that phone or line instead. This test can't check it, so ask someone to ring it and let it go unanswered.</p>
${status}
<form method="post" action="/calls/test"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Place a test call</button></form>
</div>
<p class="muted">Callers hear a short greeting and three questions. The greeting starts by saying the call is recorded, and that an automated system writes the message down. We text and email you their name, the job and how urgent it is. We never text your callers.</p>
<p class="muted"><a href="/history">Back to your history</a></p>`,
      ),
    );
  });

  app.post("/calls/test", async (req, reply) => {
    if (!callsEnabled(ctx)) return reply.code(404).send("Not found");
    const a = await current(req);
    const b = fields(req.body);
    if (!a || !checkCsrf(ctx, a.id, a.session_version, b.csrf)) return reply.redirect("/login");
    if (a.plan !== "calls" || !a.voice_number) return reply.redirect("/calls/setup");
    // Each test is a real outbound call we pay for: a few a day is plenty.
    if (await hitRateLimit(ctx, `calls_test:${a.id}`, 6, 24 * 3600_000)) return reply.redirect("/calls/setup?test=limit");
    try {
      await startForwardingTest(ctx, a);
    } catch (e) {
      ctx.log.warn("forwarding test call failed to start", { accountId: a.id, error: (e as Error).message });
      return reply.redirect("/calls/setup?test=error");
    }
    return reply.redirect("/calls/setup");
  });

  // The owner corrects the carrier we looked up (or picks one when the lookup found none): the codes,
  // the test-call fix and the turn-off code all follow it.
  app.post("/calls/carrier", async (req, reply) => {
    if (!callsEnabled(ctx)) return reply.code(404).send("Not found");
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
