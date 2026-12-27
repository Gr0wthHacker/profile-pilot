import { randomUUID } from "node:crypto";
import { redact } from "./redact.js";

/**
 * Sends unexpected errors to Sentry (SENTRY_DSN), without its SDK: one POST per error to the envelope endpoint.
 * Formats from Sentry's SDK docs, checked in Dec 2026: develop.sentry.dev/sdk/foundations (envelopes, event
 * payloads, transport/authentication, transport/rate-limiting).
 *
 * Reporting must never make things worse. capture() returns at once and never throws, a report is given a few
 * seconds and no second try, and floods are cut off here. What is sent is the kind of error, where it happened
 * and a message with everything personal taken out: no account, request body, header, address or user.
 */
export type ErrorPlace = {
  /** The route's pattern ("GET /account") or the job type ("photo.process"). Never an address someone asked for. */
  where: string;
  level?: "fatal" | "error" | "warning";
  /** Our own ids only, to find the line in the log. */
  tags?: Record<string, string | undefined>;
};

export interface ErrorReporter {
  capture(error: unknown, place: ErrorPlace): void;
  /** Wait for reports still on their way, for at most this long. Called as the process stops. */
  flush(ms: number): Promise<void>;
}

export const noReports: ErrorReporter = { capture: () => {}, flush: async () => {} };

/** The same error is sent again only after this long; the next one says how many were left out. */
const SAME_ERROR_MS = 60_000;
const MAX_PER_MINUTE = 30;
const MAX_ON_THE_WAY = 10;
const TIMEOUT_MS = 4000;
const MAX_GROUPS = 500;

type Options = { release?: string; environment: string; service?: string; fetchImpl?: typeof fetch; now?: () => number; onProblem?: (why: string) => void };

export class SentryReporter implements ErrorReporter {
  private url: string;
  private auth: string;
  private seen = new Map<string, { at: number; held: number }>();
  private sentAt: number[] = [];
  private onTheWay = new Set<Promise<void>>();
  private pausedUntil = 0;
  private saidAt = -Infinity;

  constructor(
    dsn: string,
    private opts: Options,
  ) {
    const d = parseDsn(dsn);
    this.url = d.url;
    this.auth = `Sentry sentry_version=7, sentry_client=profile-pilot/1.0, sentry_key=${d.key}`;
  }

  capture(error: unknown, place: ErrorPlace): void {
    try {
      const now = (this.opts.now ?? Date.now)();
      const e = describeError(error);
      // Grouped by what went wrong and in which line of ours, so an outage that fails twenty kinds of job is one issue.
      const fingerprint = [e.type, e.message.replace(/\d+/g, "#"), e.ownFrame ?? place.where];
      const key = fingerprint.join("|");
      const last = this.seen.get(key);
      this.sentAt = this.sentAt.filter((t) => now - t < 60_000);
      const tooMany = now < this.pausedUntil || this.sentAt.length >= MAX_PER_MINUTE || this.onTheWay.size >= MAX_ON_THE_WAY;
      if (tooMany || (last && now - last.at < SAME_ERROR_MS)) {
        if (last) last.held++;
        return;
      }
      this.seen.delete(key);
      this.seen.set(key, { at: now, held: 0 });
      if (this.seen.size > MAX_GROUPS) this.seen.delete(this.seen.keys().next().value!);
      this.sentAt.push(now);
      const id = randomUUID().replaceAll("-", "");
      const tags = Object.fromEntries(Object.entries({ service: this.opts.service, ...e.tags, ...place.tags }).filter(([, v]) => v !== undefined));
      const event = {
        event_id: id,
        timestamp: now / 1000,
        platform: "node",
        level: place.level ?? "error",
        environment: this.opts.environment,
        ...(this.opts.release ? { release: this.opts.release } : {}),
        transaction: place.where,
        tags: { where: place.where, ...tags },
        fingerprint,
        exception: { values: [{ type: e.type, value: e.message, ...(e.frames.length ? { stacktrace: { frames: e.frames } } : {}) }] },
        ...(last?.held ? { extra: { "more like this since the last report": last.held } } : {}),
      };
      const payload = JSON.stringify(event);
      const body = `${JSON.stringify({ event_id: id, sent_at: new Date(now).toISOString() })}\n${JSON.stringify({ type: "event", length: Buffer.byteLength(payload) })}\n${payload}\n`;
      const sending = this.send(body).finally(() => this.onTheWay.delete(sending));
      this.onTheWay.add(sending);
    } catch {
      // A report that can't be built is not worth a second problem.
    }
  }

