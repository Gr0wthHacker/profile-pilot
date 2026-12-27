import { randomUUID } from "node:crypto";
import type { VoicemailInput, VoicemailSummary } from "../calls/types.js";
import type {
  AlertAdapter,
  BillingAdapter,
  Plan,
  BillingEvent,
  BillingInterval,
  CaptionInput,
  DailyMetric,
  DraftInput,
  EmailAdapter,
  GoogleBusinessAdapter,
  GoogleLocalPost,
  GoogleLocation,
  GoogleProfile,
  GoogleReview,
  GoogleSpecialHours,
  GoogleTokens,
  InboundSms,
  LlmAdapter,
  MetricSeries,
  ProfileStanding,
  PubSubVerifier,
  ReplyState,
  SmsAdapter,
  StorageAdapter,
} from "./types.js";
import { GoogleGrantRevokedError, WebhookAuthError } from "./types.js";

/**
 * In-memory stand-ins for every outside service. They keep what they were asked
 * to do in public arrays so tests and the simulator can inspect it. Nothing here
 * talks to the network.
 */

export class MockGoogle implements GoogleBusinessAdapter {
  locations: GoogleLocation[] = [{ accountName: "accounts/1001", locationId: "2002", title: "Rivera Plumbing", websiteUri: "https://example.com" }];
  reviews = new Map<string, GoogleReview>();
  replies: Array<{ reviewName: string; comment: string }> = [];
  media: Array<{ locationId: string; sourceUrl: string; createTime?: Date }> = [];
  /** Set to make the next createMedia reach Google but lose the response (worker died). */
  loseNextMediaResponse = false;
  listMediaCalls = 0;
  posts: Array<{ locationId: string; summary: string; photoUrl: string; createTime: Date }> = [];
  notificationsEnabledFor: string[] = [];
  revoked: string[] = [];
  /** What `getReview` reports as the reply state after a reply is posted. */
  nextReplyState: ReplyState = "APPROVED";
  nextReplyPolicyReason: string | undefined;
  metrics: MetricSeries = { CALL_CLICKS: [], WEBSITE_CLICKS: [], BUSINESS_DIRECTION_REQUESTS: [] };
  identity = { sub: "google-sub-1", email: "owner@example.com" };
  failNextReply = false;
  grantedScope = "openid email https://www.googleapis.com/auth/business.manage";
  /** Clock for timestamps Google would set; tests point it at their ManualClock. */
  now: () => number = () => Date.now();

  authUrl({ state, redirectUri }: { state: string; redirectUri: string }): string {
    return `${redirectUri}?code=mock-code&state=${encodeURIComponent(state)}`;
  }
  async exchangeCode(): Promise<GoogleTokens> {
    return { accessToken: "mock-access", refreshToken: "mock-refresh", expiresAt: new Date(Date.now() + 3600_000), idToken: { ...this.identity }, scope: this.grantedScope };
  }
  /** Set to make the next refresh fail the way Google does when the owner revoked access. */
  grantRevoked = false;
  notificationsDisabledFor: string[] = [];
  async refresh(): Promise<GoogleTokens> {
    if (this.grantRevoked) throw new GoogleGrantRevokedError();
    return { accessToken: "mock-access-2", expiresAt: new Date(Date.now() + 3600_000) };
  }
  async disableNotifications(_t: string, accountName: string): Promise<void> {
    this.notificationsDisabledFor.push(accountName);
  }
  async revoke(token: string): Promise<void> {
    this.revoked.push(token);
  }
  async listLocations(): Promise<GoogleLocation[]> {
    return this.locations;
  }
  async enableNotifications(_t: string, accountName: string): Promise<void> {
    this.notificationsEnabledFor.push(accountName);
  }

