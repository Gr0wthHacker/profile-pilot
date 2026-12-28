import { mockModes } from "../config.js";
import { DEV_SESSION_SECRET, DEV_TOKEN_KEY } from "../lib/crypto.js";
import { longDate } from "../lib/time.js";
import { checkAgreement } from "./agree.js";
import { ask, at, str } from "./ask.js";
import { base, domainOf, hasSite, isExample, isFreeMail, looksLikeEmail, onHostAddress, sameSite, siteHost } from "./names.js";
import { misspelled, numbers, unusable } from "./settings.js";
import type { Area, CheckInput, FromWeb } from "./types.js";

/** Said once already, as a value that can't be read. "It is blank" on top of that would be wrong. */
const saidAlready = (i: CheckInput, name: string): boolean => i.unreadable.some((u) => u.name === name);

const ENV_PAGE = "at the host, on the web service's Environment page";

/** The settings that belong to no supplier, and the running site as a visitor and the suppliers meet it. */
export async function checkApp(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  unusable(i, a);
  misspelled(i, a);
  if (c.NODE_ENV !== "production") a.look("Where this ran", "With the settings on this computer, not the host's.", "Once it is deployed, run it again there: /ops/setup, or node dist/scripts/doctor.js in the worker's shell.");
  else if (mockModes(c).length) a.fix("Mode", `Still pretending for: ${mockModes(c).join(", ")}. The app won't start like this.`, `Set ADAPTER_MODE to live, and take out any ..._MODE setting, ${ENV_PAGE}.`);
  secrets(i, a);
  company(i, a);
  numbers(i, a);
  if (i.fromWeb) {
    checkAgreement(c, i.fromWeb, a);
    visitorAddress(i.fromWeb.address, a);
  } else if (c.NODE_ENV === "production") a.look("Web and worker", "From here only one of the two can be seen, and not how visitors' addresses arrive.", "Press the button on /ops/setup: it compares the settings of both, and looks at how your own request arrived.");
  await site(i, a);
}

function secrets(i: CheckInput, a: Area): void {
  const c = i.config;
  const three = { TOKEN_ENCRYPTION_KEY: c.TOKEN_ENCRYPTION_KEY, SESSION_SECRET: c.SESSION_SECRET, TRIAL_HASH_SECRET: c.TRIAL_HASH_SECRET };
  const make = "Make one with: openssl rand -base64 32";
  const blank = Object.entries(three).filter(([, v]) => !v).map(([n]) => n);
  if (blank.length) a.todo("Our own secrets", `${blank.join(", ")} ${blank.length === 1 ? "is" : "are"} blank.`, `Render makes all three by itself from render.yaml. Anywhere else: ${make}, each time a new one. Never change TRIAL_HASH_SECRET once people have signed up.`);
  let wrong = false;
  const fix = (name: string, text: string, act: string) => {
    wrong = true;
    a.fix(name, text, act);
  };
  if (c.TOKEN_ENCRYPTION_KEY && (Buffer.from(c.TOKEN_ENCRYPTION_KEY, "base64").length !== 32 || c.TOKEN_ENCRYPTION_KEY === DEV_TOKEN_KEY)) fix("TOKEN_ENCRYPTION_KEY", "It has to be 32 random bytes written as base64 (44 characters).", `${make}. If owners are connected already, follow README, "Changing a secret", or they all have to connect Google again.`);
  for (const n of ["SESSION_SECRET", "TRIAL_HASH_SECRET"] as const) if (c[n] && (c[n].length < 32 || c[n] === DEV_SESSION_SECRET)) fix(n, "Too short to be safe.", `${make}.`);
  const set = Object.values(three).filter(Boolean);
  if (new Set(set).size !== set.length) fix("Our own secrets", "Two of the three are the same, so one leak would open more than one door.", `${make}, one for each.`);
  if (!wrong && !blank.length) a.ok("Our own secrets", "All three are set, long enough and different. Check they are in your password manager.");
}

