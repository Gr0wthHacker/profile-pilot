import { z } from "zod";
import { checkPublicKey } from "./lib/sealed.js";

/**
 * All configuration comes from environment variables. Every external service
 * has a mode switch (`mock` or `live`) so pieces can move to real credentials
 * one at a time. `ADAPTER_MODE` sets the default for all of them.
 */
const mode = z.enum(["mock", "live"]);

/** The refund rule we promise: the first payment only, on request, within 30 days. Nothing in the code refunds by itself (RUNBOOK.md says how). */
export const DEFAULT_REFUND_POLICY =
  "If Profile Pilot isn't for you, write to {support} within 30 days of your first payment and we'll refund that payment in full, whether it was for a month or a year. Later payments aren't refunded, and cancelling doesn't refund anything by itself.";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(3000),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),
  DATABASE_URL: z.string().optional(),
  DATABASE_SSL: z.enum(["off", "require", "verify"]).default("off"), // require: encrypted, any certificate (Render's internal one is self-signed)
  DATABASE_POOL_MAX: z.coerce.number().int().min(2).optional(), // connections per process; default 10 for the web, 2 per job slot plus 4 for a worker

  // Secrets used by the app itself
  TOKEN_ENCRYPTION_KEY: z.string().optional(), // 32 bytes, base64
  SESSION_SECRET: z.string().optional(),
  // While a secret is being replaced: the old ones, comma separated. They still open what they closed, and nothing new uses them.
  TOKEN_ENCRYPTION_KEYS_OLD: z.string().optional(),
  SESSION_SECRETS_OLD: z.string().optional(),
  TRIAL_HASH_SECRET: z.string().optional(), // keys the one-trial-each hashes; set once and never change it (default: SESSION_SECRET)

  ADAPTER_MODE: mode.default("mock"),
  GOOGLE_MODE: mode.optional(),
  SMS_MODE: mode.optional(),
  EMAIL_MODE: mode.optional(),
  STORAGE_MODE: mode.optional(),
  LLM_MODE: mode.optional(),
  BILLING_MODE: mode.optional(),
  VOICE_MODE: mode.optional(),
  TRANSCRIBE_MODE: mode.optional(),

  // Google Cloud project (one project for all customers, per Google policy)
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_PUBSUB_TOPIC: z.string().optional(), // projects/<project>/topics/<topic>
  GOOGLE_PUBSUB_AUDIENCE: z.string().optional(), // audience set on the push subscription
  GOOGLE_PUBSUB_SERVICE_ACCOUNT: z.string().optional(), // email of the push auth service account
  PUBSUB_MOCK_TOKEN: z.string().default("dev-pubsub-token"),

  // Telnyx shared texting line
  TELNYX_API_KEY: z.string().optional(),
  TELNYX_PUBLIC_KEY: z.string().optional(), // base64 ed25519 key for webhook signatures; two with a comma while Telnyx's key is being replaced
  TELNYX_MESSAGING_PROFILE_ID: z.string().optional(),
  TELNYX_FROM_NUMBERS: z.string().default("+15555550100"), // comma separated E.164
  TELNYX_MEDIA_HOSTS: z.string().default(".telnyx.com,.amazonaws.com"), // host suffixes inbound MMS media may come from (VERIFY)

  // Email (Postmark)
  POSTMARK_SERVER_TOKEN: z.string().optional(),
  POSTMARK_WEBHOOK_SECRET: z.string().optional(), // the password in the bounce webhook's URL
  EMAIL_FROM: z.string().default("Profile Pilot <pilot@example.com>"),
  POSTMARK_NOTICES_STREAM: z.string().default("broadcasts"), // the broadcast stream for notices to every customer; Postmark wants those apart from everyday mail

  // Object storage (any S3-compatible store: S3, R2, B2...)
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default("auto"),
  S3_ENDPOINT: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  PHOTO_LINK_TTL_SECONDS: z.coerce.number().int().default(20 * 60), // Google copies the photo when the post is made

  // Weekly encrypted copy of the database, outside the host (services/backup.ts). Off unless the public key is set.
  BACKUP_PUBLIC_KEY: z.string().optional(), // 32 bytes, base64 (npm run backup -- new-key). Its private half is never given to the app
  BACKUP_KEEP_DAYS: z.coerce.number().int().min(8).max(30).default(28), // copies older than this are deleted: customers who left age out with them
  BACKUP_S3_BUCKET: z.string().optional(), // these five fall back to the S3_ ones above
  BACKUP_S3_REGION: z.string().optional(),
  BACKUP_S3_ENDPOINT: z.string().optional(),
  BACKUP_S3_ACCESS_KEY_ID: z.string().optional(),
  BACKUP_S3_SECRET_ACCESS_KEY: z.string().optional(),

  // LLM (Anthropic)
  ANTHROPIC_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default("claude-haiku-5-5"), // short drafts and captions: the small model is enough

  // Stripe
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_PRICE_PILOT_MONTHLY: z.string().optional(),
  STRIPE_PRICE_PILOT_ANNUAL: z.string().optional(), // $390 a year; the yearly choice is offered only when this is set (always in mock mode)
  TRIAL_DAYS: z.coerce.number().int().default(14),
  BILLING_AUTOMATIC_TAX: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"), // Stripe Tax works out sales tax at checkout; turn it on once you are registered in a state

  // The company, on emails that need an address and on the terms and privacy pages
  COMPANY_NAME: z.string().optional(), // legal name, e.g. Profile Pilot LLC
  COMPANY_POSTAL_ADDRESS: z.string().optional(), // one line; a PO box is fine
  REFUND_POLICY_TEXT: z.string().default(DEFAULT_REFUND_POLICY), // on the terms page, the pricing answers, checkout and the cancel page. {support} becomes SUPPORT_EMAIL
  UNFINISHED_SETUP: z.enum(["cancel", "charge"]).default("cancel"), // someone who never finishes setup: cancel before the card is charged, or charge as agreed
  SUPPORT_HOURS_TEXT: z.string().default("We answer within one business day."), // one sentence, shown beside the support address
  SIGNUP_INVITE_CODE: z.string().optional(), // set: only people with this code can sign up. Blank: sign-up is open to everyone
  LEGAL_EFFECTIVE_DATE: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must look like 2026-12-26")
    .default("2026-12-26"), // the date the terms and privacy pages took effect

  // Calls tier ($59). Off until the flag is set.
  CALLS_TIER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  TELNYX_CONNECTION_ID: z.string().optional(), // Call Control application for the voice numbers
  CALLS_TEST_FROM_NUMBER: z.string().optional(), // one of our numbers, used to place the forwarding test call
  DEEPGRAM_API_KEY: z.string().optional(),
  STRIPE_PRICE_CALLS_MONTHLY: z.string().optional(),
  STRIPE_PRICE_CALLS_ANNUAL: z.string().optional(), // $590 a year; yearly Pilot + Calls is offered only when this is set (always in mock mode)
  CALL_RECORDING_RETENTION_DAYS: z.coerce.number().int().default(30),
  TELNYX_TTS_VOICE: z.string().optional(), // voice for the spoken prompts, Provider.Model.VoiceId (default AWS.Polly.Joanna-Neural)
  CALLS_QUIET_DAYS: z.coerce.number().int().min(3).default(14), // a working line with no calls for this long gets a "check forwarding" text
  CALLS_MINUTES_ALERT: z.coerce.number().int().min(1).default(300), // answered minutes in a month on one line that alert us (the price assumes 45)
  CALLS_MINUTES_MAX: z.coerce.number().int().min(1).default(1500), // past this the line stops taking messages for the month (about $20 of calls); the owner still hears who called

  // Behaviour
  APPROVAL_WINDOW_HOURS: z.coerce.number().default(48),
  STOP_GRACE_DAYS: z.coerce.number().min(0).max(7).default(3), // STOP closes the account after this; START before then keeps it
  BILLING_GRACE_DAYS: z.coerce.number().int().min(1).max(60).default(14), // a subscription that lapses (card kept failing) can be restarted for this long before the account closes
  CONSENT_RETENTION_YEARS: z.coerce.number().min(1).default(5), // after closing, name, number, email and consent records are kept this long (texting claims can be brought for 4 years)
  API_CONTENT_RETENTION_DAYS: z.coerce.number().int().default(30),
  SUMMARY_LOCAL_HOUR: z.coerce.number().int().min(0).max(23).default(8),
  WORKER_POLL_MS: z.coerce.number().int().default(1000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(8), // jobs at once per worker; the last slot is kept for missed calls
  SHUTDOWN_GRACE_SECONDS: z.coerce.number().int().min(1).max(290).default(25), // the host kills us at 30 unless told otherwise
  SUPPORT_EMAIL: z.string().default("help@example.com"), // shown in HELP replies and on the terms page
  OPERATOR_EMAILS: z.string().default(""), // comma separated Google emails allowed into /ops; empty turns the console off
  SENTRY_DSN: z.string().optional(), // send unexpected errors to this Sentry project (src/lib/error-report.ts); blank turns it off
  ALERT_WEBHOOK_URL: z.string().url().optional(), // Slack-style incoming webhook for failures that need a person
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1), // load balancers in front of the app
  CLIENT_IP_HEADER: z.string().optional(), // a header the edge always sets itself, e.g. cf-connecting-ip on Render; wins over TRUST_PROXY_HOPS
  RUN_WORKER: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
});

