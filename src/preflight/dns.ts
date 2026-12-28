import { Resolver } from "node:dns/promises";
import { domainOf, emailIn, hasSite, isExample, isFreeMail, looksLikeEmail, onHostAddress, siteHost } from "./names.js";
import type { Area, CheckInput } from "./types.js";

/** null: the name has no such record. Throws when no answer came, which says nothing about the record. */
export interface Lookups {
  address(host: string): Promise<string[] | null>;
  txt(host: string): Promise<string[] | null>;
  mx(host: string): Promise<string[] | null>;
  cname(host: string): Promise<string[] | null>;
}

const none = async <T>(q: Promise<T>): Promise<T | null> => {
  try {
    return await q;
  } catch (e) {
    if (["ENOTFOUND", "ENODATA"].includes((e as { code?: string }).code ?? "")) return null;
    throw e;
  }
};

export function liveDns(): Lookups {
  const r = new Resolver({ timeout: 3000, tries: 2 });
  return {
    address: async (h) => (await none(r.resolve4(h))) ?? (await none(r.resolve6(h))),
    txt: async (h) => (await none(r.resolveTxt(h)))?.map((parts) => parts.join("")) ?? null,
    mx: async (h) => (await none(r.resolveMx(h)))?.map((m) => m.exchange).filter(Boolean) ?? null,
    cname: async (h) => none(r.resolveCname(h)),
  };
}

export async function checkDns(i: CheckInput, a: Area): Promise<void> {
  const c = i.config;
  // Behind some networks every name "doesn't exist". One that surely does tells whether answers here mean anything.
  const works = Boolean((await i.dns.address("google.com").catch(() => null))?.length);
  // One failed lookup must not hide the others.
  const guarded = async (name: string, byHand: string, run: () => Promise<void>) => {
    try {
      if (!works) throw new Error("no name lookups here");
      await run();
    } catch {
      a.look(name, "Can't be checked from here: the name lookup got no answer.", byHand);
    }
  };
  if (hasSite(c) && !onHostAddress(c)) {
    const host = siteHost(c);
    await guarded("The site's name", `Open ${c.PUBLIC_BASE_URL} in a browser.`, async () => {
      if ((await i.dns.address(host))?.length) a.ok("The site's name", `${host} points to a server.`);
      else a.fix("The site's name", `${host} doesn't point anywhere, so nobody can open the site and no supplier can reach us.`, "At the host (Render: the web service > Settings > Custom Domains) add the domain, and copy the record it shows to where you bought the domain. It can take an hour to show.");
    });
  }

  const support = c.SUPPORT_EMAIL.trim().toLowerCase();
  if (!isExample(support) && looksLikeEmail(support) && !isFreeMail(domainOf(support))) {
    const d = domainOf(support);
    await guarded("Support mailbox", `Send an email to ${support} from another account.`, async () => {
      if ((await i.dns.mx(d))?.length) a.ok("Support mailbox", `${d} receives email. Send ${support} a test to see that this address exists.`);
      else a.fix("Support mailbox", `${d} has no mail server, so nobody can write to ${support}.`, "Set up email on the domain (Google Workspace or similar) and add the MX records it shows.");
    });
  }

  const from = emailIn(c.EMAIL_FROM);
  // gmail.com's records say nothing about us. That it can't be the sender is said under Postmark.
  if (isExample(c.EMAIL_FROM) || !looksLikeEmail(from) || isFreeMail(domainOf(from))) return;
  const d = domainOf(from);
  await guarded("SPF", `Look up the TXT records of ${d} on any DNS checker.`, async () => {
    const spf = ((await i.dns.txt(d)) ?? []).filter((t) => /^v=spf1(\s|$)/i.test(t));
    if (spf.length > 1) a.fix("SPF", `${d} has ${spf.length} SPF records. With more than one, mail servers ignore them all.`, "Where your DNS is: merge them into one record that starts with v=spf1.");
    else if (spf.length) a.ok("SPF", "One record, as it should be.");
    else a.look("SPF", `${d} has no SPF record. Postmark doesn't need one (it uses its own Return-Path), but the service behind your mailboxes there does.`, "Add the SPF record your mailbox provider shows.");
  });
  await guarded("Return-Path", "In Postmark: Sender Signatures, open the domain. Return-Path must say verified.", async () => {
    const to = await i.dns.cname(`pm-bounces.${d}`);
    if (to?.some((x) => x.replace(/\.$/, "").toLowerCase() === "pm.mtasv.net")) a.ok("Return-Path", `pm-bounces.${d} points to Postmark.`);
    else if (to?.length) a.fix("Return-Path", `pm-bounces.${d} doesn't point to Postmark.`, "Where your DNS is: make it a CNAME to pm.mtasv.net");
    else a.look("Return-Path", `There is no pm-bounces.${d}, the name Postmark suggests.`, "In Postmark: Sender Signatures, open the domain. If Return-Path isn't verified, add the CNAME it shows: pm-bounces to pm.mtasv.net");
  });
  await guarded("DMARC", `Look up the TXT record of _dmarc.${d} on any DNS checker.`, async () => {
    // A subdomain without its own follows the domain above it.
    const above = d.split(".").slice(-2).join(".");
    const found = [...((await i.dns.txt(`_dmarc.${d}`)) ?? []), ...(above === d ? [] : ((await i.dns.txt(`_dmarc.${above}`)) ?? []))].some((t) => /^v=DMARC1/i.test(t));
    if (found) a.ok("DMARC", "There is a policy.");
    else a.todo("DMARC", `${d} has no DMARC record. Gmail and Yahoo send more of its mail to spam.`, `Where your DNS is: add a TXT record named _dmarc with the value: v=DMARC1; p=none; rua=mailto:${isExample(support) ? `dmarc@${d}` : support}`);
  });
  a.look("DKIM", "Its record has a name that only Postmark knows.", "In Postmark: Sender Signatures, open the domain. DKIM must say verified.");
}
