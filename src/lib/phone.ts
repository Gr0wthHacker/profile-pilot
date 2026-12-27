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

/**
 * Area codes that share +1 but aren't US mobiles: Canada, the Caribbean, toll-free and premium. Texts there cost
 * several times more (and the islands are a known target for text-pumping fraud), and our campaign covers the US only.
 * US territories (340, 670, 671, 684, 787, 939) are not in the list.
 */
const NOT_US = new Set(
  (
    "204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 387 403 416 418 428 431 437 438 450 460 468 474 506 514 519 537 548 568 579 581 584 587 600 604 613 622 639 647 672 " +
    "683 705 709 742 753 778 780 782 807 819 825 867 873 879 902 905 942 " +
    "242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876 " +
    "800 822 833 844 855 866 877 888 900"
  ).split(" "),
);

/** A number someone may give as their own US mobile, or null. Use this for forms; normalizeUsPhone also reads callers and senders. */
export function normalizeUsMobile(input: string): string | null {
  if (input.length > 40) return null;
  const e164 = normalizeUsPhone(input);
  return e164 && !NOT_US.has(e164.slice(2, 5)) ? e164 : null;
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