function company(i: CheckInput, a: Area): void {
  const c = i.config;
  const missing = (["COMPANY_NAME", "COMPANY_POSTAL_ADDRESS"] as const).filter((n) => !c[n]);
  if (missing.length) a.todo("Company", `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} blank. The terms, the privacy page and some emails need ${missing.length === 1 ? "it" : "them"}.`, `The legal name, and a postal address on one line (a PO box is fine), ${ENV_PAGE}.`);
  else a.ok("Company", `${c.COMPANY_NAME}, ${c.COMPANY_POSTAL_ADDRESS}`);

  const support = c.SUPPORT_EMAIL.trim();
  if (isExample(support)) a.todo("Support email", "No support address yet (SUPPORT_EMAIL).", `A mailbox on your domain that someone reads, ${ENV_PAGE}.`);
  else if (!looksLikeEmail(support)) a.fix("Support email", "SUPPORT_EMAIL isn't an email address.", `Correct it ${ENV_PAGE}.`);
  else if (isFreeMail(domainOf(support)) || (hasSite(c) && !onHostAddress(c) && !sameSite(siteHost(c), domainOf(support)))) a.fix("Support email", `${support} isn't on the site's own domain. Customers, Google and the carriers' reviewers all look at that.`, "Set up a mailbox on the domain and use it.");
  else a.ok("Support email", support);

  const bad = c.operatorEmails.filter((e) => !looksLikeEmail(e));
  if (!c.operatorEmails.length) a.todo("Operator emails", "OPERATOR_EMAILS is blank: no /ops console and no morning email.", "Your Google address, on both services. A Gmail or Google Workspace one, because /ops opens with Google sign-in.");
  else if (bad.length) a.fix("Operator emails", `OPERATOR_EMAILS holds something that isn't an email address: ${bad.join(", ")}.`, "Put a comma between addresses, and nothing else.");
  else a.ok("Operator emails", c.operatorEmails.join(", "));

  const byMail = c.operatorEmails.length && !bad.length;
  if (saidAlready(i, "ALERT_WEBHOOK_URL")) void 0;
  else if (!c.ALERT_WEBHOOK_URL && byMail) a.look("Alerts", `ALERT_WEBHOOK_URL is blank, so alerts come by email, to ${c.operatorEmails.join(", ")}. Nobody hears it when email itself is what broke.`, "Better have both. In Slack: create an app with an incoming webhook, and paste its address. Then email is the second way.");
  else if (!c.ALERT_WEBHOOK_URL) a.todo("Alerts", "ALERT_WEBHOOK_URL is blank, and there is no operator to email: a lost text or a failed payment page is only written to the log.", "Set OPERATOR_EMAILS and alerts come by email. For Slack as well: create an app with an incoming webhook, and paste its address.");
  else if (!c.ALERT_WEBHOOK_URL.startsWith("https://")) a.fix("Alerts", "ALERT_WEBHOOK_URL doesn't start with https://.", "Paste the whole address of the incoming webhook.");
  else a.look("Alerts", "Set. This check never sends one.", `To see one arrive: curl -X POST -H 'content-type: application/json' -d '{"text":"Test"}' and then the address.`);

  if (c.SIGNUP_INVITE_CODE) a.ok("Sign-up", "By invitation: only people with the code get in.");
  else a.look("Sign-up", "Open to everyone (SIGNUP_INVITE_CODE is blank).", "Right if you mean it, and while Google and the carriers review the site, because they want to see the form. To let in only people you pick, set a code and share the link /start?invite=CODE");
}

/** Every limit on sign-ups and sign-ins counts visitors by address. Get it wrong and all visitors share one limit. */
function visitorAddress(seen: FromWeb["address"], a: Area): void {
  const name = "Visitors' addresses";
  if (seen.header) {
    if (seen.headerPresent) return a.ok(name, `Read from ${seen.header}, which your own request had.`);
    return a.fix(name, `CLIENT_IP_HEADER is ${seen.header}, but your own request arrived without it, so every visitor may count as one.`, "On Render it is cf-connecting-ip. Behind anything else, leave it blank and set TRUST_PROXY_HOPS to the number of proxies in front of the app.");
  }
  if (seen.forwarded === seen.hops) return a.ok(name, `Through ${seen.hops} ${seen.hops === 1 ? "proxy" : "proxies"}, as TRUST_PROXY_HOPS says.`);
  a.fix(name, `Your own request came through ${seen.forwarded} ${seen.forwarded === 1 ? "proxy" : "proxies"}, and TRUST_PROXY_HOPS says ${seen.hops}. Visitors may be counted as one, or fake their address.`, "On Render set CLIENT_IP_HEADER to cf-connecting-ip. Elsewhere set TRUST_PROXY_HOPS to the number of proxies.");
}

