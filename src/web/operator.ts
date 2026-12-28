import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { GoogleTokens } from "../adapters/types.js";
import { type AppContext, signedByUs } from "../context.js";
import { hmac, randomToken } from "../lib/crypto.js";
import { formatUsPhone } from "../lib/phone.js";
import { DAY, localTime } from "../lib/time.js";
import { type Account, businessName, getAccount } from "../services/accounts.js";
import {
  ACTION_NAMES,
  ACTIONS,
  type Action,
  audit,
  blockers,
  failedJobs,
  FIND_LIMIT,
  findCustomers,
  getJob,
  headline,
  isAction,
  isState,
  isUuid,
  jobAccount,
  jobLabel,
  MAX_REASON,
  MAX_TRIAL_EXTENSION_DAYS,
  MIN_REASON,
  needsYou,
  type Outcome,
  overview,
  recentAudit,
  retryJob,
  retryProblem,
  runAction,
  scrub,
  scrubError,
  sendNotice,
  shortList,
  type State,
  STATES,
  stateOf,
  testNotice,
  timeline,
  unavailable,
  when,
  whyNotDelivered,
  writeNotice,
} from "../services/operator.js";
import { firstPayment, refundWords } from "../services/refunds.js";
import { backupHealth, copyLine } from "../services/backup.js";
import { announcementEmail, AUDIENCES, confirmWords, earliestDay, getAnnouncement, listAnnouncements, NOTICE_DAYS, people, progress, sendProblem, waitingFor } from "../services/announcements.js";
import { repeatTrial } from "../services/repeat-trial.js";
import { reasonCounts, reasonLabel, recentFeedback } from "../services/feedback.js";
import { inviteCounts, listInvites } from "../services/invite-console.js";
import { setupMessage, stuckInSetup } from "../services/setup-help.js";
import { registerInvites, wordsToSend } from "./operator-invites.js";
import { cancelsUnfinished } from "../services/unfinished.js";
import { WORKER_SILENT, workerHealth } from "../services/health.js";
import { pendingMobileLabel } from "../services/details.js";
import { emailIsDead } from "../services/delivery.js";
import { hitRateLimit } from "../services/ratelimit.js";
import { registerSetupPage } from "./operator-setup.js";
import { cookieName, fields, startOAuthBinding } from "./session.js";
import { esc, type Html, html } from "./views.js";

/**
 * The private console at /ops, for the person running Profile Pilot. Sign-in is Google, limited to
 * OPERATOR_EMAILS; with that unset none of these routes exist. Its session has nothing to do with a
 * customer's: another cookie, another signing purpose, 12 hours, and never sent from another site.
 */

