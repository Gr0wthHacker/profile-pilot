import { PLAN_PRICE, PLAN_YEARLY_PRICE } from "../services/billing.js";
import { type Answer, ask, at, rows, sameAddress, str } from "./ask.js";
import { alsoBlank, base, hasSite } from "./names.js";
import type { Area, CheckInput } from "./types.js";
import { redact } from "../lib/redact.js";

/** What src/adapters/stripe.ts is pinned to and reads. A test fails when that file and these drift apart. */
export const STRIPE_API_VERSION = "2026-12-16.endive";
export const STRIPE_EVENTS = [
  "checkout.session.completed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.trial_will_end",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "charge.dispute.created",
  "charge.dispute.closed",
];

/** What the app reads with the key, so a restricted key without one of these breaks something later, in front of a customer. */
const READS: Array<[string, string]> = [
  ["/v1/customers", "Customers"],
  ["/v1/subscriptions", "Subscriptions"],
  ["/v1/invoices", "Invoices"],
  ["/v1/charges", "Charges"],
  ["/v1/checkout/sessions", "Checkout Sessions"],
];

type Get = (path: string) => Promise<Answer>;

export async function checkStripe(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  const key = c.STRIPE_SECRET_KEY;
  for (const [setting, name] of PRICES) if (i.config[setting] && (c.CALLS_TIER_ENABLED || !setting.includes("CALLS")) && !i.config[setting].startsWith("price_")) notAPrice(a, setting, name, i.config[setting]); // needs no key
  if (!key) return a.todo("Key", `No Stripe key yet (STRIPE_SECRET_KEY).${alsoBlank(c, "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_PILOT_MONTHLY", "STRIPE_PRICE_PILOT_ANNUAL", ...(c.CALLS_TIER_ENABLED ? (["STRIPE_PRICE_CALLS_MONTHLY"] as const) : []))}`, "In Stripe: Developers > API keys. Use a test key until you open for business. The rest is checked with it.");
  if (!/^(sk|rk)_(test|live)_/.test(key)) {
    return a.fix("Key", `STRIPE_SECRET_KEY doesn't look like a Stripe secret key${key.startsWith("pk_") ? ": it is the publishable one" : ""}.`, "In Stripe: Developers > API keys. Copy the one that starts with sk_ or rk_.");
  }
  const live = key.includes("_live_");
  const get: Get = (path) => ask(i.fetch, `https://api.stripe.com${path}`, { headers: { authorization: `Bearer ${key}`, "stripe-version": STRIPE_API_VERSION } });

  const main = await price(i, a, get, live, "STRIPE_PRICE_PILOT_MONTHLY", "Pilot monthly price", PLAN_PRICE.pilot, "month");
  if (main === "stop") return;
  if (live) a.ok("Mode", `Live key: ${i.stage === "launch" ? "" : "from now on "}real cards are charged.`);
  else if (i.stage === "launch") a.fix("Mode", "Still a test key, so nobody can really pay.", "Swap in the live key, live price ids and live webhook secret, all together (README, Launch checklist).");
  else a.ok("Mode", "Test key: nobody can be charged. Right until you open for business.");

  await price(i, a, get, live, "STRIPE_PRICE_PILOT_ANNUAL", "Pilot yearly price", PLAN_YEARLY_PRICE.pilot, "year");
  if (c.CALLS_TIER_ENABLED) {
    await price(i, a, get, live, "STRIPE_PRICE_CALLS_MONTHLY", "Pilot + Calls monthly price", PLAN_PRICE.calls, "month");
    await price(i, a, get, live, "STRIPE_PRICE_CALLS_ANNUAL", "Pilot + Calls yearly price", PLAN_YEARLY_PRICE.calls, "year");
  }
  await webhook(i, a, get, live);
  await portal(i, a, get);
  await permissions(a, get, key);
  if (live) await account(a, get);
  if (c.BILLING_AUTOMATIC_TAX) await tax(a, get);
  a.look(
    "Failed payments and disputes",
    "Stripe doesn't let a program read these two settings.",
    `In Stripe: Billing > Revenue recovery > Retries: after the last retry the subscription must be cancelled. "Leave past due" would keep the app working for free, and after "mark as unpaid" nobody is told that it stopped or gets the restart button. Then Settings > Billing > Subscriptions, Manage disputed payments: choose on purpose. At a dispute the app only stops working for the customer. With nothing chosen, Stripe keeps charging them until you close the account; with cancel, the account closes by itself ${c.BILLING_GRACE_DAYS} days later.`,
  );
  a.look("Invoice footer and card statement", "Two texts a customer sees that can't be read from here.", "In Stripe: Settings > Billing > Invoice template, default footer: \"Google Business Profile is free from Google. This invoice is for Profile Pilot's own service.\" And Settings > Business > Public details: a statement descriptor people will recognise.");
}

