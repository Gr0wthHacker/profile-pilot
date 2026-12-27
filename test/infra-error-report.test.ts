import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleApiError } from "../src/adapters/google-live.js";
import { createContext, silentLogger } from "../src/context.js";
import { type ErrorPlace, type ErrorReporter, parseDsn, safeMessage, SentryReporter } from "../src/lib/error-report.js";
import { enqueue } from "../src/queue/queue.js";
import { buildServer } from "../src/web/server.js";
import { createActiveAccount, createTestEnv, drain } from "./helpers.js";

const DSN = "https://abc123@o1.ingest.example.com/42";
type Sent = { url: string; headers: Headers; envelope: { event_id: string; sent_at: string }; item: { type: string; length: number }; raw: string; event: Record<string, any> };

function sentry(answer: () => Response | Promise<Response> = () => new Response("{}")) {
  const sent: Sent[] = [];
  const problems: string[] = [];
  let now = Date.parse("2026-12-27T10:00:00Z");
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const [head, item, raw] = String(init.body).split("\n");
    sent.push({ url, headers: new Headers(init.headers), envelope: JSON.parse(head!), item: JSON.parse(item!), raw: raw!, event: JSON.parse(raw!) });
    return answer();
  }) as unknown as typeof fetch;
  const reporter = new SentryReporter(DSN, { environment: "production", release: "profile-pilot@abc", service: "worker", fetchImpl, now: () => now, onProblem: (w) => problems.push(w) });
  return { reporter, sent, problems, wait: (ms: number) => (now += ms) };
}

afterEach(() => vi.restoreAllMocks());

