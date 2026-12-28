/**
 * Interfaces for every outside service. Each has a `mock` implementation (used by
 * tests, the simulator and local dev) and a `live` one. Business logic only ever
 * talks to these interfaces, so switching a service to real credentials is a config change.
 */

import type { Readable } from "node:stream";
import type { TranscriptionAdapter, VoiceAdapter, VoicemailInput, VoicemailSummary } from "../calls/types.js";

// ---------- Google Business Profile ----------

export type GoogleTokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: Date;
  idToken?: { sub: string; email?: string; emailVerified?: boolean };
  /** Space-separated scopes Google actually granted (the owner can untick one). */
  scope?: string;
};

export type GoogleLocation = {
  accountName: string; // accounts/123
  locationId: string; // 456
  title: string;
  websiteUri?: string;
  /** "123 Main St, Austin". Not set for a business that hides its address. */
  address?: string;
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

/** Google moderates posts too: PROCESSING isn't showing yet, REJECTED never will. */
export type LocalPostState = "LIVE" | "PROCESSING" | "REJECTED";

export type GoogleLocalPost = { name: string; summary: string; createTime: Date; searchUrl?: string; state?: LocalPostState };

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
  /** One review. Google leaves the reply's moderation state and policy reason out here; only listReviews has them. */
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

/** Why a text can't get through. The first two are about the owner's phone, the last two about us. */
export type TextFailure = "blocked" | "bad_number" | "content" | "sender" | "carrier";

/** What the carrier finally said about a text we sent. */
export type DeliveryReceipt = { providerId: string; status: "delivered" | "failed" | "unconfirmed"; code?: string; detail?: string; reason?: TextFailure };

export type SmsEvent = { type: "inbound"; sms: InboundSms } | { type: "receipt"; receipt: DeliveryReceipt } | { type: "ignored" };

/** A provider refused a message for a reason that trying again can't change. */
export class SendRejectedError extends Error {
  constructor(
    message: string,
    public reason: TextFailure | "bad_address",
    public code?: string,
  ) {
    super(message);
  }
}

export interface SmsAdapter {
  /** Throws SendRejectedError when a retry can't help. */
  send(input: { from: string; to: string; text: string }): Promise<{ providerId: string }>;
  /** Authenticate a webhook, then say what it is: a text to us, or a receipt for one of ours. */
  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): SmsEvent;
  /** parseWebhook for callers that only care about texts to us: null for anything else. */
  parseInbound(rawBody: string, headers: Record<string, string | string[] | undefined>): InboundSms | null;
  downloadMedia(url: string): Promise<{ data: Buffer; contentType?: string }>;
}

export class WebhookAuthError extends Error {}

// ---------- Email ----------

/** `notice`: one of the same email to every customer. It goes apart from everyday mail, and `ref` finds it again. */
export type OutboundEmail = { to: string; subject: string; text: string; notice?: { ref: string } };

export interface EmailAdapter {
  /** Throws SendRejectedError when the address is dead or has been suppressed. */
  send(input: OutboundEmail): Promise<{ providerId?: string }>;
  /** Whether a notice with this `ref` was accepted before. Asked only when an earlier try was cut off and we can't tell. */
  noticeWasSent(ref: string): Promise<boolean>;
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
  /** Second try: what was wrong with the first draft. */
  fix?: string[];
  /** The model declined with the review's text in front of it, so the text is left out and the reply has to be a neutral one. */
  textWithheld?: boolean;
  /** The owner asked for a change to this draft ("make it shorter"). Their words, so facts and offers in them are fine to use. */
  revise?: { draft: string; request: string };
};

export type DraftOutput = {
  /** The reply, in the review's own language. */
  reply: string;
  /** Two-letter code of the review's language, when the model said. */
  language?: string;
  /** For a review that isn't in English: what it says, and what the reply says, for the owner. */
  reviewEnglish?: string;
  replyEnglish?: string;
};

export type CaptionOutput = {
  caption: string;
  /** Set when the photo shouldn't go on a public page as it is, in a few words that fit after "it looks like it shows". */
  holdBack?: string;
};

/** The model refused to write this. The same request will be refused again; a different one may not be. */
export class LlmDeclinedError extends Error {
  constructor(public category?: string | null) {
    super(`The model declined to write this text${category ? ` (${category})` : ""}`);
  }
}

export type CaptionInput = {
  businessName: string;
  ownerText: string;
  image: { data: Buffer; mediaType: "image/jpeg" | "image/png" };
};

