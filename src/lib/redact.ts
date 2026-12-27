/**
 * Providers quote what we sent back at us in their errors: the owner's number, an address, a key.
 * Everything that goes into a log line, an alert or jobs.last_error passes through here first.
 */
const RULES: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [key]"],
  [/\b(sk|rk|pk|whsec|KEY|xox[a-z])[-_][A-Za-z0-9_-]{10,}/g, "[key]"],
  [/([?&](?:code|state|(?:[a-z]+_)?(?:token|key|secret)|sig|signature|t|k|X-Amz-[A-Za-z]+)=)[^&\s"']+/g, "$1[hidden]"],
  // Any letter, not just English ones: rené@exämple.com is an address too.
  [/[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu, "[email]"],
  [/\+\d{7,11}(\d{4})\b/g, "[phone ..$1]"],
  [/(?<![\w.-])(?:1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-](\d{4})(?![\w-])/g, "[phone ..$1]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out;
}

/** The same for a log line's extra fields, one level of nesting deep. */
export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const one = (v: unknown): unknown => (typeof v === "string" ? redact(v) : v instanceof Error ? redact(v.message) : v);
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, v && typeof v === "object" && !(v instanceof Error) && !Array.isArray(v) && !(v instanceof Date) ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, one(b)])) : one(v)]),
  );
}
