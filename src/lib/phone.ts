/** Normalise a US phone number to E.164 (+1XXXXXXXXXX). Returns null when it isn't a plausible US number. */
export function normalizeUsPhone(input: string): string | null {
  const trimmed = input.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+") && !trimmed.startsWith("+1")) return null;
  let ten: string;
  if (digits.length === 10) ten = digits;
  else if (digits.length === 11 && digits.startsWith("1")) ten = digits.slice(1);
  else return null;
  // NANP: area code and exchange can't start with 0 or 1
  if (/^[01]/.test(ten) || /^[01]/.test(ten.slice(3))) return null;
  return `+1${ten}`;
}

/** Pick one of the shared texting numbers for a new account, spreading owners evenly by their own number. */
export function pickTextingLine(fromNumbers: string[], ownerMobile: string): string {
  if (fromNumbers.length === 0) throw new Error("TELNYX_FROM_NUMBERS is empty");
  let h = 0;
  for (const ch of ownerMobile) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return fromNumbers[h % fromNumbers.length]!;
}

/** "(512) 555-0142" for a US E.164 number; anything else is returned as is. */
export function formatUsPhone(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}
