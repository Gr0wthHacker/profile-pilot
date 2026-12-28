import { redact } from "../lib/redact.js";
import { telnyxKeys } from "../lib/telnyx-signature.js";
import { HELP_WORDS, RESUBSCRIBE_WORDS } from "../services/inbound.js";
import { TELNYX_START_REPLY, TELNYX_STOP_KEYWORDS, TELNYX_STOP_REPLY } from "../services/telnyx-replies.js";
import { type Answer, ask, at, rows, sameAddress, str } from "./ask.js";
import { alsoBlank, base, hasSite, ourNumbers } from "./names.js";
import type { Area, CheckInput } from "./types.js";

/** Below this many dollars, a busy week or a monthly campaign fee can stop every text. */
export const BALANCE_FLOOR = 10;

type Get = (path: string) => Promise<Answer>;
const getter = (i: CheckInput): Get => (path) => ask(i.fetch, `https://api.telnyx.com/v2${path}`, { headers: { authorization: `Bearer ${i.config.TELNYX_API_KEY}`, accept: "application/json" } });

export async function checkTelnyx(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  await publicKey(i, a);
  for (const n of ourNumbers(c)) numberShape(a, n); // needs no key
  if (!c.TELNYX_API_KEY) return a.todo("Key", `No Telnyx key yet (TELNYX_API_KEY).${alsoBlank(c, "TELNYX_MESSAGING_PROFILE_ID", "TELNYX_FROM_NUMBERS")}`, "In the Telnyx portal: Keys & Credentials > API Keys, create one. The rest of the Telnyx settings are checked with it.");
  const get = getter(i);
  const b = await get("/balance");
  if (!b.got) return a.down("Connection", "Telnyx", b.why);
  if (b.status === 401) return a.fix("Key", "Telnyx refuses the key in TELNYX_API_KEY: mistyped, cut short or deleted.", "In the Telnyx portal: Keys & Credentials > API Keys. Make a new key and paste all of it.");
  if (b.status === 200) {
    a.ok("Key", "Works.");
    const left = Number(at(b.body, "data", "available_credit"));
    if (!Number.isFinite(left)) a.look("Balance", "Telnyx didn't say how much money is left.", "In the Telnyx portal: Billing.");
    else if (left < BALANCE_FLOOR) a.fix("Balance", `Only $${left.toFixed(2)} left. At zero, no text goes out.`, "In the Telnyx portal: Billing, add money and turn on automatic top-up.");
    else a.ok("Balance", `$${left.toFixed(2)} to spend. Turn on automatic top-up so it never runs out.`);
  } else a.look("Balance", "This key may not read the balance.", "In the Telnyx portal: Billing. Keep at least $10 there and turn on automatic top-up.");
  a.look("Account level", "Telnyx doesn't let a program read it.", "In the Telnyx portal: your account's levels page must say Verified. Registering texts needs it.");
  const profileFound = await profile(i, a, get);
  const numbers = ourNumbers(c);
  if (!numbers.length) a.todo("Texting number", "No texting number yet (TELNYX_FROM_NUMBERS).", "Buy a local number with SMS and MMS in the Telnyx portal and put it there as +1 and ten digits.");
  for (const n of numbers) await number(i, a, get, n, profileFound);
}

/** Telnyx's API doesn't show the signing key. A text we accepted proves ours, because each one is checked against it. */
async function publicKey(i: CheckInput, a: Area): Promise<void> {
  const v = i.config.TELNYX_PUBLIC_KEY;
  const where = "In the Telnyx portal: Keys & Credentials > Public Key.";
  if (!v) return a.todo("Public key", "No public key yet (TELNYX_PUBLIC_KEY). Without it every incoming text is refused.", where);
  const keys = v.split(",").map((k) => k.trim()).filter(Boolean);
  let readable = keys.length > 0 && keys.every((k) => /^[A-Za-z0-9+/]{43}=$/.test(k));
  try {
    telnyxKeys(v);
  } catch {
    readable = false;
  }
  if (!readable) return a.fix("Public key", "TELNYX_PUBLIC_KEY isn't a Telnyx public key, so every incoming text, STOP included, would be refused.", `${where} Copy all 44 characters. It is not the API key.`);
  const last = i.db ? (await i.db.query<{ at: Date | null }>(`SELECT max(created_at) AS at FROM messages WHERE direction = 'in' AND provider_id IS NOT NULL`)).rows[0]?.at : null;
  if (last && i.now.getTime() - new Date(last).getTime() < 30 * 86400_000) a.ok("Public key", `Works: we accepted a text on ${new Date(last).toISOString().slice(0, 10)}.`);
  else a.look("Public key", "The right shape, but no text has come in yet to prove it.", `${where} Compare it with TELNYX_PUBLIC_KEY, then sign up yourself and text HELP to the line. An answer means it works.`);
}

