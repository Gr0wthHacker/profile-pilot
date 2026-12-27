import { z } from "zod";

/**
 * All configuration comes from environment variables. Every external service
 * has a mode switch (`mock` or `live`) so pieces can move to real credentials
 * one at a time. `ADAPTER_MODE` sets the default for all of them.
 */
const mode = z.enum(["mock", "live"]);

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(3000),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),
  DATABASE_URL: z.string().optional(),

  // Secrets used by the app itself
  TOKEN_ENCRYPTION_KEY: z.string().optional(), // 32 bytes, base64
  SESSION_SECRET: z.string().optional(),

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
  TELNYX_PUBLIC_KEY: z.string().optional(), // base64 ed25519 key for webhook signatures
  TELNYX_MESSAGING_PROFILE_ID: z.string().optional(),
  TELNYX_FROM_NUMBERS: z.string().default("+15555550100"), // comma separated E.164
  TELNYX_MEDIA_HOSTS: z.string().default(".telnyx.com,.amazonaws.com"), // host suffixes inbound MMS media may come from (VERIFY)

  // Email (Postmark)
  POSTMARK_SERVER_TOKEN: z.string().optional(),
  EMAIL_FROM: z.string().default("Profile Pilot <pilot@example.com>"),

  // Object storage (any S3-compatible store: S3, R2, B2...)
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default("auto"),
  S3_ENDPOINT: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  PHOTO_LINK_TTL_SECONDS: z.coerce.number().int().default(20 * 60), // Google copies the photo when the post is made

  // LLM (Anthropic)
  ANTHROPIC_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default("claude-haiku-5-5"), // short drafts and captions: the small model is enough

  // Stripe
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_PRICE_PILOT_MONTHLY: z.string().optional(),
  STRIPE_PRICE_PILOT_ANNUAL: z.string().optional(), // $240 a year; the yearly choice is offered only when this is set (always in mock mode)
  TRIAL_DAYS: z.coerce.number().int().default(14),

  // Calls tier ($39). Off until the flag is set.
  CALLS_TIER_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  TELNYX_CONNECTION_ID: z.string().optional(), // Call Control application for the voice numbers
  CALLS_TEST_FROM_NUMBER: z.string().optional(), // one of our numbers, used to place the forwarding test call
  DEEPGRAM_API_KEY: z.string().optional(),
  STRIPE_PRICE_CALLS_MONTHLY: z.string().optional(),
  STRIPE_PRICE_CALLS_ANNUAL: z.string().optional(), // $390 a year; yearly Pilot + Calls is offered only when this is set (always in mock mode)
  CALL_RECORDING_RETENTION_DAYS: z.coerce.number().int().default(30),
  TELNYX_TTS_VOICE: z.string().optional(), // voice for the spoken prompts, Provider.Model.VoiceId (default AWS.Polly.Joanna-Neural)
  CALLS_QUIET_DAYS: z.coerce.number().int().min(3).default(14), // a working line with no calls for this long gets a "check forwarding" text

  // Behaviour
  APPROVAL_WINDOW_HOURS: z.coerce.number().default(48),
  STOP_GRACE_DAYS: z.coerce.number().min(0).max(7).default(3), // STOP closes the account after this; START before then keeps it
  BILLING_GRACE_DAYS: z.coerce.number().int().min(1).max(60).default(14), // a subscription that lapses (card kept failing) can be restarted for this long before the account closes
  CONSENT_RETENTION_YEARS: z.coerce.number().min(1).default(5), // after closing, name, number, email and consent records are kept this long (texting claims can be brought for 4 years)
  API_CONTENT_RETENTION_DAYS: z.coerce.number().int().default(30),
  SUMMARY_LOCAL_HOUR: z.coerce.number().int().min(0).max(23).default(8),
  WORKER_POLL_MS: z.coerce.number().int().default(1000),
  SUPPORT_EMAIL: z.string().default("help@example.com"), // shown in HELP replies and on the terms page
  ALERT_WEBHOOK_URL: z.string().url().optional(), // Slack-style incoming webhook for failures that need a person
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1), // load balancers in front of the app
  RUN_WORKER: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
});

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
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.parse(env);
  const d = parsed.ADAPTER_MODE;
  const config: Config = {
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
    fromNumbers: parsed.TELNYX_FROM_NUMBERS.split(",").map((s) => s.trim()).filter(Boolean),
  };
  validateLive(config);
  return config;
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
  if (c.NODE_ENV === "production") {
    // A mock adapter in production would accept unsigned webhooks and fake payments.
    const mocks = mockModes(c);
    if (mocks.length) throw new Error(`NODE_ENV=production cannot run mock adapters: ${mocks.join(", ")}`);
    if (!c.PUBLIC_BASE_URL.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must be https in production");
    if (Buffer.from(c.TOKEN_ENCRYPTION_KEY ?? "", "base64").length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes, base64");
    if ((c.SESSION_SECRET ?? "").length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  }
}

/** True when any adapter is a mock: used to warn loudly at startup and to gate dev-only routes. */
export function mockModes(c: Config): string[] {
  return activeModes(c).filter(([, m]) => m === "mock").map(([k]) => k);
}

/** The adapters in use: voice and transcription only count while the Calls tier is switched on. */
function activeModes(c: Config): Array<[string, Mode]> {
  return Object.entries(c.modes).filter(([k]) => c.CALLS_TIER_ENABLED || (k !== "voice" && k !== "transcribe"));
}
