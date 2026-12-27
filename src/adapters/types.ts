/**
 * Interfaces for every outside service. Each has a `mock` implementation (used by
 * tests, the simulator and local dev) and a `live` one. Business logic only ever
 * talks to these interfaces, so switching a service to real credentials is a config change.
 */

import type { TranscriptionAdapter, VoiceAdapter, VoicemailInput, VoicemailSummary } from "../calls/types.js";

// ---------- Google Business Profile ----------

export type GoogleTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: Date;
  idToken?: { sub: string; email?: string };
  /** Space-separated scopes Google actually granted (the owner can untick one). */
  scope?: string;
};

export type GoogleLocation = {
  accountName: string; // accounts/123
  locationId: string; // 456
  title: string;
  websiteUri?: string;
};

export type StarRating = 1 | 2 | 3 | 4 | 5;

export type GoogleReview = {
  name: string; // accounts/a/locations/l/reviews/r
  reviewerName: string;
  starRating: StarRating;
  comment: string;
  createTime: Date;
  /** Last change by the reviewer or a reply; Google lists reviews by this, newest first. */
  updateTime?: Date;
  reply?: { comment: string; updateTime?: Date; state?: ReplyState; policyReason?: string };
};

export type GoogleMediaItem = { name: string; sourceUrl?: string; createTime?: Date; category?: string };

export type GoogleLocalPost = { name: string; summary: string; createTime: Date; searchUrl?: string };

export type ReplyState = "PENDING" | "APPROVED" | "REJECTED";

export type DailyMetric = "CALL_CLICKS" | "WEBSITE_CLICKS" | "BUSINESS_DIRECTION_REQUESTS";

export type MetricSeries = Record<DailyMetric, Array<{ date: string; value: number }>>;

// Owner tools: the profile itself (Business Information v1) and whether Google shows it (Verifications v1).

/** Google leaves out zero fields: midnight at the start of the day is {}. 24:00 is midnight at the end of it. */
export type GoogleTimeOfDay = { hours?: number; minutes?: number };
export type GoogleDate = { year: number; month: number; day: number };
export type GoogleHoursPeriod = { openDay: string; openTime?: GoogleTimeOfDay; closeDay: string; closeTime?: GoogleTimeOfDay };
/** endDate may be at most one day after startDate, so days closed in a row are one period each. */
export type GoogleSpecialHours = { startDate: GoogleDate; endDate?: GoogleDate; closed?: boolean; openTime?: GoogleTimeOfDay; closeTime?: GoogleTimeOfDay };

export type GoogleProfile = {
  title: string;
  primaryPhone?: string;
  websiteUri?: string;
  category?: { name: string; displayName: string };
  regularHours: GoogleHoursPeriod[];
  specialHours: GoogleSpecialHours[];
  openStatus?: string; // OPEN | CLOSED_TEMPORARILY | CLOSED_PERMANENTLY
  newReviewUri?: string;
  /** Undefined when Google left it out, which can also mean false. */
  hasVoiceOfMerchant?: boolean;
  /** What customers see differs from these values: getGoogleUpdated says how. */
  hasGoogleUpdated: boolean;
};

/** Whether Google shows the profile and lets edits through. "unknown": Google's answer named no reason. */
export type ProfileStanding = "ok" | "suspended" | "disabled" | "unverified" | "verifying" | "duplicate" | "review" | "unknown";

export interface GoogleBusinessAdapter {
  authUrl(params: { state: string; redirectUri: string; purpose: "connect" | "login" }): string;
  exchangeCode(code: string, redirectUri: string): Promise<GoogleTokens>;
  refresh(refreshToken: string): Promise<GoogleTokens>;
  revoke(token: string): Promise<void>;

  listLocations(accessToken: string): Promise<GoogleLocation[]>;
  /** Point the Google account's review notifications at our Pub/Sub topic. */
  enableNotifications(accessToken: string, accountName: string): Promise<void>;

  disableNotifications(accessToken: string, accountName: string): Promise<void>;
  getReview(accessToken: string, reviewName: string): Promise<GoogleReview>;
  /** One page of reviews, newest-updated first (Google caps a page at 50). Pass nextPageToken back for the next page. */
  listReviews(
    accessToken: string,
    accountName: string,
    locationId: string,
    pageSize?: number,
    pageToken?: string,
  ): Promise<{ reviews: GoogleReview[]; averageRating?: number; totalReviewCount?: number; nextPageToken?: string }>;
  updateReply(accessToken: string, reviewName: string, comment: string): Promise<{ state?: ReplyState }>;

  /** One page of the location's own photos (not customers'). Order isn't promised. */
  listMedia(accessToken: string, accountName: string, locationId: string, pageToken?: string): Promise<{ items: GoogleMediaItem[]; nextPageToken?: string }>;
  /** Add a photo to the gallery (category AT_WORK). */
  createMedia(accessToken: string, accountName: string, locationId: string, sourceUrl: string): Promise<{ name: string }>;
  /** Publish a STANDARD local post with a CALL button. */
  createLocalPost(accessToken: string, accountName: string, locationId: string, input: { summary: string; photoUrl: string }): Promise<{ name: string; searchUrl?: string }>;

  /** The location's newest local posts (anyone's, not just ours), newest first. */
  listLocalPosts(accessToken: string, accountName: string, locationId: string, pageSize?: number): Promise<GoogleLocalPost[]>;

  getProfile(accessToken: string, locationId: string): Promise<GoogleProfile>;
  /** Replaces the whole list of special hours, so always pass the ones already there too. */
  updateSpecialHours(accessToken: string, locationId: string, periods: GoogleSpecialHours[]): Promise<void>;
  /** The profile as customers see it, with the fields that differ from the owner's values and those still being published. */
  getGoogleUpdated(accessToken: string, locationId: string): Promise<{ profile: GoogleProfile; differs: string[]; pending: string[] }>;
  getStanding(accessToken: string, locationId: string): Promise<ProfileStanding>;

