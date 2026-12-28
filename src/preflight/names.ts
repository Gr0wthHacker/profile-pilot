import type { Config } from "../config.js";

/** The address suppliers should have: always https and nothing after the host, even while PUBLIC_BASE_URL itself is wrong (said once, under The app). */
export const base = (c: Config): string => `https://${siteHost(c)}`;

/** The address in `Profile Pilot <pilot@example.com>`, or the whole thing when it is bare. */
export function emailIn(v: string): string {
  return (/<([^<>]+)>\s*$/.exec(v)?.[1] ?? v).trim().toLowerCase();
}
export const domainOf = (email: string): string => email.split("@")[1] ?? "";
export const looksLikeEmail = (v: string): boolean => /^[^\s@<>,]+@[^\s@<>,]+\.[a-z]{2,}$/i.test(v);

const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com"]);
export const isFreeMail = (domain: string): boolean => FREE_MAIL.has(domain);

/** The site and an email domain belong together: the same, or one is a part of the other (app.example.com, example.com). */
export function sameSite(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  const d = domain.toLowerCase();
  return h === d || h.endsWith(`.${d}`) || d.endsWith(`.${h}`);
}

export function siteHost(c: Config): string {
  try {
    return new URL(c.PUBLIC_BASE_URL).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** The public address customers will use has been filled in, so suppliers can be compared with it. */
export const hasSite = (c: Config): boolean => {
  const h = siteHost(c);
  return h.includes(".") && !/(^|\.)(localhost|example\.com|yourdomain\.com|test)$/.test(h) && !/^\d+(\.\d+){3}$/.test(h);
};
/** The host's own address (name.onrender.com): fine for a first look, not for customers. */
export const onHostAddress = (c: Config): boolean => siteHost(c).endsWith(".onrender.com");

export const isExample = (v: string): boolean => /@(example\.com|yourdomain\.com)>?$/i.test(v.trim());

/** Texting numbers that were really filled in. The default is a made-up number. */
export const ourNumbers = (c: Config): string[] => c.fromNumbers.filter((n) => n !== "+15555550100");

/** " Also still blank: A, B." The first missing key ends a supplier's check, and the reader should see the whole list at once. */
export function alsoBlank(c: Config, ...names: Array<keyof Config>): string {
  const blank = names.filter((n) => c[n] === undefined || c[n] === "" || (n === "TELNYX_FROM_NUMBERS" && !ourNumbers(c).length));
  return blank.length ? ` Also still blank: ${blank.join(", ")}.` : "";
}
