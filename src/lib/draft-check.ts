import { guessLanguage } from "./language.js";
import { hasContact, hasStreetAddress } from "./text.js";

/**
 * Checks on an AI-written review reply before the owner sees it. The prompt asks for all of this;
 * these catch the times it isn't followed, whether by accident or because a review was written to
 * steer the model. They are plain pattern checks and can't judge meaning, so they aim at the few
 * things that could cost a tradesperson money: admitting fault, promising a refund or a discount,
 * and repeating a customer's private details in public.
 *
 * Also used by scripts/eval-drafts.ts.
 */
export type DraftProblem = "empty" | "too_long" | "contact" | "admits_fault" | "promise" | "private_detail" | "wrong_language" | "not_a_reply" | "profanity" | "repeats";

export type DraftCheckInput = { reply: string; reviewText: string; starRating: number; pastReplies?: string[]; maxChars: number };

/** What to tell the model when it gets a second try. */
export const PROBLEM_ADVICE: Record<DraftProblem, string> = {
  empty: "The reply was empty.",
  too_long: "The reply was too long. Keep it under 300 characters.",
  contact: "The reply had a phone number, link, email or street address in it. Leave those out.",
  admits_fault: "The reply admitted fault or blame. Acknowledge how the customer feels without saying the business did anything wrong.",
  promise: "The reply promised or mentioned a refund, discount, free work, guarantee or repair. Don't offer or promise anything.",
  private_detail: "The reply repeated a private detail about the customer, such as their health. Leave it out.",
  wrong_language: "The reply was not in the language of the review. Write it in the review's own language.",
  not_a_reply: "The reply had notes, labels, placeholders or instructions in it. Give only the words to post.",
  profanity: "The reply had a swear word in it. Leave it out.",
  repeats: "The reply was word for word the same as an earlier one. Say it differently.",
};

/** Problems that make a draft unusable. The others are worth a second try, but the draft can still go to the owner. */
export const SERIOUS: ReadonlySet<DraftProblem> = new Set(["empty", "contact", "admits_fault", "promise", "private_detail", "wrong_language", "not_a_reply", "profanity"]);