/** Every setting there is, for the setup check. */
export const SETTING_NAMES = Object.keys(schema.shape) as Array<keyof typeof schema.shape>;

export type Mode = z.infer<typeof mode>;

export interface Config extends Omit<z.infer<typeof schema>, "GOOGLE_MODE" | "SMS_MODE" | "EMAIL_MODE" | "STORAGE_MODE" | "LLM_MODE" | "BILLING_MODE" | "VOICE_MODE" | "TRANSCRIBE_MODE"> {
  modes: {
    google: Mode;
    sms: Mode;
    email: Mode;
    storage: Mode;
    llm: Mode;
    billing: Mode;
    voice: Mode;
    transcribe: Mode;
  };
  fromNumbers: string[];
  oldTokenKeys: string[];
  oldSessionSecrets: string[];
  /** Lowercase. Empty: no operator console and no morning email. */
  operatorEmails: string[];
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const config = toConfig(schema.parse(filledIn(env)));
  validateLive(config);
  // Links are made by adding a path. With a slash at the end every one gets two, and Google refuses a sign-in address that isn't exactly the one it knows.
  config.PUBLIC_BASE_URL = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  return config;
}

/**
 * The same settings for the setup check (src/preflight), which has to work before everything is filled in: nothing
 * is refused, and a value that can't be read is left out and named, with why.
 */