type PriceName = "STRIPE_PRICE_PILOT_MONTHLY" | "STRIPE_PRICE_PILOT_ANNUAL" | "STRIPE_PRICE_CALLS_MONTHLY" | "STRIPE_PRICE_CALLS_ANNUAL";

const PRICES: Array<[PriceName, string]> = [
  ["STRIPE_PRICE_PILOT_MONTHLY", "Pilot monthly price"],
  ["STRIPE_PRICE_PILOT_ANNUAL", "Pilot yearly price"],
  ["STRIPE_PRICE_CALLS_MONTHLY", "Pilot + Calls monthly price"],
  ["STRIPE_PRICE_CALLS_ANNUAL", "Pilot + Calls yearly price"],
];
function notAPrice(a: Area, setting: PriceName, name: string, id: string): void {
  a.fix(name, `${setting} is "${id.slice(0, 5)}...", which isn't a price id.`, `In Stripe: Product catalog, open the product, open the price's menu and copy the price id. It starts with price_ (prod_ is the product, not the price).`);
}

/** "stop" when the key itself is refused or Stripe is down: nothing after it can be checked. */
async function price(i: CheckInput, a: Area, get: Get, live: boolean, setting: PriceName, name: string, dollars: number, interval: "month" | "year"): Promise<"stop" | void> {
  const id = i.config[setting];
  if (!id) {
    // The first call also tells whether the key works at all.
    if (setting === "STRIPE_PRICE_PILOT_MONTHLY") {
      const r = await get("/v1/prices?limit=1");
      const stop = keyProblem(a, r);
      if (stop) return "stop";
    }
    if (interval === "year") return a.look(name, `${setting} is blank, so the site offers this plan by the month only.`, `Fine if you mean it. Otherwise make a $${dollars} yearly price in Stripe and put its id there.`);
    return a.todo(name, `No price id yet (${setting}).`, `In Stripe: Product catalog, add a $${dollars} price every ${interval}, and copy its id (it starts with price_).`);
  }
  if (!id.startsWith("price_")) return; // said by notAPrice
  const r = await get(`/v1/prices/${encodeURIComponent(id)}?expand[]=product`);
  if (keyProblem(a, r)) return "stop";
  if (!r.got) return;
  if (r.status === 403) return a.fix("Permission to read Prices", "The restricted key may not read prices.", "In Stripe: Developers > API keys, edit the key, set Prices to Read.");
  if (r.status !== 200) {
    const message = str(at(r.body, "error", "message"));
    const other = /similar object exists in (test|live) mode/.exec(message)?.[1];
    return a.fix(name, other ? `${setting} is a ${other} mode price, but the key is a ${live ? "live" : "test"} mode key.` : `Stripe doesn't know the price in ${setting}.`, `Copy the price id again with Stripe switched to ${live ? "live" : "test"} mode.`);
  }
  const p = r.body;
  const amount = at(p, "unit_amount");
  const currency = str(at(p, "currency"));
  const every = str(at(p, "recurring", "interval"));
  const count = at(p, "recurring", "interval_count");
  const is = `${typeof amount === "number" ? `${currency === "usd" ? "$" : ""}${amount / 100}${currency === "usd" ? "" : ` ${currency.toUpperCase()}`}` : "a varying amount"} ${every ? `every ${count === 1 ? "" : `${String(count)} `}${every}${count === 1 ? "" : "s"}` : "once, not a subscription"}`;
  if (amount !== dollars * 100 || currency !== "usd" || every !== interval || count !== 1) {
    return a.fix(name, `The site says $${dollars} every ${interval}, but Stripe would charge ${is}.`, `Put the id of a $${dollars} USD price that repeats every ${interval} in ${setting}. A price can't be edited: make a new one if there is none.`);
  }
  if (at(p, "active") !== true) return a.fix(name, "The price is archived, so checkout would fail.", `Unarchive it in Stripe, or put another $${dollars} price in ${setting}.`);
  if (at(p, "product", "active") === false) return a.fix(name, "The product this price belongs to is archived, so checkout would fail.", "Unarchive the product in Stripe.");
  if (i.config.BILLING_AUTOMATIC_TAX && at(p, "tax_behavior") !== "exclusive") {
    return a.fix(name, "Sales tax is on, and this price isn't marked as tax exclusive, so the pages (which say tax is added) would be wrong or checkout would fail.", "In Stripe, open the price and set tax behavior to exclusive. If it can't be changed any more, make a new price.");
  }
  a.ok(name, `$${dollars} every ${interval}, as the site says.`);
}

