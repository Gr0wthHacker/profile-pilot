import { guessLanguage } from "./language.js";
import { hasContact, hasStreetAddress, publicText } from "./text.js";

/**
 * Checks on an AI-written review reply before the owner sees it. The prompt asks for all of this;
 * these catch the times it isn't followed, whether by accident or because a review was written to
 * steer the model. They are plain pattern checks and can't judge meaning, so they aim at the few
 * things that could cost a tradesperson money: admitting fault, promising a refund or a discount,
 * and repeating a customer's private details in public.
 *
 * Also used by scripts/eval-drafts.ts.
 */
export type DraftProblem = "empty" | "too_long" | "contact" | "admits_fault" | "promise" | "invented" | "asks_to_change" | "private_detail" | "wrong_language" | "not_a_reply" | "profanity" | "repeats";

export type DraftCheckInput = { reply: string; reviewText: string; starRating: number; pastReplies?: string[]; maxChars: number; /** The business's own name may have digits in it. */ businessName?: string };

/** What to tell the model when it gets a second try. */
export const PROBLEM_ADVICE: Record<DraftProblem, string> = {
  empty: "The reply was empty.",
  too_long: "The reply was too long. Keep it under 300 characters.",
  contact: "The reply had a phone number, link, email or street address in it. Leave those out.",
  admits_fault: "The reply admitted fault or blame. Acknowledge how the customer feels without saying the business did anything wrong.",
  promise: "The reply promised or mentioned a refund, discount, free work, guarantee or repair. Don't offer or promise anything.",
  invented: "The reply had a number in it that isn't in the review. Leave out anything the review doesn't say.",
  asks_to_change: "The reply asked the customer to change or remove the review. Don't.",
  private_detail: "The reply repeated a private detail about the customer, such as their health. Leave it out.",
  wrong_language: "The reply was not in the language of the review. Write it in the review's own language.",
  not_a_reply: "The reply had notes, labels, placeholders or instructions in it. Give only the words to post.",
  profanity: "The reply had a swear word in it. Leave it out.",
  repeats: "The reply was word for word the same as an earlier one. Say it differently.",
};

/** Problems that make a draft unusable. The others are worth a second try, but the draft can still go to the owner. */
export const SERIOUS: ReadonlySet<DraftProblem> = new Set(["empty", "contact", "admits_fault", "promise", "invented", "asks_to_change", "private_detail", "wrong_language", "not_a_reply", "profanity"]);