export function readSettings(env: Record<string, string | undefined> = process.env): { config: Config; unreadable: Array<{ name: string; why: string }> } {
  const given = filledIn(env);
  const r = schema.safeParse(given);
  if (r.success) return { config: toConfig(r.data), unreadable: [] };
  const unreadable = [...new Map(r.error.issues.map((i) => [String(i.path[0]), { name: String(i.path[0]), why: i.message }])).values()];
  for (const u of unreadable) delete given[u.name];
  return { config: toConfig(schema.parse(given)), unreadable };
}

/** A variable left blank in a dashboard or .env file means "not set", not an empty value. */
const filledIn = (env: Record<string, string | undefined>) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ""));

function toConfig(parsed: z.infer<typeof schema>): Config {
  const d = parsed.ADAPTER_MODE;
  return {
    ...parsed,
    modes: {
      google: parsed.GOOGLE_MODE ?? d,
      sms: parsed.SMS_MODE ?? d,
      email: parsed.EMAIL_MODE ?? d,
      storage: parsed.STORAGE_MODE ?? d,
      llm: parsed.LLM_MODE ?? d,
      billing: parsed.BILLING_MODE ?? d,
      voice: parsed.VOICE_MODE ?? d,
      transcribe: parsed.TRANSCRIBE_MODE ?? d,
    },
    fromNumbers: list(parsed.TELNYX_FROM_NUMBERS),
    oldTokenKeys: list(parsed.TOKEN_ENCRYPTION_KEYS_OLD),
    oldSessionSecrets: list(parsed.SESSION_SECRETS_OLD),
    REFUND_POLICY_TEXT: parsed.REFUND_POLICY_TEXT.replaceAll("{support}", parsed.SUPPORT_EMAIL),
    operatorEmails: [...new Set(list(parsed.OPERATOR_EMAILS).map((s) => s.toLowerCase()))],
  };
}

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Connections each process may hold. A job uses one at a time, two at most; the web service answers quickly and needs few. */
export function poolSize(c: Config, runsWorker: boolean, runsWeb: boolean): number {
  return c.DATABASE_POOL_MAX ?? (runsWorker ? 2 * c.WORKER_CONCURRENCY + 4 : 0) + (runsWeb ? 10 : 0);
}

