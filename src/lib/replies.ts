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

const OPT_OUT = /\bunsubscribe\b|\bstop (?:texting|messaging|sending)\b|\bopt (?:me )?out\b/;
const plain = (text: string) => text.trim().toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();

/**
 * An opt-out that can only be meant for us: "stop please", "Stop texting me", "unsubscribe me",
 * "Can you stop sending me these". Acting on it closes the account, so opt-out words inside a longer
 * text (an owner's own reply to a review: "We've asked the crew to stop sending invoices twice") don't
 * count here. See `mentionsOptOut` for those.
 */
export function isStopPhrase(text: string): boolean {
  if (isTapback(text)) return false;
  const t = plain(text);
  if (!t) return false;
  const words = t.split(" ");
  // "Stop please", "stop it now". Not an owner's own reply like "Stop by anytime!".
  if (words.length <= 4 && (words[0] === "stop" || words[0] === "stopall")) return words.slice(1).every((w) => STOP_FILLER.has(w)) || /^stop (?:texting|messaging)\b/.test(t);
  // "Please stop texting me, I don't want this any more": nobody opens a review reply that way.
  if (/^(?:(?:please|pls|plz|ok|okay|hi|hey|hello|just) )*(?:stop (?:texting|messaging)(?: me| us)?|unsubscribe me|opt me out)\b/.test(t)) return true;
  // Otherwise the whole text has to be the request, with nothing in it but filler.
  return OPT_OUT.test(t) && words.every((w) => STOP_FILLER.has(w) || OPT_OUT_WORDS.has(w));
}

/** Opt-out words inside a text that says more than that. We can't tell who it's meant for, so the owner is asked. */
export function mentionsOptOut(text: string): boolean {
  return !isTapback(text) && OPT_OUT.test(plain(text));
}

const STOP_FILLER = new Set(["please", "pls", "plz", "now", "it", "all", "this", "that", "these", "texts", "texting", "messages", "me", "thanks", "thank", "you", "already"]);
const OPT_OUT_WORDS = new Set(
  "stop sending messaging unsubscribe opt out i d m id im want wanna would like to need can could will u just ok okay hi hey hello us my number from the your list any more anymore anything everything message text sms immediately today".split(" "),
);

const norm = (text: string) => text.trim().toLowerCase().replace(EMOJI, " ").replace(/[’]/g, "'").replace(/[.!,]+/g, " ").replace(/\s+/g, " ").trim();

/** Skip the review altogether: "skip", "Skip it", "no thanks", "don't post it", "pass". */
export function isSkip(text: string): boolean {
  return /^(?:skip|skip (?:it|this|this one|that one)|pass|no thanks|no thank you|nah skip|no skip|ignore|ignore it|don'?t post|don'?t post it|do not post|do not post it|don'?t reply|no reply)(?: please| pls| thanks)?$/.test(norm(text));
}

/** A bare no: declines the wording just read back, or skips when nothing was read back. */
export function isNo(text: string): boolean {
  return /^(?:no|n|nope|nah|no way)$/.test(norm(text));
}