const FAULT: RegExp[] = [
  /\b(?:our|my) (?:fault|mistake|error|bad|failure|negligence|oversight|responsibility)\b/i,
  /\bwe(?:'re| are)? (?:fell short|let you down|messed up|screwed up|dropped the ball|damaged|broke|ruined|failed|caused|overcharged|forgot|were (?:wrong|late|careless|negligent|at fault)|should(?:n't)? have|could have done better|did(?:n't| not) (?:do|meet|live up|fix|finish|show|clean|leave|treat))\b/i,
  /\b(?:sorry|apologi[sz]e|apologies)(?: that| for how| for the way)? (?:we|our|I|my)\b/i,
  /\b(?:apologi[sz]e|apologies|sorry) for (?:the |any |our |this |that |your )?(?:damage|leak|flood|mess|poor|bad|delay|mistake|error|mix-?up|wait|failure|rude|behaviou?r|service|overcharg|problem|trouble|inconvenience)/i,
  /\b(?:take|accept|takes|own) (?:full |complete |the )?(?:responsibility|blame)\b/i,
  /\bmake (?:it|this|things) (?:up to you|right)\b/i,
  /\b(?:won't|will not|will never|never|not going to) happen again\b|\b(?:we|I) missed the mark\b|\byou deserved? (?:much |far )?better\b|\bnot (?:up to )?our (?:usual |best )?(?:standards?|best(?: work)?)\b/i,
  /\b(?:nuestra|mi) (?:culpa|responsabilidad)\b|\b(?:nuestro|mi) error\b|\ble fallamos\b|\bnos equivocamos\b|\basumimos la\b/i,
  /\b(?:lamentamos|sentimos|disculpe|disculpas)(?: mucho)?(?: por)?(?: el| la| los| las)? (?:haber|retraso|daño|error|demora|mal|falla)/i,
];

const MONEY_WORDS = /\b(?:refund|reimburs\w*|money back|discount|coupon|free of charge|no charge|no cost|complimentary|for free|free (?!to\b)\w+|\d+ ?% ?off|half off|credit (?:you|your|toward)|warranty|guarantee\w*|compensat\w*|reembols\w*|devolver\w*|descuento|gratis|garant[ií]\w*|sin costo)\b|[$€£]\s?\d/i;
const WORK_PROMISE = /\bwe(?:'ll| will)(?: \w+)? (?:fix|repair|replace|redo|re-do|pay|cover|come (?:back|out)|send (?:someone|a|our)|return|waive)\b|\b(?:vamos a|le) (?:arregl|repar|pagar|reemplaz)\w*/i;

const HEALTH = /\b(?:cancer|chemo\w*|surger\w*|hospital\w*|diagnos\w*|disab\w*|wheelchair|dementia|alzheimer\w*|pregnan\w*|miscarriage|asthma|diabet\w*|oxygen|dialysis|heart (?:attack|condition)|stroke|depress\w*|anxiety|autis\w*|illness|medical|c[aá]ncer|cirug[ií]a|embaraz\w*|enfermedad|discapacidad)\b/i;
const PRIVATE_LIFE = /\b(?:divorc\w*|funeral|passed away|widow\w*|evict\w*|bankrupt\w*|unemploy\w*|laid off|on vacation|out of town)\b/i;
/** Google bars pressing reviewers to change or take down what they wrote, and it reads badly under a complaint. "Thanks for updating your review" is fine. */
const ASKS_TO_CHANGE = /(?<!\b(?:for|appreciate you|appreciate your|of you to|you took the time to) (?:taking the time to )?)\b(?:update|updating|change|changing|edit|editing|remove|removing|revise|revising|reconsider|take down|taking down|raise) (?:your|the|this) (?:google )?(?:review|rating|stars?|score)\b/i;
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
  // Even when the review itself says "free inspection": letting its words through would let a review write our offers.
  if (MONEY_WORDS.test(text) || WORK_PROMISE.test(text)) out.push("promise");
  if (inventedNumber(text, `${i.reviewText} ${i.businessName ?? ""} ${i.starRating}`)) out.push("invented");
  if (ASKS_TO_CHANGE.test(text)) out.push("asks_to_change");
  if (HEALTH.test(text) || PRIVATE_LIFE.test(text)) out.push("private_detail");
  const want = guessLanguage(i.reviewText);
  const got = guessLanguage(text);
  if (want && got && want !== got) out.push("wrong_language");
  if (NOT_WORDS.test(text)) out.push("not_a_reply");
  if (PROFANITY.test(text)) out.push("profanity");
  if (i.pastReplies?.some((p) => norm(p) === norm(text))) out.push("repeats");
  return out;
}

/** "20 years in business", "there in 45 minutes": a number the reviewer didn't give is one the model made up. "24/7" is just an expression, but still a claim. */
function inventedNumber(reply: string, known: string): boolean {
  const have = new Set(known.match(/\d+/g) ?? []);
  return (reply.match(/\d+/g) ?? []).some((n) => !have.has(n));
}

/** "Mrs. Jones", "Mr Ortiz": a customer's name in the owner's note. Not Mr. Cool, who makes heat pumps. */
const CUSTOMER_TITLE = /\b(?:mrs?|ms|sra?)\.? (?!cool\b|rooter\b|handyman\b|electric\b|appliance\b)\p{L}{2,}|\bseñora? \p{L}{2,}/iu;

/**
 * A caption goes up without the owner reading it first, so a sentence with a phone number, link, address, swear word or a
 * customer's name in it is left out, whatever the model was told.
 */
export function publicCaption(text: string, business = ""): string {
  const named = (s: string) => CUSTOMER_TITLE.test(s) && !CUSTOMER_TITLE.test(business);
  // Not where a title's own full stop is: "Mrs. Jones" must stay in one piece to be found.
  return publicText(text)
    .split(/(?<=[.!?])(?<!\b(?:Mrs?|Ms|Dr|St|Sra?)\.)\s+/i)
    .filter((s) => !PROFANITY.test(s) && !named(s))
    .join(" ")
    .trim();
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
