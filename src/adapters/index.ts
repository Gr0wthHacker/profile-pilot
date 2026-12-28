import type { Config } from "../config.js";
import { EmailAlerts, FirstThatWorks, LogAlerts, WebhookAlerts } from "./alerts.js";
import { AnthropicLlm } from "./anthropic.js";
import { S3BackupStore } from "./backup-store.js";
import { LiveGoogle, LivePubSubVerifier } from "./google-live.js";
import { MockBilling, MockEmail, MockGoogle, MockLlm, MockPubSubVerifier, MockSms, MockStorage } from "./mocks.js";
import { PostmarkEmail } from "./postmark.js";
import { S3Storage } from "./s3.js";
import { StripeBilling } from "./stripe.js";
import { TelnyxSms } from "./telnyx.js";
import { DeepgramTranscriber } from "../calls/deepgram.js";
import { MockTranscriber, MockVoice } from "../calls/mocks.js";
import { TelnyxVoice } from "../calls/telnyx-voice.js";
import type { Adapters, AlertAdapter, EmailAdapter } from "./types.js";

/** The backup settings, each falling back to the photo bucket's when it is blank. */
export function backupStore(c: Config): S3BackupStore {
  return new S3BackupStore(c.BACKUP_S3_BUCKET ?? c.S3_BUCKET!, {
    region: c.BACKUP_S3_REGION ?? c.S3_REGION,
    endpoint: c.BACKUP_S3_ENDPOINT ?? c.S3_ENDPOINT,
    accessKeyId: c.BACKUP_S3_ACCESS_KEY_ID ?? c.S3_ACCESS_KEY_ID!,
    secretAccessKey: c.BACKUP_S3_SECRET_ACCESS_KEY ?? c.S3_SECRET_ACCESS_KEY!,
  });
}

/** The webhook first, then the operators' inboxes. Log lines nobody reads are the last resort, not the default. */
export function alertAdapter(c: Config, email: EmailAdapter): AlertAdapter {
  const consoleUrl = c.operatorEmails.length ? `${c.PUBLIC_BASE_URL}/ops` : undefined;
  const ways = [
    ...(c.ALERT_WEBHOOK_URL ? [new WebhookAlerts(c.ALERT_WEBHOOK_URL, undefined, consoleUrl)] : []),
    ...(c.modes.email === "live" && c.operatorEmails.length ? [new EmailAlerts(email, c.operatorEmails, consoleUrl)] : []),
  ];
  return ways.length ? new FirstThatWorks(ways) : new LogAlerts();
}

/** Build each adapter in mock or live mode according to config. Live modes are validated in loadConfig. */
export function buildAdapters(c: Config): Adapters {
  const m = c.modes;
  const email = m.email === "live" ? new PostmarkEmail(c.POSTMARK_SERVER_TOKEN!, c.EMAIL_FROM, undefined, c.POSTMARK_NOTICES_STREAM, c.SUPPORT_EMAIL) : new MockEmail();
  return {
    alerts: alertAdapter(c, email),
    google: m.google === "live" ? new LiveGoogle(c.GOOGLE_CLIENT_ID!, c.GOOGLE_CLIENT_SECRET!, c.GOOGLE_PUBSUB_TOPIC!) : new MockGoogle(),
    pubsub: m.google === "live" ? new LivePubSubVerifier(c.GOOGLE_PUBSUB_AUDIENCE!, c.GOOGLE_PUBSUB_SERVICE_ACCOUNT!) : new MockPubSubVerifier(c.PUBSUB_MOCK_TOKEN),
    sms: m.sms === "live" ? new TelnyxSms(c.TELNYX_API_KEY!, c.TELNYX_PUBLIC_KEY!, c.TELNYX_MESSAGING_PROFILE_ID, undefined, undefined, c.TELNYX_MEDIA_HOSTS.split(",").map((h) => h.trim()).filter(Boolean)) : new MockSms(),
    email,
    storage:
      m.storage === "live"
        ? new S3Storage(c.S3_BUCKET!, { region: c.S3_REGION, endpoint: c.S3_ENDPOINT, accessKeyId: c.S3_ACCESS_KEY_ID!, secretAccessKey: c.S3_SECRET_ACCESS_KEY! })
        : new MockStorage(),
    backups: c.BACKUP_PUBLIC_KEY && m.storage === "live" ? backupStore(c) : undefined,
    llm: m.llm === "live" ? new AnthropicLlm(c.ANTHROPIC_API_KEY!, c.LLM_MODEL) : new MockLlm(),
    voice: c.CALLS_TIER_ENABLED && m.voice === "live" ? new TelnyxVoice(c.TELNYX_API_KEY!, c.TELNYX_PUBLIC_KEY!, c.TELNYX_CONNECTION_ID!, undefined, undefined, c.TELNYX_TTS_VOICE || undefined) : new MockVoice(),
    transcriber: c.CALLS_TIER_ENABLED && m.transcribe === "live" ? new DeepgramTranscriber(c.DEEPGRAM_API_KEY!) : new MockTranscriber(),
    billing: m.billing === "live"
      ? new StripeBilling(c.STRIPE_SECRET_KEY!, c.STRIPE_WEBHOOK_SECRET!, {
          pilotMonthly: c.STRIPE_PRICE_PILOT_MONTHLY!,
          pilotAnnual: c.STRIPE_PRICE_PILOT_ANNUAL,
          callsMonthly: c.CALLS_TIER_ENABLED ? c.STRIPE_PRICE_CALLS_MONTHLY : undefined,
          callsAnnual: c.CALLS_TIER_ENABLED ? c.STRIPE_PRICE_CALLS_ANNUAL : undefined,
        }, { automaticTax: c.BILLING_AUTOMATIC_TAX })
      : new MockBilling(c.PUBLIC_BASE_URL),
  };
}
