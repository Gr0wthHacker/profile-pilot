import type { FastifyRequest } from "fastify";
import type { AppContext } from "../context.js";
import { formatUsPhone } from "../lib/phone.js";
import { firstName } from "../services/accounts.js";
import type { Invite, InviteState } from "../services/invites.js";
import type { SiteFacts } from "./site/content.js";
import { plainPage } from "./site/pages.js";
import { siteFacts } from "./site/routes.js";
import { html } from "./views.js";

/** The public side of a personal invite: the sign-up form with the details filled in and the longer trial stated everywhere on it. */

export function invitedFacts(ctx: AppContext, i: Invite): SiteFacts {
  return { ...siteFacts(ctx), trialDays: i.free_days, invited: { token: i.token, name: i.first_name ? firstName(i.first_name) : undefined } };
}

/** What the form starts with. The texting box is never ticked for them. */
export const invitedValues = (i: Invite): Record<string, string | undefined> => ({
  owner_name: i.first_name ?? "",
  business_name: i.business_name ?? "",
  mobile: i.mobile ? formatUsPhone(i.mobile) : "",
  email: i.email ?? "",
});

/**
 * Whether a person's browser opened the page, as far as a request can tell. Messaging apps fetch a link to show a
 * preview (an iPhone does it as "facebookexternalhit" and "Twitterbot"), and mail scanners fetch it to check it.
 * Every current browser says it is loading a page with Sec-Fetch-Dest. A scanner that drives a real browser still
 * passes, so the console calls this a guess. Nothing but the word "opened" depends on it.
 */
export function looksLikeAPerson(req: FastifyRequest): boolean {
  const ua = String(req.headers["user-agent"] ?? "");
  return req.method === "GET" && req.headers["sec-fetch-dest"] === "document" && req.headers["sec-purpose"] === undefined && !/bot\b|bot\/|crawl|spider|preview|externalhit|facebot|whatsapp|slack|discord|telegram|skype|headless|scan|fetch|python|curl|wget|okhttp|google-pagerenderer/i.test(ua);
}

export function inviteOverPage(ctx: AppContext, state: Exclude<InviteState, "open">): string {
  const f = siteFacts(ctx);
  const ask = html`<a href="mailto:${f.supportEmail}">${f.supportEmail}</a>`;
  return state === "used"
    ? plainPage(f, "/start", "That invite has been used", "This invite link has already been used.", html`<h1>That invite has been used</h1><p class="lead">Each invite works for one person. If that was you, sign in and carry on where you left off.</p><p><a class="btn" href="/login">Email me a sign-in link</a></p><p>Not you, or need another one? Ask whoever sent it to you, or write to ${ask}.</p>`, true)
    : plainPage(f, "/start", "That invite has ended", "This invite link has ended.", html`<h1>That invite has ended</h1><p class="lead">Ask whoever sent it to you for a new one, or write to ${ask}.</p>${f.inviteOnly ? "" : html`<p>You can also sign up without it and get our usual ${f.trialDays} days free.</p><p><a class="btn" href="/start">Start free trial</a></p>`}`, true);
}