/** Says so and returns true when the key doesn't work or Stripe doesn't answer. */
function keyProblem(a: Area, r: Answer): boolean {
  if (!r.got) a.down("Connection", "Stripe", r.why);
  else if (r.status === 401) a.fix("Key", "Stripe refuses the key in STRIPE_SECRET_KEY: mistyped, cut short, expired or deleted.", "In Stripe: Developers > API keys. Make a new key and paste all of it.");
  return !r.got || r.status === 401;
}

async function webhook(i: CheckInput, a: Area, get: Get, live: boolean): Promise<void> {
  const c = i.config;
  if (!c.STRIPE_WEBHOOK_SECRET) a.todo("Webhook secret", "No webhook secret yet (STRIPE_WEBHOOK_SECRET). Without it we refuse everything Stripe tells us.", "In Stripe: Developers > Webhooks, open the endpoint, reveal the signing secret (whsec_...).");
  else if (!c.STRIPE_WEBHOOK_SECRET.startsWith("whsec_")) a.fix("Webhook secret", "STRIPE_WEBHOOK_SECRET isn't a signing secret.", "In Stripe: Developers > Webhooks, open the endpoint, reveal the signing secret. It starts with whsec_.");
  else await secretProof(i, a, live);
  if (!hasSite(c)) return; // says so once, under The app
  const url = `${base(c)}/webhooks/stripe`;
  const r = await get("/v1/webhook_endpoints?limit=100");
  if (!r.got) return a.down("Webhook", "Stripe", r.why);
  if (r.status === 403) return a.look("Webhook", "The restricted key may not read webhook endpoints.", `Give the key Read on Webhook Endpoints while you check, or look yourself: Developers > Webhooks must have ${url} on API version ${STRIPE_API_VERSION} with the 12 events in the README.`);
  const mode = live ? "live" : "test";
  const make = `In Stripe (${mode} mode): Developers > Webhooks`;
  const mine = rows(at(r.body, "data")).filter((e) => sameAddress(str(e.url), url));
  if (!mine.length) return a.fix("Webhook", `Stripe has no webhook to ${url} in ${mode} mode, so we never hear that someone paid.`, `${make}, add an endpoint with exactly that address, API version ${STRIPE_API_VERSION} and the 12 events in the README. Then put its signing secret in STRIPE_WEBHOOK_SECRET.`);
  if (mine.length > 1) return a.fix("Webhook", `Stripe has ${mine.length} webhooks to the same address. Each signs with its own secret, so we refuse what all but one of them send.`, `${make}, delete all but one, and check STRIPE_WEBHOOK_SECRET is the secret of the one you keep.`);
  const e = mine[0]!;
  if (e.status !== "enabled") a.fix("Webhook", "The webhook is switched off.", `${make}, open it and turn it on.`);
  const version = str(e.api_version);
  if (version !== STRIPE_API_VERSION) a.fix("Webhook version", `The webhook uses API version ${version || "of the account"}, and the app reads ${STRIPE_API_VERSION}.`, `The version can't be changed. ${make}: add a new endpoint on ${STRIPE_API_VERSION}, copy its signing secret to STRIPE_WEBHOOK_SECRET, then delete the old one.`);
  const has = new Set(Array.isArray(e.enabled_events) ? (e.enabled_events as string[]) : []);
  const missing = has.has("*") ? [] : STRIPE_EVENTS.filter((x) => !has.has(x));
  if (missing.length) a.fix("Webhook events", `The webhook doesn't send ${missing.join(", ")}.`, `${make}, open the endpoint, Edit, and tick ${missing.length === 1 ? "it" : "them"}.`);
  if (e.status === "enabled" && version === STRIPE_API_VERSION && !missing.length) a.ok("Webhook", `Right address, version and events (${mode} mode).`);
}