async function site(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  const url = c.PUBLIC_BASE_URL;
  if (saidAlready(i, "PUBLIC_BASE_URL")) return;
  if (!hasSite(c)) return a.todo("Public address", "No public address yet (PUBLIC_BASE_URL).", `Your domain, like https://yourdomain.com, ${ENV_PAGE}. The addresses each supplier needs are checked once it is set.`);
  const u = new URL(url);
  if (u.protocol !== "https:") return a.fix("Public address", "PUBLIC_BASE_URL has to start with https://.", `Correct it ${ENV_PAGE}.`);
  if (url !== u.origin) return a.fix("Public address", "PUBLIC_BASE_URL has something after the host name, even if it is only a slash. Links and the Google sign-in address would come out wrong.", `Set it to ${u.origin}`);
  if (onHostAddress(c)) a.todo("Public address", `Still the host's own address, ${u.host}.`, "Add your domain at the host and set PUBLIC_BASE_URL to it. Google, Stripe, Telnyx and Postmark then need the new address too: run this again and it says where.");

  const up = await ask(i.fetch, `${url}/healthz`, {}, { anyStatus: true });
  if (!up.got) return a.todo("The site", `No answer from ${url} (${up.why}).`, "If it isn't deployed yet, that is why. If it is: check the web service at the host, and that the domain is added there.");
  if (up.status >= 300 && up.status < 400) return a.fix("The site", `${url} sends visitors on to another address. Stripe, Telnyx and Google don't follow that, so payments and texts would get lost.`, "Set PUBLIC_BASE_URL to the address it ends up at (with or without www), or make this one the main address at the host.");
  if (up.status !== 200 || at(up.body, "ok") !== true) return a.fix("The site", `Something answers at ${url}, but it isn't this app (${up.status}).`, "Check the domain at the host and where its DNS records point.");
  a.ok("The site", `${url} answers.`);

  const ready = await ask(i.fetch, `${url}/readyz`, {}, { anyStatus: true });
  if (ready.got && ready.status === 200) a.ok("Database behind the site", "Reachable (/readyz).");
  else a.fix("Database behind the site", "The web service is up but can't reach its database (/readyz fails).", "Look at the database at the host, and at DATABASE_URL and DATABASE_SSL.");
  const worker = await ask(i.fetch, `${url}/workerz`, {}, { anyStatus: true });
  const problems = worker.got ? at(worker.body, "problems") : undefined;
  if (worker.got && worker.status === 200) a.ok("The worker", "Running and keeping up (/workerz).");
  else a.fix("The worker", `Not keeping up: ${Array.isArray(problems) && problems.length ? problems.join(", ") : "no answer"} (/workerz). Without it nothing is texted or posted.`, "At the host: open the worker service and read its last log lines. It names any setting that is missing.");
  a.look("Outside monitor", "Nobody is told when the whole site is down unless something outside watches it.", `Have an uptime monitor open ${url}/readyz and ${url}/workerz every few minutes.`);

  await legalPages(i, a);
  await doors(i, a);
}

const words = (page: string): string =>
  page.replace(/<[^>]+>/g, "").replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");

