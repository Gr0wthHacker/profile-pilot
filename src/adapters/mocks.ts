import { randomUUID } from "node:crypto";
import type { VoicemailInput, VoicemailSummary } from "../calls/types.js";
import type {
  AlertAdapter,
  BillingAdapter,
  Plan,
  BillingEvent,
  CaptionInput,
  DailyMetric,
  DraftInput,
  EmailAdapter,
  GoogleBusinessAdapter,
  GoogleLocation,
  GoogleReview,
  GoogleTokens,
  InboundSms,
  LlmAdapter,
  MetricSeries,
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
  media: Array<{ locationId: string; sourceUrl: string }> = [];
  posts: Array<{ locationId: string; summary: string; photoUrl: string }> = [];
  notificationsEnabledFor: string[] = [];
  revoked: string[] = [];
  /** What `getReview` reports as the reply state after a reply is posted. */
  nextReplyState: ReplyState = "APPROVED";
  nextReplyPolicyReason: string | undefined;
  metrics: MetricSeries = { CALL_CLICKS: [], WEBSITE_CLICKS: [], BUSINESS_DIRECTION_REQUESTS: [] };
  identity = { sub: "google-sub-1", email: "owner@example.com" };
  failNextReply = false;
  grantedScope = "openid email https://www.googleapis.com/auth/business.manage";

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
  async listReviews(_t: string, accountName: string, locationId: string) {
    const prefix = `${accountName}/locations/${locationId}/reviews/`;
    const reviews = [...this.reviews.values()].filter((r) => r.name.startsWith(prefix)).sort((a, b) => b.createTime.getTime() - a.createTime.getTime());
    const avg = reviews.length ? reviews.reduce((s, r) => s + r.starRating, 0) / reviews.length : undefined;
    return { reviews: structuredClone(reviews), averageRating: avg, totalReviewCount: reviews.length };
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
    this.media.push({ locationId, sourceUrl });
    return { name: `media/${this.media.length}` };
  }
  async createLocalPost(_t: string, _a: string, locationId: string, input: { summary: string; photoUrl: string }) {
    this.posts.push({ locationId, ...input });
    return { name: `localPosts/${this.posts.length}`, searchUrl: `https://local.google.com/place?post=${this.posts.length}` };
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
  checkouts: Array<{ accountId: string; email: string; plan: Plan }> = [];
  cancelled: string[] = [];
  constructor(private baseUrl: string) {}
  async createCheckout(input: { accountId: string; email: string; plan: Plan; successUrl: string }) {
    this.checkouts.push({ accountId: input.accountId, email: input.email, plan: input.plan });
    // In mock mode the "checkout" goes straight to a dev endpoint that fakes Stripe's webhook.
    return { url: `${this.baseUrl}/dev/mock-checkout?account=${encodeURIComponent(input.accountId)}&plan=${input.plan}` };
  }
  async createPortal() {
    return { url: `${this.baseUrl}/history?portal=mock` };
  }
  async cancelSubscription(id: string) {
    this.cancelled.push(id);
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
