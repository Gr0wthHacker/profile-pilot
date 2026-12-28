import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";
import type {
  DailyMetric,
  GoogleBusinessAdapter,
  GoogleLocalPost,
  GoogleHoursPeriod,
  GoogleLocation,
  GoogleProfile,
  GoogleReview,
  GoogleSpecialHours,
  GoogleTokens,
  LocalPostState,
  MetricSeries,
  ProfileStanding,
  PubSubVerifier,
  ReplyState,
  StarRating,
} from "./types.js";
import { GoogleGrantRevokedError } from "./types.js";
import { RetryAfterError, retryAfterMs, withTimeout } from "../lib/http.js";

/**
 * Live Google Business Profile adapter. Every Google call in the app goes through
 * this one module (the spec's mitigation for v4 endpoint changes).
 *
 * Endpoints (Dec 2026):
 * - OAuth 2.0 with business.manage + offline access
 * - Account Management v1 (accounts), Business Information v1 (locations)
 * - Verifications v1 (getVoiceOfMerchantState)
 * - Notifications v1 (Pub/Sub settings)
 * - My Business v4 (reviews, reply, media, localPosts)
 * - Business Profile Performance v1 (daily metrics)
 *
 * Every field and parameter below was checked against Google's reference in Dec 2026. Confirm on the
 * first live account: that a reply's state shows up in reviews.list within minutes of posting.
 */
const SCOPE_MANAGE = "https://www.googleapis.com/auth/business.manage";
const INFO = "https://mybusinessbusinessinformation.googleapis.com/v1";
const PROFILE_FIELDS = "title,phoneNumbers,categories,websiteUri,regularHours,specialHours,openInfo";
const V4 = "https://mybusiness.googleapis.com/v4";

export class GoogleApiError extends Error {
  constructor(
    public status: number,
    public body: string,
    where: string,
  ) {
    super(`Google API ${where} failed with ${status}: ${body.slice(0, 500)}`);
  }
}

/** A 200 that isn't JSON is some proxy's error page, not an answer: count it as Google being away, not as a bug of ours. */
function readJson(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new GoogleApiError(502, "the answer wasn't JSON", where);
  }
}

export class LiveGoogle implements GoogleBusinessAdapter {
  constructor(
    private clientId: string,
    private clientSecret: string,
    private pubsubTopic: string,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.fetchImpl = withTimeout(fetchImpl);
  }

  private fetchImpl: typeof fetch;

