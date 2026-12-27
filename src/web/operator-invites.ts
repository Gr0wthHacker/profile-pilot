import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../context.js";
import { formatUsPhone } from "../lib/phone.js";
import { cancelInvite, createInvite, defaultFreeDays, inviteCounts, inviteMessage, type InviteRow, inviteWarnings, listInvites, MAX_NOTE, minFreeDays } from "../services/invite-console.js";
import { INVITE_MAX_FREE_DAYS, INVITE_OPEN_DAYS, inviteLastDay } from "../services/invites.js";
import { isUuid, type Outcome, scrub, when } from "../services/operator.js";
import { sendLinks } from "../services/setup-help.js";
import { fields } from "./session.js";
import { type Html, html } from "./views.js";

type Operator = { email: string; issued: number };
type Tools = {
  operator: (req: FastifyRequest, reply: FastifyReply) => Promise<Operator | null>;
  operatorPost: (req: FastifyRequest, reply: FastifyReply) => Promise<Operator | null>;
  show: (op: Operator, title: string, body: Html) => string;
  csrf: (op: Operator) => string;
  send: (reply: FastifyReply, body: string, code?: number) => FastifyReply;
  missing: (op: Operator, reply: FastifyReply, what: string) => FastifyReply;
};

/** Words to copy, with links that open them in the operator's own apps. The console has no scripts, so there is no copy button: tap the box and select all. */
export function wordsToSend(words: string, to: { mobile?: string | null; email?: string | null }, subject: string, label: string): Html {
  const l = sendLinks(to, words, subject);
  return html`<textarea readonly rows="${Math.min(12, 2 + Math.ceil(words.length / 60))}" aria-label="${label}">${words}</textarea>${l.sms || l.mailto ? html`<div class="actions">${l.sms ? html`<a class="btn quiet" href="${l.sms}">Open in my texts</a>` : ""}${l.mailto ? html`<a class="btn quiet" href="${l.mailto}">Open in my email</a>` : ""}</div>` : ""}`;
}

const title = (i: InviteRow): string => i.account_name ?? i.business_name ?? "Details deleted";