/** The terms and privacy pages as visitors see them, so a value only the web service has is checked as well. */
async function legalPages(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  const pages = await Promise.all(["/terms", "/privacy"].map(async (p) => ({ p, r: await ask(i.fetch, `${base(c)}${p}`) })));
  for (const { p, r } of pages) if (!r.got || r.status !== 200) return a.fix("Terms and privacy", `The page ${p} doesn't open.`, "Read the web service's log at the host.");
  const texts = pages.map(({ p, r }) => ({ p, text: words(r.got ? str(r.body) : "") }));
  const act = `Correct the setting ${ENV_PAGE}, then deploy.`;
  for (const { p, text } of texts) {
    const left = /[\w.+-]*@?(?:example|yourdomain)\.com|\[(?:company|address|date|name)[^\]]*\]|\bTODO\b|lorem ipsum/i.exec(text)?.[0];
    if (left) return a.fix("Terms and privacy", `${p} still shows a placeholder: ${left}`, act);
    for (const [n, v] of [["COMPANY_NAME", c.COMPANY_NAME], ["COMPANY_POSTAL_ADDRESS", c.COMPANY_POSTAL_ADDRESS], ["SUPPORT_EMAIL", c.SUPPORT_EMAIL]] as const) {
      if (v && !text.includes(v.replace(/\s+/g, " ").trim())) return a.fix("Terms and privacy", `${p} doesn't show the ${n} we have here.`, "The web service has another value, or wasn't deployed since it changed. Make them the same and deploy.");
    }
  }
  const shown = /In effect from ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(texts[0]!.text)?.[1];
  if (!shown) return a.fix("Terms and privacy", "The terms don't say from when they are in effect.", "Set LEGAL_EFFECTIVE_DATE, like 2026-12-26.");
  if (Date.parse(`${shown} UTC`) > i.now.getTime() + 86400_000) return a.fix("Terms and privacy", `They say "In effect from ${shown}", which is still to come.`, "Set LEGAL_EFFECTIVE_DATE to the day these words went live.");
  // The date the code comes with: right by chance at most.
  if (shown === longDate({ year: 2026, month: 12, day: 26 })) return a.look("Terms and privacy", `Both pages are filled in. They say "In effect from ${shown}", the date the app came with.`, "Set LEGAL_EFFECTIVE_DATE to the day your lawyer's version went live.");
  a.ok("Terms and privacy", `Filled in, in effect from ${shown}.`);
}

/** Knock on each webhook without a signature. "Go away" is the right answer: it is there, and it checks who is asking. */
async function doors(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  const expect: Array<[string, number]> = [["/webhooks/telnyx", 401], ["/webhooks/google-pubsub", 401], ["/webhooks/stripe", 400], ["/webhooks/postmark", 401], ...(c.CALLS_TIER_ENABLED ? ([["/webhooks/telnyx-voice", 401]] as Array<[string, number]>) : [])];
  const answers = await Promise.all(expect.map(async ([path, want]) => ({ path, want, r: await ask(i.fetch, `${base(c)}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, { anyStatus: true }) })));
  const bad = answers.filter(({ want, r }) => !r.got || r.status !== want);
  const open = bad.filter(({ r }) => r.got && r.status < 300);
  if (open.length) a.fix("Webhook doors", `${open.map((x) => x.path).join(", ")} let in a message with no signature.`, "Set ADAPTER_MODE to live on the web service. Until then anyone can send us made-up texts and payments.");
  else if (bad.some((x) => x.path === "/webhooks/postmark" && x.r.got && x.r.status === 404)) a.todo("Webhook doors", "The web service has no POSTMARK_WEBHOOK_SECRET, so it doesn't listen to Postmark.", `Set it ${ENV_PAGE}.`);
  else if (bad.length) a.fix("Webhook doors", `${bad.map((x) => `${x.path} (${x.r.got ? x.r.status : x.r.why})`).join(", ")} didn't answer as it should.`, "Read the web service's log at the host. If something stands in front of the site (a firewall, a password page), let /webhooks/ through.");
  else a.ok("Webhook doors", "Each one is there and turns away a message that isn't signed.");

  const start = await ask(i.fetch, `${base(c)}/start`);
  const cookies = start.got ? start.headers.getSetCookie() : [];
  if (cookies.length && cookies.some((k) => !/;\s*secure/i.test(k) || !k.startsWith("__Host-"))) a.fix("Cookies", "The site's cookies aren't marked secure, so its own PUBLIC_BASE_URL isn't an https address.", `Correct PUBLIC_BASE_URL ${ENV_PAGE}.`);
  else if (cookies.length) a.ok("Cookies", "Marked secure and tied to this address.");
}
