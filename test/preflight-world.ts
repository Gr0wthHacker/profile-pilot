import { randomBytes } from "node:crypto";
import { readSettings } from "../src/config.js";
import { newKeyPair } from "../src/lib/sealed.js";
import type { Lookups } from "../src/preflight/dns.js";
import { type CheckInput, type Finding, runChecks } from "../src/preflight/index.js";
import type { Bucket, ExpiryRule } from "../src/preflight/storage.js";
import { STRIPE_API_VERSION, STRIPE_EVENTS } from "../src/preflight/stripe.js";
import { TELNYX_START_REPLY, TELNYX_STOP_KEYWORDS, TELNYX_STOP_REPLY } from "../src/services/telnyx-replies.js";

/** Every setting filled in and every supplier account set up right. Each test breaks one thing. */

export const SITE = "https://pilot-shop.net";
const secret = () => randomBytes(32).toString("base64");

export const goodEnv = (): Record<string, string> => ({
  NODE_ENV: "production",
  ADAPTER_MODE: "live",
  PUBLIC_BASE_URL: SITE,
  TOKEN_ENCRYPTION_KEY: secret(),
  SESSION_SECRET: secret(),
  TRIAL_HASH_SECRET: secret(),
  COMPANY_NAME: "Pilot & Shop LLC",
  COMPANY_POSTAL_ADDRESS: "PO Box 1, Austin, TX 78701",
  SUPPORT_EMAIL: "help@pilot-shop.net",
  EMAIL_FROM: "Profile Pilot <pilot@pilot-shop.net>",
  OPERATOR_EMAILS: "founder@pilot-shop.net",
  ALERT_WEBHOOK_URL: "https://hooks.chat.test/services/T0/B0/alertsecret",
  SIGNUP_INVITE_CODE: "TRADES2027",
  GOOGLE_CLIENT_ID: "1234567890-abc123def.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "GOCSPX-googlesecret",
  GOOGLE_PUBSUB_TOPIC: "projects/pilot-shop-prod/topics/reviews",
  GOOGLE_PUBSUB_AUDIENCE: `${SITE}/webhooks/google-pubsub`,
  GOOGLE_PUBSUB_SERVICE_ACCOUNT: "push@pilot-shop-prod.iam.gserviceaccount.com",
  TELNYX_API_KEY: "KEY0123456789ABCDEF_telnyxsecret",
  TELNYX_PUBLIC_KEY: randomBytes(32).toString("base64"),
  TELNYX_MESSAGING_PROFILE_ID: "4001-profile",
  TELNYX_FROM_NUMBERS: "+15125550100",
  POSTMARK_SERVER_TOKEN: "postmark-server-token",
  POSTMARK_WEBHOOK_SECRET: "bouncepassword0123456789",
  S3_BUCKET: "photos",
  S3_ENDPOINT: "https://acct.storage.test",
  S3_ACCESS_KEY_ID: "photo-key-id",
  S3_SECRET_ACCESS_KEY: "photo-secret",
  BACKUP_PUBLIC_KEY: newKeyPair().publicKey,
  BACKUP_S3_BUCKET: "copies",
  BACKUP_S3_ACCESS_KEY_ID: "copies-key-id",
  BACKUP_S3_SECRET_ACCESS_KEY: "copies-secret",
  ANTHROPIC_API_KEY: "sk-ant-anthropicsecret",
  STRIPE_SECRET_KEY: "sk_test_stripesecret123",
  STRIPE_WEBHOOK_SECRET: "whsec_stripewebhooksecret",
  STRIPE_PRICE_PILOT_MONTHLY: "price_month",
  STRIPE_PRICE_PILOT_ANNUAL: "price_year",
});

export type Reply = { status?: number; body?: unknown; headers?: Array<[string, string]> } | "down";
export type World = {
  env: Record<string, string>;
  /** "METHOD address" (no query) and what is answered. A function sees the request. */
  answers: Record<string, Reply | ((url: URL, init: RequestInit) => Reply)>;
  dns: Record<string, string[] | null | "down">;
  buckets: Record<string, FakeBucket>;
  /** Every request made: "METHOD address". */
  asked: string[];
  overrides: Partial<CheckInput>;
};

export class FakeBucket implements Bucket {
  files = new Map<string, Buffer>();
  written: string[] = [];
  rules: ExpiryRule[] | "hidden" = [{ prefix: "", days: 35 }];
  fail: Partial<Record<"put" | "get" | "delete" | "expiry", string>> = {};
  private maybe(op: "put" | "get" | "delete" | "expiry") {
    const name = this.fail[op];
    if (name) throw Object.assign(new Error(`${name} for photo-secret`), { name });
  }
  async put(k: string, d: Buffer) {
    this.maybe("put");
    this.written.push(k);
    this.files.set(k, d);
  }
  async get(k: string) {
    this.maybe("get");
    return this.files.get(k)!;
  }
  async delete(k: string) {
    this.maybe("delete");
    this.files.delete(k);
  }
  async expiry() {
    this.maybe("expiry");
    return this.rules;
  }
}