/** False when there is no profile to compare the numbers with. */
async function profile(i: CheckInput, a: Area, get: Get): Promise<boolean> {
  const c = i.config;
  const id = c.TELNYX_MESSAGING_PROFILE_ID;
  const where = "In the Telnyx portal: Messaging, open the profile";
  if (!id) {
    a.todo("Messaging profile", "No messaging profile yet (TELNYX_MESSAGING_PROFILE_ID).", "In the Telnyx portal: Messaging, create a profile and copy its id. Then run this again: it checks every setting in it.");
    return false;
  }
  const r = await get(`/messaging_profiles/${encodeURIComponent(id)}`);
  if (!r.got) {
    a.down("Messaging profile", "Telnyx", r.why);
    return false;
  }
  if (r.status === 403) {
    a.look("Messaging profile", "This key may not read messaging profiles.", `${where} and compare it with README, "Telnyx messaging profile".`);
    return false;
  }
  if (r.status !== 200) {
    a.fix("Messaging profile", "Telnyx has no messaging profile with the id in TELNYX_MESSAGING_PROFILE_ID.", "In the Telnyx portal: Messaging, open the profile and copy its id again.");
    return false;
  }
  const p = at(r.body, "data");
  if (at(p, "enabled") === false) a.fix("Messaging profile", "The profile is switched off, so no text goes out or comes in.", `${where} and turn it on.`);
  else a.ok("Messaging profile", "Found and on.");
  if (hasSite(c)) {
    const url = `${base(c)}/webhooks/telnyx`;
    const wrong: string[] = [];
    if (!sameAddress(str(at(p, "webhook_url")), url)) wrong.push(`the webhook URL ${at(p, "webhook_url") ? "is another address" : "is empty"}`);
    if (!sameAddress(str(at(p, "webhook_failover_url")), url)) wrong.push(`the failover URL ${at(p, "webhook_failover_url") ? "is another address" : "is empty"}`);
    if (str(at(p, "webhook_api_version")) !== "2") wrong.push("the webhook API version isn't 2");
    if (wrong.length) a.fix("Profile webhook", `Texts from owners would get lost: ${wrong.join(", ")}.`, `${where} > Inbound settings: set both addresses to ${url} and the version to API v2.`);
    else a.ok("Profile webhook", "Address, failover and version are right.");
  }
  const to = at(p, "whitelisted_destinations");
  if (Array.isArray(to) && to.length && !to.includes("US") && !to.includes("*")) a.fix("Where it may text", "The profile may not text US numbers.", `${where} > Outbound settings: allow the United States.`);
  if (at(p, "redaction_enabled") === true && at(p, "redaction_level") !== 1) a.fix("Message redaction", "Redaction is on at level 2, which blanks the texts and photos sent to us.", "Ask Telnyx support for level 1.");
  if (at(p, "features", "ai_opt_out_detection_enabled") === true) a.fix("AI opt-out detection", "It is on. A review reply like \"Stop by anytime!\" could unsubscribe an owner.", `${where} > Opt-out settings: turn AI opt-out detection off.`);
  await autoReplies(a, get, id, where);
  return true;
}

type Rule = { op: string; country: string; keywords: string[]; reply: string };
const tidy = (k: string) => k.trim().replace(/\s+/g, " ").toUpperCase();

