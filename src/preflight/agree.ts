import { createHash, createHmac } from "node:crypto";
import type { Config } from "../config.js";
import type { Area, FromWeb } from "./types.js";

/**
 * Settings the web service and the worker both read. A test keeps this list the same as render.yaml's.
 * The two are typed in once and copied by the host, but anyone can change one by hand later.
 */
export const SHARED = [
  "ADAPTER_MODE", "TOKEN_ENCRYPTION_KEY", "SESSION_SECRET", "TRIAL_HASH_SECRET", "LLM_MODEL", "S3_REGION", "CALLS_TIER_ENABLED", "CALLS_MINUTES_ALERT", "CALLS_MINUTES_MAX",
  "BILLING_GRACE_DAYS", "CONSENT_RETENTION_YEARS", "BACKUP_KEEP_DAYS", "UNFINISHED_SETUP", "REFUND_POLICY_TEXT", "SUPPORT_HOURS_TEXT", "POSTMARK_NOTICES_STREAM",
  "PUBLIC_BASE_URL", "SUPPORT_EMAIL", "COMPANY_NAME", "COMPANY_POSTAL_ADDRESS", "SIGNUP_INVITE_CODE", "ALERT_WEBHOOK_URL", "SENTRY_DSN", "BACKUP_PUBLIC_KEY", "OPERATOR_EMAILS",
  "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_PUBSUB_TOPIC", "GOOGLE_PUBSUB_AUDIENCE", "GOOGLE_PUBSUB_SERVICE_ACCOUNT",
  "TELNYX_API_KEY", "TELNYX_PUBLIC_KEY", "TELNYX_MESSAGING_PROFILE_ID", "TELNYX_FROM_NUMBERS",
  "POSTMARK_SERVER_TOKEN", "POSTMARK_WEBHOOK_SECRET", "EMAIL_FROM", "S3_BUCKET", "S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY",
  "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_PILOT_MONTHLY", "STRIPE_PRICE_PILOT_ANNUAL", "BILLING_AUTOMATIC_TAX",
  "TELNYX_CONNECTION_ID", "CALLS_TEST_FROM_NUMBER", "DEEPGRAM_API_KEY", "STRIPE_PRICE_CALLS_MONTHLY", "STRIPE_PRICE_CALLS_ANNUAL",
] as const satisfies ReadonlyArray<keyof Config>;

/**
 * A short fingerprint of each shared setting, to compare without passing the values themselves around. Made with the
 * encryption key, which isn't in the database, so what is stored can't be used to guess a password.
 */
export function fingerprints(c: Config, salt: string): Record<string, string> {
  const key = c.TOKEN_ENCRYPTION_KEY ?? "";
  const print = (name: string, value: unknown): string => {
    if (value === undefined || value === "") return "";
    const h = name === "TOKEN_ENCRYPTION_KEY" ? createHash("sha256").update(`${salt}:${String(value)}`) : createHmac("sha256", key).update(`${salt}:${name}:${String(value)}`);
    return h.digest("hex").slice(0, 12);
  };
  return Object.fromEntries(SHARED.map((n) => [n, print(n, c[n])]));
}

export function checkAgreement(mine: Config, web: FromWeb, a: Area): void {
  const ours = fingerprints(mine, web.salt);
  const act = "At the host: open the worker's Environment page and the web service's, make the two the same, and deploy both.";
  // Every other fingerprint is made with this one, so they can only be compared once it agrees.
  if (ours.TOKEN_ENCRYPTION_KEY !== web.prints.TOKEN_ENCRYPTION_KEY) return a.fix("Web and worker", "TOKEN_ENCRYPTION_KEY isn't the same on the two services, so the worker can't use the Google access the web service stored. The other settings are compared once this is right.", act);
  const differ = SHARED.filter((n) => ours[n] !== web.prints[n]);
  if (!differ.length) return a.ok("Web and worker", `Both have the same ${SHARED.length} shared settings.`);
  a.fix("Web and worker", `The two services don't have the same ${differ.map((n) => `${n}${!ours[n] ? " (blank on the worker)" : !web.prints[n] ? " (blank on the web service)" : ""}`).join(", ")}.`, act);
}