  addReview(r: Omit<GoogleReview, "name" | "createTime"> & { name?: string; createTime?: Date }, locationId = "2002", accountName = "accounts/1001"): GoogleReview {
    const review: GoogleReview = { name: r.name ?? `${accountName}/locations/${locationId}/reviews/${randomUUID()}`, createTime: r.createTime ?? new Date(), ...r };
    this.reviews.set(review.name, review);
    return review;
  }
  async getReview(_t: string, reviewName: string): Promise<GoogleReview> {
    const r = this.reviews.get(reviewName);
    if (!r) throw Object.assign(new Error(`Review not found: ${reviewName}`), { status: 404 });
    return structuredClone(r);
  }
  /** Like Google, pages of at most 50. The page token is just the offset. */
  listReviewsCalls = 0;
  async listReviews(_t: string, accountName: string, locationId: string, pageSize = 50, pageToken?: string) {
    this.listReviewsCalls++;
    const prefix = `${accountName}/locations/${locationId}/reviews/`;
    const at = (r: GoogleReview) => (r.updateTime ?? r.createTime).getTime();
    const all = [...this.reviews.values()].filter((r) => r.name.startsWith(prefix)).sort((a, b) => at(b) - at(a));
    const avg = all.length ? all.reduce((s, r) => s + r.starRating, 0) / all.length : undefined;
    const start = pageToken ? Number(pageToken) : 0;
    const size = Math.min(pageSize, 50);
    const reviews = all.slice(start, start + size);
    const nextPageToken = start + size < all.length ? String(start + size) : undefined;
    return { reviews: structuredClone(reviews), averageRating: avg, totalReviewCount: all.length, nextPageToken };
  }
  /** Posts the owner made themselves in Google's own app. */
  externalPosts: GoogleLocalPost[] = [];
  /** Set to make the next createLocalPost reach Google but lose the response (worker died). */
  loseNextPostResponse = false;
  async listLocalPosts(_t: string, _a: string, locationId: string) {
    const ours = this.posts
      .map((p, i) => ({ ...p, i }))
      .filter((p) => p.locationId === locationId)
      .map((p) => ({ name: `localPosts/${p.i + 1}`, summary: p.summary, createTime: p.createTime, searchUrl: `https://local.google.com/place?post=${p.i + 1}` }));
    return [...ours, ...this.externalPosts].sort((a, b) => b.createTime.getTime() - a.createTime.getTime());
  }
  async updateReply(_t: string, reviewName: string, comment: string) {
    if (this.failNextReply) {
      this.failNextReply = false;
      throw new Error("Mock Google error");
    }
    const r = this.reviews.get(reviewName);
    if (!r) throw new Error(`Review not found: ${reviewName}`);
    this.replies.push({ reviewName, comment });
    r.reply = { comment, updateTime: new Date(), state: this.nextReplyState, policyReason: this.nextReplyPolicyReason };
    return { state: "PENDING" as const };
  }
  async createMedia(_t: string, _a: string, locationId: string, sourceUrl: string) {
    this.media.push({ locationId, sourceUrl, createTime: new Date(this.now()) });
    if (this.loseNextMediaResponse) {
      this.loseNextMediaResponse = false;
      throw new Error("socket hang up");
    }
    return { name: `media/${this.media.length}` };
  }
  /** Pages of 2, so paging is exercised. Google echoes the sourceUrl a photo was added from. */
  async listMedia(_t: string, _a: string, locationId: string, pageToken?: string) {
    this.listMediaCalls++;
    const all = this.media.map((m, i) => ({ ...m, name: `media/${i + 1}` })).filter((m) => m.locationId === locationId);
    const start = pageToken ? Number(pageToken) : 0;
    const items = all.slice(start, start + 2).map((m) => ({ name: m.name, sourceUrl: m.sourceUrl, createTime: m.createTime, category: "AT_WORK" }));
    return { items, nextPageToken: start + 2 < all.length ? String(start + 2) : undefined };
  }
  async createLocalPost(_t: string, _a: string, locationId: string, input: { summary: string; photoUrl: string }) {
    this.posts.push({ locationId, ...input, createTime: new Date(this.now()) });
    if (this.loseNextPostResponse) {
      this.loseNextPostResponse = false;
      throw new Error("socket hang up");
    }
    return { name: `localPosts/${this.posts.length}`, searchUrl: `https://local.google.com/place?post=${this.posts.length}` };
  }
  // Owner tools. No regular hours by default, so nothing asks about holidays until a test sets them.
  profile: GoogleProfile = {
    title: "Rivera Plumbing",
    primaryPhone: "(512) 555-0142",
    websiteUri: "https://example.com/",
    category: { name: "categories/gcid:plumber", displayName: "Plumber" },
    regularHours: [],
    specialHours: [],
    openStatus: "OPEN",
    newReviewUri: "https://g.page/r/CRiveraPlumbing/review",
    hasVoiceOfMerchant: true,
    hasGoogleUpdated: false,
  };
  /** What customers see, where it differs from `profile`. Setting it is what makes hasGoogleUpdated true. */
  shownInstead: Partial<GoogleProfile> | null = null;
  pendingFields: string[] = [];
  standing: ProfileStanding = "ok";
  specialHoursUpdates: GoogleSpecialHours[][] = [];
  profileReads = 0;
  /** Set to make the next getProfile or updateSpecialHours fail. `after` applies the change first (a lost response). */
  nextProfileError: Error | null = null;
  nextHoursError: { error: Error; after?: boolean } | null = null;
  async getProfile(): Promise<GoogleProfile> {
    this.profileReads++;
    const e = this.nextProfileError;
    this.nextProfileError = null;
    if (e) throw e;
    return structuredClone({ ...this.profile, hasGoogleUpdated: Boolean(this.shownInstead) });
  }
  async updateSpecialHours(_t: string, _l: string, periods: GoogleSpecialHours[]): Promise<void> {
    const f = this.nextHoursError;
    this.nextHoursError = null;
    if (f && !f.after) throw f.error;
    this.specialHoursUpdates.push(structuredClone(periods));
    this.profile.specialHours = structuredClone(periods);
    if (f) throw f.error;
  }
  async getGoogleUpdated() {
    const names: Record<string, string> = { primaryPhone: "phoneNumbers", category: "categories", openStatus: "openInfo" };
    const differs = Object.keys(this.shownInstead ?? {}).map((k) => names[k] ?? k);
    return { profile: structuredClone({ ...this.profile, ...this.shownInstead }), differs, pending: this.pendingFields };
  }
  async getStanding(): Promise<ProfileStanding> {
    return this.standing;
  }
  async fetchDailyMetrics(_t: string, _l: string, start: string, end: string): Promise<MetricSeries> {
    const inRange = (d: string) => d >= start && d <= end;
    const out = {} as MetricSeries;
    for (const k of Object.keys(this.metrics) as DailyMetric[]) out[k] = this.metrics[k].filter((p) => inRange(p.date));
    return out;
  }
}

