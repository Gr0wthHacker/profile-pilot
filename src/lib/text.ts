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
  // Letters that aren't a plain letter with an accent on it, so foldAccents can't see through them. One of them doubles a Vietnamese or Polish text.
  [/đ/g, "d"],
  [/Đ/g, "D"],
  [/ł/g, "l"],
  [/Ł/g, "L"],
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
  return foldAccents(out);
}

/**
 * Spanish á, í, ó and ú aren't in GSM-7 (é, ñ and ü are), so one of them more than doubles the texts a
 * message takes. Show them plain in the text. What gets posted to Google keeps its accents.
 */
function foldAccents(text: string): string {
  let out = "";
  for (const ch of text) {
    if (GSM7.has(ch)) {
      out += ch;
      continue;
    }
    const plain = ch.normalize("NFD").replace(/\p{M}/gu, "");
    out += plain && isGsm7(plain) ? plain : ch;
  }
  return out;
}

/** Carriers refuse a text of more than 10 segments (Telnyx error 40302), so nothing longer may be sent. */
export const MAX_SMS_SEGMENTS = 10;

/** Will this fit in one text message, as it will really be sent? */
export function fitsSms(body: string): boolean {
  return smsSegments(toSmsText(body)) <= MAX_SMS_SEGMENTS;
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

const CONTACT_RES = [URL_RE, EMAIL_RE, BARE_DOMAIN_RE, PHONE_RE];

/** Whether the text has a link, an email address or a phone number in it. */
export function hasContact(text: string): boolean {
  return CONTACT_RES.some((re) => text.search(re) >= 0);
}

const STREET_RE = /\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?:[\p{L}\d'.-]+\s+){1,3}(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|ct|court|cir|circle|way|pl|place|ter|terrace|pkwy|parkway|hwy|highway|trl|trail)\b\.?/iu;

/** Whether the text names a house on a street, e.g. "12 Oak St". */
export function hasStreetAddress(text: string): boolean {
  return STREET_RE.test(text);
}

/**
 * For words that go on Google: leave out any sentence with a link, email, phone number or street
 * address. A "[number removed]" marker is fine in a text to the owner but not on a public page.
 */
export function publicText(text: string): string {
  const clean = text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  if (!hasContact(clean) && !hasStreetAddress(clean)) return clean;
  // Split only where a sentence really ends, so "acme.com" and "512.555.0199" stay in one piece.
  return clean
    .split(/(?<=[.!?])\s+/)
    .filter((s) => !hasContact(s) && !hasStreetAddress(s))
    .join(" ")
    .trim();
}

/** Shorten to at most n characters at the end of a sentence if there is one, so nothing public stops mid-thought. */
export function clipSentence(text: string, n: number): string {
  if (Array.from(text).length <= n) return text;
  let out = "";
  for (const s of text.split(/(?<=[.!?])\s+/)) {
    if (Array.from(out).length + 1 + Array.from(s).length > n) break;
    out = out ? `${out} ${s}` : s;
  }
  return out || clip(text, n);
}

/**
 * Google puts a machine translation beside a review written in another language, in either order:
 * "Excelente trabajo\n\n(Translated by Google)\nExcellent work" or
 * "(Translated by Google) Excellent work\n\n(Original)\nExcelente trabajo".
 */
export function splitTranslation(comment: string): { original: string; english?: string } {
  const text = comment.trim();
  const tr = "(Translated by Google)";
  const at = text.indexOf(tr);
  if (at < 0) return { original: text.replace(/^\(Original\)\s*/, "") };
  const og = "(Original)";
  const o = text.indexOf(og);
  if (o >= 0 && o > at) return { original: text.slice(o + og.length).trim(), english: text.slice(at + tr.length, o).trim() };
  const before = text.slice(0, at).replace(og, "").trim();
  const english = text.slice(at + tr.length).trim();
  return before ? { original: before, english } : { original: english };
}

/** "Sam Carter" → "Sam C."; empty, anonymous, or a link or phone number in place of a name → "a customer". */
export function reviewerShortName(full: string): string {
  if (hasContact(full)) return "a customer"; // it goes into texts from our number, like the review's own words
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (!parts.length || /^a (google user|customer)$/i.test(full.trim())) return "a customer";
  if (parts.length < 2) return parts[0]!;
  return `${parts[0]} ${Array.from(parts[parts.length - 1]!)[0]}.`;
}

const NOT_A_FIRST_NAME = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "sir", "the", "a", "an", "local", "google", "user", "anonymous", "customer", "owner", "team", "llc", "inc"]);

/** First name for a greeting, or "" when what's there isn't clearly one (anonymous, an initial, a title, a nickname with digits). */
export function reviewerFirstName(full: string): string {
  if (/^a (google user|customer)$/i.test(full.trim())) return "";
  if (/\b(?:llc|inc|corp|company|services?|plumbing|electric|roofing|hvac)\b/i.test(full)) return ""; // a business, not a person
  if (full.trim().split(/\s+/).length > 5) return ""; // a sentence, not a name
  const first = (full.replace(EMOJI_RE, " ").trim().split(/\s+/)[0] ?? "").replace(/[.,]+$/, "");
  if (!/^\p{L}[\p{L}\p{M}'’-]+$/u.test(first) || first.length > 20 || NOT_A_FIRST_NAME.has(first.toLowerCase())) return "";
  // "MIKE" and "mike" both greet as "Mike"; "McKay" and "DeShawn" are left as they are.
  if (first === first.toLowerCase() || (first.length > 2 && first === first.toUpperCase())) {
    return first.toLowerCase().replace(/(^|[-'’])(\p{L})/gu, (_m, sep: string, c: string) => sep + c.toUpperCase());
  }
  return first;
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
