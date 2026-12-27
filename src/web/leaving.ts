import type { FastifyInstance, FastifyReply } from "fastify";
import type { AppContext } from "../context.js";
import { LEAVING_REASONS, leavingAccount, MAX_LEAVING_WORDS, saveLeaving } from "../services/feedback.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { fields } from "./session.js";
import { errorPage, type Html, html, page } from "./views.js";

/** One optional question for someone who has left: under "You're cancelled", and behind the link in the closing email. */
export function leavingForm(token: string, error?: string): Html {
  return html`<form class="card" method="post" action="/leaving"><input type="hidden" name="t" value="${token}">
${error ? html`<p class="error" role="alert">${error}</p>` : ""}
<fieldset><legend>One question, if you like: why did you leave?</legend>
${Object.entries(LEAVING_REASONS).map(([k, label]) => html`<label class="check"><input type="radio" name="reason" value="${k}"> ${label}</label>`)}</fieldset>
<label for="words">Anything else? (Optional.)</label><input id="words" name="words" type="text" maxlength="${MAX_LEAVING_WORDS}" autocomplete="off">
<button class="btn btn-quiet" type="submit">Send</button>
<p class="muted">You're already cancelled, whether or not you answer. A person reads this, and we delete what you write after a year.</p></form>`;
}

export function registerLeaving(app: FastifyInstance, ctx: AppContext, send: (reply: FastifyReply, body: string, code?: number) => FastifyReply): void {
  const expired = (reply: FastifyReply) => send(reply, errorPage("That link has run out. You're cancelled all the same, and there's nothing you need to do."), 400);

  app.get("/leaving", async (req, reply) => {
    const t = fields(req.query).t;
    if (!t || !(await leavingAccount(ctx, t))) return expired(reply);
    return send(reply, page("Why did you leave?", html`<h1>Your account is cancelled</h1>${leavingForm(t)}`));
  });

  app.post("/leaving", async (req, reply) => {
    const b = fields(req.body);
    const a = await leavingAccount(ctx, b.t);
    if (!a) return expired(reply);
    if (await hitRateLimit(ctx, `leaving:${a.id}`, 10, 3600_000)) return send(reply, errorPage("We've got your answer. Thank you."), 429);
    if (!(await saveLeaving(ctx, a.id, b.reason, b.words))) return send(reply, page("Why did you leave?", leavingForm(b.t!, "Pick one, or write a line. Or just close this page.")), 400);
    return send(reply, page("Thank you", html`<h1>Thank you</h1><div class="card"><p>That helps. There's nothing else you need to do.</p></div>`));
  });
}
