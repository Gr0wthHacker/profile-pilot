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

/** Area codes outside Eastern time. One that spans two zones is listed under the zone most of its people live in. */
const ZONE_BY_AREA_CODE = new Map(
  Object.entries({
    "America/Chicago":
      "205 251 256 334 483 659 938 327 479 501 870 448 850 217 224 309 312 331 447 464 618 630 708 730 773 779 815 847 861 872 219 319 515 563 641 712 316 620 785 913 270 364 " +
      "225 318 337 457 504 985 218 320 507 612 651 763 924 952 228 471 601 662 769 235 314 417 557 573 636 660 816 975 308 402 531 701 405 539 572 580 918 605 615 629 731 901 931 " +
      "210 214 254 281 325 346 361 409 430 432 469 512 621 682 713 726 737 806 817 830 832 903 936 940 945 956 972 979 262 274 353 414 534 608 715 920",
    "America/Denver": "303 719 720 748 970 983 208 986 406 505 575 385 435 801 307 915",
    "America/Phoenix": "480 520 602 623 928",
    "America/Los_Angeles":
      "209 213 279 310 323 341 350 357 369 408 415 424 442 510 530 559 562 619 626 628 650 657 661 669 707 714 738 747 760 805 818 820 831 837 840 858 909 916 925 949 951 " +
      "702 725 775 458 503 541 971 206 253 360 425 509 564",
    "America/Anchorage": "907",
    "Pacific/Honolulu": "808",
    "America/Puerto_Rico": "340 787 939",
    "Pacific/Guam": "670 671",
    "Pacific/Pago_Pago": "684",
  }).flatMap(([zone, codes]) => codes.split(" ").map((c) => [c, zone] as const)),
);

/** Where a US mobile's area code says its owner is. A guess: people keep their number when they move, so only for someone who hasn't told us. */
export function timeZoneOfNumber(e164: string): string {
  return ZONE_BY_AREA_CODE.get(e164.slice(2, 5)) ?? "America/New_York";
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
