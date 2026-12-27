import { type Answer, ask, at, rows, sameAddress, str } from "./ask.js";
import { base, domainOf, emailIn, hasSite, isExample, isFreeMail, looksLikeEmail, sameSite, siteHost } from "./names.js";
import type { Area, CheckInput } from "./types.js";

export async function checkPostmark(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  const from = emailIn(c.EMAIL_FROM);
  if (isExample(c.EMAIL_FROM)) a.todo("From address", "No sender address yet (EMAIL_FROM).", 'Set it to a name and an address on your domain, like: Profile Pilot <pilot@yourdomain.com>');
  else if (!looksLikeEmail(from)) a.fix("From address", "EMAIL_FROM isn't an email address.", "Write it like: Profile Pilot <pilot@yourdomain.com>");
  else if (isFreeMail(domainOf(from))) a.fix("From address", `Postmark can't send from ${domainOf(from)}.`, "Use an address on your own domain, and verify that domain in Postmark.");
  else if (hasSite(c) && !sameSite(siteHost(c), domainOf(from))) a.look("From address", `Emails come from ${domainOf(from)}, but the site is ${siteHost(c)}.`, "Fine if both are yours. If not, correct EMAIL_FROM.");
  else a.ok("From address", from);

  if (!c.POSTMARK_WEBHOOK_SECRET) a.todo("Bounce password", "POSTMARK_WEBHOOK_SECRET is blank, so we never hear that an address stopped working.", "Make one with: openssl rand -hex 24. It goes there and in the webhook's address in Postmark.");
  else if (!/^[A-Za-z0-9]{16,}$/.test(c.POSTMARK_WEBHOOK_SECRET)) a.fix("Bounce password", "POSTMARK_WEBHOOK_SECRET is short, or has characters that break inside a web address.", "Make a new one with: openssl rand -hex 24. Change it in both webhooks in Postmark too.");

  if (!c.POSTMARK_SERVER_TOKEN) return a.todo("Token", "No Postmark token yet (POSTMARK_SERVER_TOKEN).", "In Postmark: open the server > API Tokens.");
  const get = (path: string): Promise<Answer> => ask(i.fetch, `https://api.postmarkapp.com${path}`, { headers: { "x-postmark-server-token": c.POSTMARK_SERVER_TOKEN!, accept: "application/json" } });
  const s = await get("/server");
  if (!s.got) return a.down("Connection", "Postmark", s.why);
  if (s.status !== 200) return a.fix("Token", "Postmark refuses the token in POSTMARK_SERVER_TOKEN.", "In Postmark: open the server > API Tokens. It must be a server token, not the account token.");
  if (at(s.body, "DeliveryType") === "Sandbox") return a.fix("Token", "This token belongs to a sandbox server: it accepts every email and delivers none.", "In Postmark: make a new server of the type Live (it can't be changed later) and use its token.");
  a.ok("Token", "Works, and the server is live.");

  await streams(i, a, get);
  await webhooks(i, a, get);
  await sendingDomain(i, a, get, from);
}

async function streams(i: CheckInput, a: Area, get: (p: string) => Promise<Answer>): Promise<void> {
  const r = await get("/message-streams");
  if (!r.got) return a.down("Streams", "Postmark", r.why);
  const all = rows(at(r.body, "MessageStreams"));
  const notices = i.config.POSTMARK_NOTICES_STREAM;
  const find = (id: string, type: string) => all.some((x) => x.ID === id && x.MessageStreamType === type && !x.ArchivedAt);
  if (!find("outbound", "Transactional")) a.fix("Everyday stream", 'The server has no transactional stream called "outbound", so no email would go out.', "In Postmark: use a server that still has its Default Transactional Stream.");
  if (!find(notices, "Broadcasts")) a.fix("Notices stream", `The server has no broadcast stream with the ID "${notices}", so a price or terms notice would fail.`, "In Postmark: open the server, copy the ID of the broadcast stream into POSTMARK_NOTICES_STREAM (or create one).");
  if (find("outbound", "Transactional") && find(notices, "Broadcasts")) a.ok("Streams", "The everyday and the notices stream are both there.");
}