  authUrl({ state, redirectUri, purpose }: { state: string; redirectUri: string; purpose: "connect" | "login" }): string {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      state,
      include_granted_scopes: "true",
    });
    if (purpose === "connect") {
      params.set("scope", `openid email ${SCOPE_MANAGE}`);
      params.set("access_type", "offline");
      params.set("prompt", "consent select_account");
    } else {
      params.set("scope", "openid email");
      params.set("prompt", "select_account");
    }
    return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<GoogleTokens> {
    return this.tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
  }

  async refresh(refreshToken: string): Promise<GoogleTokens> {
    return this.tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
  }

  async revoke(token: string): Promise<void> {
    const res = await this.fetchImpl("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    });
    // 400 means the token was already invalid, which is the outcome we want.
    if (!res.ok && res.status !== 400) throw new GoogleApiError(res.status, await res.text(), "revoke");
  }

  private async tokenRequest(fields: Record<string, string>): Promise<GoogleTokens> {
    const res = await this.fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...fields, client_id: this.clientId, client_secret: this.clientSecret }),
    });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 429) throw new RetryAfterError("Google's sign-in service asked us to slow down", retryAfterMs(res.headers.get("retry-after")));
      if (res.status === 400 && /invalid_grant/.test(text)) throw new GoogleGrantRevokedError();
      throw new GoogleApiError(res.status, text, "token");
    }
    const j = readJson(text, "token") as { access_token: string; refresh_token?: string; expires_in: number; id_token?: string; scope?: string };
    let idToken: GoogleTokens["idToken"];
    if (j.id_token) {
      // The id_token came straight from Google's token endpoint over TLS, so decoding without verifying is acceptable here.
      const claims = decodeJwt(j.id_token);
      idToken = { sub: String(claims.sub), email: typeof claims.email === "string" ? claims.email : undefined, emailVerified: claims.email_verified === true };
    }
    return { accessToken: j.access_token, refreshToken: j.refresh_token, expiresAt: new Date(Date.now() + (j.expires_in - 60) * 1000), idToken, scope: j.scope };
  }

  private async call<T>(token: string, method: string, url: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    // Google documents 429 for a spent quota (10 edits a minute per profile, 300 calls a minute for us).
    // Some of its older APIs answer 403 with one of these reasons instead; that is not a lost permission.
    const quota = res.status === 403 && /RESOURCE_EXHAUSTED|rateLimitExceeded|quotaExceeded|userRateLimitExceeded/i.test(text);
    if (res.status === 429 || res.status === 503 || quota) {
      throw new RetryAfterError(`Google API ${method} ${new URL(url).pathname} asked us to slow down (${res.status})`, retryAfterMs(res.headers.get("retry-after")));
    }
    if (!res.ok) throw new GoogleApiError(res.status, text, `${method} ${new URL(url).pathname}`);
    return (text ? readJson(text, `${method} ${new URL(url).pathname}`) : {}) as T;
  }

  async listLocations(token: string): Promise<GoogleLocation[]> {
    // One profile can be reached through the owner's own account and a business group: list it once.
    // Google puts the personal account first, so that's the one kept.
    const out = new Map<string, GoogleLocation>();
    const accounts: Array<{ name: string }> = [];
    let accountsPage: string | undefined;
    do {
      const qs = new URLSearchParams({ pageSize: "20" }); // Google's maximum
      if (accountsPage) qs.set("pageToken", accountsPage);
      const page = await this.call<{ accounts?: Array<{ name: string }>; nextPageToken?: string }>(token, "GET", `https://mybusinessaccountmanagement.googleapis.com/v1/accounts?${qs}`);
      accounts.push(...(page.accounts ?? []));
      accountsPage = page.nextPageToken || undefined;
    } while (accountsPage);
    for (const acct of accounts) {
      let pageToken: string | undefined;
      do {
        const qs = new URLSearchParams({ readMask: "name,title,websiteUri,storefrontAddress", pageSize: "100" });
        if (pageToken) qs.set("pageToken", pageToken);
        const page = await this.call<{ locations?: Array<{ name: string; title: string; websiteUri?: string; storefrontAddress?: { addressLines?: string[]; locality?: string } }>; nextPageToken?: string }>(
          token,
          "GET",
          `https://mybusinessbusinessinformation.googleapis.com/v1/${acct.name}/locations?${qs}`,
        );
        for (const loc of page.locations ?? []) {
          const locationId = loc.name.replace(/^locations\//, "");
          if (!out.has(locationId)) out.set(locationId, { accountName: acct.name, locationId, title: loc.title, websiteUri: loc.websiteUri, address: [...(loc.storefrontAddress?.addressLines ?? []), loc.storefrontAddress?.locality].filter(Boolean).join(", ") || undefined });
        }
        pageToken = page.nextPageToken;
      } while (pageToken);
    }
    return [...out.values()];
  }

  async enableNotifications(token: string, accountName: string): Promise<void> {
    const qs = new URLSearchParams({ updateMask: "pubsubTopic,notificationTypes" });
    await this.call(token, "PATCH", `https://mybusinessnotifications.googleapis.com/v1/${accountName}/notificationSetting?${qs}`, {
      name: `${accountName}/notificationSetting`,
      pubsubTopic: this.pubsubTopic,
      notificationTypes: ["NEW_REVIEW", "UPDATED_REVIEW", "GOOGLE_UPDATE", "VOICE_OF_MERCHANT_UPDATED"],
    });
  }

  /** Stop sending this account's review notifications to our topic (on offboarding). An empty topic deletes the account's setting. */
  async disableNotifications(token: string, accountName: string): Promise<void> {
    const qs = new URLSearchParams({ updateMask: "pubsubTopic,notificationTypes" });
    await this.call(token, "PATCH", `https://mybusinessnotifications.googleapis.com/v1/${accountName}/notificationSetting?${qs}`, {
      name: `${accountName}/notificationSetting`,
      pubsubTopic: "",
      notificationTypes: [],
    });
  }

  async getReview(token: string, reviewName: string): Promise<GoogleReview> {
    return toReview(await this.call<RawReview>(token, "GET", `${V4}/${reviewName}`));
  }

  async listReviews(token: string, accountName: string, locationId: string, pageSize = 50, pageToken?: string) {
    const qs = new URLSearchParams({ pageSize: String(Math.min(pageSize, 50)), orderBy: "updateTime desc" });
    if (pageToken) qs.set("pageToken", pageToken);
    const j = await this.call<{ reviews?: RawReview[]; averageRating?: number; totalReviewCount?: number; nextPageToken?: string }>(
      token,
      "GET",
      `${V4}/${accountName}/locations/${locationId}/reviews?${qs}`,
    );
    return { reviews: (j.reviews ?? []).map(toReview), averageRating: j.averageRating, totalReviewCount: j.totalReviewCount, nextPageToken: j.nextPageToken || undefined };
  }

  async listLocalPosts(token: string, accountName: string, locationId: string, pageSize = 10) {
    const qs = new URLSearchParams({ pageSize: String(Math.min(pageSize, 100)) });
    const j = await this.call<{ localPosts?: Array<{ name: string; summary?: string; createTime?: string; searchUrl?: string; state?: string }> }>(
      token,
      "GET",
      `${V4}/${accountName}/locations/${locationId}/localPosts?${qs}`,
    );
    return (j.localPosts ?? [])
      .map((p) => ({ name: p.name, summary: p.summary ?? "", createTime: p.createTime ? new Date(p.createTime) : new Date(0), searchUrl: p.searchUrl, state: toPostState(p.state) }))
      .sort((a, b) => b.createTime.getTime() - a.createTime.getTime());
  }

  async updateReply(token: string, reviewName: string, comment: string) {
    const j = await this.call<RawReply>(token, "PUT", `${V4}/${reviewName}/reply`, { comment });
    return { state: toReplyState(j.reviewReplyState) };
  }

  async listMedia(token: string, accountName: string, locationId: string, pageToken?: string) {
    const qs = new URLSearchParams({ pageSize: "100" });
    if (pageToken) qs.set("pageToken", pageToken);
    // Google's reference: sourceUrl "will be populated with that source URL when the media item is
    // retrieved". Customers' photos are a separate collection (media/customers), so they aren't here.
    const j = await this.call<{ mediaItems?: Array<{ name: string; sourceUrl?: string; createTime?: string; locationAssociation?: { category?: string } }>; nextPageToken?: string }>(
      token,
      "GET",
      `${V4}/${accountName}/locations/${locationId}/media?${qs}`,
    );
    return {
      items: (j.mediaItems ?? []).map((m) => ({ name: m.name, sourceUrl: m.sourceUrl, createTime: m.createTime ? new Date(m.createTime) : undefined, category: m.locationAssociation?.category })),
      nextPageToken: j.nextPageToken || undefined,
    };
  }

  async createMedia(token: string, accountName: string, locationId: string, sourceUrl: string) {
    return this.call<{ name: string }>(token, "POST", `${V4}/${accountName}/locations/${locationId}/media`, {
      mediaFormat: "PHOTO",
      locationAssociation: { category: "AT_WORK" },
      sourceUrl,
    });
  }

  async createLocalPost(token: string, accountName: string, locationId: string, input: { summary: string; photoUrl: string }) {
    return this.call<{ name: string; searchUrl?: string }>(token, "POST", `${V4}/${accountName}/locations/${locationId}/localPosts`, {
      languageCode: "en-US",
      topicType: "STANDARD",
      summary: input.summary,
      callToAction: { actionType: "CALL" },
      media: [{ mediaFormat: "PHOTO", sourceUrl: input.photoUrl }],
    });
  }

  async getProfile(token: string, locationId: string): Promise<GoogleProfile> {
    const qs = new URLSearchParams({ readMask: `${PROFILE_FIELDS},metadata` });
    return toProfile(await this.call<RawLocation>(token, "GET", `${INFO}/locations/${locationId}?${qs}`));
  }

  async updateSpecialHours(token: string, locationId: string, periods: GoogleSpecialHours[]): Promise<void> {
    // updateMask names only specialHours, so nothing else on the profile can change. VERIFY: an empty list clears them.
    const qs = new URLSearchParams({ updateMask: "specialHours" });
    await this.call(token, "PATCH", `${INFO}/locations/${locationId}?${qs}`, { specialHours: { specialHourPeriods: periods } });
  }

  async getGoogleUpdated(token: string, locationId: string) {
    const qs = new URLSearchParams({ readMask: PROFILE_FIELDS });
    const j = await this.call<{ location?: RawLocation; diffMask?: string; pendingMask?: string }>(token, "GET", `${INFO}/locations/${locationId}:getGoogleUpdated?${qs}`);
    return { profile: toProfile(j.location ?? {}), differs: maskFields(j.diffMask), pending: maskFields(j.pendingMask) };
  }

  async getStanding(token: string, locationId: string): Promise<ProfileStanding> {
    const j = await this.call<{
      hasVoiceOfMerchant?: boolean;
      waitForVoiceOfMerchant?: object;
      verify?: { hasPendingVerification?: boolean };
      resolveOwnershipConflict?: object;
      complyWithGuidelines?: { recommendationReason?: string };
    }>(token, "GET", `https://mybusinessverifications.googleapis.com/v1/locations/${locationId}/VoiceOfMerchantState`);
    if (j.hasVoiceOfMerchant) return "ok";
    if (j.complyWithGuidelines) return j.complyWithGuidelines.recommendationReason === "BUSINESS_LOCATION_DISABLED" ? "disabled" : "suspended";
    if (j.resolveOwnershipConflict) return "duplicate";
    if (j.verify) return j.verify.hasPendingVerification ? "verifying" : "unverified";
    return j.waitForVoiceOfMerchant ? "review" : "unknown";
  }

  async fetchDailyMetrics(token: string, locationId: string, start: string, end: string): Promise<MetricSeries> {
    const metrics: DailyMetric[] = ["CALL_CLICKS", "WEBSITE_CLICKS", "BUSINESS_DIRECTION_REQUESTS"];
    const [sy, sm, sd] = start.split("-");
    const [ey, em, ed] = end.split("-");
    const qs = new URLSearchParams();
    for (const m of metrics) qs.append("dailyMetrics", m);
    qs.set("dailyRange.start_date.year", String(Number(sy)));
    qs.set("dailyRange.start_date.month", String(Number(sm)));
    qs.set("dailyRange.start_date.day", String(Number(sd)));
    qs.set("dailyRange.end_date.year", String(Number(ey)));
    qs.set("dailyRange.end_date.month", String(Number(em)));
    qs.set("dailyRange.end_date.day", String(Number(ed)));
    type Raw = {
      multiDailyMetricTimeSeries?: Array<{
        dailyMetricTimeSeries?: Array<{ dailyMetric: DailyMetric; timeSeries?: { datedValues?: Array<{ date: { year: number; month: number; day: number }; value?: string }> } }>;
      }>;
    };
    const j = await this.call<Raw>(token, "GET", `https://businessprofileperformance.googleapis.com/v1/locations/${locationId}:fetchMultiDailyMetricsTimeSeries?${qs}`);
    const out: MetricSeries = { CALL_CLICKS: [], WEBSITE_CLICKS: [], BUSINESS_DIRECTION_REQUESTS: [] };
    for (const group of j.multiDailyMetricTimeSeries ?? []) {
      for (const series of group.dailyMetricTimeSeries ?? []) {
        if (!(series.dailyMetric in out)) continue;
        for (const dv of series.timeSeries?.datedValues ?? []) {
          const date = `${dv.date.year}-${String(dv.date.month).padStart(2, "0")}-${String(dv.date.day).padStart(2, "0")}`;
          out[series.dailyMetric].push({ date, value: Number(dv.value ?? 0) }); // missing value means 0
        }
      }
    }
    return out;
  }
}