describe("error reports", () => {
  it("are sent as Sentry's envelope: key in the header, one event, the right length", async () => {
    const s = sentry();
    s.reporter.capture(new TypeError("x is not a function"), { where: "photo.process", tags: { jobId: "j1" } });
    await s.reporter.flush(1000);
    const [r] = s.sent;
    expect(r!.url).toBe("https://o1.ingest.example.com/api/42/envelope/");
    expect(r!.headers.get("x-sentry-auth")).toContain("sentry_version=7");
    expect(r!.headers.get("x-sentry-auth")).toContain("sentry_key=abc123");
    expect(r!.envelope.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(r!.item).toEqual({ type: "event", length: Buffer.byteLength(r!.raw) });
    expect(r!.event).toMatchObject({ event_id: r!.envelope.event_id, platform: "node", level: "error", release: "profile-pilot@abc", environment: "production", transaction: "photo.process", tags: { service: "worker", where: "photo.process", jobId: "j1" } });
    const [x] = r!.event.exception.values;
    expect(x).toMatchObject({ type: "TypeError", value: "x is not a function" });
    expect(x.stacktrace.frames.at(-1)).toMatchObject({ filename: "test/infra-error-report.test.ts", in_app: true });
  });

  it("hold nothing personal: no phone, email, name, review text, token or provider answer", async () => {
    const s = sentry();
    const secrets = ["Maria", "5550142", "0142", "maria@example.com", "Leaky", "ya29", "eyJ", "sk_live"];
    const errors: unknown[] = [
      new GoogleApiError(400, `{"error":{"message":"Leaky pipe, call Maria"}}`, "PUT /v4/accounts/1/locations/2/reviews/AbCdEf0123456789xyz/reply"),
      new Error("Postmark send failed with 500: Maria maria@example.com"),
      new Error("text to +15125550142 or (512) 555-0142 refused"),
      new Error(`invalid input syntax for type uuid: "Maria"`),
      new Error("No such customer: 'maria@example.com Maria'"),
      new Error("Bearer ya29.a0AfB_byC1234567890 refused, key sk_live_abcdefghijk123"),
      "Maria said: +15125550142".replace("Maria", "someone"),
    ];
    try {
      JSON.parse(`Maria said "great" Leaky`);
    } catch (e) {
      errors.push(e);
    }
    for (const e of errors) {
      s.reporter.capture(e, { where: "job" });
      await s.reporter.flush(1000);
    }
    expect(s.sent).toHaveLength(errors.length);
    // Each report carries a random id, which spells one of these once in a while.
    const all = s.sent.map((r) => r.raw.replace(/"event_id":"[0-9a-f]{32}"/g, "")).join("\n");
    for (const x of secrets) expect(all).not.toContain(x);
    expect(s.sent[0]!.event.exception.values[0].value).toContain("failed with 400");
    expect(s.sent[0]!.event.tags.status).toBe("400");
    expect(all).not.toMatch(/"(user|request|server_name)"/);
  });

  it("keeps apostrophes, and the part of a message that says what broke", () => {
    expect(safeMessage("Google doesn't know this profile and can't say why")).toBe("Google doesn't know this profile and can't say why");
    expect(safeMessage("duplicate key value violates unique constraint \"accounts_mobile_live\"")).toBe("duplicate key value violates unique constraint [...]");
    expect(safeMessage("Telnyx POST /v2/messages failed with 422: number +15125550142")).toBe("Telnyx POST /v2/messages failed with 422");
  });

  it("groups one outage together whatever job hit it, and counts repeats instead of sending them", async () => {
    const s = sentry();
    const fail = () => new Error(`timeout after ${Math.floor(Math.random() * 90000)} ms`);
    for (const where of ["photo.process", "review.reconcile", "summary.send"]) s.reporter.capture(fail(), { where });
    expect(s.sent).toHaveLength(1);
    s.wait(61_000);
    s.reporter.capture(fail(), { where: "summary.send" });
    expect(s.sent[1]!.event.extra).toEqual({ "more like this since the last report": 2 });
    expect(s.sent[1]!.event.fingerprint).toEqual(s.sent[0]!.event.fingerprint);
  });

  it("stops at 30 a minute, however different the errors are", async () => {
    const s = sentry();
    for (let i = 0; i < 100; i++) {
      s.reporter.capture(new Error(`kind ${"x".repeat(i)}`), { where: "job" });
      await s.reporter.flush(100);
    }
    expect(s.sent).toHaveLength(30);
  });

  it("goes quiet when Sentry asks", async () => {
    let status = 429;
    const s = sentry(() => new Response("", { status, headers: status === 429 ? { "retry-after": "120" } : {} }));
    s.reporter.capture(new Error("one"), { where: "job" });
    await s.reporter.flush(100);
    status = 200;
    s.wait(100_000);
    s.reporter.capture(new Error("two"), { where: "job" });
    expect(s.sent).toHaveLength(1);
    s.wait(21_000);
    s.reporter.capture(new Error("three"), { where: "job" });
    expect(s.sent).toHaveLength(2);
  });

  it("never throws or waits, and says once that Sentry can't be reached", async () => {
    const s = sentry(() => Promise.reject(new TypeError("fetch failed")));
    const odd = { get message(): string { throw new Error("no"); } };
    for (const e of [undefined, null, 7, odd, Object.assign(new Error("a"), { stack: undefined }), new Error("b")]) expect(() => s.reporter.capture(e, { where: "job" })).not.toThrow();
    await s.reporter.flush(1000);
    expect(s.problems).toEqual(["could not be reached"]);
    // A server that never answers holds nobody up for longer than asked.
    const slow = sentry(() => new Promise(() => {}));
    slow.reporter.capture(new Error("c"), { where: "job" });
    const from = Date.now();
    await slow.reporter.flush(50);
    expect(Date.now() - from).toBeLessThan(1000);
  });

  it("reads a DSN, and refuses what isn't one", () => {
    expect(parseDsn("https://k@sentry.example.com/a/b/7")).toEqual({ url: "https://sentry.example.com/a/b/api/7/envelope/", key: "k" });
    for (const bad of ["", "nonsense", "https://sentry.io/1", "http://k@sentry.io/1", "https://k@sentry.io/"]) expect(() => parseDsn(bad)).toThrow();
  });
});

describe("what gets reported", () => {
  async function recorded() {
    const t = await createTestEnv();
    const got: Array<{ error: unknown; place: ErrorPlace }> = [];
    const errors: ErrorReporter = { capture: (error, place) => void got.push({ error, place }), flush: async () => {} };
    const ctx = createContext({ config: t.ctx.config, db: t.ctx.db, clock: t.clock, log: silentLogger, adapters: { ...t.mocks, pubsub: t.ctx.adapters.pubsub }, errors });
    return { t, got, ctx };
  }

  it("a page that breaks, by its route and never by the address asked for", async () => {
    const { got, ctx } = await recorded();
    const app = await buildServer(ctx);
    app.get("/broken/:token", async () => {
      throw new Error("boom");
    });
    await app.inject({ url: "/broken/secret-token" });
    expect(got.map((g) => g.place.where)).toEqual(["GET /broken/:token"]);
    expect(JSON.stringify(got[0]!.place)).not.toContain("secret-token");
    await app.inject({ url: "/no-such-page" });
    expect(got).toHaveLength(1);
    await app.close();
  });

  it("a job's bug the first time, an outage only once we give up, a lost Google connection never", async () => {
    const { t, got, ctx } = await recorded();
    const a = await createActiveAccount(t);
    const list = vi.spyOn(t.mocks.google, "listReviews");
    list.mockRejectedValue(new TypeError("undefined is not a function"));
    await enqueue(ctx, "review.reconcile", { accountId: a.id }, { maxAttempts: 2 });
    await drain(ctx);
    expect(got.map((g) => g.place.where)).toEqual(["review.reconcile"]);

    got.length = 0;
    await ctx.db.query(`DELETE FROM jobs`);
    list.mockRejectedValue(new Error("Google API GET failed with 500"));
    await enqueue(ctx, "review.reconcile", { accountId: a.id }, { maxAttempts: 2 });
    await drain(ctx);
    expect(got).toHaveLength(0);
    t.clock.advance(3600_000);
    await drain(ctx);
    expect(got).toHaveLength(1);

    got.length = 0;
    await ctx.db.query(`DELETE FROM jobs`);
    await ctx.db.query(`UPDATE accounts SET google_access_token_enc = NULL, google_token_expires_at = NULL`);
    t.mocks.google.grantRevoked = true;
    await enqueue(ctx, "review.reconcile", { accountId: a.id }, { maxAttempts: 1 });
    await drain(ctx);
    expect(got).toHaveLength(0);
  });
});
