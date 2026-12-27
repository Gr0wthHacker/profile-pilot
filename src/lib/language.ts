/**
 * A rough guess at what language a short text is in, with no library. It only has to be right about
 * the languages US home-service customers write reviews in. Returns null when it can't tell (a one-word
 * review, a name), and callers treat null as "don't know", never as "not English".
 */
const WORDS: Record<string, Set<string>> = {
  en: new Set("the and was were is are to of for in it they he she we you your my our this that with very great good work job thank thanks have had not but on so would will be as at from us".split(" ")),
  es: new Set("el la los las un una y de que en es muy por para con su sus me mi nos lo se gracias trabajo excelente servicio bien buen buena fue llegaron llegó hizo hicieron recomiendo todo pero más no le del al señor rápido".split(" ")),
  pt: new Set("o os um uma e de que em é muito por para com seu sua me meu nos obrigado obrigada trabalho excelente serviço bem bom boa foi fez não mais do da ao recomendo tudo mas eles".split(" ")),
  fr: new Set("le la les un une et de des que en est très pour avec son sa me mon nous merci travail excellent service bien bon bonne était pas plus du au je ils vous tout mais".split(" ")),
};

const SCRIPTS: Array<[string, RegExp]> = [
  ["ko", /\p{Script=Hangul}/gu],
  ["ja", /[\p{Script=Hiragana}\p{Script=Katakana}]/gu],
  ["zh", /\p{Script=Han}/gu],
  ["ru", /\p{Script=Cyrillic}/gu],
  ["ar", /\p{Script=Arabic}/gu],
  ["hi", /\p{Script=Devanagari}/gu],
  ["he", /\p{Script=Hebrew}/gu],
];

export function guessLanguage(text: string): string | null {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 2) return null;
  for (const [lang, re] of SCRIPTS) if ((text.match(re)?.length ?? 0) / letters > 0.3) return lang;
  if (/ă|ơ|ư|ạ|ả|ấ|ầ|ế|ề|ộ|ợ|ữ/i.test(text)) return "vi";
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const scores = Object.entries(WORDS)
    .map(([lang, set]) => ({ lang, n: words.filter((w) => set.has(w)).length }))
    .sort((a, b) => b.n - a.n);
  if (/[¿¡ñ]/.test(text)) return "es";
  const [first, second] = scores;
  // Too little to go on, or a tie: don't guess.
  if (!first || first.n < 2 || first.n === second?.n) return null;
  return first.lang;
}

const NAMES: Record<string, string> = { es: "Spanish", pt: "Portuguese", fr: "French", ko: "Korean", ja: "Japanese", zh: "Chinese", ru: "Russian", ar: "Arabic", hi: "Hindi", he: "Hebrew", vi: "Vietnamese", de: "German", it: "Italian", pl: "Polish", tl: "Tagalog", uk: "Ukrainian", ht: "Haitian Creole" };

/** "es" → "Spanish". */
export function languageName(code: string): string {
  return NAMES[code.toLowerCase().slice(0, 2)] ?? "another language";
}
