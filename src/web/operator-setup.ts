import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../context.js";
import { count, type Finding, type Status, summary } from "../preflight/index.js";
import { when } from "../services/operator.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { GIVE_UP_MS, lastSetupChecks, requestSetupCheck } from "../services/setup-check.js";
import { fields } from "./session.js";
import { type Html, html } from "./views.js";

/** The console's own helpers, handed in by operator.ts. */
type Console<Op> = {
  operator: (req: FastifyRequest, reply: FastifyReply) => Promise<Op | null>;
  operatorPost: (req: FastifyRequest, reply: FastifyReply) => Promise<Op | null>;
  show: (op: Op, title: string, body: Html) => string;
  send: (reply: FastifyReply, body: string, code?: number) => FastifyReply;
  csrf: (op: Op) => string;
};

const GROUPS: Array<[Status, string]> = [
  ["fix", "Needs fixing"],
  ["todo", "Still to set up"],
  ["look", "Look at these yourself"],
];

/** /ops/setup: the last setup check, and a button that runs it again on the worker. */
export function registerSetupPage<Op extends { email: string }>(ops: FastifyInstance, ctx: AppContext, c: Console<Op>): void {
  ops.get("/ops/setup", async (req, reply) => {
    const op = await c.operator(req, reply);
    if (!op) return reply;
    const { running, done } = await lastSetupChecks(ctx);
    const late = running && ctx.clock.now().getTime() - running.requested_at.getTime() >= GIVE_UP_MS;
    // The console has no scripts: the browser is told to look again by itself.
    if (running && !late) reply.header("refresh", "5");
    return c.send(
      reply,
      c.show(
        op,
        "Setup",
        html`<h1>Setup check</h1><p class="muted">Compares every setting and supplier account with what the app needs. It only reads: nothing is texted, emailed, charged or changed. (It saves one small test file in each storage bucket and deletes it.)</p>
${late ? html`<div class="card banner"><p class="error">The worker never answered.</p><p>It looks stopped. Open the worker service at the host and read its last log lines. The same check runs without it, in the web service's shell: <strong>node dist/scripts/doctor.js</strong></p></div>` : ""}
${running && !late ? html`<div class="card"><p role="status">Checking. It takes up to a minute, and this page looks again by itself. <a href="/ops/setup">Look now</a></p></div>` : button(c.csrf(op))}
${done?.findings ? result(done.findings, done.finished_at!, done.options.stage) : ""}`,
      ),
    );
  });

  ops.post("/ops/setup", async (req, reply) => {
    const op = await c.operatorPost(req, reply);
    if (!op) return reply;
    if (await hitRateLimit(ctx, "ops_setup", 30, 3600_000)) return c.send(reply, c.show(op, "Setup", html`<h1>Setup check</h1><div class="card"><p class="error" role="alert">That was the 30th in an hour. Try again later.</p></div>`), 429);
    const b = fields(req.body);
    const header = ctx.config.CLIENT_IP_HEADER?.toLowerCase() ?? null;
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").filter((x) => x.trim()).length;
    await requestSetupCheck(ctx, op.email, {
      stage: b.stage === "launch" ? "launch" : "setup",
      askAi: b.ai === "on",
      address: { header, headerPresent: Boolean(header && req.headers[header]), forwarded, hops: ctx.config.TRUST_PROXY_HOPS },
    });
    return reply.redirect("/ops/setup", 303);
  });
}

const button = (csrf: string): Html => html`<form class="card" method="post" action="/ops/setup"><input type="hidden" name="csrf" value="${csrf}">
<label for="stage">Where are you?</label><select id="stage" name="stage"><option value="setup">Still setting up: test keys and missing accounts are fine</option><option value="launch">About to open: everything must be there and live</option></select>
<label for="ai"><input id="ai" name="ai" type="checkbox" style="width:auto"> Also ask the AI for one word (costs a fraction of a cent)</label>
<button type="submit">Run the check</button></form>`;

function result(f: Finding[], at: Date, stage: string): Html {
  const line = (x: Finding) => html`<li><strong>${x.area}: ${x.name}</strong><div class="body">${x.text}</div>${x.act ? html`<div class="body"><strong>Do this:</strong> ${x.act}</div>` : ""}</li>`;
  return html`<h2>${count(f, "fix") ? html`<span class="error">${summary(f)}</span>` : summary(f)}</h2><p class="muted">Checked ${when(at)} Eastern, ${stage === "launch" ? "as for opening day" : "as for a setup under way"}, with the worker's settings.</p>
${GROUPS.map(([status, title]) => (count(f, status) ? html`<h2>${title}</h2><div class="card${status === "fix" ? " banner" : ""}"><ul>${f.filter((x) => x.status === status).map(line)}</ul></div>` : ""))}
<h2>Fine</h2><div class="card"><ul>${f.filter((x) => x.status === "ok").map((x) => html`<li><strong>${x.area}: ${x.name}</strong> <span class="muted">${x.text}</span></li>`)}</ul></div>`;
}