export const OPS_SESSION_MS = 12 * 3600_000;
/** "Rivera Plumbing: card payment failed": the name in bold, so a list of twenty can be read down its left side. */
function nameFirst(text: string): Html {
  const m = /^([^:"]{2,80}): ([\s\S]+)$/.exec(text);
  return m ? html`<strong>${m[1]}</strong>: ${m[2]}` : html`${text}`;
}

/** On the overview; the rest is one tap away, so a busy week of sign-ups doesn't push the numbers off a phone's screen. */
const STUCK_SHOWN = 8;
/** The scheduler ticks every 5 minutes. Quiet for this long means it is stuck behind other work. */
const TICK_LATE_MS = 15 * 60_000;

type Body = ReturnType<typeof fields>;
type Operator = { email: string; issued: number };

// ---------- Session ----------

const secure = (ctx: AppContext) => ctx.config.PUBLIC_BASE_URL.startsWith("https://");
const cookieOptions = (ctx: AppContext, sameSite: "strict" | "lax" = "strict") => ({ path: "/", httpOnly: true, sameSite, secure: secure(ctx) }) as const; // the __Host- prefix needs exactly this path

/** email.issued.signature. The email is checked against OPERATOR_EMAILS on every request, so taking someone off the list signs them out. */
function setOperatorSession(ctx: AppContext, reply: FastifyReply, email: string): void {
  const value = `${Buffer.from(email).toString("base64url")}.${ctx.clock.now().getTime()}`;
  reply.setCookie(cookieName(ctx, "ops"), `${value}.${hmac(ctx.sessionSecret, `ops_session:${value}`)}`, { ...cookieOptions(ctx), maxAge: OPS_SESSION_MS / 1000 });
}

async function readOperator(ctx: AppContext, req: FastifyRequest): Promise<Operator | null> {
  const [who, at, sig, extra] = (req.cookies[cookieName(ctx, "ops")] ?? "").split(".");
  if (!who || !at || !sig || extra !== undefined || !/^\d+$/.test(at)) return null;
  if (!signedByUs(ctx, `ops_session:${who}.${at}`, sig)) return null;
  const email = Buffer.from(who, "base64url").toString("utf8");
  const issued = Number(at);
  const now = ctx.clock.now().getTime();
  if (issued > now || now - issued >= OPS_SESSION_MS || !ctx.config.operatorEmails.includes(email)) return null;
  // Signing out ends every session made before it, on every device.
  const out = await ctx.db.query(`SELECT 1 FROM operator_audit WHERE action = 'signed_out' AND operator = $1 AND at >= $2 LIMIT 1`, [email, new Date(issued)]);
  return out.rowCount ? null : { email, issued };
}

const csrfText = (op: Operator): string => `ops_csrf:${op.email}:${op.issued}`;
const csrfFor = (ctx: AppContext, op: Operator): string => hmac(ctx.sessionSecret, csrfText(op));

/** Pages a sign-in may return to. Anything else goes to the overview, so the cookie can't send anyone off the site. */
const NEXT = /^\/ops\/(?:jobs(?:\/[0-9a-f-]{36}\/retry)?|audit|setup|(?:notices|invites)(?:\/[0-9a-f-]{36})?|customers(?:\/[0-9a-f-]{36}(?:\/[a-z-]{4,20})?)?)$/;

/**
 * The end of an operator's Google sign-in, called by the shared /auth/google/callback once the state and the
 * browser have been checked. The tokens are dropped: only who signed in matters.
 */
export async function finishOperatorSignIn(ctx: AppContext, req: FastifyRequest, reply: FastifyReply, id: GoogleTokens["idToken"]): Promise<FastifyReply> {
  privateHeaders(reply);
  const email = id?.email?.toLowerCase();
  if (!email || id?.emailVerified !== true || !ctx.config.operatorEmails.includes(email)) {
    ctx.log.warn("operator sign-in refused", { verified: id?.emailVerified === true });
    return send(reply, opsPage("Not allowed", html`<h1>Not allowed</h1><div class="card"><p class="error" role="alert">That Google account can't open this page.</p><p>If you have another one, use that. If this one should work, its address has to be in OPERATOR_EMAILS at the host, on the web service, spelled the same.</p><a class="btn" href="/ops/login">Use another account</a></div>`), 403);
  }
  const next = req.cookies[cookieName(ctx, "ops_next")] ?? "";
  reply.clearCookie(cookieName(ctx, "ops_next"), cookieOptions(ctx, "lax"));
  setOperatorSession(ctx, reply, email);
  await audit(ctx, { operator: email, action: "signed_in" });
  // Not a redirect: this request came from Google's site, and a browser leaves a SameSite=Strict cookie out of
  // every redirect that follows from one. A page that moves on by itself starts a request of our own.
  return send(reply, onwardPage(NEXT.test(next) ? next : "/ops"));
}

function onwardPage(to: string): string {
  return opsPage("Opening", html`<p>Opening the console. <a href="${to}">Continue</a></p>`, { refresh: to });
}

// ---------- Page shell ----------

const CSS = `
:root{--bg:#f6f7f8;--card:#fff;--text:#1a1c1e;--muted:#62676d;--line:#dfe3e6;--field:#7d828e;--accent:#1d5fa8;--accent-text:#fff;--warn:#a3380f}
@media (prefers-color-scheme:dark){:root{--bg:#131415;--card:#1d1f21;--text:#eceded;--muted:#a2a8ad;--line:#34383b;--accent:#7db3ec;--accent-text:#0c1a29;--warn:#f2a27c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow-wrap:anywhere}
main,nav{max-width:860px;margin:0 auto;padding:0 16px}main{padding-bottom:48px}nav{display:flex;flex-wrap:wrap;gap:4px 18px;padding-top:14px;align-items:center}nav form{margin-left:auto}
h1{font-size:1.5rem;margin:.7em 0 .3em}h2{font-size:1.1rem;margin:1.5em 0 .4em}p{margin:.5em 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:12px 0}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}.tiles .card{margin:0}.big{font-size:1.45rem;font-weight:650;line-height:1.2}
.muted{color:var(--muted);font-size:.92rem}.error,.warn{color:var(--warn);font-weight:600}
ul{list-style:none;padding:0;margin:0}li{border-top:1px solid var(--line);padding:9px 0}li:first-child{border-top:0}li.row{display:flex;justify-content:space-between;gap:12px}
/* On a phone a long value must wrap by itself, not squeeze the name beside it down to a letter a line. */
li.row>:first-child{overflow-wrap:break-word}li.row>:last-child{text-align:right}
.body{white-space:pre-wrap;margin:2px 0}
label{display:block;font-weight:600;margin:12px 0 4px}input,select,textarea{width:100%;font-family:inherit;padding:11px;border:1px solid var(--field);border-radius:8px;background:var(--bg);color:var(--text);font-size:16px}
button,.btn{display:inline-block;background:var(--accent);color:var(--accent-text);border:0;border-radius:8px;padding:10px 16px;font-size:16px;font-weight:600;text-decoration:none;cursor:pointer;margin-top:12px}
.quiet{background:transparent;color:var(--text);border:1px solid var(--line)}nav button{margin:0;padding:5px 10px;font-size:.9rem}a{color:var(--accent)}a.btn{color:var(--accent-text)}a.quiet{color:var(--text)}
a.line{display:block;color:var(--text);text-decoration:none}a.line::after{content:"\\00a0\\203A";color:var(--accent);font-weight:700}a.line:hover{text-decoration:underline}a.danger{color:var(--warn)}
summary{cursor:pointer;padding:4px 0}
.actions{display:flex;flex-wrap:wrap;gap:0 10px}.banner{border-left:4px solid var(--warn)}:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
`;

function opsPage(title: string, body: Html, opts: { nav?: Html; refresh?: string } = {}): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">${
    opts.refresh ? `<meta http-equiv="refresh" content="0;url=${esc(opts.refresh)}">` : ""
  }<title>${esc(title)} · Operator</title><style>${CSS}</style></head><body>${opts.nav?.value ?? ""}<main>${body.value}</main></body></html>`;
}

function privateHeaders(reply: FastifyReply): void {
  reply.header("x-robots-tag", "noindex, nofollow, noarchive");
  reply.header("cache-control", "no-store");
}

const send = (reply: FastifyReply, body: string, code = 200) => reply.code(code).type("text/html; charset=utf-8").send(body);

const usd = (n: number): string => `$${n.toFixed(2)}`;
const s = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function howLong(seconds: number): string {
  if (seconds < 90) return s(Math.max(0, Math.round(seconds)), "second");
  if (seconds < 5400) return s(Math.round(seconds / 60), "minute");
  if (seconds < 2 * 86400) return s(Math.round(seconds / 3600), "hour");
  return s(Math.round(seconds / 86400), "day");
}

function minutes(m: { average: number | null; typical: number | null; n: number }): string {
  if (!m.n || m.average === null) return "no data";
  const f = (v: number) => (v < 10 ? v.toFixed(1) : String(Math.round(v)));
  return `${f(m.average)} min average, ${f(m.typical ?? m.average)} typical`;
}

// ---------- Routes ----------

/** What each action does and doesn't do, shown before it is confirmed. */
function consequences(ctx: AppContext, a: Account, action: Action): Html {
  switch (action) {
    case "note":
      return html`<p>Kept on their page and in the log for two years. Owners never see it. Write one when you have dealt with something they asked (a refund, a question, how it's going): that takes it off the "Needs you" list. No card numbers or passwords, please: a note can't be changed later.</p>`;
    case "resend-setup":
      return html`<p>Texts them the same "Reply YES" message they got at setup. It counts toward their three a day.</p>`;
    case "sign-in-email":
      return html`<p>Emails ${a.email} a link that signs them in. It works once, for one hour.</p>`;
    case "clear-dispute":
      return html`<p>Drafts and posts start again. The dispute itself isn't touched: check in Stripe that it is over first. They aren't texted about this.</p>`;
    case "extend-trial":
      return html`<p>The trial ends ${when(a.trial_ends_at)} now. ${a.status === "pending" && cancelsUnfinished(ctx) ? "They get that much longer to finish setting up, with new reminders 7 and 2 days before the new date. If they still haven't, the trial is cancelled and they aren't charged." : "Stripe charges the card on the new date instead. The usual trial ending text goes two days before it."}</p>`;
    case "allow-trial":
      return html`<p>This business had a free trial on an earlier account, so setup waits for them to start paying, say they took it over, or leave. This lets the trial they have now carry on to its end.</p>`;
    case "hold":
      return html`<p>Nothing more is drafted or posted, and missed calls aren't taken. Stripe keeps charging them. They aren't texted about this, but a text they send gets a reply that the account is on hold.</p>`;
    case "unhold":
      return html`<p>Drafts and posts start again, and reviews from the last two weeks are picked up.</p>`;
    case "close":
      return html`<p class="error">This can't be undone.</p><p>It cancels their Stripe subscription, removes our access to their Google profile and deletes their photos, texts and drafts, all within minutes. What is already on Google stays. Refunds are made in Stripe, before or after.</p>`;
  }
}