/** /ops/invites: make a personal invite, copy the message, see how each one is going. */
export function registerInvites(ops: FastifyInstance, ctx: AppContext, { operator, operatorPost, show, csrf, send, missing }: Tools): void {
  const field = (op: Operator) => html`<input type="hidden" name="csrf" value="${csrf(op)}">`;

  const listPage = async (op: Operator, v: Record<string, string | undefined> = {}, error?: string) => {
    const rows = await listInvites(ctx);
    const counts = inviteCounts(rows);
    return show(
      op,
      "Invites",
      html`<h1>Invites</h1><p class="muted">A link for one person, with a longer free trial. It works while sign-up is closed. You send it yourself: the app never writes to someone who hasn't signed up.</p>
<form class="card" method="post" action="/ops/invites">${field(op)}
${error ? html`<p class="error" role="alert">${error}</p>` : ""}
<label for="first_name">First name</label><input id="first_name" name="first_name" type="text" required maxlength="80" autocomplete="off" value="${v.first_name ?? ""}">
<label for="business_name">Business name</label><input id="business_name" name="business_name" type="text" required maxlength="80" autocomplete="off" value="${v.business_name ?? ""}">
<label for="mobile">Mobile (optional)</label><input id="mobile" name="mobile" type="tel" maxlength="40" autocomplete="off" value="${v.mobile ?? ""}">
<label for="email">Email (optional)</label><input id="email" name="email" type="text" inputmode="email" maxlength="254" autocomplete="off" value="${v.email ?? ""}">
<label for="days">Free days (${minFreeDays(ctx)} to ${INVITE_MAX_FREE_DAYS})</label><input id="days" name="days" type="number" inputmode="numeric" min="${minFreeDays(ctx)}" max="${INVITE_MAX_FREE_DAYS}" required value="${v.days ?? defaultFreeDays(ctx)}">
<label for="note">Private note (optional)</label><input id="note" name="note" type="text" maxlength="${MAX_NOTE}" autocomplete="off" value="${v.note ?? ""}">
<p class="muted">Whoever opens the link sees the name, mobile and email filled in, never the note. All of it is deleted here once their trial starts, or if the invite ends unused after ${INVITE_OPEN_DAYS} days.</p>
<button type="submit">Make the invite</button></form>
<h2>Sent and used</h2>${counts ? html`<p class="muted">${counts}</p>` : ""}<div class="card">${
        rows.length
          ? html`<ul>${rows.map((i) => html`<li><a href="/ops/invites/${i.id}"><strong>${title(i)}</strong></a>${i.first_name ? html` <span class="muted">${i.first_name}</span>` : ""}<br><span class="muted">${i.status}. ${i.free_days} free days, made ${when(i.created_at)}</span>${i.note ? html`<div class="body">${scrub(i.note)}</div>` : ""}</li>`)}</ul>`
          : html`<p>None yet.</p>`
      }</div>`,
    );
  };

  async function invitePage(op: Operator, i: InviteRow, said?: Outcome): Promise<string> {
    const open = i.phase === "not_opened" || i.phase === "opened";
    const row = (k: string, v: unknown) => html`<li class="row"><span class="muted">${k}</span><span>${v}</span></li>`;
    return show(
      op,
      title(i),
      html`<h1>${title(i)}</h1><p class="muted">${i.status}</p>
${said ? html`<div class="card"><p ${said.ok ? html`role="status"` : html`class="error" role="alert"`}>${said.message}</p></div>` : ""}
${open ? (await inviteWarnings(ctx, i)).map((w) => html`<div class="card banner"><p>${w}</p></div>`) : ""}
${i.account_id ? html`<p><a class="btn" href="/ops/customers/${i.account_id}">Open their page</a></p>` : ""}
${open ? html`<h2>Message to send</h2><div class="card">${wordsToSend(inviteMessage(ctx, i), i, "Your Profile Pilot invite", "Message to send")}<p class="muted">The same link each time, so you can send it again. It stops working once they've signed up.</p></div>` : ""}
<h2>Details</h2><div class="card"><ul>
${i.first_name ? row("First name", i.first_name) : ""}${i.mobile ? row("Mobile", formatUsPhone(i.mobile)) : ""}${i.email ? row("Email", i.email) : ""}${i.note ? row("Note", scrub(i.note)) : ""}
${row("Free days", i.free_days)}${row("Made", `${when(i.created_at)} by ${i.created_by}`)}
${row("Opened", i.opened_at ? `${when(i.opened_at)} (a mail scanner can set this off)` : "Not that we can tell")}
${i.signed_up_at && i.account_id ? row("Signed up", when(i.signed_up_at)) : ""}${open ? row("Works until", inviteLastDay(i)) : ""}</ul></div>
${open ? html`<form class="card" method="post" action="/ops/invites/${i.id}/withdraw">${field(op)}<p>Withdrawing stops the link and deletes these details. They aren't told.</p><button class="quiet" type="submit">Withdraw it</button></form>` : ""}
<p><a href="/ops/invites">All invites</a></p>`,
    );
  }
  const one = async (req: FastifyRequest): Promise<InviteRow | null> => {
    const id = (req.params as { id: string }).id;
    return isUuid(id) ? ((await listInvites(ctx, id))[0] ?? null) : null;
  };

  ops.get("/ops/invites", async (req, reply) => {
    const op = await operator(req, reply);
    return op ? send(reply, await listPage(op)) : reply;
  });

  ops.post("/ops/invites", async (req, reply) => {
    const op = await operatorPost(req, reply);
    if (!op) return reply;
    const b = fields(req.body);
    const r = await createInvite(ctx, op.email, { firstName: b.first_name ?? "", businessName: b.business_name ?? "", mobile: b.mobile, email: b.email, days: b.days, note: b.note });
    return r.id ? reply.redirect(`/ops/invites/${r.id}`, 303) : send(reply, await listPage(op, b, r.message), 400);
  });

  ops.get("/ops/invites/:id", async (req, reply) => {
    const op = await operator(req, reply);
    if (!op) return reply;
    const i = await one(req);
    return i ? send(reply, await invitePage(op, i)) : missing(op, reply, "There is no such invite. Unused ones are removed 90 days after they end.");
  });

  ops.post("/ops/invites/:id/withdraw", async (req, reply) => {
    const op = await operatorPost(req, reply);
    if (!op) return reply;
    const i = await one(req);
    if (!i) return missing(op, reply, "There is no such invite.");
    const r = await cancelInvite(ctx, op.email, i.id);
    return send(reply, await invitePage(op, (await one(req)) ?? i, r), r.ok ? 200 : 400);
  });
}
