import { TokenCipher } from "../lib/crypto.js";
import { type Answer, ask, at, rows, str } from "./ask.js";
import { base, hasSite } from "./names.js";
import type { Area, CheckInput } from "./types.js";

/** Google's own sender, which only gets a role on the topic. People paste it where our service account belongs. */
const GOOGLES_SENDER = "mybusiness-api-pubsub@system.gserviceaccount.com";

export async function checkGoogle(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  pubsub(i, a);
  const id = c.GOOGLE_CLIENT_ID;
  const secret = c.GOOGLE_CLIENT_SECRET;
  const where = "In Google Cloud: Google Auth Platform > Clients, open the web client";
  if (!id || !secret) return a.todo("Sign-in client", `No Google client yet (${[!id && "GOOGLE_CLIENT_ID", !secret && "GOOGLE_CLIENT_SECRET"].filter(Boolean).join(", ")}).`, "In Google Cloud: Google Auth Platform > Clients, create one of the type Web application.");
  if (!/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id)) return a.fix("Sign-in client", "GOOGLE_CLIENT_ID isn't a client id.", `${where} and copy the Client ID. It ends in .apps.googleusercontent.com`);

  const token = (refresh: string) =>
    ask(i.fetch, "https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: id, client_secret: secret }) });
  // A made-up token: Google checks the client first, so "bad token" means the client is right. Nothing is created.
  const r = await token("setup-check");
  if (!r.got) return a.down("Sign-in client", "Google", r.why);
  const error = str(at(r.body, "error"));
  if (error === "invalid_client" || error === "deleted_client" || error === "unauthorized_client") {
    return a.fix("Sign-in client", error === "deleted_client" ? "The client was deleted in Google Cloud." : "Google refuses GOOGLE_CLIENT_ID with GOOGLE_CLIENT_SECRET.", `${where}, add a new secret and paste it whole. Both must come from the same client.`);
  }
  if (error === "invalid_grant") a.ok("Sign-in client", "Google knows the client and its secret.");
  else a.look("Sign-in client", "Google gave an answer we don't know, so this isn't proven.", "Sign in on the site with your own Google account.");

  const back = hasSite(c) ? `${base(c)}/auth/google/callback` : "PUBLIC_BASE_URL/auth/google/callback";
  a.look(
    "A real sign-in",
    "Only a person signing in can prove the return address, the permission screen and that Google has approved us.",
    `${where}: Authorized redirect URIs must hold exactly ${back}. Under Audience the app must be "In production". Then sign up with a Google account outside your company and connect a profile.`,
  );
  await connected(i, a, token);
}

function pubsub(i: CheckInput, a: Area): void {
  const c = i.config;
  // The made-up ones in .env.example count as blank.
  const real = (v: string | undefined) => (v && !/\byour-(?:project|topic|host)\b/.test(v) ? v : undefined);
  const topic = real(c.GOOGLE_PUBSUB_TOPIC);
  const account = real(c.GOOGLE_PUBSUB_SERVICE_ACCOUNT);
  const audience = real(c.GOOGLE_PUBSUB_AUDIENCE);
  const missing = [!topic && "GOOGLE_PUBSUB_TOPIC", !audience && "GOOGLE_PUBSUB_AUDIENCE", !account && "GOOGLE_PUBSUB_SERVICE_ACCOUNT"].filter(Boolean);
  if (missing.length) return a.todo("Review notifications", `Not set up yet (${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} blank or still the example). The app won't start without them.`, "In Google Cloud: Pub/Sub. Create a topic and a push subscription with authentication (README, Google Cloud project).");
  let wrong = false;
  const fix = (text: string, act: string) => {
    wrong = true;
    a.fix("Review notifications", text, act);
  };
  const project = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/topics\/[A-Za-z][\w.~+%-]{2,254}$/.exec(topic!)?.[1];
  if (!project) fix("GOOGLE_PUBSUB_TOPIC isn't a full topic name.", "In Google Cloud: Pub/Sub > Topics, copy the topic name. It looks like projects/your-project/topics/your-topic.");
  if (account === GOOGLES_SENDER) fix("GOOGLE_PUBSUB_SERVICE_ACCOUNT is Google's own sender. That one only needs the Publisher role on the topic.", "Put in the service account you picked under Authentication on the push subscription.");
  else if (!/^[a-z0-9-]+@([a-z0-9-]+)\.iam\.gserviceaccount\.com$/.test(account!) && !/^\d+-compute@developer\.gserviceaccount\.com$/.test(account!)) fix("GOOGLE_PUBSUB_SERVICE_ACCOUNT isn't a service account's email.", "In Google Cloud: IAM > Service accounts, copy the email. It ends in .iam.gserviceaccount.com.");
  if (hasSite(c)) {
    const url = `${base(c)}/webhooks/google-pubsub`;
    if (audience !== url) fix(`GOOGLE_PUBSUB_AUDIENCE isn't ${url}. If it differs by one letter from the subscription's, every notification is refused.`, `In Google Cloud: Pub/Sub > Subscriptions, open the push subscription > Edit. Set the endpoint and the audience to ${url}, and put the same in GOOGLE_PUBSUB_AUDIENCE.`);
    if (!wrong) {
      a.look(
        "Review notifications",
        "The three settings have the right shape. The subscription itself can't be read without a Google Cloud sign-in.",
        `In Google Cloud: Pub/Sub. The topic must give ${GOOGLES_SENDER} the role Pub/Sub Publisher. The subscription must be a push to ${url} with authentication on, as ${account}, audience ${url}. To try it: Topics > Messages > Publish, any text. The subscription's unacked count must go back to 0.`,
      );
    }
  }
}