export function registerOperator(app: FastifyInstance, ctx: AppContext): void {
  if (!ctx.config.operatorEmails.length) return; // no such pages

  // Its own scope, so these headers apply to the console and nothing else.
  void app.register(async (ops) => {
    ops.addHook("onSend", async (_req, reply) => {
      privateHeaders(reply);
      // Stricter than the rest of the site: the console has no scripts at all, so nothing a customer typed can run.
      reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    });

    /** The signed-in operator, or null after answering the request. */
    async function operator(req: FastifyRequest, reply: FastifyReply): Promise<Operator | null> {
      const op = await readOperator(ctx, req);
      if (op) return op;
      const path = req.url.split("?")[0]!;
      // Opened from an email or a chat: the browser held the Strict cookie back. Ask again from our own page, once.
      if (req.method === "GET" && req.headers["sec-fetch-site"] === "cross-site") {
        void send(reply, onwardPage(NEXT.test(path) ? path : "/ops"));
        return null;
      }
      // After a press that came too late: the page it was on, where there is one to go back to.
      const back = req.method === "GET" ? path : path.replace(/\/(?:withdraw|edit|test|send)$/, "");
      const next = NEXT.test(back) ? `?next=${encodeURIComponent(back)}` : "";
      const late = req.method === "GET" || path === "/ops/logout" ? "" : html`<p class="error" role="alert">You were signed out, so nothing was done. Sign in and press it again. What you typed is still there if you go back in your browser.</p>`;
      void send(reply, opsPage("Sign in", html`<h1>Operator console</h1><div class="card">${late}<p>Sign in with the Google account you run Profile Pilot from.</p><a class="btn" href="/ops/login${next}">Sign in with Google</a></div>`), 401);
      return null;
    }

    /** For a POST: the operator, with a token from a page of this very session. */
    async function operatorPost(req: FastifyRequest, reply: FastifyReply): Promise<Operator | null> {
      const op = await operator(req, reply);
      if (!op) return null;
      const token = fields(req.body).csrf;
      if (token !== undefined && signedByUs(ctx, csrfText(op), token)) return op;
      void send(reply, show(op, "Try again", html`<h1>Try again</h1><div class="card"><p class="error" role="alert">That page had expired, so nothing was done. Open it again.</p></div>`), 403);
      return null;
    }

    const show = (op: Operator, title: string, body: Html): string =>
      opsPage(title, body, {
        nav: html`<nav><a href="/ops">Overview</a><a href="/ops/customers">Customers</a><a href="/ops/invites">Invites</a><a href="/ops/jobs">Failed jobs</a><a href="/ops/notices">Notices</a><a href="/ops/setup">Setup</a><a href="/ops/audit">Log</a><form method="post" action="/ops/logout"><input type="hidden" name="csrf" value="${csrfFor(ctx, op)}"><button class="quiet" type="submit">Sign out</button></form></nav>`,
      });
    const missing = (op: Operator, reply: FastifyReply, what: string) => send(reply, show(op, "Not found", html`<h1>Not found</h1><div class="card"><p>${what}</p></div>`), 404);

    registerInvites(ops, ctx, { operator, operatorPost, show, csrf: (op) => csrfFor(ctx, op), send, missing });

    ops.get("/ops/login", async (req, reply) => {
      if (await hitRateLimit(ctx, `ops_login:ip:${req.ip}`, 20, 3600_000)) return send(reply, opsPage("Try later", html`<h1>Too many sign-in attempts</h1><p>Try again in an hour.</p>`), 429);
      const next = fields(req.query).next ?? "";
      if (NEXT.test(next)) reply.setCookie(cookieName(ctx, "ops_next"), next, { ...cookieOptions(ctx, "lax"), maxAge: 600 });
      const state = randomToken();
      const browserHash = startOAuthBinding(ctx, reply);
      await ctx.db.query(`INSERT INTO oauth_states (state, purpose, created_at, browser_hash) VALUES ($1, 'operator', $2, $3)`, [state, ctx.clock.now(), browserHash]);
      return reply.redirect(ctx.adapters.google.authUrl({ state, redirectUri: `${ctx.config.PUBLIC_BASE_URL}/auth/google/callback`, purpose: "login" }));
    });

    ops.post("/ops/logout", async (req, reply) => {
      const op = await operatorPost(req, reply);
      if (!op) return reply;
      await audit(ctx, { operator: op.email, action: "signed_out" });
      reply.clearCookie(cookieName(ctx, "ops"), cookieOptions(ctx));
      return send(reply, opsPage("Signed out", html`<h1>Signed out</h1><div class="card"><p>You're signed out on every device.</p><a class="btn" href="/ops/login">Sign in again</a></div>`));
    });

    ops.get("/ops", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const o = await overview(ctx);
      const everything = fields(req.query).all === "1";
      const waiting = await needsYou(ctx);
      const todo = everything ? waiting : shortList(waiting);
      const health = await workerHealth(ctx);
      const copy = await backupHealth(ctx);
      const stuck = await stuckInSetup(ctx);
      const stuckShown = everything ? stuck : stuck.slice(0, STUCK_SHOWN);
      const left = await recentFeedback(ctx, "leaving", new Date(o.at.getTime() - 90 * DAY));
      const invites = inviteCounts(await listInvites(ctx));
      const down = health.problems.includes(WORKER_SILENT);
      const late = !o.lastTick || o.at.getTime() - o.lastTick.getTime() > TICK_LATE_MS;
      const failed = o.failedJobs7d.reduce((t, j) => t + j.n, 0);
      const count = (state: State) => o.states.find((x) => x.state === state)?.n ?? 0;
      return send(
        reply,
        show(
          op,
          "Overview",
          html`<h1>Overview</h1><p class="muted">${when(o.at)} Eastern</p>
${down ? html`<div class="card banner"><p class="error">The worker looks down.</p><p>${health.workerSeenSecondsAgo === null ? "It has never checked in." : `It last checked in ${howLong(health.workerSeenSecondsAgo)} ago.`} Until it runs again, nothing is texted or posted. Check the worker service at the host.</p></div>` : ""}
${!down && (late || health.problems.length) ? html`<div class="card banner"><p class="error">The worker is running but behind.</p><p>${health.problems.includes("missed-call alerts late") ? "Missed-call texts are going out late. " : ""}${o.lastTick ? `The round it does every five minutes last finished ${when(o.lastTick)}.` : "The round it does every five minutes has never finished."} See the jobs waiting below.</p></div>` : ""}
<h2>Needs you</h2><div class="card">${
            todo.length ? html`<ul>${todo.map((t) => html`<li><a class="line" href="${t.accountId ? `/ops/customers/${t.accountId}` : (t.link ?? "/ops/jobs")}">${nameFirst(scrub(t.text))}</a></li>`)}</ul>` : html`<p>Nothing. All clear.</p>`
          }</div>
${stuck.length ? html`<h2>Stuck in setup for over a day</h2><p class="muted">Open a name for words you could send them yourself. The app sends nothing.</p><div class="card"><ul>${stuckShown.map((x) => html`<li><details><summary><strong>${x.name}</strong> <span class="muted">${STATES[x.state]}, since ${when(x.since)}</span></summary>${wordsToSend(x.message, x.account, "Setting up Profile Pilot", `Message for ${x.name}`)}<p><a href="/ops/customers/${x.account.id}">Open their page</a></p></details></li>`)}</ul>${stuck.length > stuckShown.length ? html`<p><a href="/ops?all=1">Show ${stuck.length - stuckShown.length} more</a></p>` : ""}</div>` : ""}
${!o.states.some((x) => x.n) && !invites ? html`<h2>Nobody here yet</h2><div class="card"><p>1. <a href="/ops/setup">Run the setup check</a> and fix what it finds.</p><p>2. Go through one sign-up yourself, card included.</p><p>3. <a href="/ops/invites">Invite your first owner</a>.</p></div>` : ""}
${invites ? html`<h2>Invites</h2><div class="card"><p><a href="/ops/invites">${invites}</a></p></div>` : ""}
<h2>Money</h2><div class="tiles">
<div class="card"><div class="big">${usd(o.mrr)}</div><div class="muted">a month, from ${s(count("active"), "paying customer")}</div></div>
<div class="card"><div class="big">${usd(o.mrrOverdue)}</div><div class="muted">a month overdue</div></div>
<div class="card"><div class="big">${usd(o.mrrInTrial)}</div><div class="muted">a month more if every trial pays</div></div>
<div class="card"><div class="big">${o.trials90d.ended ? `${Math.round((100 * o.trials90d.paid) / o.trials90d.ended)}%` : "none yet"}</div><div class="muted">trials that paid (${o.trials90d.paid} of ${o.trials90d.ended} ended in 90 days${o.trials90d.unfinished ? `, ${o.trials90d.unfinished} never finished setup` : ""})</div></div>
<div class="card"><div class="big">${o.newCustomers30d} / ${o.lostCustomers30d}</div><div class="muted">new / lost in 30 days</div></div>
<div class="card"><div class="big">${usd(o.spend30d.perCustomer)}</div><div class="muted">estimated cost per customer in 30 days (${usd(o.spend30d.total)} in all, before card fees and hosting)</div></div>
</div>
<h2>Customers</h2><div class="card"><ul>${o.states
            .filter((x) => x.n || (x.state !== "other" && x.state !== "closed"))
            .map((x) => html`<li class="row"><a href="/ops/customers?state=${x.state}">${STATES[x.state]}</a><span>${x.n}${x.state.startsWith("setup") && x.overADay ? html` <span class="warn">(${x.overADay} for over a day)</span>` : ""}</span></li>`)}
<li class="row"><span>Closed this month</span><span>${o.closedThisMonth}</span></li>
<li class="row">${o.googleDisconnected ? html`<a href="/ops/customers?google=off">Google disconnected</a>` : html`<span>Google disconnected</span>`}<span>${o.googleDisconnected}</span></li></ul></div>
${left.length ? html`<h2>Why people left, in 90 days</h2><div class="card"><ul>${reasonCounts(left).map((r) => html`<li class="row"><span>${r.label}</span><span>${r.n}</span></li>`)}</ul>${left.filter((x) => x.answer).slice(0, 10).map((x) => html`<p class="body"><a href="/ops/customers/${x.account_id}">${x.name}</a>: ${scrub(x.answer)}</p>`)}</div>` : ""}
<h2>Trials ending in 7 days</h2><div class="card">${
            o.trialsEnding.length ? html`<ul>${o.trialsEnding.map((t) => html`<li class="row"><a href="/ops/customers/${t.id}">${t.name}</a><span>${when(t.trialEndsAt)}${t.setupDone ? "" : html` <span class="warn">setup not finished${cancelsUnfinished(ctx) ? ", will be cancelled" : ""}</span>`}</span></li>`)}</ul>` : html`<p>None.</p>`
          }</div>
<h2>Running</h2><div class="card"><ul>
<li class="row"><span>Texts today</span><span>${o.textsToday.sent} sent, ${o.textsToday.failed} not delivered</span></li>
<li class="row"><span>Jobs waiting</span><span>${o.queue.due} due${o.queue.due ? `, the oldest for ${howLong(o.queue.oldestDueSeconds)}` : ""}, ${o.queue.later} for later</span></li>
<li class="row"><a href="/ops/jobs">Failed jobs in 7 days</a><span>${failed}</span></li>
<li class="row"><span>Worker last checked in</span><span>${health.workerSeenSecondsAgo === null ? "never" : `${howLong(health.workerSeenSecondsAgo)} ago`}</span></li>
<li class="row"><span>Five minute round last ran</span><span>${when(o.lastTick)}</span></li>
<li class="row"><span>Last copy of the database</span><span>${copyLine(copy)}${copy.stale ? html` <span class="warn">(too old)</span>` : ""}</span></li>
<li class="row"><span>Review drafts waiting</span><span>${o.drafts.waitingOnOwner} on owners, ${o.drafts.inLine} in line</span></li>
<li class="row"><span>From a new review to its draft texted</span><span>${minutes(o.minutesToText)}</span></li>
<li class="row"><span>From a new review to the reply posted</span><span>${minutes(o.minutesToPost)}</span></li></ul>
<p class="muted">Times are for the last 30 days and include nights, when drafts wait until 8 AM the owner's time.</p>
<p class="muted">To stop every text and post at once, suspend the worker at the host. What owners text meanwhile is kept, and everything waiting goes out when you resume it. For one customer, use Put on hold on their page.</p></div>
${o.spend30d.highest.length ? html`<h2>Costing the most in 30 days</h2><div class="card"><ul>${o.spend30d.highest.map((h) => html`<li class="row"><a href="/ops/customers/${h.id}">${h.name}</a><span>${usd(h.dollars)}</span></li>`)}</ul></div>` : ""}`,
        ),
      );
    });

    ops.get("/ops/customers", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const query = fields(req.query);
      const q = (query.q ?? "").trim();
      const state = isState(query.state ?? "") ? (query.state as State) : undefined;
      const googleOff = query.google === "off";
      const page = /^[1-9]\d{0,3}$/.test(query.page ?? "") ? Number(query.page) : 1;
      const rows = await findCustomers(ctx, q, state, { googleOff, skip: (page - 1) * FIND_LIMIT, limit: FIND_LIMIT + 1 });
      const found = rows.slice(0, FIND_LIMIT);
      const pageLink = (n: number) => `/ops/customers?${new URLSearchParams({ ...(q ? { q } : {}), ...(state ? { state } : {}), ...(googleOff ? { google: "off" } : {}), page: String(n) })}`;
      // The list shows names and numbers too. What was typed is itself about a person, so only the count is kept.
      await audit(ctx, { operator: op.email, action: "searched", detail: `${s(found.length, "result")}${state ? `, ${STATES[state]}` : ""}` });
      return send(
        reply,
        show(
          op,
          "Customers",
          html`<h1>${googleOff ? "Google disconnected" : state ? STATES[state] : "Customers"}</h1>
<form class="card" method="get" action="/ops/customers"><label for="q">Name, business, mobile or email</label><input id="q" name="q" type="search" value="${q}" maxlength="100" autocomplete="off"><button type="submit">Find</button></form>
<div class="card">${
            found.length
              ? html`<ul>${found.map((f) => html`<li><a href="/ops/customers/${f.id}"><strong>${f.name}</strong></a> <span class="muted">${STATES[f.state]}</span><br><span class="muted">${f.owner_name}, ${formatUsPhone(f.mobile)}, ${f.email}</span></li>`)}</ul>`
              : html`<p>${q ? "No one found." : page > 1 ? "No more." : state || googleOff ? "No one." : "No one has signed up yet."}</p>`
          }${page > 1 || rows.length > FIND_LIMIT ? html`<div class="actions">${page > 1 ? html`<a class="btn quiet" href="${pageLink(page - 1)}">Newer</a>` : ""}${rows.length > FIND_LIMIT ? html`<a class="btn quiet" href="${pageLink(page + 1)}">Older</a>` : ""}</div>` : ""}</div>`,
        ),
      );
    });

    ops.get("/ops/customers/:id", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const id = (req.params as { id: string }).id;
      const a = isUuid(id) ? await getAccount(ctx, id) : null;
      if (!a) return missing(op, reply, "There is no customer with that id. Sign-ups without a card are deleted after a week.");
      await audit(ctx, { operator: op.email, action: "viewed", accountId: a.id });
      return send(reply, show(op, businessName(a), await customerPage(ctx, a, fields(req.query).before ?? "")));
    });

    // ---------- Actions: a page that says what will happen and asks why, then the action ----------

    const reasonField = (value = "", label = "Why (kept in the log)") => html`<label for="reason">${label}</label><input id="reason" name="reason" type="text" required minlength="${MIN_REASON}" maxlength="${MAX_REASON}" value="${value}" autocomplete="off">`;

    function confirmPage(op: Operator, a: Account, action: Action, error?: string, values: Body = {}): string {
      const why = unavailable(ctx, a, action);
      const name = ACTION_NAMES[action]!;
      const back = `/ops/customers/${a.id}`;
      if (why) return show(op, name, html`<h1>${name}</h1><div class="card"><p>${businessName(a)}</p><p class="error" role="alert">${error ?? why}</p>${error && error !== why ? html`<p>${why}</p>` : ""}<a class="btn quiet" href="${back}">Back</a></div>`);
      return show(
        op,
        name,
        html`<h1>${name}</h1><form class="card" method="post" action="${back}/${action}"><input type="hidden" name="csrf" value="${csrfFor(ctx, op)}">
<p><strong>${businessName(a)}</strong></p>${consequences(ctx, a, action)}
${error ? html`<p class="error" role="alert">${error}</p>` : ""}
${action === "extend-trial" ? html`<input type="hidden" name="from" value="${a.trial_ends_at!.toISOString()}"><label for="days">Days to add (1 to ${MAX_TRIAL_EXTENSION_DAYS})</label><input id="days" name="days" type="number" inputmode="numeric" min="1" max="${MAX_TRIAL_EXTENSION_DAYS}" required value="${values.days ?? "7"}">` : ""}
${reasonField(values.reason, action === "note" ? "What you did, or want to remember" : undefined)}
${action === "note" ? html`<label for="open"><input id="open" name="open" type="checkbox" style="width:auto"${values.open === "on" ? html` checked` : ""}> Still to do: keep it on the "Needs you" list</label>` : ""}
${action === "close" ? html`<label for="word">Type CLOSE to confirm</label><input id="word" name="word" type="text" required autocomplete="off" autocapitalize="characters">` : ""}
<div class="actions"><button type="submit">${name}</button><a class="btn quiet" href="${back}">Don't</a></div></form>`,
      );
    }

    async function target(req: FastifyRequest): Promise<{ a: Account; action: Action } | null> {
      const { id, action } = req.params as { id: string; action: string };
      const a = isUuid(id) && isAction(action) ? await getAccount(ctx, id) : null;
      return a ? { a, action: action as Action } : null;
    }

    const resultPage = (op: Operator, title: string, r: Outcome, back: string) =>
      show(op, title, html`<h1>${title}</h1><div class="card"><p ${r.ok ? html`role="status"` : html`class="error" role="alert"`}>${r.message}</p><a class="btn" href="${back}">Back</a></div>`);

    ops.get("/ops/customers/:id/:action", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const t = await target(req);
      return t ? send(reply, confirmPage(op, t.a, t.action)) : missing(op, reply, "There is no such customer or action.");
    });

    ops.post("/ops/customers/:id/:action", async (req, reply) => {
      const op = await operatorPost(req, reply);
      if (!op) return reply;
      const t = await target(req);
      if (!t) return missing(op, reply, "There is no such customer or action.");
      const b = fields(req.body);
      if (t.action === "close" && b.word?.trim().toUpperCase() !== "CLOSE") return send(reply, confirmPage(op, t.a, t.action, "Type CLOSE to confirm.", b), 400);
      const r = await runAction(ctx, t.a.id, t.action, { operator: op.email, reason: b.reason ?? "", days: /^\d{1,3}$/.test(b.days ?? "") ? Number(b.days) : undefined, from: b.from, stillOpen: b.open === "on" });
      if (r.ok) return send(reply, resultPage(op, ACTION_NAMES[t.action]!, r, `/ops/customers/${t.a.id}`));
      return send(reply, confirmPage(op, (await getAccount(ctx, t.a.id)) ?? t.a, t.action, r.message, b), 400);
    });

    // ---------- Failed jobs ----------

    ops.get("/ops/jobs", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const rows = [];
      const jobs = await failedJobs(ctx, 7, JOBS_SHOWN + 1);
      for (const job of jobs.slice(0, JOBS_SHOWN)) {
        const a = await jobAccount(ctx, job);
        rows.push({ job, a, problem: await retryProblem(ctx, job, a) });
      }
      return send(
        reply,
        show(
          op,
          "Failed jobs",
          html`<h1>Failed jobs</h1><p class="muted">${jobs.length > JOBS_SHOWN ? `The newest ${JOBS_SHOWN} of the last 7 days. This many at once is usually one supplier that is down: look at the errors, then its status page.` : "The last 7 days, newest first."} Fix the cause before you retry one, or it fails the same way.</p><div class="card">${
            rows.length
              ? html`<ul>${rows.map(
                  ({ job, a, problem }) =>
                    html`<li><strong>${jobLabel(job.type)}</strong>${a ? html` for <a href="/ops/customers/${a.id}">${businessName(a)}</a>` : ""}<br><span class="muted">Gave up ${when(job.finished_at)} after ${s(job.attempts, "try", "tries")}. ${job.id}</span>
<div class="body">${job.type === "message.deliver" ? whyNotDelivered(job.last_error) : scrubError(job.last_error)}</div>${problem ? html`<p class="muted">No need to retry. ${problem}</p>` : html`<a class="btn quiet" href="/ops/jobs/${job.id}/retry">Retry</a>`}</li>`,
                )}</ul>`
              : html`<p>None. All clear.</p>`
          }</div>`,
        ),
      );
    });

    async function retryPage(op: Operator, id: string, error?: string, values: Body = {}): Promise<string | null> {
      const job = await getJob(ctx, id);
      if (!job) return null;
      const a = await jobAccount(ctx, job);
      const problem = await retryProblem(ctx, job, a);
      return show(
        op,
        "Retry",
        html`<h1>Retry</h1><div class="card"><p><strong>${jobLabel(job.type)}</strong>${a ? html` for ${businessName(a)}` : ""}</p><div class="body muted">${scrubError(job.last_error)}</div>
${error ? html`<p class="error" role="alert">${error}</p>` : ""}
${problem ? html`<p>${problem}</p>` : html`<form method="post" action="/ops/jobs/${job.id}/retry"><input type="hidden" name="csrf" value="${csrfFor(ctx, op)}"><p>Runs it again from the start, as many times as it was allowed the first time. If the cause isn't fixed it fails the same way.</p>${reasonField(values.reason)}<button type="submit">Retry</button></form>`}
<a class="btn quiet" href="/ops/jobs">Back</a></div>`,
      );
    }

    ops.get("/ops/jobs/:id/retry", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const page = await retryPage(op, (req.params as { id: string }).id);
      return page ? send(reply, page) : missing(op, reply, "There is no job with that id.");
    });

    ops.post("/ops/jobs/:id/retry", async (req, reply) => {
      const op = await operatorPost(req, reply);
      if (!op) return reply;
      const id = (req.params as { id: string }).id;
      const b = fields(req.body);
      const r = await retryJob(ctx, id, { operator: op.email, reason: b.reason ?? "" });
      if (r.ok) return send(reply, resultPage(op, "Retry", r, "/ops/jobs"));
      const page = await retryPage(op, id, r.message, b);
      return page ? send(reply, page, 400) : missing(op, reply, "There is no job with that id.");
    });

    // ---------- Notices to customers: write, read, test, send ----------

    const noticeForm = (op: Operator, action: string, v: Body, error?: string) =>
      show(
        op,
        "Write a notice",
        html`<h1>Write a notice</h1><p class="muted">For a change to the price or the terms. It goes by email, once to each customer, at least ${NOTICE_DAYS} days before the change starts. Our terms promise that.</p>
<form class="card" method="post" action="${action}"><input type="hidden" name="csrf" value="${csrfFor(ctx, op)}">
${error ? html`<p class="error" role="alert">${error}</p>` : ""}
<label for="audience">Who gets it</label><select id="audience" name="audience">${Object.entries(AUDIENCES).map(([k, label]) => html`<option value="${k}"${v.audience === k ? html` selected` : ""}>${label}</option>`)}</select>
<label for="effective_on">The day it starts (${earliestDay(ctx)} or later)</label><input id="effective_on" name="effective_on" type="date" min="${earliestDay(ctx)}" required value="${v.effective_on ?? ""}">
<label for="subject">Subject</label><input id="subject" name="subject" type="text" maxlength="120" required autocomplete="off" value="${v.subject ?? ""}">
<label for="body">Message</label><textarea id="body" name="body" rows="12" maxlength="5000" required aria-describedby="body_help">${v.body ?? ""}</textarea>
<p class="muted" id="body_help">Say what changes and what it means for them: the old and the new price, or what is different in the terms. We add "Hi" and their name, the day it starts, how to cancel, and where to ask.</p>
<div class="actions"><button type="submit">Save and read it</button><a class="btn quiet" href="/ops/notices">Back</a></div></form>`,
      );
    const noticeInput = (b: Body) => ({ subject: b.subject ?? "", body: b.body ?? "", audience: b.audience ?? "", effectiveOn: b.effective_on ?? "" });
    const noticeOf = async (req: FastifyRequest) => {
      const id = (req.params as { id: string }).id;
      return isUuid(id) ? getAnnouncement(ctx, id) : null;
    };

    async function noticePage(op: Operator, id: string, said?: Outcome): Promise<string> {
      const n = (await getAnnouncement(ctx, id))!;
      const mail = announcementEmail(ctx, n, "Maria");
      const count = (await waitingFor(ctx, n)).length;
      const problem = sendProblem(ctx, n, count);
      const p = n.sent_at ? await progress(ctx, n.id) : null;
      const at = `/ops/notices/${n.id}`;
      const csrf = html`<input type="hidden" name="csrf" value="${csrfFor(ctx, op)}">`;
      return show(
        op,
        n.subject,
        html`<h1>${n.subject}</h1><p class="muted">${AUDIENCES[n.audience]}. Starts ${n.effective_on}. ${n.sent_at ? `Sent ${when(n.sent_at)} by ${n.sent_by}.` : "Not sent."}</p>
${said ? html`<div class="card"><p ${said.ok ? html`role="status"` : html`class="error" role="alert"`}>${said.message}</p></div>` : ""}
${p ? html`<h2>How it went</h2><div class="card${p.unreached.length ? " banner" : ""}"><ul><li class="row"><span>Sent</span><span>${p.sent}</span></li><li class="row"><span>Waiting to go out</span><span>${p.waiting}</span></li><li class="row"><span>Leaving or gone, so not needed</span><span>${p.left}</span></li><li class="row"><span>Not reached</span><span>${p.unreached.length}</span></li></ul>
${p.unreached.length ? html`<p><strong>Reach these another way before ${n.effective_on}:</strong></p><ul>${p.unreached.map((u) => html`<li><a href="/ops/customers/${u.account_id}">${u.name}</a><br><span class="muted">${u.email}: ${u.why}</span></li>`)}</ul>` : ""}</div>` : ""}
<h2>What they read</h2><div class="card"><p class="muted">To Maria, as an example</p><p><strong>${mail.subject}</strong></p><div class="body">${mail.text}</div>${n.sent_at ? "" : html`<a class="btn quiet" href="${at}/edit">Change it</a>`}</div>
${n.sent_at ? "" : html`<h2>1. Test</h2><form class="card" method="post" action="${at}/test">${csrf}<p>${n.tested_at ? `A test of these words went out ${when(n.tested_at)}.` : `Sends this to ${op.email}. It goes the same way as the real one, so read it in your inbox.`}</p><button class="${n.tested_at ? "quiet" : ""}" type="submit">${n.tested_at ? "Send another test" : "Send me a test"}</button></form>`}
<h2>${n.sent_at ? "Anyone still without it" : "2. Send"}</h2><div class="card">${
          problem
            ? html`<p>${problem}</p>${n.sent_at || n.tested_at ? "" : html`<p class="muted">After the test arrives, <a href="${at}">open this page again</a>. It would go to ${people(count)}.</p>`}`
            : html`<form method="post" action="${at}/send">${csrf}<p>${n.sent_at ? `${people(count)} with a running plan ${count === 1 ? "doesn't" : "don't"} have it: they joined since, or it didn't reach them and their address works again.` : `This goes to ${people(count)} now and can't be taken back.`}</p><label for="words">Type ${confirmWords(count)} to send it</label><input id="words" name="words" type="text" required autocomplete="off" autocapitalize="characters"><button type="submit">Send to ${people(count)}</button></form>`
        }</div>
${p?.rows.length ? html`<h2>Who and when</h2><div class="card"><ul>${p.rows.slice(0, ROWS_SHOWN).map((r) => html`<li class="row"><a href="/ops/customers/${r.account_id}">${r.name}</a><span class="muted">${r.email} ${r.sent_at ? when(r.sent_at) : ""} ${r.status}</span></li>`)}</ul>${p.rows.length > ROWS_SHOWN ? html`<p class="muted">The first ${ROWS_SHOWN}. Each customer's page has theirs too.</p>` : ""}</div>` : ""}`,
      );
    }

    ops.get("/ops/notices", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const all = await listAnnouncements(ctx);
      return send(
        reply,
        show(
          op,
          "Notices",
          html`<h1>Notices to customers</h1><p class="muted">Emails that announce a change to the price or the terms.</p><a class="btn" href="/ops/notices/new">Write one</a><div class="card">${
            all.length ? html`<ul>${all.map((n) => html`<li><a href="/ops/notices/${n.id}"><strong>${n.subject}</strong></a><br><span class="muted">${n.sent_at ? `Sent ${when(n.sent_at)}` : "Not sent"}, starts ${n.effective_on}</span></li>`)}</ul>` : html`<p>None yet.</p>`
          }</div>`,
        ),
      );
    });

    ops.get("/ops/notices/new", async (req, reply) => {
      const op = await operator(req, reply);
      return op ? send(reply, noticeForm(op, "/ops/notices", {})) : reply;
    });

    ops.post("/ops/notices", async (req, reply) => {
      const op = await operatorPost(req, reply);
      if (!op) return reply;
      const b = fields(req.body);
      const r = await writeNotice(ctx, op.email, noticeInput(b));
      return r.id ? reply.redirect(`/ops/notices/${r.id}`, 303) : send(reply, noticeForm(op, "/ops/notices", b, r.message), 400);
    });

    ops.get("/ops/notices/:id", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const n = await noticeOf(req);
      return n ? send(reply, await noticePage(op, n.id)) : missing(op, reply, "There is no such notice.");
    });

    ops.get("/ops/notices/:id/edit", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const n = await noticeOf(req);
      if (!n) return missing(op, reply, "There is no such notice.");
      return n.sent_at ? reply.redirect(`/ops/notices/${n.id}`) : send(reply, noticeForm(op, `/ops/notices/${n.id}/edit`, { subject: n.subject, body: n.body, audience: n.audience, effective_on: n.effective_on }));
    });

    ops.post("/ops/notices/:id/:step", async (req, reply) => {
      const op = await operatorPost(req, reply);
      if (!op) return reply;
      const n = await noticeOf(req);
      const step = (req.params as { step: string }).step;
      if (!n || !["edit", "test", "send"].includes(step)) return missing(op, reply, "There is no such notice.");
      const b = fields(req.body);
      if (step === "edit") {
        const r = await writeNotice(ctx, op.email, noticeInput(b), n.id);
        return r.id ? reply.redirect(`/ops/notices/${n.id}`, 303) : send(reply, noticeForm(op, `/ops/notices/${n.id}/edit`, b, r.message), 400);
      }
      const r = step === "test" ? await testNotice(ctx, n.id, op.email, op.email) : await sendNotice(ctx, n.id, op.email, b.words ?? "");
      return send(reply, await noticePage(op, n.id, r), r.ok ? 200 : 400);
    });

    registerSetupPage(ops, ctx, { operator, operatorPost, show, send, csrf: (op) => csrfFor(ctx, op) });

    ops.get("/ops/audit", async (req, reply) => {
      const op = await operator(req, reply);
      if (!op) return reply;
      const before = instant(fields(req.query).before);
      const rows = await recentAudit(ctx, AUDIT_PAGE, before);
      return send(
        reply,
        show(
          op,
          "Log",
          html`<h1>Log</h1><p class="muted">Who looked at or changed what, newest first. Kept for two years.${before ? html` <a href="/ops/audit">Newest</a>` : ""}</p><div class="card"><ul>${rows.map(
            (r) =>
              html`<li><strong>${ACTION_NAMES[r.action] ?? r.action}</strong>${r.account_id ? html`: ${r.business ? html`<a href="/ops/customers/${r.account_id}">${r.business}</a>` : "a deleted sign-up"}` : ""}<br><span class="muted">${when(r.at)}, ${r.operator}${r.detail ? `, ${scrub(r.detail)}` : ""}${r.result === "done" ? "" : `, ${scrub(r.result)}`}</span>${r.reason ? html`<div class="body">${scrub(r.reason)}</div>` : ""}</li>`,
          )}</ul>${rows.length === AUDIT_PAGE ? html`<a class="btn quiet" href="/ops/audit?before=${rows.at(-1)!.at.toISOString()}">Older</a>` : ""}</div>`,
        ),
      );
    });
  });
}

