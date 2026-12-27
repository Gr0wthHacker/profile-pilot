const TIMEOUT_MS = 10_000;

/** What came back. A supplier that is down, slow or telling everyone to wait gave no answer, whatever its status code. */
export type Answer = { got: true; status: number; body: unknown; headers: Headers } | { got: false; why: string };

export async function ask(f: typeof fetch, url: string, init: RequestInit = {}, o: { anyStatus?: boolean } = {}): Promise<Answer> {
  try {
    // Never follow a redirect: the key in the headers is for this host only.
    const res = await f(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
    if (!o.anyStatus && (res.status >= 500 || res.status === 429)) return { got: false, why: res.status === 429 ? "it asked us to slow down" : `it answered ${res.status}` };
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // A page, not data.
    }
    return { got: true, status: res.status, body, headers: res.headers };
  } catch (e) {
    return { got: false, why: whyNot(e) };
  }
}

/** "no answer in 10 seconds", from whichever of the many errors a failed connection can throw. */
export function whyNot(e: unknown): string {
  const err = e as Error & { code?: string; cause?: { code?: string } };
  if (err.name === "TimeoutError" || err.name === "AbortError") return "no answer in 10 seconds";
  const code = err.code ?? err.cause?.code;
  if (code === "ENOTFOUND") return "its name isn't found";
  return code ? `no connection, ${code}` : "no connection";
}

/** A field of an unknown answer, by path. Undefined wherever the answer isn't shaped as expected. */
export function at(body: unknown, ...path: Array<string | number>): unknown {
  let v = body;
  for (const p of path) v = v && typeof v === "object" ? (v as Record<string | number, unknown>)[p] : undefined;
  return v;
}
export const str = (v: unknown): string => (typeof v === "string" ? v : "");
export const rows = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

/** Two web addresses are the same but for a slash at the end or the case of the host. */
export function sameAddress(a: string, b: string): boolean {
  const norm = (s: string) => {
    try {
      const u = new URL(s);
      return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}${u.search}`;
    } catch {
      return s.trim();
    }
  };
  return norm(a) === norm(b);
}