type RawLocation = {
  title?: string;
  phoneNumbers?: { primaryPhone?: string };
  categories?: { primaryCategory?: { name?: string; displayName?: string } };
  websiteUri?: string;
  regularHours?: { periods?: GoogleHoursPeriod[] };
  specialHours?: { specialHourPeriods?: GoogleSpecialHours[] };
  openInfo?: { status?: string };
  metadata?: { newReviewUri?: string; hasVoiceOfMerchant?: boolean; hasGoogleUpdated?: boolean };
};

function toProfile(l: RawLocation): GoogleProfile {
  const c = l.categories?.primaryCategory;
  return {
    title: l.title ?? "",
    primaryPhone: l.phoneNumbers?.primaryPhone || undefined,
    websiteUri: l.websiteUri || undefined,
    category: c?.name ? { name: c.name, displayName: c.displayName ?? "" } : undefined,
    regularHours: l.regularHours?.periods ?? [],
    specialHours: l.specialHours?.specialHourPeriods ?? [],
    openStatus: l.openInfo?.status,
    newReviewUri: l.metadata?.newReviewUri || undefined,
    hasVoiceOfMerchant: l.metadata?.hasVoiceOfMerchant,
    hasGoogleUpdated: l.metadata?.hasGoogleUpdated === true,
  };
}

