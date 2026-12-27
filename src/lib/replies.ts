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

/**
 * A yes in Spanish, with or without its accent: "Sí", "si", "sí, gracias", "Si, publícalo". Only when nothing else is in the text:
 * "si" also means "if", and opens replies an owner writes to a customer ("Si necesita algo más, llámenos").
 */
const SI = "s[ií](?: s[ií])*(?: (?:por favor|gracias|claro|adelante|est[aá] bien|perfecto|publ[ií]cal[oa]|publ[ií]quel[oa]|m[aá]ndal[oa]|env[ií]al[oa]))*";

/** A yes, said briefly: "YES please", "yes, post it", "Looks good", "👍🏽", "Yes 👍", "Sí". */
export function isYes(text: string): boolean {
  const raw = text.trim();
  if (THUMBS.test(raw.replace(/\s+/g, ""))) return true;
  // Some phones send the accent as a character of its own: put it back on its letter.
  const t = raw.normalize("NFC").replace(EMOJI, " ").toLowerCase().replace(/[.!¡,]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return false;
  const lead = "(?:y|ya|yes|yess+|yep|yeah|yup|ok|okay|k|sure|post|post it|send|send it|approve|approved|looks good|sounds good|perfect|great|go ahead|do it)";
  const tail = "(?: (?:please|pls|thanks|thank you|thx|post it|send it|go ahead|do it|that's great|looks good|perfect))*";
  return new RegExp(`^(?:${lead}${tail}|${SI})$`).test(t);
}

/** A yes that is just as often a comment on whatever was texted last: a thumbs-up, "great", "ok", "perfect thanks". */
export function isLooseYes(text: string): boolean {
  return isYes(text) && !/^¡?(?:y|ya|yes+|yep|yeah|yup|post|send|approve|go|do|s[ií])(?![\p{L}\p{N}])/iu.test(text.normalize("NFC").trim());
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

/**
 * The owner asking us for their money back: "refund", "I want my money back", "can I get a refund". It must never be
 * read as their reply to a review, and an owner's reply about a refund must never be read as this. So either the whole
 * text is the request, or it opens with one that only a customer of ours would write.
 */
export function isRefundRequest(text: string): boolean {
  if (isTapback(text)) return false;
  const t = text.trim().replace(/[\u2018\u2019']/g, "").toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
  if (!REFUND.test(t)) return false;
  // "I can get you a refund", "we refunded you", "call us for your money back": the owner talking to a customer.
  if (/\b(?:refund(?:ed|ing)? you|you (?:a |the |your )(?:full |partial )?(?:refund|money)|your (?:refund|money))\b/.test(t)) return false;
  if (t.split(" ").every((w) => REFUND_WORDS.has(w))) return true;
  return /^(?:(?:hi|hey|hello|ok|okay|please|pls) )*(?:refund (?:me|my)|(?:can|could|will|would) you (?:please )?refund (?:me|my)|(?:i|id|we) (?:just )?(?:want|need|would like|like|demand|am requesting|request) (?:a |an |my |our |the )?(?:full )?(?:refund|money back)|(?:can|could|may|how (?:do|can)) (?:i|we) (?:please )?(?:get|have) (?:a |my |our |the )?(?:full )?(?:refund|money back)|give me (?:a |my )?(?:full )?(?:refund|money))\b/.test(t);
}

const REFUND = /\brefunds?\b|\brefunded\b|\bmoney back\b|\breimburse(?:d|ment)?\b/;
const REFUND_WORDS = new Set(
  "refund refunds refunded money back reimburse reimbursed reimbursement i id im want wanted wanna need would like to get getting have a an my the this that for on of me full please pls plz thanks thank you can could how do does is it possible and cancel subscription plan payment charge charged card month months year years last first now asap today hi hey hello ok okay give request requesting policy app service pilot profile".split(" "),
);

const STOP_FILLER = new Set(["please", "pls", "plz", "now", "it", "all", "this", "that", "these", "texts", "texting", "messages", "me", "thanks", "thank", "you", "already"]);
const OPT_OUT_WORDS = new Set(
  "stop sending messaging unsubscribe opt out i d m id im want wanna would like to need can could will u just ok okay hi hey hello us my number from the your list any more anymore anything everything message text sms immediately today".split(" "),
);

const norm = (text: string) => text.trim().toLowerCase().replace(EMOJI, " ").replace(/[’]/g, "'").replace(/[.!,]+/g, " ").replace(/\s+/g, " ").trim();

/** Skip the review altogether: "skip", "Skip it", "no thanks", "don't post it", "pass". */
export function isSkip(text: string): boolean {
  return isSkipAll(text) || /^(?:skip|skip (?:it|this|this one|that one)|pass|no thanks|no thank you|nah skip|no skip|ignore|ignore it|don'?t post|don'?t post it|do not post|do not post it|don'?t reply|no reply)(?: please| pls| thanks)?$/.test(norm(text));
}

/** A bare no: declines the wording just read back, or skips when nothing was read back. */
export function isNo(text: string): boolean {
  return /^(?:no|n|nope|nah|no way)$/.test(norm(text));
}

/**
 * An answer to "Your Google profile changed. If that was you, all good": "that was me", "it was my wife", "not me",
 * "I didn't change that". Only asked straight after such a text: anywhere else the same words may be meant for a review.
 */
export function noticeAnswer(text: string): "mine" | "not_mine" | null {
  const t = norm(text).replace(/[?;:]+/g, "").replace(/^(?:(?:yes|yep|yeah|yup|no|nope|ok|okay|oh|hi|hey|sorry) )+/, "");
  const who = "(?:me|us|mine|ours|my \\w+|our \\w+)";
  const it = "(?:it|that|this|them|those|anything|the (?:\\w+ )?(?:number|phone|hours|name|website|site|category|profile))";
  if (new RegExp(`^(?:(?:that|it|this) )?(?:wasn'?t|was not|isn'?t|is not|not) ${who}(?: who did (?:it|that))?$`).test(t)) return "not_mine";
  if (new RegExp(`^(?:i|we) (?:didn'?t|did not|never) (?:do|did|change|changed|touch|touched) ${it}$`).test(t)) return "not_mine";
  if (new RegExp(`^(?:(?:that|it|this)(?:'?s| was| is) |was )?(?:just )?${who}(?: who did (?:it|that))?(?: all good| thanks| thank you)?$`).test(t)) return "mine";
  if (new RegExp(`^(?:i|we|my \\w+) (?:just )?(?:did|changed|updated|moved|fixed) ${it}(?: thanks| myself| today| yesterday)?$`).test(t)) return "mine";
  return null;
}

/** CATCHUP starts drafts for older reviews, CATCHUP OFF stops them. Null when the text is neither. */
export function catchUpWord(text: string): "on" | "off" | null {
  const m = /^catch ?-?up( off| stop)?[.!]*$/i.exec(text.trim());
  return m ? (m[1] ? "off" : "on") : null;
}

/** Skip this one and everything else in line: "skip all", "skip them all". */
export function isSkipAll(text: string): boolean {
  return /^skip (?:all|them all|all of them|everything|the rest)(?: please| pls| thanks)?$/.test(norm(text));
}

/**
 * A change they want made to the draft, rather than words to post: "yes but take out my name",
 * "make it shorter", "don't mention the price". Returns what to change, or null. A wrong guess is
 * harmless, because the new version is shown to them before anything is posted.
 */
export function changeRequest(text: string): string | null {
  const t = text.trim().replace(/[’]/g, "'").replace(/\s+/g, " ");
  if (t.length > 300) return null;
  const but = /^(?:y|yes|yep|yeah|ok|okay|sure|looks good|good|great|perfect|post it|send it)[,.!]? (?:but|except|just) (.{3,})$/i.exec(t);
  if (but) return but[1]!;
  const m = /^(?:please |pls |can you |could you |can we |just )*(?:make (?:it|that|this) |shorten|rewrite|reword|redo|rephrase|try again|another one|change |remove |take out |take off |leave out |delete |add (?:that|a|the|in|my|our|something) |mention |don't (?:say|mention|thank) |say (?:that|we|it|something) |(?:a )?(?:bit |little |lot )?(?:shorter|longer|friendlier|simpler)|(?:more|less) \w+$|too (?:long|short|formal|stiff|wordy|cheesy|much))/i;
  return m.test(t) ? t : null;
}

/**
 * The words to post, without what people type around them: "YES Thanks Sam!", "Reply: Thanks Sam!",
 * "Thanks Sam!\nYES", or the whole thing in quotes. A reply that merely starts with "Yes, ..." is left alone.
 */
export function ownWording(text: string): string {
  let t = text.trim();
  t = t.replace(/^(?:reply|respond|say|post|send|write)(?: this| with| back| that)?\s*:\s*/i, "");
  t = t.replace(/^(?:YES|OK|POST)[.!:]?\s+(?=\S+\s+\S)(?![A-Z\s]+$)/, "").replace(/^(?:yes|ok|okay|post)\s*[:\n]\s*(?=\S+\s+\S)/i, "");
  t = t.replace(/\s*\n\s*(?:yes|ok|post it|send it)[.!]*$/i, "");
  const q = /^["“]([^"“”]+)["”]$/.exec(t);
  return (q ? q[1]! : t).trim();
}