/** What Telnyx answers to STOP, START and HELP, against the exact words the app and the texting registration use. */
async function autoReplies(a: Area, get: Get, profileId: string, where: string): Promise<void> {
  const r = await get(`/messaging_profiles/${encodeURIComponent(profileId)}/autoresp_configs`);
  if (!r.got) return a.down("STOP, START and HELP", "Telnyx", r.why);
  if (r.status !== 200) return a.look("STOP, START and HELP", "Telnyx didn't show the rules.", `${where} > Opt-out settings, and compare them with npm run texting-registration.`);
  const rules: Rule[] = rows(at(r.body, "data")).map((x) => ({ op: str(x.op), country: str(x.country_code), keywords: Array.isArray(x.keywords) ? (x.keywords as unknown[]).map((k) => tidy(String(k))) : [], reply: str(x.resp_text).trim() }));
  const act = `${where} > Opt-out settings. npm run texting-registration prints each rule ready to paste.`;
  // For an owner in the US, a US rule wins over a * rule, word by word.
  const rule = (word: string): Rule | undefined => rules.find((x) => x.country === "US" && x.keywords.includes(word)) ?? rules.find((x) => x.country === "*" && x.keywords.includes(word));

  const check = (name: string, op: string, words: string[], reply: string, meaning: string) => {
    const missing = words.filter((w) => rule(w)?.op !== op);
    if (missing.length === words.length) return a.fix(name, `There is no rule for ${name}, so ${meaning}.`, act);
    if (missing.length) return a.fix(name, `The rule for ${name} leaves out ${missing.join(", ")}.`, act);
    if (words.some((w) => rule(w)!.reply !== reply)) return a.fix(name, "The reply isn't word for word what we registered and what the app counts on. Carriers compare them.", act);
    a.ok(name, "Right words and right reply.");
  };
  check("STOP", "stop", TELNYX_STOP_KEYWORDS.map(tidy), TELNYX_STOP_REPLY, "Telnyx answers with its own text, which doesn't say what happens to the account");
  check("START", "start", [...RESUBSCRIBE_WORDS], TELNYX_START_REPLY, "Telnyx answers with its own text");

  // A word too many is worse than one too few: SKIP in the STOP rule would unsubscribe an owner who drops a draft.
  const allowed = new Set(TELNYX_STOP_KEYWORDS.map(tidy));
  const extra = [...new Set(rules.filter((x) => x.op === "stop").flatMap((x) => x.keywords))].filter((k) => !allowed.has(k));
  if (extra.length) a.fix("Extra STOP words", `${extra.join(", ")} would unsubscribe an owner at Telnyx, and the app wouldn't know.`, `${where} > Opt-out settings: take ${extra.length === 1 ? "it" : "them"} out of the STOP rule.`);
  if (rules.some((x) => x.keywords.includes("YES"))) a.fix("YES", "Telnyx answers YES itself. Owners use YES to approve replies.", `${where} > Opt-out settings: take YES out of the rule.`);
  const help = rules.filter((x) => x.keywords.some((k) => HELP_WORDS.has(k)));
  if (help.length) a.fix("HELP", "Telnyx has a rule for HELP, and the app answers HELP too: owners would get two answers.", `${where} > Opt-out settings: delete the HELP rule.`);
  else a.ok("HELP", "Left to the app, as it should be.");
}

/** Campaign states that are over, and those still under way. Anything else we don't know is left for a person. */
const CAMPAIGN_DONE = new Set(["MNO_PROVISIONED", "ACTIVE"]);
const CAMPAIGN_WAITING = new Set(["TCR_PENDING", "TCR_ACCEPTED", "TELNYX_ACCEPTED", "MNO_PENDING", "MNO_ACCEPTED"]);
const CAMPAIGN_BAD = new Set(["TCR_SUSPENDED", "TCR_EXPIRED", "TCR_FAILED", "TELNYX_FAILED", "MNO_REJECTED", "MNO_PROVISIONING_FAILED"]);

const US_NUMBER = /^\+1[2-9]\d{9}$/;
function numberShape(a: Area, n: string): void {
  if (!US_NUMBER.test(n)) a.fix(`Number ${n}`, "TELNYX_FROM_NUMBERS must be a US number written as +1 and ten digits, with no spaces.", "Correct it. More than one: a comma between them.");
}