  /** Daily metrics for an inclusive date range (YYYY-MM-DD). Fetched live; never stored. */
  fetchDailyMetrics(accessToken: string, locationId: string, start: string, end: string): Promise<MetricSeries>;
}

/** Verifies a Pub/Sub push request really came from Google. */
export interface PubSubVerifier {
  verify(authorizationHeader: string | undefined): Promise<boolean>;
}

// ---------- SMS / MMS ----------

export type InboundSms = {
  providerId: string;
  from: string;
  to: string;
  text: string;
  media: Array<{ url: string; contentType?: string; size?: number }>;
};

export interface SmsAdapter {
  send(input: { from: string; to: string; text: string }): Promise<{ providerId: string }>;
  /** Parse and authenticate an inbound webhook. Returns null for events we ignore (delivery receipts etc). */
  parseInbound(rawBody: string, headers: Record<string, string | string[] | undefined>): InboundSms | null;
  downloadMedia(url: string): Promise<{ data: Buffer; contentType?: string }>;
}

export class WebhookAuthError extends Error {}

// ---------- Email ----------

export interface EmailAdapter {
  send(input: { to: string; subject: string; text: string }): Promise<{ providerId?: string }>;
}

// ---------- Object storage ----------

export interface StorageAdapter {
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** A short-lived public link Google can fetch the photo from. */
  signedUrl(key: string, ttlSeconds: number): Promise<string>;
  delete(key: string): Promise<void>;
}

// ---------- LLM ----------

export type DraftInput = {
  businessName: string;
  ownerFirstName: string;
  starRating: StarRating;
  reviewerFirstName: string;
  reviewText: string;
  pastReplies: string[];
};

export type CaptionInput = {
  businessName: string;
  ownerText: string;
  image: { data: Buffer; mediaType: "image/jpeg" | "image/png" };
};

export interface LlmAdapter {
  draftReviewReply(input: DraftInput): Promise<string>;
  writeCaption(input: CaptionInput): Promise<string>;
  /** Calls tier: turn the caller's three recorded answers into a one-line alert. */
  summarizeVoicemail(input: VoicemailInput): Promise<VoicemailSummary>;
}

// ---------- Billing ----------

export type BillingEvent = (
  | { type: "checkout_completed"; accountId: string; customerId: string; subscriptionId: string; plan?: Plan }
  | {
      type: "subscription_updated";
      accountId?: string;
      customerId: string;
      subscriptionId: string;
      status: string;
      trialEnd: Date | null;
      plan?: Plan;
      interval?: BillingInterval;
      /** Stripe's pause_collection is set: the subscription stays "active" but nothing is collected. Undefined means not reported (kept as is). */
      collectionPaused?: boolean;
    }
  | { type: "subscription_deleted"; customerId: string; subscriptionId: string }
  | { type: "trial_will_end"; customerId: string; trialEnd: Date | null }
  | { type: "payment_failed"; customerId: string; subscriptionId?: string }
  | { type: "checkout_expired"; accountId: string; customerId?: string }
  /** A card payment was disputed (charge.dispute.created). Stripe's dispute names the charge, not the customer. */
  | { type: "dispute_opened"; disputeId: string; chargeId?: string; customerId?: string; status: string; reason?: string; amount?: number; currency?: string }
  /** The dispute ended (charge.dispute.closed): status is won, lost, warning_closed or prevented. */
  | { type: "dispute_closed"; disputeId: string; chargeId?: string; customerId?: string; status: string; reason?: string; amount?: number; currency?: string }
  | { type: "ignored"; stripeType: string }
) & {
  /** Stripe's event id, for de-duplicating redeliveries. */
  eventId?: string;
  /** When Stripe created the event: events can arrive out of order. */
  created?: Date;
};

/** Pilot is $24 a month; Pilot + Calls is $39 (only offered while CALLS_TIER_ENABLED=true). */
export type Plan = "pilot" | "calls";

/** Monthly or yearly. Yearly is ten times monthly: Pilot $240, Pilot + Calls $390. */
export type BillingInterval = "month" | "year";

export interface BillingAdapter {
  createCheckout(input: { accountId: string; email: string; customerId?: string; plan: Plan; interval: BillingInterval; successUrl: string; cancelUrl: string; trialDays: number }): Promise<{ url: string }>;
  createPortal(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  cancelSubscription(subscriptionId: string): Promise<void>;
  /** The Stripe customer a charge belongs to (a dispute event only names the charge). Null if the charge has none. */
  customerForCharge(chargeId: string): Promise<string | null>;
  parseWebhook(rawBody: string, signature: string | undefined): BillingEvent;
}

// ---------- Alerts ----------

/** Failures a person needs to look at: a job that gave up, an offboarding that couldn't finish. */
export interface AlertAdapter {
  send(input: { title: string; detail?: Record<string, unknown> }): Promise<void>;
}

export type Adapters = {
  alerts: AlertAdapter;
  google: GoogleBusinessAdapter;
  pubsub: PubSubVerifier;
  sms: SmsAdapter;
  email: EmailAdapter;
  storage: StorageAdapter;
  llm: LlmAdapter;
  billing: BillingAdapter;
  voice: VoiceAdapter;
  transcriber: TranscriptionAdapter;
};

/** The refresh token no longer works: the owner revoked access, changed their password, or the grant expired. */
export class GoogleGrantRevokedError extends Error {
  constructor() {
    super("Google access was revoked (invalid_grant)");
  }
}
