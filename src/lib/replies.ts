/**
 * Reading short owner replies the way people actually type them on a phone.
 */

const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}]/gu;
const THUMBS = /^(?:\u{1F44D}|\u{2705}|\u{1F44C}|\u{2714})(?:[\p{Emoji_Modifier}\u{FE0F}])*$/u;

/**
 * An iPhone or Android reaction sent over SMS, e.g. `Liked "New 5-star review…"` or
 * `Reacted 👍 to "…"`. It quotes our own text back, so it must never be read as the owner's wording.
 */
export function isTapback(text: string): boolean {
  const t = text.trim();
  return (
    /^(?:Liked|Loved|Disliked|Laughed at|Emphasi[sz]ed|Questioned|Removed an? \w+ from)\s+[“"']/i.test(t) ||
    /^Reacted\s+\S+\s+to\s+[“"']/i.test(t) ||
    /^\S+\s+to\s+[“"'].+[”"']$/u.test(t) // Android: `👍 to "…"`
  );
}

/** A yes, said briefly: "YES please", "yes, post it", "Looks good", "👍🏽", "Yes 👍". */
export function isYes(text: string): boolean {
  const raw = text.trim();
  if (THUMBS.test(raw.replace(/\s+/g, ""))) return true;
  const t = raw.replace(EMOJI, " ").toLowerCase().replace(/[.!,]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return false;
  const lead = "(?:y|ya|yes|yess+|yep|yeah|yup|ok|okay|k|sure|post|post it|send|send it|approve|approved|looks good|sounds good|perfect|great|go ahead|do it)";
  const tail = "(?: (?:please|pls|thanks|thank you|thx|post it|send it|go ahead|do it|that's great|looks good|perfect))*";
  return new RegExp(`^${lead}${tail}$`).test(t);
}

/** An opt-out said in a few words: "stop please", "Stop texting me", "unsubscribe me". */
export function isStopPhrase(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (/\bunsubscribe\b|\bstop (?:texting|messaging|sending)\b|\bopt (?:me )?out\b/.test(t)) return true;
  const words = t.split(" ");
  if (words.length > 4 || (words[0] !== "stop" && words[0] !== "stopall")) return false;
  // "Stop please", "stop it now". Not an owner's own reply like "Stop by anytime!".
  return words.slice(1).every((w) => STOP_FILLER.has(w));
}

const STOP_FILLER = new Set(["please", "pls", "plz", "now", "it", "all", "this", "that", "these", "texts", "texting", "messages", "me", "thanks", "thank", "you", "already"]);

const norm = (text: string) => text.trim().toLowerCase().replace(EMOJI, " ").replace(/[’]/g, "'").replace(/[.!,]+/g, " ").replace(/\s+/g, " ").trim();

/** Skip the review altogether: "skip", "Skip it", "no thanks", "don't post it", "pass". */
export function isSkip(text: string): boolean {
  return /^(?:skip|skip (?:it|this|this one|that one)|pass|no thanks|no thank you|nah skip|no skip|ignore|ignore it|don'?t post|don'?t post it|do not post|do not post it|don'?t reply|no reply)(?: please| pls| thanks)?$/.test(norm(text));
}

/** A bare no: declines the wording just read back, or skips when nothing was read back. */
export function isNo(text: string): boolean {
  return /^(?:no|n|nope|nah|no way)$/.test(norm(text));
}