  private async send(body: string): Promise<void> {
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(this.url, {
        method: "POST",
        headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": this.auth, "user-agent": "profile-pilot/1.0" },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      await res.body?.cancel();
      const wait = pauseSeconds(res);
      if (wait) this.pausedUntil = Math.max(this.pausedUntil, (this.opts.now ?? Date.now)() + wait * 1000);
      if (!res.ok) this.say(`answered ${res.status}`);
    } catch (e) {
      this.say((e as Error).name === "TimeoutError" ? "no answer in time" : "could not be reached");
    }
  }

  /** The error itself is in our log either way, so this says only that the copy didn't arrive, once an hour. */
  private say(why: string): void {
    const now = (this.opts.now ?? Date.now)();
    if (now - this.saidAt < 3600_000) return;
    this.saidAt = now;
    this.opts.onProblem?.(why);
  }

  async flush(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled([...this.onTheWay]), new Promise((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }
}

/** https://KEY@HOST/path/PROJECT becomes https://HOST/path/api/PROJECT/envelope/ */
export function parseDsn(dsn: string): { url: string; key: string } {
  const u = new URL(dsn);
  const parts = u.pathname.split("/").filter(Boolean);
  const project = parts.pop();
  if (u.protocol !== "https:" || !/^\w+$/.test(u.username) || !project) throw new Error("not a Sentry DSN");
  return { url: `https://${u.host}/${[...parts, "api", project, "envelope", ""].join("/")}`, key: u.username };
}

/** Seconds Sentry wants us to stay quiet: Retry-After or X-Sentry-Rate-Limits, 60 for a bare 429. */
function pauseSeconds(res: Response): number {
  const waits = (res.headers.get("x-sentry-rate-limits") ?? "").split(",").flatMap((limit) => {
    const [seconds, categories = ""] = limit.trim().split(":");
    return seconds && (!categories || categories.split(";").includes("error")) ? [Number(seconds)] : [];
  });
  if (res.status === 429) waits.push(Number(res.headers.get("retry-after") ?? NaN) || (waits.length ? 0 : 60));
  return Math.max(0, ...waits.filter(Number.isFinite));
}

/** A bug in our code, as opposed to a service that is down: trying again gives the same error. */
export function looksLikeABug(e: unknown): boolean {
  return e instanceof TypeError ? e.message !== "fetch failed" : e instanceof ReferenceError || e instanceof RangeError || e instanceof SyntaxError;
}

type Described = { type: string; message: string; frames: Array<Record<string, unknown>>; ownFrame?: string; tags: Record<string, string> };

function describeError(error: unknown): Described {
  const e = (error instanceof Error ? error : new Error(typeof error === "string" ? error : "not an Error")) as Error & { code?: unknown; status?: unknown; cause?: { code?: unknown } };
  const tags: Record<string, string> = {};
  for (const [name, v] of [["code", e.code], ["status", e.status], ["cause", e.cause?.code]] as const) if (/^[\w.-]{2,40}$/.test(String(v ?? ""))) tags[name] = String(v);
  const frames = stackFrames(e.stack);
  const own = frames.findLast((f) => f.in_app);
  return { type: e.constructor?.name || e.name || "Error", message: safeMessage(e.message), frames, ownFrame: own && `${own.filename as string}:${own.function as string}`, tags };
}

/**
 * An error's message can quote anything: a provider's answer with the reviewer's words, the value a query choked
 * on. Masking known shapes isn't enough for text that leaves us, so whatever was quoted goes: a response body
 * (after "failed with 400:"), anything in quotes or braces, and long ids and numbers.
 */
export function safeMessage(message: string): string {
  return redact(String(message))
    .replace(/\[phone \.\.\d+\]/g, "[phone]")
    .replace(/(\bfailed with \d{3})\b[\s\S]*/, "$1")
    .replace(/(\bhttps?:\/\/[^\s?#]+)[?#]\S*/g, "$1") // an address may go, what was asked of it may not
    .replace(/[{<][\s\S]*/, "[...]")
    .replace(/"[\s\S]*"?/, "[...]")
    .replace(/(?<!\w)['`][\s\S]*['`](?!\w)/, "[...]")
    .replace(/\b(?=[\w-]*\d)[\w-]{16,}\b/g, "#")
    .replace(/\d{5,}/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 250);
}

/** The stack as file, function and line, oldest call first as Sentry wants it. The first line, with the message, is left out. */
function stackFrames(stack: string | undefined): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of (stack ?? "").split("\n")) {
    const m = /^\s+at (?:(?:async )?(.+?) \()?(?:async )?((?:file:|node:|\/)[^()\s]+):(\d+):(\d+)\)?$/.exec(line);
    if (!m) continue;
    const file = m[2]!.replace(/^file:\/\//, "").replace(/^.*?\/(?=(?:node_modules|dist|src|scripts|test)\/)/, "");
    const inApp = !/node_modules\/|^node:/.test(file);
    out.push({ filename: file, function: m[1] ?? "?", lineno: Number(m[3]), colno: Number(m[4]), in_app: inApp });
  }
  return out.slice(0, 50).reverse();
}