export const T = "https://api.telnyx.com/v2";
export const S = "https://api.stripe.com/v1";
export const P = "https://api.postmarkapp.com";
const price = (dollars: number, interval: string) => ({ body: { active: true, currency: "usd", unit_amount: dollars * 100, recurring: { interval, interval_count: 1 }, tax_behavior: "exclusive", product: { active: true } } });
const page = "<h1>Terms</h1><p>In effect from January 4, 2027. &quot;We&quot; mean Pilot &amp; Shop LLC.</p><p>Pilot &amp; Shop LLC, PO Box 1, Austin, TX 78701. Email <a>help@pilot-shop.net</a></p>";
const hook = (stream: string) => ({ Url: `https://postmark:bouncepassword0123456789@pilot-shop.net/webhooks/postmark`, MessageStream: stream, Triggers: { Bounce: { Enabled: true }, SpamComplaint: { Enabled: true }, SubscriptionChange: { Enabled: true } } });

export function goodWorld(): World {
  return {
    env: goodEnv(),
    asked: [],
    overrides: {},
    buckets: { photos: new FakeBucket(), copies: new FakeBucket() },
    dns: { "address google.com": ["203.0.113.8"], "address pilot-shop.net": ["203.0.113.7"], "mx pilot-shop.net": ["mx.mail.test"], "txt pilot-shop.net": ["v=spf1 include:_spf.mail.test ~all", "other=1"], "cname pm-bounces.pilot-shop.net": ["pm.mtasv.net"], "txt _dmarc.pilot-shop.net": ["v=DMARC1; p=none"] },
    answers: {
      [`GET ${SITE}/healthz`]: { body: { ok: true } },
      [`GET ${SITE}/readyz`]: { body: { ok: true } },
      [`GET ${SITE}/workerz`]: { body: { ok: true, problems: [] } },
      [`GET ${SITE}/terms`]: { body: page },
      [`GET ${SITE}/privacy`]: { body: page },
      [`GET ${SITE}/start`]: { body: "<form>", headers: [["set-cookie", "__Host-pp_form=x; Path=/; HttpOnly; Secure; SameSite=Lax"]] },
      [`POST ${SITE}/webhooks/telnyx`]: { status: 401 },
      [`POST ${SITE}/webhooks/telnyx-voice`]: { status: 401 },
      [`POST ${SITE}/webhooks/google-pubsub`]: { status: 401 },
      [`POST ${SITE}/webhooks/stripe`]: { status: 400 },
      [`POST ${SITE}/webhooks/postmark`]: { status: 401 },
      "POST https://oauth2.googleapis.com/token": { status: 400, body: { error: "invalid_grant" } },
      [`GET ${T}/balance`]: { body: { data: { available_credit: "50.00", currency: "USD" } } },
      [`GET ${T}/messaging_profiles/4001-profile`]: { body: { data: { enabled: true, webhook_url: `${SITE}/webhooks/telnyx`, webhook_failover_url: `${SITE}/webhooks/telnyx`, webhook_api_version: "2", whitelisted_destinations: ["US"], v1_secret: "profile-v1-secret", features: { ai_opt_out_detection_enabled: false } } } },
      [`GET ${T}/messaging_profiles/4001-profile/autoresp_configs`]: { body: { data: [{ op: "stop", country_code: "*", keywords: TELNYX_STOP_KEYWORDS, resp_text: TELNYX_STOP_REPLY }, { op: "start", country_code: "*", keywords: ["Start", "UNSTOP"], resp_text: TELNYX_START_REPLY }] } },
      [`GET ${T}/phone_numbers`]: (u) => ({ body: { data: [{ id: "99", phone_number: `+${u.searchParams.get("filter[phone_number]")}`, status: "active", connection_id: "app-1" }] } }),
      [`GET ${T}/phone_numbers/99/messaging`]: { body: { data: { messaging_profile_id: "4001-profile", type: "long-code", features: { sms: { domestic_two_way: true }, mms: { domestic_two_way: true } } } } },
      [`GET ${T}/10dlc/phone_number_campaigns/%2B15125550100`]: { body: { phoneNumber: "+15125550100", campaignId: "camp-1", assignmentStatus: "ASSIGNED" } },
      [`GET ${T}/10dlc/campaign/camp-1`]: { body: { campaignStatus: "MNO_PROVISIONED", mock: false, embeddedLink: true, embeddedPhone: true } },
      [`GET ${T}/call_control_applications/app-1`]: { body: { data: { active: true, webhook_event_url: `${SITE}/webhooks/telnyx-voice`, webhook_event_failover_url: `${SITE}/webhooks/telnyx-voice`, webhook_api_version: "2" } } },
      "GET https://api.deepgram.com/v1/auth/token": { body: {} },
      [`GET ${P}/server`]: { body: { DeliveryType: "Live", ApiTokens: ["postmark-server-token"] } },
      [`GET ${P}/message-streams`]: { body: { MessageStreams: [{ ID: "outbound", MessageStreamType: "Transactional", ArchivedAt: null }, { ID: "broadcasts", MessageStreamType: "Broadcasts", ArchivedAt: null }] } },
      [`GET ${P}/webhooks`]: { body: { Webhooks: [hook("outbound"), hook("broadcasts")] } },
      [`GET ${P}/messages/outbound`]: { body: { TotalCount: 3 } },
      "GET https://api.anthropic.com/v1/models/claude-haiku-5-5": { body: { id: "claude-haiku-5-5" } },
      "POST https://api.anthropic.com/v1/messages": { body: { content: [{ type: "text", text: "OK" }] } },
      [`GET ${S}/prices/price_month`]: price(24, "month"),
      [`GET ${S}/prices/price_year`]: price(240, "year"),
      [`GET ${S}/prices/price_calls`]: price(39, "month"),
      [`GET ${S}/prices/price_calls_year`]: price(390, "year"),
      [`GET ${S}/prices`]: { body: { data: [] } },
      [`GET ${S}/webhook_endpoints`]: { body: { data: [{ url: `${SITE}/webhooks/stripe`, status: "enabled", api_version: STRIPE_API_VERSION, enabled_events: STRIPE_EVENTS }] } },
      [`GET ${S}/billing_portal/configurations`]: { body: { data: [{ active: true, features: { payment_method_update: { enabled: true }, subscription_cancel: { enabled: true, mode: "at_period_end" }, customer_update: { enabled: true, allowed_updates: ["address"] }, subscription_update: { enabled: false } } }] } },
      [`GET ${S}/account`]: { body: { charges_enabled: true, payouts_enabled: true } },
      [`GET ${S}/tax/settings`]: { body: { status: "active" } },
      [`GET ${S}/tax/registrations`]: { body: { data: [{ id: "taxreg_1" }] } },
      ...Object.fromEntries(["customers", "subscriptions", "invoices", "charges", "checkout/sessions"].map((x) => [`GET ${S}/${x}`, { body: { data: [{ id: "x", email: "someone@customer.test" }] } }])),
    },
  };
}

