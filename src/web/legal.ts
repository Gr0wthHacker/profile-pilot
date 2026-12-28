import { PLAN_PRICE, PLAN_YEARLY_PRICE } from "../services/billing.js";
import { NOTICE_DAYS } from "../services/announcements.js";
import { smsConsentText } from "../services/onboarding.js";
import type { SiteFacts } from "./site/content.js";
import { type Html, html } from "./views.js";

/**
 * Terms and privacy pages, with the SMS program disclosures that 10DLC (A2P) campaign review
 * looks for: program name, what the texts are, message frequency, rates, HELP and STOP, and a
 * promise not to share mobile numbers for marketing.
 *
 * DRAFT wording for a lawyer to review before launch. It describes what the code does: change it
 * in the same commit as the behaviour, and move LEGAL_EFFECTIVE_DATE when it changes for owners.
 */

/** The label of the optional texting box, and the wording stored with each answer to it. */
export const smsDisclosure = (f: Pick<SiteFacts, "calls">): string => smsConsentText(f.calls);

const mail = (f: SiteFacts): Html => html`<a href="mailto:${f.supportEmail}">${f.supportEmail}</a>`;

/** "Profile Pilot LLC, 1 Main St, Austin, TX 78701. Write to help@..." with whatever is set. */
function contact(f: SiteFacts): Html {
  const who = [f.companyName, f.companyAddress].filter(Boolean).join(", ");
  return html`<h2>Contact</h2>
<p>${who ? `${who}. ` : ""}Email ${mail(f)}. ${f.supportHours}</p>`;
}