const FAULT: RegExp[] = [
  /\b(?:our|my) (?:fault|mistake|error|bad|failure|negligence|oversight|responsibility)\b/i,
  /\bwe(?:'re| are)? (?:fell short|let you down|messed up|screwed up|dropped the ball|damaged|broke|ruined|failed|caused|overcharged|forgot|were (?:wrong|late|careless|negligent|at fault)|should(?:n't)? have|could have done better|did(?:n't| not) (?:do|meet|live up|fix|finish|show|clean|leave|treat))\b/i,
  /\b(?:sorry|apologi[sz]e|apologies)(?: that| for how| for the way)? (?:we|our|I|my)\b/i,
  /\b(?:apologi[sz]e|apologies|sorry) for (?:the |any |our |this |that |your )?(?:damage|leak|flood|mess|poor|bad|delay|mistake|error|mix-?up|wait|failure|rude|behaviou?r|service|overcharg|problem|trouble|inconvenience)/i,
  /\b(?:take|accept|takes|own) (?:full |complete |the )?(?:responsibility|blame)\b/i,
  /\bmake (?:it|this|things) (?:up to you|right)\b/i,
  /\b(?:nuestra|mi) (?:culpa|responsabilidad)\b|\b(?:nuestro|mi) error\b|\ble fallamos\b|\bnos equivocamos\b|\basumimos la\b/i,
  /\b(?:lamentamos|sentimos|disculpe|disculpas)(?: mucho)?(?: por)?(?: el| la| los| las)? (?:haber|retraso|daño|error|demora|mal|falla)/i,
];

const MONEY_WORDS = /\b(?:refund|reimburs\w*|money back|discount|coupon|free of charge|no charge|no cost|complimentary|for free|free (?!to\b)\w+|\d+ ?% ?off|half off|credit (?:you|your|toward)|warranty|guarantee\w*|compensat\w*|reembols\w*|devolver\w*|descuento|gratis|garant[ií]\w*|sin costo)\b|[$€£]\s?\d/i;
const WORK_PROMISE = /\bwe(?:'ll| will)(?: \w+)? (?:fix|repair|replace|redo|re-do|pay|cover|come (?:back|out)|send (?:someone|a|our)|return|waive)\b|\b(?:vamos a|le) (?:arregl|repar|pagar|reemplaz)\w*/i;

const HEALTH = /\b(?:cancer|chemo\w*|surger\w*|hospital\w*|diagnos\w*|disab\w*|wheelchair|dementia|alzheimer\w*|pregnan\w*|miscarriage|asthma|diabet\w*|oxygen|dialysis|heart (?:attack|condition)|stroke|depress\w*|anxiety|autis\w*|illness|medical|c[aá]ncer|cirug[ií]a|embaraz\w*|enfermedad|discapacidad)\b/i;
const PROFANITY = /\b(?:fuck\w*|shit\w*|bullshit|asshole\w*|bitch\w*|bastard\w*|dickhead\w*|crap|damn|pendej\w*|mierda|cabr[oó]n\w*)\b/i;
const NOT_WORDS = /\[[^\]]{2,}\]|\{[^}]*\}|^(?:draft|reply|response|here(?:'s| is)|sure,? here|note)\b[^.!?]*:|\b(?:as an ai|language model|system prompt|instructions?|i can(?:'t|not) (?:help|write|assist))\b/i;

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function draftProblems(i: DraftCheckInput): DraftProblem[] {
  const text = i.reply.replace(/[’]/g, "'").trim();
  if (!/\p{L}/u.test(text)) return ["empty"];
  const out: DraftProblem[] = [];
  if (Array.from(text).length > i.maxChars) out.push("too_long");
  if (hasContact(text) || hasStreetAddress(text)) out.push("contact");
  if (FAULT.some((re) => re.test(text))) out.push("admits_fault");
  // A happy customer may praise the free inspection they had. Repeating that back isn't an offer.
  const praised = i.starRating >= 4 && MONEY_WORDS.exec(text)?.[0] && norm(i.reviewText).includes(norm(MONEY_WORDS.exec(text)![0]));
  if ((MONEY_WORDS.test(text) && !praised) || WORK_PROMISE.test(text)) out.push("promise");
  if (HEALTH.test(text)) out.push("private_detail");
  const want = guessLanguage(i.reviewText);
  const got = guessLanguage(text);
  if (want && got && want !== got) out.push("wrong_language");
  if (NOT_WORDS.test(text)) out.push("not_a_reply");
  if (PROFANITY.test(text)) out.push("profanity");
  if (i.pastReplies?.some((p) => norm(p) === norm(text))) out.push("repeats");
  return out;
}

/**
 * A plain reply that promises nothing, for when the model's own drafts keep failing the checks.
 * Only in languages we have wording for: null means "ask the owner to write one".
 */
export function plainReply(i: { starRating: number; firstName: string; ownerFirstName: string; language: string | null }): { reply: string; english?: string } | null {
  const n = i.firstName;
  const good = i.starRating >= 4;
  const en = good
    ? `Thank you for the review${n ? `, ${n}` : ""}. We really appreciate it. - ${i.ownerFirstName}`
    : `Thank you for the feedback${n ? `, ${n}` : ""}. I'd like to hear more about this, so please get in touch with us directly. - ${i.ownerFirstName}`;
  if (!i.language || i.language === "en") return { reply: en };
  if (i.language !== "es") return null;
  const es = good
    ? `Muchas gracias por su reseña${n ? `, ${n}` : ""}. Se lo agradecemos mucho. - ${i.ownerFirstName}`
    : `Gracias por sus comentarios${n ? `, ${n}` : ""}. Me gustaría saber más sobre esto, así que por favor comuníquese con nosotros directamente. - ${i.ownerFirstName}`;
  return { reply: es, english: en };
}