export interface LlmAdapter {
  draftReviewReply(input: DraftInput): Promise<DraftOutput>;
  writeCaption(input: CaptionInput): Promise<CaptionOutput>;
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
      /** When the subscription started. Undefined means not reported. */
      startedAt?: Date;
      /** When the current period ends and the next charge is due. Undefined means not reported (kept as is). */
      periodEnd?: Date;
      plan?: Plan;
      interval?: BillingInterval;
      /** What the price on the subscription is each period, before discounts and tax. It keeps the price they signed up at when ours changes. Undefined: not reported. */
      priceCents?: number;
      /** Collection is paused, or the subscription itself is (Stripe's portal can do either). Undefined means not reported (kept as is). */
      collectionPaused?: boolean;
      /** Set to end on this date (cancelled in the portal, still running). Null: not ending. Undefined: not reported. */
      endsAt?: Date | null;
    }
  /** `reason` is Stripe's: cancellation_requested, payment_failed, payment_disputed... */
  | { type: "subscription_deleted"; accountId?: string; customerId: string; subscriptionId: string; reason?: string; /** What they answered when Stripe's portal asked why. */ feedback?: string; comment?: string }
  | { type: "trial_will_end"; accountId?: string; customerId: string; trialEnd: Date | null }
  | { type: "payment_failed"; customerId: string; subscriptionId?: string }
  /** The bank wants the owner to confirm the payment (3D Secure). `url` is Stripe's hosted page for it. */
  | { type: "payment_action_required"; customerId: string; subscriptionId?: string; url?: string }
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

/** Pilot is $39 a month; Pilot + Calls is $59 (only offered while CALLS_TIER_ENABLED=true). */
export type Plan = "pilot" | "calls";

/** Monthly or yearly. Yearly is ten times monthly: Pilot $390, Pilot + Calls $590. */
export type BillingInterval = "month" | "year";

export type SubscriptionNow = { status: string; trialEnd: Date | null; lastPayment: { cents: number; at: Date } | null };

/** The next invoice as Stripe would make it now: a discount, a credit or a switch part way through a period is in it, sales tax isn't. */
export type NextCharge = { cents: number };

export interface BillingAdapter {
  createCheckout(input: { accountId: string; email: string; customerId?: string; plan: Plan; interval: BillingInterval; successUrl: string; cancelUrl: string; trialDays: number }): Promise<{ url: string }>;
  createPortal(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  cancelSubscription(subscriptionId: string): Promise<void>;
  /** The subscription as Stripe has it this minute, and the last money it took (a free trial's $0 invoice isn't money). Null if Stripe has no such subscription. */
  subscriptionNow(subscriptionId: string): Promise<SubscriptionNow | null>;
  /** What the next charge will be. Null if Stripe doesn't say (none is coming, or the key may not ask). */
  nextCharge(subscriptionId: string): Promise<NextCharge | null>;
  /** Move the end of a running trial. Fails if the subscription isn't in its trial any more. */
  extendTrial(subscriptionId: string, trialEnd: Date): Promise<void>;
  /** End a running trial and charge the card on file now. "declined": the bank refused, so nothing changed. Does nothing to a subscription that is already paid for. */
  endTrialNow(subscriptionId: string): Promise<"paid" | "declined">;
  /** The Stripe customer a charge belongs to (a dispute event only names the charge). Null if the charge has none. */
  customerForCharge(chargeId: string): Promise<string | null>;
  /** What a finished Checkout did, read straight from Stripe, for an owner who is back before the webhook. Null while it isn't complete. */
  completedCheckout(sessionId: string): Promise<BillingEvent[] | null>;
  /** Receipts and Stripe's own emails go to the address on the customer, so it follows a change here. */
  updateCustomer(customerId: string, input: { email: string; name: string }): Promise<void>;
  /** Compare the configured prices with what our pages say. Returns one line per problem; empty when all is well. */
  checkPrices(expected: Record<Plan, Record<BillingInterval, number>>): Promise<string[]>;
  /** Every subscription there is, ended ones too, as the event that would report how it stands now. For after a restore. */
  allSubscriptions(): AsyncIterable<BillingEvent>;
  parseWebhook(rawBody: string, signature: string | undefined): BillingEvent;
}

// ---------- Alerts ----------

/** Failures a person needs to look at: a job that gave up, an offboarding that couldn't finish. */
/** Where the encrypted weekly copies of the database are kept, by name. */
export interface BackupStore {
  /** Uploads as it reads, never holding the whole copy. Returns its size. */
  put(name: string, data: AsyncIterable<Buffer>): Promise<number>;
  get(name: string): Promise<Readable>;
  /** Every copy there is, oldest first (names start with the date). */
  list(): Promise<string[]>;
  delete(name: string): Promise<void>;
}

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
  /** Only when BACKUP_PUBLIC_KEY is set and storage is live. */
  backups?: BackupStore;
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