export function termsPage(f: SiteFacts): Html {
  const price = (plan: "pilot" | "calls", yearly: boolean) => `$${PLAN_PRICE[plan]} a month${yearly ? ` or $${PLAN_YEARLY_PRICE[plan]} a year` : ""}`;
  const yearly = f.pilotYearly || f.callsYearly;
  return html`<h1>Terms of service</h1>
<p>In effect from ${f.legalDate}.${f.companyName ? ` "We" and "Profile Pilot" mean ${f.companyName}.` : ""}</p>
<h2>The service</h2>
<p>Profile Pilot helps run your Google Business Profile by text: it drafts replies to new reviews for you to approve, posts job photos you text in, changes your hours for days you tell it about, texts you when your profile changes, and sends a Monday summary. It can also send you your Google review link to pass on. We never text your customers. It is an independent service and is not affiliated with or endorsed by Google. Google Business Profile itself is free from Google.</p>
${f.calls ? html`<p>On Pilot + Calls, calls you forward to your Profile Pilot number are answered by a computer voice. Callers are told the call is recorded and asked for their name, the job and how urgent it is, and we send you their answers by text and email. We don't contact your callers. It isn't an emergency line, and a call can be missed if your phone company doesn't forward it. If your line gets more than ${f.callHoursMax} hours of calls in a calendar month, it takes no more messages until the next month. We still tell you who called.</p>` : ""}
<h2>Your approval</h2>
<p>We post a review reply only after you approve it by text, unless you turn on auto-replies. With auto-replies on, 4 and 5 star reviews that have no written comment get a short thank-you without waiting for you. You can turn them off by texting AUTO OFF. A photo you text us is posted to your profile as you asked. Your hours change only after we read the change back and you answer YES. After each post, reply or change we text you to confirm it.</p>
<p>Drafts and captions are written by an AI model and can be wrong. Read each draft before you answer YES. What goes on your profile is posted in your business's name, and you're responsible for it. Send only photos you have the right to use.</p>
<h2>Free trial</h2>
<p>The first ${f.trialDays} days are free, or the number of days in your invitation if we sent you a personal one. A card is needed to start, and each person and business gets one trial. If the business you connect has had one before, we show you that during setup and you choose: start paying that day, or cancel. We don't end your trial early without asking. We email you when the trial starts${f.trialDays >= 8 ? " and again 7 days before it ends" : ""}, with the date and amount of the first charge. If you don't cancel before the trial ends, your card is charged that day${f.unfinishedCancelled ? ". If you haven't finished setting up by then, we don't charge you: we cancel the trial shortly before it ends and close the account. If you come back later, you can still have your free trial" : ", even if you haven't finished setting up"}.</p>
<h2>Price and renewal</h2>
<p>Pilot is ${price("pilot", f.pilotYearly)}${f.calls ? `, and Pilot + Calls is ${price("calls", f.callsYearly)}` : ""}.${f.salesTax ? " Sales tax is added where it applies." : ""} <strong>Your plan renews automatically at the end of each ${yearly ? "month or year" : "month"}, and your card is charged again, until you cancel.</strong> ${yearly ? "On a yearly plan we email you 35 days and 10 days before each renewal. On a monthly plan we email you a reminder once a year." : "We email you a reminder once a year."}</p>
<p>If a payment fails, your card is tried again over the following days and we text you if you've turned texts on. If the subscription ends because it couldn't be paid, the work stops and you have ${f.billingGraceDays} days to restart it. After that we close your account. If you dispute a charge with your bank, we stop drafting and posting while it's looked into.</p>
<h2 id="refunds">Cancelling and refunds</h2>
<p>You can cancel any time. Text STOP or CANCEL, and the account closes ${f.stopGraceDays} days later, or just before your next charge if that's sooner. Or <a href="/account/cancel">cancel on the web</a>, which closes it right away. Closing your account ends the subscription, so you aren't charged again, and the service stops then, even if you've paid for more time. To keep it until the end of the month or year you've paid for, cancel under Manage billing on <a href="/history">your history page</a> instead.</p>
<p>${f.refundPolicy}</p>
<h2>Text messages</h2>
<p>Program: Profile Pilot account alerts. If you agree to texts, we text the mobile number you gave us about your own account: review drafts, photo confirmations and reminders, questions about your hours, alerts about your Google profile, a weekly summary, ${f.calls ? "missed-call alerts, " : ""}a question about how it's working for you, and setup and billing notices. Message frequency varies. Message and data rates may apply. Reply HELP for help or STOP to cancel; texting STOP also cancels your account. Agreeing to texts isn't a condition of buying, but the service works by text, so without them you can't approve replies or send photos. Carriers are not liable for delayed or undelivered messages. Help: ${mail(f)}.</p>
<h2>When you leave</h2>
<p>When your account closes we remove our access to your Google profile and delete stored profile data within 7 business days, as Google's policy requires. Replies and photos already on Google stay there. You can <a href="/account">download a copy of your data</a> first.</p>
<h2>Changes to these terms</h2>
<p>If we change these terms or your price in a way that affects you, we'll email you at least ${NOTICE_DAYS} days before the change takes effect, and the date at the top of this page will change. If you don't agree, you can cancel before then.</p>
${contact(f)}`;
}

export function privacyPage(f: SiteFacts): Html {
  return html`<h1>Privacy policy</h1>
<p>In effect from ${f.legalDate}.${f.companyName ? ` "We" means ${f.companyName}, which runs Profile Pilot.` : ""}</p>
<h2>What we keep</h2>
<p>Your name, business name, mobile number, email, time zone, a record of the permissions you gave and the internet address you gave them from, your Google account's email address, a log of the texts between us, the job photos you text us, the reply drafts we wrote for you, the changes you made to your hours, and what you tell us when we ask how it's going or why you left. Your Google access tokens are stored encrypted. We also keep your plan and your customer number with Stripe. Card details and your billing address go straight to Stripe, and we never see your card number.</p>
<h2>Google data</h2>
<p>With your permission we read your business profile's details, reviews and performance numbers, and post the replies, photos and hours you approve. We keep the latest copy of your profile's details, so we can tell you when something changes. Our copies of reviews and profile metrics, and the texts that quoted them, are deleted after ${f.retentionDays} days. Replies we drafted stay until you close your account and can include a reviewer's first name. We pass it only to the providers listed below, to run the service for you.</p>
<p>We use it only for what you see us do: drafting replies, posting what you approve, the Monday report and alerts about your profile. We don't sell it, use it for advertising or for decisions about credit, or train AI models with it, and our AI provider's terms bar it from training its models on it. A person here opens your account only to help you, fix a problem or look into misuse, and each time is logged. Our use of information from Google's APIs follows the <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener">Google API Services User Data Policy</a>, including its Limited Use requirements.</p>
${
  f.calls
    ? html`<h2>Missed calls, and people who call</h2>
<p>On Pilot + Calls we record what callers say after the greeting and turn it into text for the business they called. The greeting says the call is recorded. The recording, the transcript, the caller's name and the details of the job are deleted after ${f.callRetentionDays} days. We keep that a call came in, from which number, when, and how urgent it sounded. The number is deleted when the business closes its account.</p>
<p>We look up which phone company the owner's mobile is with, to show the right forwarding codes.</p>
<p>If you left a message on one of these lines and want it deleted sooner, write to ${mail(f)} from any address with the phone number you called from. We'll delete what we hold about that number, for every business you called.</p>`
    : ""
}
<h2>Text messages</h2>
<p>No mobile information will be sold or shared with third parties for promotional or marketing purposes. The categories under "Who we share with" exclude text messaging originator opt-in data and consent, which we don't share with any third party.</p>
<h2>Who we share with</h2>
<p>Only the providers that run the service for us:</p>
<ul>
<li>Google: your business profile, as you allowed.</li>
<li>Telnyx: text messages${f.calls ? " and phone calls" : ""}.</li>
<li>Postmark: email.</li>
<li>Stripe: payments.</li>
<li>Anthropic: the AI model that reads reviews, your past replies and your photos to write drafts and captions${f.calls ? ", and callers' answers to write call summaries" : ""}.</li>
${f.calls ? html`<li>Deepgram: turns callers' recorded answers into text.</li>` : ""}
<li>Render: hosts the app and its database.</li>
<li>A cloud storage provider: holds photos${f.calls ? " and call recordings" : ""} until they're deleted${f.copyDays ? ", and the encrypted copies of our database" : ""}.</li>
</ul>
<p>We may also share information if the law requires it.</p>
<h2>How long we keep it</h2>
<p>Photos you text us are deleted from our storage after ${f.retentionDays} days; the ones on Google stay there. We take the location out of a photo before we store it or post it. The companies that carry our texts${f.calls ? ", calls" : ""} and emails hold their own copies for a while, under their own rules, and that includes the photo as you sent it. Captions, reply drafts and the log of texts stay until you close your account. The changes to your hours are deleted after 90 days. We keep the internet address of a sign-up or sign-in for up to 7 days to stop abuse, and the address you agreed from with the record of what you agreed to. Sign-ups that never add a card are deleted after 7 days. What you tell us about how it's going or why you left is deleted after a year.</p>
<p>If we sent you a personal invitation, the name, business, mobile number and email we wrote in it, and any note we made, are deleted from it when you start your trial. If you don't, they are deleted within a day of the invitation ending.</p>
<p>After you close your account we keep your name, business name, mobile number, email, customer number with Stripe and the record of what you agreed to, with the internet address it came from, for ${f.consentYears} years, as proof that we had your permission to text you and of what was paid, with a scrambled record that you've had a free trial. Then we delete those too.</p>
${f.copyDays ? html`<p>Once a week we make an encrypted copy of our database, in case it is ever lost. Copies leave out reviews, reply drafts${f.calls ? ", what callers said" : ""} and photos. Each is deleted after ${f.copyDays} days, so something you delete can stay in a copy until then.</p>
` : ""}<h2>Cookies</h2>
<p>Up to four, all needed for the site to work: one keeps you signed in, one protects the sign-up and sign-in forms, one protects the Google sign-in and, if you came by an invite link, one remembers it. There are no advertising or tracking cookies. We don't follow you across other websites, so the site works the same whether or not your browser sends a do-not-track signal.</p>
<h2>Your choices</h2>
<p>On <a href="/account">your account page</a> you can download a copy of your data and change your name, email or mobile number. Text STOP or <a href="/account/cancel">cancel on the web</a> to close your account; we then delete your stored profile data. For anything else about your information, including asking us to correct or delete it, write to ${mail(f)}.</p>
<h2>Changes to this policy</h2>
<p>If we change how we use your information, we'll email you before the change takes effect, and the date at the top of this page will change.</p>
${contact(f)}`;
}