/** Fail fast when a live mode is chosen without the keys it needs. */
function validateLive(c: Config): void {
  const missing: string[] = [];
  const need = (cond: boolean, names: Array<keyof Config>) => {
    if (!cond) return;
    for (const n of names) if (!c[n]) missing.push(String(n));
  };
  need(c.modes.google === "live", ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_PUBSUB_TOPIC", "GOOGLE_PUBSUB_AUDIENCE", "GOOGLE_PUBSUB_SERVICE_ACCOUNT"]);
  need(c.modes.sms === "live", ["TELNYX_API_KEY", "TELNYX_PUBLIC_KEY"]);
  need(c.modes.email === "live", ["POSTMARK_SERVER_TOKEN"]);
  need(c.modes.storage === "live", ["S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]);
  need(c.modes.llm === "live", ["ANTHROPIC_API_KEY"]);
  need(c.modes.billing === "live", ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_PILOT_MONTHLY"]);
  need(c.CALLS_TIER_ENABLED && c.modes.voice === "live", ["TELNYX_API_KEY", "TELNYX_PUBLIC_KEY", "TELNYX_CONNECTION_ID", "CALLS_TEST_FROM_NUMBER"]);
  need(c.CALLS_TIER_ENABLED && c.modes.transcribe === "live", ["DEEPGRAM_API_KEY"]);
  need(c.CALLS_TIER_ENABLED && c.modes.billing === "live", ["STRIPE_PRICE_CALLS_MONTHLY"]);
  need(c.NODE_ENV === "production", ["DATABASE_URL", "TOKEN_ENCRYPTION_KEY", "SESSION_SECRET"]);
  // Real customer tokens never get encrypted with the built-in dev key, whatever NODE_ENV says.
  need(activeModes(c).some(([, m]) => m === "live"), ["TOKEN_ENCRYPTION_KEY", "SESSION_SECRET"]);
  if (missing.length) {
    throw new Error(`Missing environment variables for live mode: ${[...new Set(missing)].join(", ")}`);
  }
  if (c.BACKUP_PUBLIC_KEY) checkPublicKey(c.BACKUP_PUBLIC_KEY); // a typo would otherwise surface as a failed copy next week
  if (c.NODE_ENV === "production") {
    // A mock adapter in production would accept unsigned webhooks and fake payments.
    const mocks = mockModes(c);
    if (mocks.length) throw new Error(`NODE_ENV=production cannot run mock adapters: ${mocks.join(", ")}`);
    if (!c.PUBLIC_BASE_URL.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must be https in production");
    if (Buffer.from(c.TOKEN_ENCRYPTION_KEY ?? "", "base64").length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes, base64");
    if ((c.SESSION_SECRET ?? "").length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
    // Defaults that customers would see, or that would send every text from a made-up number.
    const unset = [
      [/example\.com/i.test(c.SUPPORT_EMAIL), "SUPPORT_EMAIL"],
      [/example\.com/i.test(c.EMAIL_FROM), "EMAIL_FROM"],
      [c.fromNumbers.includes("+15555550100"), "TELNYX_FROM_NUMBERS"],
    ].filter(([bad]) => bad).map(([, n]) => n);
    if (unset.length) throw new Error(`Still set to an example value in production: ${unset.join(", ")}`);
  }
}

/** Settings the app runs without, but shouldn't in production: logged at every start. */
export function missingRecommended(c: Config): string[] {
  if (c.NODE_ENV !== "production") return [];
  return (["ALERT_WEBHOOK_URL", "POSTMARK_WEBHOOK_SECRET", "TRIAL_HASH_SECRET", "TELNYX_MESSAGING_PROFILE_ID", "COMPANY_NAME", "COMPANY_POSTAL_ADDRESS"] as const).filter((k) => !c[k]);
}

/** True when any adapter is a mock: used to warn loudly at startup and to gate dev-only routes. */
export function mockModes(c: Config): string[] {
  return activeModes(c).filter(([, m]) => m === "mock").map(([k]) => k);
}

/** The adapters in use: voice and transcription only count while the Calls tier is switched on. */
function activeModes(c: Config): Array<[string, Mode]> {
  return Object.entries(c.modes).filter(([k]) => c.CALLS_TIER_ENABLED || (k !== "voice" && k !== "transcribe"));
}