/** Stripe shows a webhook's secret only to a person. Events we accepted prove it, because each one is checked against it. */
async function secretProof(i: CheckInput, a: Area, live: boolean): Promise<void> {
  const last = i.db ? (await i.db.query<{ at: Date | null }>(`SELECT max(received_at) AS at FROM stripe_events`)).rows[0]?.at : null;
  const test = `In Stripe (${live ? "live" : "test"} mode): Developers > Webhooks, open the endpoint. Its recent deliveries must show 200. A 400 means STRIPE_WEBHOOK_SECRET is another endpoint's secret.`;
  if (last && i.now.getTime() - new Date(last).getTime() < 30 * 86400_000) a.ok("Webhook secret", `Works: the last event we accepted came ${new Date(last).toISOString().slice(0, 10)}. If you changed it since then, look at the next delivery in Stripe.`);
  else a.look("Webhook secret", "Set, but no recent event proves it is the right one.", test);
}

async function portal(i: CheckInput, a: Area, get: Get): Promise<void> {
  const where = "In Stripe: Settings > Billing > Customer portal";
  const r = await get("/v1/billing_portal/configurations?is_default=true&limit=1");
  if (!r.got) return a.down("Customer portal", "Stripe", r.why);
  if (r.status === 403) return a.fix("Customer portal", "The restricted key may not use the customer portal, so nobody could change their card.", "In Stripe: Developers > API keys, edit the key, set Customer portal to Write.");
  const p = rows(at(r.body, "data"))[0];
  if (!p || p.active === false) return a.fix("Customer portal", "The customer portal has never been set up, so nobody can change their card or cancel there.", `${where}. Turn on updating the payment method and cancelling at the end of the period, then Save.`);
  const wrong: string[] = [];
  if (at(p, "features", "payment_method_update", "enabled") !== true) wrong.push("turn on updating the payment method");
  if (at(p, "features", "subscription_cancel", "enabled") !== true) wrong.push("turn on cancelling");
  else if (at(p, "features", "subscription_cancel", "mode") !== "at_period_end") wrong.push("make cancelling take effect at the end of the period (now it is immediate, and people lose days they paid for)");
  const changes = at(p, "features", "customer_update", "allowed_updates");
  if (at(p, "features", "customer_update", "enabled") === true && Array.isArray(changes) && changes.includes("email")) wrong.push("turn off changing the email (owners do that on our account page, or sign-in links go to the old address)");
  const c = i.config;
  const ours = new Set([c.STRIPE_PRICE_PILOT_MONTHLY, c.STRIPE_PRICE_PILOT_ANNUAL, c.STRIPE_PRICE_CALLS_MONTHLY, c.STRIPE_PRICE_CALLS_ANNUAL]);
  if (at(p, "features", "subscription_update", "enabled") === true) {
    const offered = rows(at(p, "features", "subscription_update", "products")).flatMap((x) => (Array.isArray(x.prices) ? (x.prices as string[]) : []));
    // Stripe's own default ends a free trial, and charges the card at once, when someone switches plan during it.
    if (at(p, "features", "subscription_update", "trial_update_behavior") !== "continue_trial") wrong.push("keep the free trial running when someone switches plan (now it ends at once and their card is charged)");
    if (at(p, "features", "subscription_update", "proration_behavior") === "none") wrong.push("prorate when someone switches plan (now they lose what they already paid for)");
    if (offered.some((x) => !ours.has(x))) wrong.push("take out prices that aren't in our settings from the plans people can switch to");
  }
  if (wrong.length) a.fix("Customer portal", `The portal needs ${wrong.length === 1 ? "a change" : `${wrong.length} changes`}.`, `${where}: ${wrong.join("; ")}. Then Save.`);
  else a.ok("Customer portal", "On, with card changes and cancelling at the end of the period.");
}