const AUDIT_PAGE = 200;
const JOBS_SHOWN = 50;
const ROWS_SHOWN = 2000;
/** A moment from an "Older" link, or nothing when someone changed it. */
const instant = (v: string | undefined): Date | undefined => (v && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v) : undefined);

async function customerPage(ctx: AppContext, a: Account, beforeRaw: string): Promise<Html> {
  const now = ctx.clock.now();
  const before = instant(beforeRaw);
  const state = (await stateOf(ctx, a.id)) ?? "other";
  const { items, more } = await timeline(ctx, a, before);
  const problems = blockers(a, now, { cancelsUnfinished: cancelsUnfinished(ctx) });
  const repeat = await repeatTrial(ctx, a);
  if (repeat) problems.push("This business had a free trial on an earlier account. Setup waits while they choose: pay from today, say they took it over, or leave. Nothing is charged unless they press the button.");
  const usable = ACTIONS.filter((x) => !unavailable(ctx, a, x) && (x !== "allow-trial" || repeat));
  const row = (k: string, v: unknown) => html`<li class="row"><span class="muted">${k}</span><span>${v}</span></li>`;
  const deleted = a.status === "deleted";
  const pending = pendingMobileLabel(ctx, a);
  const words = await setupMessage(ctx, a, state);
  const said = (await Promise.all((["checkin", "leaving"] as const).map(async (kind) => (await recentFeedback(ctx, kind, new Date(0), a.id)).map((x) => ({ ...x, kind }))))).flat();
  return html`<h1>${businessName(a)}</h1><p class="muted">${STATES[state]}</p>
<div class="card${problems.length ? " banner" : ""}"><p><strong>${headline(a, state, now)}</strong></p>${problems.map((p) => html`<p>${p}</p>`)}</div>
${usable.length ? html`<h2>Actions</h2><div class="actions">${usable.map((x) => html`<a class="btn quiet${x === "close" ? " danger" : ""}" href="/ops/customers/${a.id}/${x}">${ACTION_NAMES[x]}</a>`)}</div>` : ""}
${!deleted && unavailable(ctx, a, "resend-setup") && a.status === "pending" ? html`<p class="muted">Setup text: ${unavailable(ctx, a, "resend-setup")}</p>` : ""}
${words ? html`<h2>Words you could send them</h2><div class="card">${wordsToSend(words, a.sms_opted_out_at ? { email: a.email } : a, "Setting up Profile Pilot", "Message to send")}</div>` : ""}
${said.length ? html`<h2>What they told us</h2><div class="card"><ul>${said.map((x) => html`<li><span class="muted">${when(x.at)}</span> <strong>${x.kind === "checkin" ? "How it's going" : `Why they left: ${reasonLabel(x.reason)}`}</strong>${x.answer ? html`<div class="body">${scrub(x.answer)}</div>` : ""}</li>`)}</ul></div>` : ""}
<h2>Details</h2><div class="card"><ul>
${row("Owner", a.owner_name)}
${row("Mobile", html`${deleted ? formatUsPhone(a.mobile) : html`<a href="tel:${a.mobile}">${formatUsPhone(a.mobile)}</a>${a.sms_opted_out_at ? "" : html` (<a href="sms:${a.mobile}">text them yourself</a>)`}`}${pending ? `, moving to ${pending} once that phone answers YES` : ""}`)}
${row("Email", html`${deleted || emailIsDead(a) ? a.email : html`<a href="mailto:${encodeURIComponent(a.email)}">${a.email}</a>`}${emailIsDead(a) ? ". Not working: our emails to it come back" : ""}${a.pending_email ? `, changing to ${a.pending_email} once they open the link` : ""}`)}
${row("Their time now", `${localTime(now, a.timezone)} (${a.timezone})`)}
${row("Signed up", when(a.created_at))}
${a.trial_days ? row("Invited", `${a.trial_days} free days`) : ""}
${row("Plan", `${a.plan === "calls" ? "Pilot + Calls" : "Pilot"}, ${a.billing_interval === "year" ? "yearly" : "monthly"}`)}
${row("Billing", `${a.billing_status.replace(/_/g, " ")}${a.trial_ends_at && a.trial_ends_at > now && a.billing_status === "trialing" ? `, trial ends ${when(a.trial_ends_at)}` : ""}${a.subscription_ends_at ? `, ends ${when(a.subscription_ends_at)}` : ""}${a.payment_action_url && a.billing_status === "past_due" ? ", waiting for them to confirm the payment with their bank" : ""}`)}
${a.stripe_customer_id && /^cus_\w+$/.test(a.stripe_customer_id) ? row("Stripe", html`<a href="https://dashboard.stripe.com/customers/${a.stripe_customer_id}" rel="noopener noreferrer">Open in Stripe</a>`) : ""}
${firstPayment(a, now) ? row("First payment", refundWords(ctx, a, now)) : ""}
${row("Google", a.google_refresh_token_enc ? `Connected${a.google_email ? ` as ${a.google_email}` : ""}` : "Not connected")}
${row("Texts", a.sms_opted_out_at ? `Opted out ${when(a.sms_opted_out_at)}` : a.sms_opt_in_at ? `On since ${when(a.sms_opt_in_at)}` : "Hasn't answered YES")}
${row("Holiday questions", a.holiday_prompts_off_at ? "Off" : "On")}
${row("Automatic replies", a.auto_reply_at ? "On" : "Off")}
${a.plan === "calls" ? row("Call line", a.voice_number ? `${formatUsPhone(a.voice_number)}, ${a.forwarding_verified_at ? "forwarding works" : "forwarding not seen working"}` : "None yet") : ""}
</ul></div>
<h2>What happened</h2>${before ? html`<p class="muted">Before ${when(before)}. <a href="/ops/customers/${a.id}">Newest</a></p>` : ""}<div class="card">${
    items.length
      ? html`<ul>${items.map((i) => html`<li><span class="muted">${when(i.at)}</span> <strong>${i.what}</strong>${i.body ? html`<div class="body">${i.body}</div>` : ""}${i.note ? html`<div class="muted">${i.note}</div>` : ""}${i.link ? html`<a href="${i.link}" rel="noopener noreferrer">View on Google</a>` : ""}</li>`)}</ul>`
      : html`<p>Nothing.</p>`
  }${more ? html`<a class="btn quiet" href="/ops/customers/${a.id}?before=${more.toISOString()}">Older</a>` : ""}</div>`;
}