/** One day long past Google's delay, asked for the way the Monday summary asks. */
function oneDay(now: Date): string {
  const d = new Date(now.getTime() - 10 * 86400_000);
  const day = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
  const q = new URLSearchParams({ dailyMetrics: "CALL_CLICKS" });
  for (const end of ["start_date", "end_date"]) for (const [k, v] of Object.entries(day)) q.set(`dailyRange.${end}.${k}`, String(v));
  return q.toString();
}

const APIS: Array<[string, (a: string, l: string, now: Date) => string]> = [
  ["My Business Account Management", () => "https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=1"],
  ["My Business Business Information", (_a, l) => `https://mybusinessbusinessinformation.googleapis.com/v1/locations/${l}?readMask=name`],
  ["My Business Verifications", (_a, l) => `https://mybusinessverifications.googleapis.com/v1/locations/${l}/VoiceOfMerchantState`],
  ["My Business Notifications", (acc) => `https://mybusinessnotifications.googleapis.com/v1/${acc}/notificationSetting`],
  ["Business Profile Performance", (_a, l, now) => `https://businessprofileperformance.googleapis.com/v1/locations/${l}:fetchMultiDailyMetricsTimeSeries?${oneDay(now)}`],
  // Only the count: this is a customer's profile, and a check has no business reading their reviews.
  ["Google My Business (v4, reviews)", (acc, l) => `https://mybusiness.googleapis.com/v4/${acc}/locations/${l}/reviews?pageSize=1&fields=totalReviewCount`],
];

/** With someone connected, ask each Google API one small question on the oldest connected account (most likely your own test). */
async function connected(i: CheckInput, a: Area, token: (refresh: string) => Promise<Answer>): Promise<void> {
  if (!i.db) return;
  const act = 'Connect your own profile through the site first, then run this again: it asks each Google API one small question. Until Google approves the "Basic API Access" request every one of them refuses.';
  const r = await i.db.query<{ id: string; enc: string; acc: string; loc: string }>(
    `SELECT id, google_refresh_token_enc AS enc, google_account_name AS acc, google_location_id AS loc FROM accounts
     WHERE status IN ('pending', 'active') AND google_refresh_token_enc IS NOT NULL AND google_disconnected_at IS NULL AND google_account_name IS NOT NULL AND google_location_id IS NOT NULL ORDER BY created_at LIMIT 1`,
  );
  const who = r.rows[0];
  if (!who) return a.look("Google's APIs", "No connected profile to try them with yet.", act);
  let refresh: string;
  try {
    refresh = new TokenCipher(i.config.TOKEN_ENCRYPTION_KEY!, i.config.oldTokenKeys).decrypt(who.enc, `${who.id}:refresh`);
  } catch {
    return a.fix("Stored Google access", "TOKEN_ENCRYPTION_KEY can't open the Google access we have stored, so every connected owner is cut off.", "Put back the key that was used before (your password manager has it), or add it to TOKEN_ENCRYPTION_KEYS_OLD on both services.");
  }
  const t = await token(refresh);
  if (!t.got) return a.down("Google's APIs", "Google", t.why);
  const access = str(at(t.body, "access_token"));
  if (!access) return a.look("Google's APIs", "The account we tried has taken our access away, which says nothing about the settings.", act);
  const [acc, loc] = [who.acc, encodeURIComponent(who.loc)];
  const answers = await Promise.all(APIS.map(async ([name, url]) => ({ name, r: await ask(i.fetch, url(acc, loc, i.now), { headers: { authorization: `Bearer ${access}` } }) })));
  const good: string[] = [];
  for (const { name, r } of answers) {
    // Before approval Google answers "slow down" to the very first call, because the limit is 0 a minute.
    if (!r.got) {
      if (r.why === "it asked us to slow down") a.look(name, "Google says our limit is used up. Before it approves the access request, the limit is 0.", "In Google Cloud: APIs & Services > this API > Quotas. 0 queries a minute means not approved yet, 300 means approved.");
      else a.down(name, "Google", r.why);
      continue;
    }
    const reasons = rows(at(r.body, "error", "details")).map((d) => str(d.reason));
    if (reasons.includes("SERVICE_DISABLED") || /has not been used in project|is disabled/.test(str(at(r.body, "error", "message")))) a.fix(name, "This API is switched off in the Google Cloud project.", `In Google Cloud: APIs & Services > Library, find "${name}" and press Enable. If it isn't listed, Google hasn't approved the access request yet.`);
    else if (r.status === 200) good.push(name);
    else a.look(name, `Google answered ${r.status} for the account we tried.`, "It may be that one profile (no longer a manager, suspended). Look at the customer's page in /ops.");
    if (name.includes("Notifications") && r.status === 200 && str(at(r.body, "pubsubTopic")) !== i.config.GOOGLE_PUBSUB_TOPIC) {
      a.fix("Notifications of the connected account", "Google sends this account's reviews to another topic than GOOGLE_PUBSUB_TOPIC, or to none.", "If you changed the topic, each owner has to connect Google again. If not, look for a failed job \"Turning on review notifications\" in /ops/jobs. Reviews still arrive within 3 hours.");
    }
  }
  if (good.length) a.ok("Google's APIs", `${good.length === APIS.length ? "All of them answer" : `These answer: ${good.join(", ")}`} (tried on one connected profile, nothing read or kept).`);
}