async function permissions(a: Area, get: Get, key: string): Promise<void> {
  if (!key.startsWith("rk_")) return a.ok("Permissions", key.includes("_live_") ? "A full key: it can do everything. A restricted key would limit the damage if it leaked." : "A full test key.");
  const answers = await Promise.all(READS.map(async ([path, name]) => ({ name, r: await get(`${path}?limit=1`) })));
  const refused = answers.filter(({ r }) => r.got && r.status === 403).map((x) => x.name);
  const silent = answers.find(({ r }) => !r.got);
  if (refused.length) a.fix("Permissions", `The restricted key may not read ${refused.join(", ")}.`, "In Stripe: Developers > API keys, edit the key: Write on Checkout Sessions, Customers, Subscriptions, Invoices and Customer portal, Read on Prices, Charges and Webhook Endpoints.");
  else if (silent && !silent.r.got) a.down("Permissions", "Stripe", silent.r.why);
  else a.look("Permissions", "The restricted key reads everything the app needs. Whether it may also write can't be tried without changing something.", "In Stripe: Developers > API keys, open the key and check it has Write on Checkout Sessions, Customers, Subscriptions, Invoices and Customer portal. Then go through one sign-up yourself.");
}

async function account(a: Area, get: Get): Promise<void> {
  const r = await get("/v1/account");
  if (!r.got) return a.down("Account", "Stripe", r.why);
  if (r.status !== 200) return a.look("Account", "This key may not read the account.", "On Stripe's home page: no banner may ask for more information, and payments and payouts must be active.");
  const off = [at(r.body, "charges_enabled") === false && "take payments", at(r.body, "payouts_enabled") === false && "pay out to your bank"].filter(Boolean);
  if (off.length) a.fix("Account", `Stripe won't ${off.join(" or ")} yet.`, "Open Stripe's home page and finish what it asks for (business details, bank account, identity).");
  else a.ok("Account", "Active: payments and payouts are on.");
}

async function tax(a: Area, get: Get): Promise<void> {
  const [s, reg] = await Promise.all([get("/v1/tax/settings"), get("/v1/tax/registrations?status=active&limit=1")]);
  if (!s.got) return a.down("Sales tax", "Stripe", s.why);
  if (!reg.got) return a.down("Sales tax", "Stripe", reg.why);
  if (s.status === 403 || reg.status === 403) return a.look("Sales tax", "The restricted key may not read the tax settings.", "In Stripe: Tax > Settings must say active, and Tax > Registrations must list at least one state.");
  if (at(s.body, "status") !== "active") {
    const missing = at(s.body, "status_details", "pending", "missing_fields");
    return a.fix("Sales tax", `BILLING_AUTOMATIC_TAX is on, but Stripe Tax isn't ready${Array.isArray(missing) && missing.length ? ` (missing: ${redact(missing.join(", "))})` : ""}, so checkout would fail.`, "In Stripe: Tax > Settings, fill in what is missing. Or set BILLING_AUTOMATIC_TAX to false until you are registered somewhere.");
  }
  if (!rows(at(reg.body, "data")).length) return a.fix("Sales tax", "BILLING_AUTOMATIC_TAX is on, but there is no tax registration, so no tax is collected while our pages say it is added.", "In Stripe: Tax > Registrations, add the states you are registered in. Or set BILLING_AUTOMATIC_TAX to false.");
  a.ok("Sales tax", "On, with an active registration.");
}
