import type { VoicemailInput, VoicemailSummary } from "./types.js";

/** Rules applied to what a caller said, before and besides the AI summary. They work when the AI is down, too. */

type Answers = VoicemailInput["answers"];

/** Payment card and social security numbers are masked as soon as a message is written down, so they are never stored, texted or emailed. */
export function maskSensitive(transcript: string): string {
  return transcript
    .replace(/(?<!\d)\d(?:[ .-]?\d){12,18}(?!\d)/g, (m) => (luhn(m.replace(/\D/g, "")) ? "[card number removed]" : m))
    .replace(/(?<![\d-])\d{3}[- ]\d{2}[- ]\d{4}(?![\d-])/g, "[number removed]");
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * A US phone number the caller said, as +1XXXXXXXXXX, skipping the ones in `known`. With a withheld caller id it is
 * the only way to call them back, and someone ringing from an office line often asks for a call on another number.
 */
export function spokenNumber(answers: Answers, known: Array<string | null>): string | null {
  const said = [answers.name, answers.job, answers.urgency].filter(Boolean).join(" . ");
  for (const m of said.matchAll(/(?<!\d)(?:\+?1[ .-]?)?\(?([2-9]\d{2})\)?[ .-]*([2-9]\d{2})[ .-]*(\d{4})(?![ .-]?\d)/g)) {
    const n = `+1${m[1]}${m[2]}${m[3]}`;
    if (!known.includes(n)) return n;
  }
  return null;
}

// Danger to people or a house filling with water. These mark the alert URGENT whatever the AI made of it.
const DANGER =
  /\b(gas leak|leaking gas|smell(?:s|ing)?(?: of| like)? gas|carbon monoxide|(?:is|are|caught) on fire|electrical fire|sparks|sparking|electrocuted|burst|flooding|flooded|fuga de gas|huele a gas|olor a gas|incendio|inundaci[oó]n|inundando|inundado)\b/i;
/** A new carbon monoxide or gas detector is a job, not an emergency. */
const DETECTOR = /\b(?:carbon monoxide|gas leak) (?:detector|alarm|sensor)s?\b/gi;
const URGENT = /\b(emergency|urgent|urgently|asap|right now|right away|immediately|today|tonight|no heat|no power|no water|emergencia|urgente|ahora mismo|hoy)\b/i;
const NOT_URGENT = /\b(?:not|isn't|isnt|no|never|nothing)(?: \w+){0,3} (?:emergency|urgent|rush|hurry|emergencia|urgente)\b|\bno (?:rush|hurry)\b/i;

/** The AI's reading of how urgent it is, corrected by plain word rules it can't overrule. */
export function urgencyOf(answers: Answers, ai: VoicemailSummary["urgency"]): VoicemailSummary["urgency"] {
  const all = [answers.name, answers.job, answers.urgency].filter(Boolean).join(" . ");
  if (DANGER.test(all.replace(DETECTOR, " "))) return "urgent";
  if (ai !== "unknown") return ai;
  return URGENT.test(all) && !NOT_URGENT.test(all) ? "urgent" : "unknown";
}

/** The alert's words when there is no AI summary: the caller's own, cut to size. */
export function plainSummary(answers: Answers): VoicemailSummary {
  const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 3).trimEnd()}...` : s);
  const said = answers.name?.replace(/^(?:hi|hello|hey)?[,.]?\s*(?:this is|it's|my name is|my name's|i'm)\s+/i, "").replace(/[.!\s]+$/, "") ?? "";
  // People often say everything after the first question. Only a short answer is used as a name.
  const name = said && said.split(/\s+/).length <= 4 ? said : null;
  const words = answers.job ?? (name ? null : answers.name) ?? answers.urgency ?? null;
  return { callerName: name, job: answers.job ? clip(answers.job, 120) : null, urgency: urgencyOf(answers, "unknown"), summary: words ? `"${clip(words, 200)}"` : "they left only a name." };
}
