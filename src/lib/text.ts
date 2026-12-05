/**
 * Text clean-up for what we send by SMS and what we post to Google.
 *
 * A single character outside the GSM-7 alphabet (★, …, curly quotes, emoji) makes a carrier
 * send the whole text as UCS-2, which cuts a segment from 160 to 70 characters and can triple
 * the cost. We swap the common ones for plain equivalents.
 */
const REPLACEMENTS: Array<[RegExp, string]> = [
  [/[‘’‚′]/g, "'"],
  [/[“”„″]/g, '"'],
  [/[–—−]/g, "-"],
  [/…/g, "..."],
  [/[   ]/g, " "],
  [/•/g, "-"],
];

// Basic GSM-7 set plus the extension table characters (which cost two septets but stay GSM-7).
const GSM7 = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà^{}\\[~]|€",
);

export function toSmsText(text: string): string {
  // "4★" reads "4 stars", and a row of stars is counted: "★★★★★" reads "5 stars".
  let out = text.replace(/(?:(\d+(?:\.\d+)?)\s?)?(★+)/g, (_m, n: string | undefined, stars: string) => `${n ? `${n} ` : ""}${n ? "stars" : `${stars.length} stars`}`);
  for (const [re, rep] of REPLACEMENTS) out = out.replace(re, rep);
  // One emoji turns the whole text into UCS-2 (70-character segments). Texts carry words, not pictures.
  out = out.replace(EMOJI_RE, "").replace(/ +([.,!?])/g, "$1").replace(/[ \t]{2,}/g, " ");
  return out;
}

const EMOJI_RE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}\u{20E3}]/gu;

export function isGsm7(text: string): boolean {
  for (const ch of text) if (!GSM7.has(ch)) return false;
  return true;
}

/** Segments a carrier will bill for this text. */
export function smsSegments(text: string): number {
  if (isGsm7(text)) {
    const septets = [...text].reduce((n, ch) => n + ("^{}\\[~]|€".includes(ch) ? 2 : 1), 0);
    return septets <= 160 ? 1 : Math.ceil(septets / 153);
  }
  const units = text.length; // UTF-16 code units
  return units <= 70 ? 1 : Math.ceil(units / 67);
}

const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const BARE_DOMAIN_RE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|us|biz|info|xyz|ly|me|app|site|online|link|click)\b(?:\/\S*)?/gi;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;

/**
 * Remove links, email addresses and phone numbers. Used on review text quoted to the owner
 * (a review could carry a phishing link that would then arrive from our number) and on
 * LLM drafts (the spec forbids them, and a review could try to inject one).
 */
export function stripContactsAndLinks(text: string): string {
  return text
    .replace(URL_RE, "[link removed]")
    .replace(EMAIL_RE, "[email removed]")
    .replace(BARE_DOMAIN_RE, "[link removed]")
    .replace(PHONE_RE, "[number removed]")
    .replace(/[<>]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** "Sam Carter" → "Sam C."; empty or anonymous → "a customer". */
export function reviewerShortName(full: string): string {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (!parts.length || /^a (google user|customer)$/i.test(full.trim())) return "a customer";
  if (parts.length < 2) return parts[0]!;
  return `${parts[0]} ${parts[parts.length - 1]![0]}.`;
}

/** First name for a greeting, or "" when the reviewer is anonymous or gave only an initial. */
export function reviewerFirstName(full: string): string {
  if (/^a (google user|customer)$/i.test(full.trim())) return "";
  const first = full.trim().split(/\s+/)[0] ?? "";
  return first.replace(/\.$/, "").length >= 2 ? first : "";
}

/** Shorten to about n characters on a whole-character boundary (never half an emoji). */
export function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  const chars = Array.from(one);
  return chars.length <= n ? one : `${chars.slice(0, n - 3).join("").trimEnd()}...`;
}

export function truncateBytes(s: string, max: number): string {
  if (Buffer.byteLength(s, "utf8") <= max) return s;
  const chars = Array.from(s);
  while (Buffer.byteLength(chars.join(""), "utf8") > max) chars.pop();
  return chars.join("");
}