async function number(i: CheckInput, a: Area, get: Get, n: string, profileFound: boolean): Promise<void> {
  const name = `Number ${n}`;
  if (!US_NUMBER.test(n)) return; // said by numberShape
  const found = await get(`/phone_numbers?${new URLSearchParams({ "filter[phone_number]": n.slice(1) })}`);
  if (!found.got) return a.down(name, "Telnyx", found.why);
  if (found.status === 403) return a.look(name, "This key may not read phone numbers.", "In the Telnyx portal: Numbers. It must be there, on our messaging profile and on the approved campaign.");
  const mine = rows(at(found.body, "data")).find((x) => str(x.phone_number) === n);
  if (!mine) return a.fix(name, "This number isn't in the Telnyx account, so every text from it would be refused.", "Copy the number from the Telnyx portal > Numbers into TELNYX_FROM_NUMBERS.");
  if (str(mine.status) && str(mine.status) !== "active") a.fix(name, `The number's status at Telnyx is "${str(mine.status)}", not active.`, "Look at the number and its order in the Telnyx portal. A new number can take a few minutes.");

  const m = await get(`/phone_numbers/${encodeURIComponent(str(mine.id))}/messaging`);
  if (!m.got) return a.down(name, "Telnyx", m.why);
  const set = at(m.body, "data");
  if (m.status !== 200 || !at(set, "features", "sms")) return a.fix(name, "This number can't send texts.", "Buy a number with SMS and MMS and use that one.");
  if (at(set, "features", "sms", "domestic_two_way") === false) return a.fix(name, "This number can't send and receive US texts.", "Buy a local US number with SMS and MMS and use that one.");
  const wrong: string[] = [];
  if (!at(set, "features", "mms")) wrong.push("it can't receive photos (no MMS), so owners couldn't text one in");
  const onProfile = str(at(set, "messaging_profile_id"));
  if (profileFound && onProfile !== i.config.TELNYX_MESSAGING_PROFILE_ID) wrong.push(`it is on ${onProfile ? "another" : "no"} messaging profile, so texts to it never reach us`);
  if (wrong.length) a.fix(name, `Found, but ${wrong.join(", and ")}.`, "In the Telnyx portal: Numbers, open it > Messaging, and pick our profile. If it has no MMS, use another number.");
  else a.ok(name, "Ours, sends and receives texts and photos, on our profile.");
  if (/toll/i.test(str(at(set, "type")))) return a.look(`${name}, registration`, "A toll-free number isn't registered with a campaign but with a toll-free verification.", "In the Telnyx portal: Messaging > Toll-free verification must say verified.");
  await campaign(a, get, n, `${name}, campaign`);
}

async function campaign(a: Area, get: Get, n: string, name: string): Promise<void> {
  const r = await get(`/10dlc/phone_number_campaigns/${encodeURIComponent(n)}`);
  if (!r.got) return a.down(name, "Telnyx", r.why);
  if (r.status === 401 || r.status === 403) return a.look(name, "This key may not read campaigns.", "In the Telnyx portal: Messaging > 10DLC. The number must be assigned to a campaign the carriers approved.");
  const link = at(r.body, "data") ?? r.body;
  const campaignId = str(at(link, "telnyxCampaignId")) || str(at(link, "campaignId"));
  if (r.status !== 200 || !campaignId) return a.todo(name, "The number isn't on an approved campaign yet, so carriers would block its texts.", "In the Telnyx portal: Messaging > 10DLC. Register the brand and the campaign (npm run texting-registration prints every field), then assign the number to it.");
  const state = str(at(link, "assignmentStatus"));
  if (state.startsWith("FAILED") || state === "PENDING_UNASSIGNMENT") return a.fix(name, `Putting the number on the campaign failed${str(at(link, "failureReasons")) ? `: ${redact(str(at(link, "failureReasons"))).slice(0, 200)}` : ""}.`, "In the Telnyx portal: Messaging > 10DLC, assign the number again, or ask Telnyx support.");

  const k = await get(`/10dlc/campaign/${encodeURIComponent(campaignId)}`);
  if (!k.got) return a.down(name, "Telnyx", k.why);
  const c = at(k.body, "data") ?? k.body;
  const status = str(at(c, "campaignStatus"));
  const why = redact(str(at(c, "failureReasons"))).slice(0, 300);
  if (at(c, "mock") === true) return a.fix(name, "The number is on a pretend (mock) campaign.", "Register a real brand and campaign and move the number to it.");
  if (CAMPAIGN_BAD.has(status) || str(at(c, "status")) === "EXPIRED") return a.fix(name, `The campaign was turned down or stopped (${status || "EXPIRED"})${why ? `: ${why}` : ""}.`, "In the Telnyx portal: Messaging > 10DLC, open the campaign, fix what it says and send it in again.");
  if (at(c, "embeddedLink") === false || at(c, "embeddedPhone") === false) a.fix(`${name}, content`, "The campaign says our texts have no links or no phone numbers in them. They have both, and carriers block what wasn't declared.", "Those answers can't be changed: register the campaign again with yes to embedded links and embedded phone numbers.");
  if (state === "PENDING_ASSIGNMENT" || CAMPAIGN_WAITING.has(status)) return a.todo(name, `Still under way (campaign ${status || "unknown"}, number ${state || "unknown"}).`, "Wait: a campaign takes days, putting a number on it takes hours. Run this again tomorrow.");
  if (CAMPAIGN_DONE.has(status) && state === "ASSIGNED") return a.ok(name, "Approved, and the number is on it.");
  a.look(name, `Telnyx says "${status || "nothing"}" for the campaign and "${state || "nothing"}" for the number.`, "In the Telnyx portal: Messaging > 10DLC. Both must read as approved and assigned.");
}

