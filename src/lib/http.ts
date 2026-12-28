/**
 * Small helpers shared by the live adapters: every outbound call has a timeout,
 * and a 429/503 tells the job queue when to try again.
 */
export const DEFAULT_TIMEOUT_MS = 20_000;

/** Wrap fetch so every call is aborted after `ms` unless the caller passed its own signal. */
export function withTimeout(f: typeof fetch, ms = DEFAULT_TIMEOUT_MS): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init: RequestInit = {}) => f(input, { ...init, signal: init.signal ?? AbortSignal.timeout(ms) })) as typeof fetch;
}

/** Thrown when a provider asks us to slow down. The queue reschedules the job after `retryAfterMs`. */
export class RetryAfterError extends Error {
  constructor(
    message: string,
    public retryAfterMs: number,
  ) {
    super(message);
  }
}

const NO_CONNECTION = /^(ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_\w+)$/;

/**
 * Whether an error says that the service itself is away (no connection, no answer in time, a 5xx), as opposed to
 * refusing this one request. Works on every client we use: fetch, and the AWS, Anthropic and Stripe SDKs.
 */
export function isOutage(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const x = e as Error & { status?: unknown; statusCode?: unknown; code?: unknown; cause?: { code?: unknown }; $metadata?: { httpStatusCode?: unknown } };
  const status = Number(x.status ?? x.statusCode ?? x.$metadata?.httpStatusCode);
  if (status >= 500) return true;
  if (NO_CONNECTION.test(String(x.code ?? "")) || NO_CONNECTION.test(String(x.cause?.code ?? ""))) return true;
  if (x.name === "TimeoutError" || x.message === "fetch failed" || /^APIConnection/.test(x.constructor?.name ?? "")) return true;
  return /\bfailed with 5\d\d\b/.test(x.message);
}

/** Retry-After as milliseconds (seconds or an HTTP date), clamped to [1s, 1h]. Defaults to 60s. */
export function retryAfterMs(header: string | null | undefined, now = Date.now()): number {
  let ms = 60_000;
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) ms = secs * 1000;
    else {
      const t = Date.parse(header);
      if (Number.isFinite(t)) ms = t - now;
    }
  }
  return Math.min(Math.max(ms, 1000), 3600_000);
}

/** Read a response body as bytes, refusing to buffer more than `max` bytes even when Content-Length lies. */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) throw new Error("Response too large");
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new Error("Response too large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