export class MockPubSubVerifier implements PubSubVerifier {
  constructor(private token: string) {}
  async verify(header: string | undefined): Promise<boolean> {
    return header === `Bearer ${this.token}`;
  }
}

export class MockSms implements SmsAdapter {
  sent: Array<{ from: string; to: string; text: string; providerId: string }> = [];
  media = new Map<string, { data: Buffer; contentType?: string }>();
  failNext = false;

  async send(input: { from: string; to: string; text: string }) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Mock SMS failure");
    }
    const providerId = `mock-sms-${this.sent.length + 1}`;
    this.sent.push({ ...input, providerId });
    return { providerId };
  }
  /** Mock webhooks are plain JSON in our own InboundSms shape, authenticated by a header. */
  parseInbound(rawBody: string, headers: Record<string, string | string[] | undefined>): InboundSms | null {
    if (headers["x-mock-signature"] !== "ok") throw new WebhookAuthError("bad mock signature");
    const b = JSON.parse(rawBody) as Partial<InboundSms>;
    return { providerId: b.providerId ?? randomUUID(), from: b.from ?? "", to: b.to ?? "", text: b.text ?? "", media: b.media ?? [] };
  }
  async downloadMedia(url: string) {
    const m = this.media.get(url);
    if (!m) throw new Error(`No mock media at ${url}`);
    return m;
  }
  lastTo(to: string): string | undefined {
    return [...this.sent].reverse().find((m) => m.to === to)?.text;
  }
}

