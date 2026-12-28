import { pathToFileURL } from "node:url";
import { formatUsPhone } from "../src/lib/phone.js";
import { TELNYX_START_REPLY, TELNYX_STOP_KEYWORDS, TELNYX_STOP_REPLY } from "../src/services/telnyx-replies.js";
import { googleLostText } from "../src/services/accounts.js";
import { HELP_WORDS, helpText, RESUBSCRIBE_WORDS } from "../src/services/inbound.js";
import { OPT_IN_TEXT, smsConsentText, startByTextLine, welcomeText } from "../src/services/onboarding.js";
import { T, TRADES } from "../src/web/site/content.js";

/**
 * Prints what to paste into the texting (10DLC) registration and the Telnyx messaging profile, filled in with your
 * address, number and support email. Every quoted text comes from the code that sends it, because reviewers compare
 * the form with the site and with real texts, and a mismatch is a common reason to be turned down (each try costs $15).
 *
 *   npm run texting-registration      reads PUBLIC_BASE_URL, SUPPORT_EMAIL and TELNYX_FROM_NUMBERS from .env, or from the command line
 */

export { TELNYX_START_REPLY, TELNYX_STOP_REPLY };

export type Registration = Record<
  "description" | "messageFlow" | "optInKeywords" | "optOutKeywords" | "helpKeywords" | "optInMessage" | "optOutMessage" | "helpMessage" | "sample1" | "sample2" | "sample3" | "sample4" | "sample5",
  string
>;

export function textingRegistration(o: { base: string; supportEmail: string; line: string; calls: boolean }): Registration {
  const r = TRADES[0]!.first;
  const missed = o.calls ? "missed calls they asked us to answer, " : "";
  return {
    description:
      `Profile Pilot helps owners of US trade businesses (plumbers, roofers, electricians and similar) run their own Google Business Profile. Each customer signs up at ${o.base}/start and agrees to texts about their own account. ` +
      `We text them drafts of replies to new reviews to approve, confirmations of the job photos and replies they asked us to post, a reminder now and then to send a photo, questions about their opening hours, alerts when their Google profile changes or loses its connection, ${missed}a weekly summary of their profile's numbers, one question about how the service is working for them, and setup and billing notices. ` +
      `Customers text back to approve, change or skip. We text only the business owner who signed up. We never text the owner's customers, and we send no marketing.`,
    messageFlow:
      `Customers opt in to texts in one of two ways. Both start at ${o.base}/start; the same form is on the home page.\n\n` +
      `1. Website form. The customer enters their name, mobile number and email. Below those fields is a separate, optional checkbox, unticked by default. The form can be sent without it. Its label reads: "${smsConsentText(o.calls)}" ` +
      `Links to the Terms (${o.base}/terms) and Privacy Policy (${o.base}/privacy) are directly under it. At the end of setup, a customer who ticked it gets one text: "${OPT_IN_TEXT}" It is sent again only if they ask for it. Until they reply YES we send nothing else, except a short answer if they text us something else.\n\n` +
      `2. Keyword. A customer who left the box unticked is never texted first. The last setup page shows them the same wording, the same links, and "${startByTextLine(formatUsPhone(o.line))}" Their START is the opt-in.\n\nA customer who later moves to a new number confirms it with a YES from the new phone.\n\n` +
      `We keep the wording shown, the number, the time and the answer for every opt-in. Mobile numbers are never sold or shared with third parties for marketing, and opt-in data isn't shared with anyone. A screenshot of the form is at [link to screenshot].`,
    optInKeywords: [...RESUBSCRIBE_WORDS, "YES"].join(","),
    optOutKeywords: TELNYX_STOP_KEYWORDS.join(","),
    helpKeywords: [...HELP_WORDS].join(","),
    optInMessage: welcomeText("Maria"),
    optOutMessage: TELNYX_STOP_REPLY,
    helpMessage: helpText({ config: { PUBLIC_BASE_URL: o.base, SUPPORT_EMAIL: o.supportEmail } }),
    sample1: T.review(r.stars, r.who, r.text, r.draft).replace(/\u00a0/g, " "),
    sample2: T.hoursAsk.replace("{day}", "Friday, Dec 25"),
    sample3: googleLostText(o.base),
    sample4: o.calls
      ? T.missed(TRADES[0]!.call)
      : "Your Google profile changed. Phone is now (512) 555-0199, it was (512) 555-0142. If that was you, all good. If not, open your profile in the Google Maps app, put it back under Edit profile, and check who has access.",
    sample5: OPT_IN_TEXT,
  };
}

const TITLES: Record<keyof Registration, string> = {
  description: "Campaign description",
  messageFlow: "Message flow (how people opt in)",
  optInKeywords: "Opt-in keywords",
  optOutKeywords: "Opt-out keywords",
  helpKeywords: "Help keywords",
  optInMessage: "Opt-in confirmation",
  optOutMessage: "Opt-out confirmation",
  helpMessage: "Help reply",
  sample1: "Sample message 1",
  sample2: "Sample message 2",
  sample3: "Sample message 3",
  sample4: "Sample message 4",
  sample5: "Sample message 5",
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  // .env.example's own address is this computer, which is no use to a reviewer.
  const base = (/^https:/.test(env.PUBLIC_BASE_URL ?? "") ? env.PUBLIC_BASE_URL! : "https://yourdomain.com").replace(/\/+$/, "");
  const supportEmail = env.SUPPORT_EMAIL || "help@yourdomain.com";
  const line = env.TELNYX_FROM_NUMBERS?.split(",")[0]?.trim() || "+15555550100";
  const examples = Object.entries({ PUBLIC_BASE_URL: base, SUPPORT_EMAIL: supportEmail, TELNYX_FROM_NUMBERS: line }).filter(([, v]) => /yourdomain\.com|^\+15555550100$/.test(v));
  if (examples.length) console.error(`Don't send this yet. Still an example: ${examples.map(([k]) => k).join(", ")}. Set it in .env and run this again.\n`);
  const r = textingRegistration({
    base,
    supportEmail,
    line,
    calls: env.CALLS_TIER_ENABLED === "true",
  });
  const out = ["Campaign type: Mixed (Account Notification and Customer Care)", ...Object.entries(r).map(([k, v]) => `## ${TITLES[k as keyof Registration]}\n${v}`)];
  out.push("## Yes or no questions\nYes: opt-in, opt-out, help, embedded links, embedded phone numbers.\nNo: number pool, direct lending, affiliate marketing, age-gated content.");
  out.push(`## Telnyx messaging profile\nWebhook and failover: ${base}/webhooks/telnyx (API version 2)\nOpt-out rule for *: ${r.optOutKeywords}\nReply: ${TELNYX_STOP_REPLY}\nOpt-in rule for *: ${[...RESUBSCRIBE_WORDS].join(",")} (not YES: owners use it to approve replies)\nReply: ${TELNYX_START_REPLY}\nNo rule for HELP. AI opt-out detection off.`);
  console.log(out.join("\n\n"));
}
