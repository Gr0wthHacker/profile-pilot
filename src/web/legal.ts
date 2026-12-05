import { html, page } from "./views.js";

/**
 * Terms and privacy pages, with the SMS program disclosures that 10DLC (A2P) campaign review
 * looks for: program name, what the texts are, message frequency, rates, HELP and STOP, and a
 * promise not to share mobile numbers for marketing.
 *
 * DRAFT wording for a lawyer to review before launch. It describes what the code does.
 */
export const SIGNUP_SMS_DISCLOSURE =
  "By signing up you agree to get account texts from Profile Pilot at this number (review drafts, photo confirmations, a Monday summary). Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel. Consent is not a condition of purchase.";

export function termsPage(supportEmail: string): string {
  return page(
    "Terms",
    html`<h1>Terms of service</h1>
<div class="card">
<h2>The service</h2>
<p>Profile Pilot helps run your Google Business Profile by text: it drafts replies to new reviews for you to approve, posts job photos you text in, and sends a Monday summary. It is an independent service and is not affiliated with or endorsed by Google.</p>
<h2>Your approval</h2>
<p>We post a review reply only after you approve it by text. A photo you text us is posted to your profile as you asked. After each post or reply we text you to confirm what changed.</p>
<h2>Billing</h2>
<p>Pilot is $24 a month after a 14-day free trial. A card is needed to start the trial. You can cancel any time by texting STOP or CANCEL, or on the web.</p>
<h2>Text messages</h2>
<p>Program: Profile Pilot account alerts. We text the mobile number you signed up with about your own account: review drafts, photo confirmations, billing notices and a weekly summary. Message frequency varies. Message and data rates may apply. Reply HELP for help or STOP to cancel; texting STOP also cancels your account. Carriers are not liable for delayed or undelivered messages. Help: ${supportEmail}.</p>
<h2>Leaving</h2>
<p>When you cancel we remove our access to your Google profile and delete stored profile data within 7 business days, as Google's policy requires.</p>
</div>`,
  );
}

export function privacyPage(supportEmail: string, retentionDays: number): string {
  return page(
    "Privacy",
    html`<h1>Privacy policy</h1>
<div class="card">
<h2>What we keep</h2>
<p>Your name, business name, mobile number, email, time zone, a record of the permissions you gave, a log of the texts between us, and the reply drafts we wrote for you. Your Google access tokens are stored encrypted.</p>
<h2>Google data</h2>
<p>Review text, reviewer names and profile metrics we read from Google are deleted after ${retentionDays} days. We don't sell or share them, and we use them only to provide the service to you.</p>
<h2>Who we share with</h2>
<p>Only the providers that run the service: text messages (Telnyx), email (Postmark), payments (Stripe), photo storage, and an AI model that writes drafts and captions. Mobile numbers and text opt-in data are never shared with third parties for their marketing.</p>
<h2>Your choices</h2>
<p>Text STOP or cancel on the web to close your account; we then delete your stored profile data. Questions: ${supportEmail}.</p>
</div>`,
  );
}
