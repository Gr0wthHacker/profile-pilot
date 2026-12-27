import { PLAN_PRICE, PLAN_YEARLY_PRICE } from "../services/billing.js";
import type { SiteFacts } from "./site/content.js";
import { type Html, html } from "./views.js";

/**
 * Terms and privacy pages, with the SMS program disclosures that 10DLC (A2P) campaign review
 * looks for: program name, what the texts are, message frequency, rates, HELP and STOP, and a
 * promise not to share mobile numbers for marketing.
 *
 * DRAFT wording for a lawyer to review before launch. It describes what the code does.
 */
export const smsDisclosure = (f: Pick<SiteFacts, "calls">): string =>
  `By giving this number you agree to get texts from Profile Pilot about your account: review drafts, photo confirmations, a Monday report,${f.calls ? " missed-call alerts," : ""} and billing and account notices. Message frequency varies. Message and data rates may apply. Reply HELP for help or STOP to cancel, which also closes your account. We don't share mobile numbers or text consent with anyone for their marketing.`;

export function termsPage(f: SiteFacts): Html {
  const price = (plan: "pilot" | "calls", yearly: boolean) => `$${PLAN_PRICE[plan]} a month${yearly ? ` or $${PLAN_YEARLY_PRICE[plan]} a year` : ""}`;
  return html`<h1>Terms of service</h1>
<h2>The service</h2>
<p>Profile Pilot helps run your Google Business Profile by text: it drafts replies to new reviews for you to approve, posts job photos you text in, and sends a Monday summary. It is an independent service and is not affiliated with or endorsed by Google.</p>
${f.calls ? html`<p>On Pilot + Calls, calls you forward to your Profile Pilot number are answered by a computer voice. Callers are told the call is recorded and asked for their name, the job and how urgent it is, and we send you their answers by text and email. We don't contact your callers.</p>` : ""}
<h2>Your approval</h2>
<p>We post a review reply only after you approve it by text, unless you turn on auto-replies. With auto-replies on, 4 and 5 star reviews that have no written comment get a short thank-you without waiting for you. You can turn them off by texting AUTO OFF. A photo you text us is posted to your profile as you asked. After each post or reply we text you to confirm what changed.</p>
<h2>Billing</h2>
<p>Pilot is ${price("pilot", f.pilotYearly)}${f.calls ? `, and Pilot + Calls is ${price("calls", f.callsYearly)},` : ""} after a ${f.trialDays}-day free trial. A card is needed to start the trial, and each person and business gets one trial. Plans renew until you cancel. You can cancel any time by texting STOP or CANCEL, which closes the account ${f.stopGraceDays} days later (or just before your next charge, if that's sooner), or on the web, which closes it right away.</p>
<h2>Text messages</h2>
<p>Program: Profile Pilot account alerts. We text the mobile number you signed up with about your own account: review drafts, photo confirmations, ${f.calls ? "missed-call alerts, " : ""}billing notices and a weekly summary. Message frequency varies. Message and data rates may apply. Reply HELP for help or STOP to cancel; texting STOP also cancels your account. Carriers are not liable for delayed or undelivered messages. Help: <a href="mailto:${f.supportEmail}">${f.supportEmail}</a>.</p>
<h2>Leaving</h2>
<p>When you cancel we remove our access to your Google profile and delete stored profile data within 7 business days, as Google's policy requires.</p>`;
}

export function privacyPage(f: SiteFacts): Html {
  return html`<h1>Privacy policy</h1>
<h2>What we keep</h2>
<p>Your name, business name, mobile number, email, time zone, a record of the permissions you gave and the internet address you gave them from, your Google account's email address, a log of the texts between us, the job photos you text us, and the reply drafts we wrote for you. Your Google access tokens are stored encrypted.</p>
<h2>Google data</h2>
<p>Our copies of reviews and profile metrics, and the texts that quoted them, are deleted after ${f.retentionDays} days. Replies we drafted stay until you close your account and can include a reviewer's first name. We don't sell any of it. We pass it only to the providers listed below, to run the service for you.</p>
${
  f.calls
    ? html`<h2>Missed calls</h2>
<p>On Pilot + Calls we record what callers say after the greeting and turn it into text. The recording, the transcript, the caller's name and the details of the job are deleted after ${f.callRetentionDays} days. We keep that a call came in, from which number, when, and how urgent it sounded.</p>`
    : ""
}
<h2>Who we share with</h2>
<p>Only the providers that run the service: text messages${f.calls ? " and phone calls" : ""} (Telnyx), email (Postmark), payments (Stripe), photo${f.calls ? " and recording" : ""} storage, ${f.calls ? "speech to text (Deepgram), " : ""}our hosting company, and an AI model (Anthropic) that reads reviews, your past replies and your photos to write drafts${f.calls ? ", captions and call summaries" : " and captions"}. We don't sell or share mobile numbers or text opt-in data with third parties or affiliates for marketing or promotional purposes.</p>
<h2>How long we keep it</h2>
<p>Photos you text us are deleted from our storage after ${f.retentionDays} days; the ones on Google stay there. Captions, reply drafts and the log of texts stay until you close your account. The internet address a sign-up came from is kept for up to 7 days to stop abuse. We also keep your plan and your customer number with Stripe. Card details go straight to Stripe, and we never see them.</p>
<h2>Cookies</h2>
<p>Three, all needed for the site to work: one keeps you signed in, one protects the sign-up form and one protects the Google sign-in. There are no advertising or tracking cookies.</p>
<h2>Your choices</h2>
<p>Text STOP or cancel on the web to close your account; we then delete your stored profile data. We keep your name, business name, mobile number, email and the record of your permissions, and a scrambled record that you've had a free trial. Questions: <a href="mailto:${f.supportEmail}">${f.supportEmail}</a>.</p>`;
}