export class MockEmail implements EmailAdapter {
  sent: Array<{ to: string; subject: string; text: string }> = [];
  async send(input: { to: string; subject: string; text: string }) {
    this.sent.push(input);
    return { providerId: `mock-email-${this.sent.length}` };
  }
}

export class MockStorage implements StorageAdapter {
  objects = new Map<string, { data: Buffer; contentType: string }>();
  async put(key: string, data: Buffer, contentType: string) {
    this.objects.set(key, { data, contentType });
  }
  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) throw new Error(`No object ${key}`);
    return o.data;
  }
  async signedUrl(key: string, ttlSeconds: number) {
    return `https://storage.example.test/${encodeURIComponent(key)}?ttl=${ttlSeconds}`;
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
}

export class MockLlm implements LlmAdapter {
  drafts: DraftInput[] = [];
  captions: Array<Omit<CaptionInput, "image">> = [];
  async draftReviewReply(input: DraftInput): Promise<string> {
    this.drafts.push(input);
    const n = input.reviewerFirstName;
    if (input.starRating >= 4) return `Thanks so much${n ? `, ${n}` : ""}! We're glad we could help. - ${input.ownerFirstName}`;
    return `${n ? `${n}, thank` : "Thank"} you for the feedback. I'm sorry we fell short and I'd like to make it right. Please give us a call. - ${input.ownerFirstName}`;
  }
  voicemails: VoicemailInput[] = [];
  async summarizeVoicemail(input: VoicemailInput): Promise<VoicemailSummary> {
    this.voicemails.push(input);
    const a = input.answers;
    const urgent = /\b(urgent|emergency|now|today|flood|leak)/i.test(a.urgency ?? "");
    const name = a.name?.replace(/^(this is|it's|my name is)\s+/i, "").replace(/[.!]+$/, "").trim() || null;
    return { callerName: name, job: a.job ?? null, urgency: urgent ? "urgent" : a.urgency ? "soon" : "unknown", summary: (a.job ?? "They left a message.").replace(/[.]+$/, "") + "." };
  }
  async writeCaption(input: CaptionInput): Promise<string> {
    this.captions.push({ businessName: input.businessName, ownerText: input.ownerText });
    return input.ownerText ? `Another job done by ${input.businessName}: ${input.ownerText.replace(/\s+/g, " ").trim()}.` : `Another job done right by ${input.businessName}.`;
  }
}

export class MockBilling implements BillingAdapter {
  checkouts: Array<{ accountId: string; email: string; plan: Plan; interval: BillingInterval }> = [];
  cancelled: string[] = [];
  constructor(private baseUrl: string) {}
  async createCheckout(input: { accountId: string; email: string; plan: Plan; interval: BillingInterval; successUrl: string }) {
    this.checkouts.push({ accountId: input.accountId, email: input.email, plan: input.plan, interval: input.interval });
    // In mock mode the "checkout" goes straight to a dev endpoint that fakes Stripe's webhook.
    return { url: `${this.baseUrl}/dev/mock-checkout?account=${encodeURIComponent(input.accountId)}&plan=${input.plan}&interval=${input.interval}` };
  }
  async createPortal() {
    return { url: `${this.baseUrl}/history?portal=mock` };
  }
  async cancelSubscription(id: string) {
    this.cancelled.push(id);
  }
  /** Charge id → customer id, as Stripe would report it. */
  chargeCustomers = new Map<string, string>();
  async customerForCharge(chargeId: string) {
    return this.chargeCustomers.get(chargeId) ?? null;
  }
  /** Mock webhooks are already in our BillingEvent shape. */
  parseWebhook(rawBody: string, signature: string | undefined): BillingEvent {
    if (signature !== "mock") throw new WebhookAuthError("bad mock signature");
    return JSON.parse(rawBody) as BillingEvent;
  }
}

export class MockAlerts implements AlertAdapter {
  sent: Array<{ title: string; detail?: Record<string, unknown> }> = [];
  async send(input: { title: string; detail?: Record<string, unknown> }) {
    this.sent.push(input);
  }
}