const NEEDS: Record<string, string> = { Bounce: "Bounce", SpamComplaint: "Spam complaint", SubscriptionChange: "Subscription change" };

/** Postmark shows the password in the webhook, so a mismatch can be found here instead of by a customer. It is never printed. */
async function webhooks(i: CheckInput, a: Area, get: (p: string) => Promise<Answer>): Promise<void> {
  const c = i.config;
  if (!hasSite(c)) return;
  const r = await get("/webhooks");
  if (!r.got) return a.down("Bounce webhooks", "Postmark", r.why);
  const url = `${base(c)}/webhooks/postmark`;
  const hooks = rows(at(r.body, "Webhooks")).map((h) => ({ ...parts(str(h.Url)), stream: str(h.MessageStream), auth: str(at(h, "HttpAuth", "Password")), on: (t: string) => at(h, "Triggers", t, "Enabled") === true }));
  for (const [stream, name, triggers] of [
    ["outbound", "Bounce webhook, everyday mail", Object.keys(NEEDS)],
    [c.POSTMARK_NOTICES_STREAM, "Bounce webhook, notices", ["Bounce"]],
  ] as Array<[string, string, string[]]>) {
    const mine = hooks.filter((h) => h.stream === stream && sameAddress(h.url, url));
    const act = `In Postmark: open the server > the stream "${stream}" > Webhooks. The address is https://postmark:PASSWORD@${siteHost(c)}/webhooks/postmark, with POSTMARK_WEBHOOK_SECRET as the password, and ${triggers.map((t) => NEEDS[t]).join(", ")} ticked.`;
    if (!mine.length) {
      a.todo(name, `The stream "${stream}" has no webhook to ${url}, so bounced addresses go unnoticed.`, act);
      continue;
    }
    const missing = triggers.filter((t) => !mine.some((h) => h.on(t)));
    const refused = c.POSTMARK_WEBHOOK_SECRET !== undefined && mine.some((h) => (h.password || h.auth) !== c.POSTMARK_WEBHOOK_SECRET);
    if (refused) a.fix(name, "The password in the webhook isn't POSTMARK_WEBHOOK_SECRET, so we refuse everything it sends.", act);
    else if (missing.length) a.fix(name, `It doesn't send: ${missing.map((t) => NEEDS[t]).join(", ")}.`, act);
    else a.ok(name, "Right address, password and events.");
  }
}

function parts(v: string): { url: string; password: string } {
  try {
    const u = new URL(v);
    const password = decodeURIComponent(u.password);
    u.username = u.password = "";
    return { url: u.toString(), password };
  } catch {
    return { url: v, password: "" };
  }
}

/** A server token can't read the domain's own page. That Postmark has taken mail from the address says the domain is verified. */
async function sendingDomain(i: CheckInput, a: Area, get: (p: string) => Promise<Answer>, from: string): Promise<void> {
  const act = `In Postmark: Sender Signatures, open ${domainOf(from) || "your domain"}. DKIM and Return-Path must both say verified.`;
  if (!isExample(i.config.EMAIL_FROM) && looksLikeEmail(from)) {
    const r = await get(`/messages/outbound?${new URLSearchParams({ count: "1", offset: "0", fromemail: from })}`);
    if (!r.got) return a.down("Sending domain", "Postmark", r.why);
    if (r.status === 200 && Number(at(r.body, "TotalCount")) > 0) a.ok("Sending domain", `Postmark already takes mail from ${from}.`);
    else a.look("Sending domain", `This token can't see whether ${domainOf(from)} is verified, and nothing has been sent from it lately.`, act);
  }
  a.look("Approval", "Postmark holds a new account back until a person approves it. Until then it only sends to your own domain. A program can't see which it is.", "Postmark's home page shows a banner while the account waits for approval. When there is none, sign up with an address on another domain and see that the email arrives.");
}