/** Pilot + Calls: the Telnyx application that answers calls, the number for test calls, and the speech service. */
export async function checkCalls(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  if (!c.CALLS_TIER_ENABLED) return;
  if (!c.DEEPGRAM_API_KEY) a.todo("Speech to text", "No Deepgram key yet (DEEPGRAM_API_KEY).", "In the Deepgram console: API Keys, create one.");
  else {
    const r = await ask(i.fetch, "https://api.deepgram.com/v1/auth/token", { headers: { authorization: `Token ${c.DEEPGRAM_API_KEY}` } });
    if (!r.got) a.down("Speech to text", "Deepgram", r.why);
    else if (r.status === 200) a.ok("Speech to text", "The Deepgram key works.");
    else a.fix("Speech to text", "Deepgram refuses the key in DEEPGRAM_API_KEY.", "In the Deepgram console: API Keys. Make a new one and paste all of it.");
  }
  if (!c.TELNYX_API_KEY) return;
  const get = getter(i);
  if (!c.TELNYX_CONNECTION_ID) a.todo("Call application", "No Call Control application yet (TELNYX_CONNECTION_ID).", "In the Telnyx portal: Voice > Programmable Voice, create an application and copy its id.");
  else await callApp(i, a, get, c.TELNYX_CONNECTION_ID);
  if (!c.CALLS_TEST_FROM_NUMBER) return a.todo("Test call number", "No number for test calls yet (CALLS_TEST_FROM_NUMBER).", "Buy a number with voice, put it on the call application, and put it there as +1 and ten digits.");
  const r = await get(`/phone_numbers?${new URLSearchParams({ "filter[phone_number]": c.CALLS_TEST_FROM_NUMBER.replace(/\D/g, "") })}`);
  if (!r.got) return a.down("Test call number", "Telnyx", r.why);
  const mine = rows(at(r.body, "data")).find((x) => str(x.phone_number) === c.CALLS_TEST_FROM_NUMBER);
  if (!mine) a.fix("Test call number", "The number in CALLS_TEST_FROM_NUMBER isn't in the Telnyx account.", "Copy it from the Telnyx portal > Numbers, as +1 and ten digits.");
  else if (str(mine.connection_id) !== c.TELNYX_CONNECTION_ID) a.fix("Test call number", "The number isn't on our call application, so test calls can't be placed.", "In the Telnyx portal: Numbers, open it > Voice, and pick our application.");
  else a.ok("Test call number", "Ours, and on the call application.");
}

async function callApp(i: CheckInput, a: Area, get: Get, id: string): Promise<void> {
  const r = await get(`/call_control_applications/${encodeURIComponent(id)}`);
  if (!r.got) return a.down("Call application", "Telnyx", r.why);
  if (r.status !== 200) return a.fix("Call application", "Telnyx has no call application with the id in TELNYX_CONNECTION_ID.", "In the Telnyx portal: Voice > Programmable Voice, copy the id again.");
  const d = at(r.body, "data");
  const url = `${base(i.config)}/webhooks/telnyx-voice`;
  const wrong: string[] = [];
  if (at(d, "active") === false) wrong.push("it is switched off");
  if (hasSite(i.config) && !sameAddress(str(at(d, "webhook_event_url")), url)) wrong.push("its webhook is another address");
  if (hasSite(i.config) && !sameAddress(str(at(d, "webhook_event_failover_url")), url)) wrong.push("its failover webhook is another address or empty");
  if (str(at(d, "webhook_api_version")) !== "2") wrong.push("its webhook API version isn't 2");
  if (wrong.length) a.fix("Call application", `Calls wouldn't be answered: ${wrong.join(", ")}.`, `In the Telnyx portal: Voice > Programmable Voice, open it: active, both addresses ${url}, API v2.`);
  else a.ok("Call application", "On, with the right addresses and version.");
}