/** "phoneNumbers.primaryPhone,website_uri" names the top-level fields phoneNumbers and websiteUri. */
function maskFields(mask: string | undefined): string[] {
  const top = (mask ?? "").split(",").map((p) => p.trim().split(".")[0]!.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase()));
  return [...new Set(top.filter(Boolean))];
}

type RawReview = {
  name: string;
  reviewer?: { displayName?: string; isAnonymous?: boolean };
  starRating?: "ONE" | "TWO" | "THREE" | "FOUR" | "FIVE" | "STAR_RATING_UNSPECIFIED";
  comment?: string;
  createTime?: string;
  updateTime?: string;
  reviewReply?: RawReply;
};

/** Google added the state in April 2026 and the reason in July. Both come back from reviews.list, not from reviews.get. */
type RawReply = { comment?: string; updateTime?: string; reviewReplyState?: string; policyViolation?: string };

const STARS: Record<string, StarRating> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

function toReplyState(s: string | undefined): ReplyState | undefined {
  return s === "PENDING" || s === "APPROVED" || s === "REJECTED" ? s : undefined;
}

function toPostState(s: string | undefined): LocalPostState | undefined {
  return s === "LIVE" || s === "PROCESSING" || s === "REJECTED" ? s : undefined;
}

function toReview(r: RawReview): GoogleReview {
  return {
    name: r.name,
    reviewerName: r.reviewer?.isAnonymous ? "" : (r.reviewer?.displayName ?? ""),
    starRating: STARS[r.starRating ?? ""] ?? 3,
    comment: r.comment ?? "",
    createTime: r.createTime ? new Date(r.createTime) : new Date(0),
    updateTime: r.updateTime ? new Date(r.updateTime) : undefined,
    reply: r.reviewReply
      ? {
          comment: r.reviewReply.comment ?? "",
          updateTime: r.reviewReply.updateTime ? new Date(r.reviewReply.updateTime) : undefined,
          state: toReplyState(r.reviewReply.reviewReplyState),
          policyReason: r.reviewReply.policyViolation && r.reviewReply.policyViolation !== "POLICY_VIOLATION_UNSPECIFIED" ? r.reviewReply.policyViolation : undefined,
        }
      : undefined,
  };
}

/**
 * Verifies the OIDC token Pub/Sub attaches to authenticated push requests:
 * signed by Google, issued for our audience, by our push service account.
 */
export class LivePubSubVerifier implements PubSubVerifier {
  private jwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
  constructor(
    private audience: string,
    private serviceAccountEmail: string,
  ) {}

  async verify(header: string | undefined): Promise<boolean> {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) return false;
    try {
      const { payload } = await jwtVerify(token, this.jwks, {
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        audience: this.audience,
      });
      return payload.email === this.serviceAccountEmail && payload.email_verified === true;
    } catch {
      return false;
    }
  }
}