export function fakeFetch(w: World): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const key = `${init.method ?? "GET"} ${url.origin}${url.pathname}`;
    w.asked.push(key);
    const found = w.answers[key];
    const a = typeof found === "function" ? found(url, init) : found;
    if (a === "down") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    if (!a) return new Response(JSON.stringify({ errors: [{ title: "not found" }] }), { status: 404 });
    return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {}), { status: a.status ?? 200, headers: a.headers });
  }) as typeof fetch;
}

function fakeDns(w: World): Lookups {
  const look = (kind: string) => async (host: string) => {
    const r = w.dns[`${kind} ${host}`] ?? null;
    if (r === "down") throw Object.assign(new Error("queryTxt ETIMEOUT"), { code: "ETIMEOUT" });
    return r;
  };
  return { address: look("address"), txt: look("txt"), mx: look("mx"), cname: look("cname") };
}

export const NOW = new Date("2027-01-10T15:00:00Z");

export function inputOf(w: World): CheckInput {
  return { ...readSettings(w.env), stage: "setup", askAi: false, now: NOW, where: "worker", db: null, fetch: fakeFetch(w), dns: fakeDns(w), buckets: (s) => w.buckets[s.bucket] ?? Object.assign(new FakeBucket(), { fail: { put: "NoSuchBucket" } }), ...w.overrides };
}

/** Break one thing, run everything, and get back what isn't fine (or everything, with find()). */
export async function check(breakIt: (w: World) => void = () => {}): Promise<{ all: Finding[]; fix: Finding[]; todo: Finding[]; look: Finding[]; find: (name: string) => Finding | undefined; w: World }> {
  const w = goodWorld();
  breakIt(w);
  const all = await runChecks(inputOf(w));
  const by = (s: Finding["status"]) => all.filter((f) => f.status === s);
  return { all, fix: by("fix"), todo: by("todo"), look: by("look"), find: (name) => all.find((f) => f.name === name), w };
}
