import { CARRIER_CHOICES, forwardingSteps } from "../../calls/forwarding.js";
import { CALL_PROMPTS } from "../../calls/prompts.js";
import { esc, type Html, html } from "../views.js";
import { assetUrl } from "./assets.js";
import { type FaqGroup, faqs, PRICE, type SiteFacts, T, TRADES, YEARLY } from "./content.js";
import { nav, sitePage } from "./layout.js";
import { byInvite, crosses, demoData, type FormValues, list, listing, msg, phone, plans, scene, signupForm, stars, tick } from "./parts.js";

/** The public pages. Copy rule: say only what the code does today. */

const plumbing = TRADES[0]!;
const hvac = TRADES[1]!;
const roofing = TRADES[3]!;

const faqItems = (items: FaqGroup["items"]): Html =>
  html`<div class="faq">${items.map((i) => html`<details id="${i.id}"><summary>${i.q}</summary><div>${i.a.map((p) => html`<p>${p}</p>`)}</div></details>`)}</div>`;

const priceLine = (f: SiteFacts) => `$${PRICE.pilot} a month after a ${f.trialDays}-day free trial`;

// ---------- Home ----------

export function homePage(f: SiteFacts, token: string, values: FormValues = {}): string {
  const week = T.week(plumbing.week, f.calls).split("\n");
  const homeFaqs = faqs(f)
    .flatMap((g) => g.items)
    .filter((i) => i.home);

  const body = html`
<section class="hero"><div class="wrap">
<div class="hero-copy">
<h1>Your Google reviews, answered by text.</h1>
<p class="lead">When a customer leaves a review, we write the reply and text it to you. Text back YES and it's posted. Send us a job photo and we put that on your Google Business Profile too. No app to learn.</p>
<p class="cta"><a class="btn" href="/start">Start free trial</a><a class="btn btn-line" href="/how-it-works">See how it works</a></p>
<p class="price-line">Free for ${f.trialDays} days, then $${PRICE.pilot} a month. You need a card to start. Text CANCEL any time.${byInvite(f)}</p>
</div>
<div class="stage" id="demo">
<fieldset class="trades" id="trades"><legend>Try it as the owner. What's your trade?</legend><div class="trade-row">
${TRADES.map((t, i) => html`<input type="radio" name="trade" id="trade-${t.id}" value="${t.id}"${i === 0 ? html` checked` : ""}><label for="trade-${t.id}">${t.label}</label>`)}</div></fieldset>
<div class="stage-pair">${phone(plumbing)}${listing(plumbing)}</div>
<p class="fine">An example. The business, customers and reviews are made up, but the texts are worded the way you'd get them.</p>
</div>
</div></section>

<section class="band white" id="reviews"><div class="wrap split">
<div><h2>We write the reply. You text YES.</h2>
<p>An AI writes it from the review and your own past replies, then we text it to you. No reply to a written review goes up until you answer.</p>
${list([
  html`<strong>YES</strong> posts it. <strong>SKIP</strong> drops it.`,
  "Want to say it yourself? Text your own words. We read them back, and YES posts them.",
  `On a job? Answer when you're done. After ${f.approvalHours} hours with no answer, nothing is posted.`,
  "Drafts come between 8 AM and 9 PM your time.",
])}
<p>Why bother? <a href="https://support.google.com/business/answer/7091" rel="noopener">Google says</a> a reply shows customers you value their feedback.</p>
<p><a class="more" href="/how-it-works#replies">How replies work</a></p></div>
<div class="paper review-slip">
<p class="slip-head"><span>Customer review</span><span class="no">Example</span></p>
<p class="who">${plumbing.second.full} ${stars(plumbing.second.stars)}</p><p class="quote">${plumbing.second.text}</p>
<p class="slip-row"><span>Our draft</span><span>${plumbing.second.draft}</span></p>
<p class="slip-row"><span>You texted</span><span class="pen">YES</span></p>
<p class="slip-row"><span>Posted</span><span>${tick} On your Google profile</span></p>
</div></div></section>

${
  f.calls
    ? html`<section class="band pink" id="calls"><div class="wrap split flip">
<div><h2>Can't pick up? Get the job by text.</h2>
<p>On Pilot + Calls, a caller you miss hears your business name and three questions. You get their answers as a text.</p>
${list([
  "Their name, the job and the address.",
  "Texts about jobs that sound urgent start with URGENT.",
  "Customers keep calling your mobile number, the same as now.",
  "It's for calls to a mobile. It doesn't work with landlines or office phone systems.",
])}
<p><a class="more" href="/missed-calls">How missed calls work</a></p>
<p>$${PRICE.calls} a month, with everything in Pilot.</p></div>
${wywo()}
</div></section>`
    : ""
}

<section class="band tape" id="photos"><div class="wrap split${f.calls ? "" : " flip"}">
<div><h2>Text a job photo and we put it on your profile.</h2>
<p>Send it with a few words if you like. It goes into your profile's photos and up as a post with a Call button.</p>
${list([
  "An AI writes a short caption from the picture and what you told it. It's told not to guess the town, the customer or the price.",
  html`<strong>Sending it is the yes.</strong> We don't ask again before posting, so only send pictures you're happy to show.`,
  "We text you the caption once it's up.",
])}
<p><a class="more" href="/how-it-works#photos-rules">Which photos work</a></p></div>
<div class="print">${scene(roofing)}<div class="print-cap"><p class="slip-head"><span>Job photo</span><span class="no">Example</span></p><p class="slip-row"><span>You texted</span><span class="pen">${roofing.photoNote}</span></p><p class="slip-row"><span>Caption</span><span>${roofing.caption}</span></p></div></div>
</div></section>

<section class="band bond" id="monday"><div class="wrap centered">
<h2>Your numbers, every Monday at ${f.summaryHour}.</h2>
<p class="intro">One text with how many people tapped Call, went to your website or asked for directions, next to the week before. A copy goes to your email.</p>
<div class="paper weekly"><p class="slip-head"><span>Monday report</span><span class="no">Example</span></p>
<table><caption class="sr">Example Monday report</caption><tbody>${week.slice(1, -2).map((l) => {
    const m = /^(.+?): ([\d]+)(?: \((.+)\)|, (.+))?$/.exec(l);
    return m ? html`<tr><th scope="row">${m[1]}</th><td class="num">${m[2]}</td><td>${m[3] ?? m[4] ?? ""}</td></tr>` : "";
  })}</tbody></table>
<p>${week.at(-1)}</p></div>
<p><a class="more" href="/how-it-works#monday-lines">Read a report line by line</a></p>
</div></section>

<section class="band white" id="price"><div class="wrap">
<h2>${f.calls ? "Two plans. Both start free." : "One plan. It starts free."}</h2>
<p class="intro">${f.trialDays} days free, then pay by the month${f.pilotYearly ? " or the year" : ""}. No contract and no setup fee.</p>
${plans(f)}
<p class="center"><a class="more" href="/pricing">How the trial and billing work</a></p>
</div></section>

<section class="band bond" id="setup"><div class="wrap">
<h2>Set up from your phone in four steps.</h2>
<p class="intro">You need a verified Google Business Profile, the Google account that runs it, a US mobile number and a card.</p>
<ol class="steps">${setupSteps(f).map(([h, p]) => html`<li><h3>${h}</h3><p>${p}</p></li>`)}</ol>
</div></section>

<section class="band white" id="faq"><div class="wrap narrow">
<h2>Common questions</h2>
${faqItems(homeFaqs)}
<p><a class="more" href="/questions">All questions</a></p>
</div></section>

<section class="band canary" id="start"><div class="wrap split form-split">
<div><h2>Start with your next review.</h2>
<p>Fill this in and we email you a link to finish setting up. If your profile has reviews, you get a first draft to try once you're done, or the next morning if it's late.</p>
${list([`Free for ${f.trialDays} days`, "A reminder two days before the trial ends", "Cancel by text or on the website"])}
</div>
${signupForm(f, token, undefined, values)}
</div></section>
${demoData(TRADES, f)}`;

  return sitePage(
    f,
    {
      path: "/",
      title: "Google review replies and job photos by text | Profile Pilot",
      description: `Review replies you approve by text, job photos posted for you, and your Google numbers every Monday. Built for the trades. ${priceLine(f)}.`,
      top: "canary",
      jsonLd: [
        { "@context": "https://schema.org", "@type": "Organization", name: "Profile Pilot", url: `${f.baseUrl}/`, logo: f.baseUrl + assetUrl("apple-touch-icon.png") },
        { "@context": "https://schema.org", "@type": "WebSite", name: "Profile Pilot", url: `${f.baseUrl}/` },
        {
          "@context": "https://schema.org",
          "@type": "SoftwareApplication",
          name: "Profile Pilot",
          applicationCategory: "BusinessApplication",
          operatingSystem: "Any phone that can text",
          url: `${f.baseUrl}/`,
          description: "Runs a trade business's Google Business Profile by text: review replies, job photos and a weekly report.",
          offers: offers(f),
        },
      ],
    },
    body,
  );
}

function offers(f: SiteFacts) {
  const o = (name: string, price: number, unit: "MON" | "ANN") => ({
    "@type": "Offer",
    name,
    price: String(price),
    priceCurrency: "USD",
    priceSpecification: { "@type": "UnitPriceSpecification", price: String(price), priceCurrency: "USD", unitCode: unit },
  });
  return [
    o("Pilot, monthly", PRICE.pilot, "MON"),
    ...(f.pilotYearly ? [o("Pilot, yearly", YEARLY.pilot, "ANN")] : []),
    ...(f.calls ? [o("Pilot + Calls, monthly", PRICE.calls, "MON")] : []),
    ...(f.calls && f.callsYearly ? [o("Pilot + Calls, yearly", YEARLY.calls, "ANN")] : []),
  ];
}

/** The same four steps on the home page and beside the sign-up form. */
function setupSteps(f: SiteFacts): Array<[string, string]> {
  return [
    ["Fill in the form", "Your name, mobile and email. We email you a link that works once, for an hour."],
    [f.calls ? "Pick a plan and add a card" : "Add a card", `Your ${f.trialDays} free days start here, and you pay $0 today.`],
    ["Connect Google", "Sign in, choose your business and tick the box that lets us post for you."],
    ["Answer our text with YES", "Didn't tick the texting box? Text us START instead. If you have reviews, a first draft comes next."],
  ];
}

/** The pink "while you were out" slip every front desk used to have. */
function wywo(): Html {
  const c = plumbing.call;
  return html`<div class="paper wywo"><p class="slip-title">While you were out</p>
<dl><div><dt>To</dt><dd>${plumbing.owner}</dd></div><div><dt>Time</dt><dd>Sat 6:12 PM</dd></div>
<div class="full"><dt>Caller</dt><dd>${c.name}</dd></div><div class="full"><dt>Phone</dt><dd>${c.phone}</dd></div>
<div class="full"><dt>Job and address</dt><dd>${c.job}</dd></div><div class="full"><dt>How urgent</dt><dd>${c.urgency}</dd></div></dl>
<p class="checks"><span><span class="box">${tick}</span>Urgent</span> <span><span class="box"></span>This week</span> <span><span class="box"></span>No rush</span></p>
<p class="fine">Example. These details come to you in a text and an email.</p></div>`;
}

// ---------- How it works ----------

export function howPage(f: SiteFacts): string {
  const r = plumbing.first;
  const weekLines: Array<[string, string]> = [
    ["Your Google week, Dec 3 to Dec 9:", "Seven days, up to last Wednesday. Google's numbers run a few days behind, so that's the newest full week."],
    [`Call taps: ${plumbing.week.calls[0]} (${plumbing.week.calls[1]})`, "How many people tapped Call on your profile, next to the week before. Google doesn't say whether the call connected."],
    ...(f.calls ? ([[`Missed calls we caught (last 7 days): ${plumbing.week.missed}, ${plumbing.week.left} left a message`, "Pilot + Calls only. The email lists each one."]] as Array<[string, string]>) : []),
    [`Website clicks: ${plumbing.week.clicks[0]} (${plumbing.week.clicks[1]})`, "People who went from your profile to your website."],
    [`Directions: ${plumbing.week.directions[0]} (${plumbing.week.directions[1]})`, "People who asked for the way to you."],
    [`Last 7 days: ${plumbing.week.reviews} new ${plumbing.week.reviews === 1 ? "review" : "reviews"}, ${plumbing.week.replies} replies and ${plumbing.week.photos} photo posted`, "New reviews up to this morning, and what we did on your profile. In a week with no photo, one small thing to try."],
    [`Your rating: ${plumbing.week.rating} stars from ${plumbing.week.total} reviews`, "Where you stand on Google today."],
  ];

  const body = html`
<section class="band canary page-top"><div class="wrap">
<h1>How it works</h1>
<p class="lead">What you text, what we do on your Google Business Profile, and what happens when you don't answer.</p>
<nav class="jump" aria-label="On this page"><a href="#replies">Replies</a><a href="#voice">Your voice</a><a href="#photos-rules">Photos</a><a href="#monday-lines">Monday report</a><a href="#more-texts">More by text</a><a href="#first-two-weeks">First two weeks</a><a href="#leaving">Leaving</a></nav>
</div></section>

<section class="band white" id="replies"><div class="wrap">
<h2>From new review to posted reply</h2>
<p class="intro">Google tells us when a review comes in. We read it, look at up to 10 of your latest replies for your tone, and draft one to three sentences. The texts on this page are examples.</p>
<div class="thread-doc">
<div class="thread open">${msg("in", T.review(r.stars, r.who, r.text, r.draft))}</div>
<div class="answers">
<div><h3>You text YES</h3><p>It's posted, and you get a text to confirm. Google usually shows it within 10 minutes. <q>Looks good</q>, <q>post it</q> or a thumbs-up you type work too. Reacting to our text doesn't count.</p></div>
<div><h3>You text SKIP or NO</h3><p>The draft is dropped and that review gets no reply from us.</p></div>
<div><h3>You text your own reply</h3><p>Or say what to change, like <q>make it shorter</q>, and you get a new draft. Your own words we read back. YES posts it word for word. NO brings back our draft. You get another ${f.approvalHours} hours to decide.</p></div>
<div><h3>You don't answer</h3><p>After ${f.approvalHours} hours the draft drops. Nothing is posted and nobody chases you.</p></div>
</div></div>
<p class="after"><a class="more" href="/reply-to-google-reviews">See ten example replies</a></p>
<h3 class="sub">When it isn't that simple</h3>
${faqItems([
    { id: "r-several", q: "Several reviews at once", a: ["You get one draft at a time. The rest wait in line, oldest first, except that a 1 or 2 star review goes ahead of the happy ones. If your YES lands just as a new draft goes out, we ask you to say it again, so it can't post the wrong one."] },
    { id: "r-changed", q: "The customer changes the review", a: ["If you haven't answered yet, we write a new draft. If you'd already sent your own wording, we keep it and ask again. If the reply is already posted, we leave it."] },
    { id: "r-taken", q: "You already replied on Google", a: ["We see it and leave it alone."] },
    { id: "r-words", q: "Words that mean something else", a: ["HELP gets you help. STOP, CANCEL, END and QUIT close your account, and so do texts like \"stop texting me\". If words like that turn up inside a longer reply, we ask before doing anything."] },
  ])}
<div class="aside"><div><h3>Auto-replies, if you want them</h3>
<p>Some reviews are just stars, with nothing written. If you switch this on, 4 and 5 star reviews with no comment get a short thank-you right away, day or night, and we text you what was posted. It's off unless you tick the box at setup or text <strong>AUTO ON</strong>. <strong>AUTO OFF</strong> stops it.</p></div>
<div class="thread open">${msg("in", T.autoReply("Thank you, Ben! We appreciate it. -\u00a0Maria", "Ben K.", 5))}</div></div>
</div></section>

<section class="band bond" id="voice"><div class="wrap">
<h2>Drafts that sound like you</h2>
<p class="intro">Before each draft the AI reads up to 10 of the latest replies on your profile. Never answered a review? The first drafts are plain and polite, and once a few replies are up it follows how those sound. Here's an example: one review, and the drafts two different owners might get.</p>
<div class="voice">
<div class="voice-review paper"><p class="who">Karen Ellis ${stars(5)}</p><p class="quote">Had our water heater swapped the same day. So happy!</p></div>
<div class="voice-col"><h3>Ray keeps it short</h3>
<p class="lab">What Ray wrote before</p><ul><li>Appreciate it, Tom. -\u00a0Ray</li><li>Thanks Lisa. Call any time. -\u00a0Ray</li><li>Good to hear. Thanks, Bob. -\u00a0Ray</li></ul>
<p class="lab">The draft he gets</p><p class="draft">Appreciate it, Karen. Enjoy the hot water. -\u00a0Ray</p></div>
<div class="voice-col"><h3>Maria likes a chat</h3>
<p class="lab">What Maria wrote before</p><ul><li>Thank you so much, Beth! It was a pleasure meeting you and the dogs. -\u00a0Maria</li><li>Aw, this made our day. Thank you, Jim! -\u00a0Maria</li><li>So glad we could help, Ana! See you in the spring. -\u00a0Maria</li></ul>
<p class="lab">The draft she gets</p><p class="draft">Karen, thank you so much! We're so happy you've got hot water again, and the same day too. Enjoy it! -\u00a0Maria</p></div>
</div></div></section>

<section class="band tape" id="photos-rules"><div class="wrap">
<h2>From your phone to your profile</h2>
<p class="intro">Text a picture to the same number the drafts come from.</p>
<div class="three">
<figure class="print">${scene(hvac)}<figcaption>You send it with a few words: <span class="pen">${hvac.photoNote}</span></figcaption></figure>
<div class="paper"><p class="slip-head"><span>What we do</span></p>${list(["Check it against Google's photo limits.", "Write a caption from the picture and your words.", "Add it to your profile's photos.", "Put it up as a post with a Call button.", "Text you the caption, plus the link when Google gives us one."])}</div>
<div class="paper"><p class="slip-head"><span>What works</span></p><dl class="mini"><div><dt>Type</dt><dd>JPG or PNG. No videos.</dd></div><div><dt>Size</dt><dd>10 KB to 5 MB</dd></div><div><dt>Smallest side</dt><dd>250 pixels</dd></div><div><dt>How many</dt><dd>Send up to ten in a text: they all go in your photos, and the first gets the post.</dd></div><div><dt>Words after</dt><dd>Sent the photo on its own? What you text in the next minute helps write its caption.</dd></div></dl></div>
</div>
<p class="callout"><strong>Sending it is the yes.</strong> Photos go up without a second question, so leave out faces, house numbers and license plates your customer wouldn't want online.</p>
</div></section>

<section class="band canary" id="monday-lines"><div class="wrap">
<h2>Your Monday report, line by line</h2>
<p class="intro">It comes at ${f.summaryHour} your time, by text and by email. The numbers come from Google, except the lines about what we did.</p>
<div class="paper annotated"><dl>${weekLines.map(([l, w]) => html`<div><dt>${l}</dt><dd>${w}</dd></div>`)}</dl></div>
</div></section>

<section class="band bond" id="more-texts"><div class="wrap">
<h2>More you can do by text</h2>
<dl class="facts">
<div><dt>Ask for reviews</dt><dd>Text <strong>LINK</strong>. You get your Google review link, a message to forward to customers from your own phone, and a QR code to print on a card, an invoice or the van. We never text your customers ourselves.</dd></div>
<div><dt>Change your hours for a day</dt><dd>Text <q>closed Dec 25</q> or <q>open Dec 24 8am-12pm</q>. We read it back, and YES sends it to Google. About 10 days before a big holiday we ask if you're closed. <strong>HOLIDAYS OFF</strong> stops those.</dd></div>
<div><dt>Hear when your profile changes</dt><dd>We check your name, phone number, website, category and hours once a day. If something is different, or Google takes the profile down, you get a text saying what. We don't change it back, so that's up to you.</dd></div>
<div><dt>Reviews in Spanish</dt><dd>You get the review in English and a reply in Spanish, with what it says in English. YES posts the Spanish one. Other languages work the same way.</dd></div>
<div><dt>Catch up on old reviews</dt><dd>If at least three from the past year have no reply, we ask once. Text <strong>CATCHUP</strong> for drafts, up to three a day. <strong>CATCHUP OFF</strong> stops them.</dd></div>
<div><dt>Get help</dt><dd>Text <strong>HELP</strong> for the list of what you can text and how to reach us.</dd></div>
</dl></div></section>

<section class="band white" id="first-two-weeks"><div class="wrap">
<h2>The first two weeks</h2>
<ol class="timeline">
<li><p class="day">Day 1</p><h3>You're live</h3><p>You text YES. If you have reviews, we send a first draft, or the next morning if it's late.</p>${f.calls ? html`<p>On Pilot + Calls, your line is set up and we text you the page with your forwarding codes.</p>` : ""}</li>
<li><p class="day">Day 3</p><h3>A quick check-in</h3><p>If reviews came in, you hear how many got a reply. If not, and you haven't sent a photo yet, we ask for one.</p></li>
<li><p class="day">Every Monday</p><h3>Your numbers</h3><p>The report starts with your first Monday.</p></li>
<li><p class="day">Day ${f.trialDays - 2}</p><h3>We remind you</h3><p>A message with the date your trial ends, the price, and what we've posted so far. To leave, reply CANCEL.${f.trialDays >= 8 ? " You get an email with the date and the price a week before the trial ends too." : ""}</p></li>
<li><p class="day">Day ${f.trialDays}</p><h3>The trial ends</h3><p>Your card is charged for the plan you picked, and everything carries on.</p></li>
</ol></div></section>

<section class="band bond" id="history"><div class="wrap split top">
<div><h2>There's always a record</h2>
<p>Every text we send you is copied to your email. A plain history page on the website shows your latest texts, your latest photos and your plan.</p></div>
<div><h2>What we read, and for how long</h2>
<p>We need permission to manage your business profile, so we can read reviews and post for you. We delete our copy of each review after ${f.retentionDays} days, along with the texts that quoted it and your Monday reports. The replies we wrote stay until you leave.</p>
<p><a class="more" href="/privacy">Privacy policy</a></p></div>
</div></section>

<section class="band ink" id="leaving"><div class="wrap split top">
<div><h2>Leaving is one text</h2>
<p>Text CANCEL or STOP and we stop texting and posting at once. The account closes ${f.stopGraceDays} days later, or just before your next charge if that's sooner. Changed your mind? Text START before then and your account carries on.</p>
<p>You can also cancel on the website, and that closes it right away. Paid up and want to use the rest first? Cancel under Manage billing instead, and it runs to the end of the month or year you paid for.</p>${f.calls ? html`<p>On Pilot + Calls, your line keeps taking messages until the account closes, and those come by email. Then we send the code that turns forwarding off. Until you dial it, callers hear that the line can't take a message. Dial it soon: after 60 days we give the number up, and calls could reach someone else.</p>` : ""}</div>
<div><h3>When the account closes</h3>${list(["We remove our access to your Google profile.", "Your subscription is cancelled.", "Stored photos, review text and drafts are deleted.", "Replies and photos already on Google stay there."])}</div>
</div></section>
${closing(f)}`;

  return sitePage(f, { path: "/how-it-works", title: "How to answer Google reviews by text | Profile Pilot", description: `How Profile Pilot answers Google reviews, posts job photos and reports your numbers by text: what each answer does, when texts arrive, and how to leave.`, top: "canary", jsonLd: [crumbs(f, "/how-it-works", "How it works")] }, body);
}

// ---------- Guide: replying to reviews ----------

/** Useful on its own to someone who never signs up. The reviews and replies are the demo's examples. */
export function guidePage(f: SiteFacts): string {
  const pair = (label: string, r: { full: string; stars: number; text: string }, reply: string): Html =>
    html`<article class="paper pair"><p class="slip-head"><span>${label}</span><span class="no">Example</span></p><p class="who">${r.full} ${stars(r.stars)}</p><p>${r.text}</p><p class="slip-row"><span>Reply</span><span class="pen">${reply}</span></p></article>`;
  const body = html`
<section class="band canary page-top"><div class="wrap">
<h1>How to reply to Google reviews</h1>
<p class="lead">Thank them by name, mention the job they mentioned, and stop after two or three sentences. If they're unhappy, stay calm and ask them to call you. Here are ten examples for the trades.</p>
<nav class="jump" aria-label="On this page"><a href="#in-google">In Google</a><a href="#good">Good reviews</a><a href="#unhappy">Unhappy ones</a><a href="#leave-out">What to leave out</a></nav>
</div></section>

<section class="band white" id="in-google"><div class="wrap split top">
<div><h2>Replying in Google is free</h2>
<p>You don't need us or anyone else for this. Google asks you to verify your business first, and then you can answer any review.</p>
<p><a class="more" href="https://support.google.com/business/answer/3474050" rel="noopener">Google's own instructions</a></p></div>
<ol class="next"><li>Sign in to Google and open your Business Profile.</li><li>Choose the option to read your reviews.</li><li>Tap the reply button next to the review.</li><li>Write your reply and send it.</li></ol>
</div></section>

<section class="band tape" id="good"><div class="wrap">
<h2>Replies to good reviews</h2>
<p class="intro">Pick up one thing they said, so it doesn't read like the same reply every time. Sign it with your first name.</p>
<div class="pairs">${TRADES.map((t) => pair(t.label, t.first, t.first.draft))}</div>
<p class="callout"><strong>Just stars and no words?</strong> A short thank-you is plenty: <q>Thank you, Ben! We appreciate it. -\u00a0Maria</q></p>
</div></section>

<section class="band white" id="unhappy"><div class="wrap">
<h2>Replies to unhappy reviews</h2>
<p class="intro">Everyone who looks you up can read this one. Thank them, say you'd like to hear more, and take it to the phone. If you got it wrong and want to say so, use your own words.</p>
<div class="pairs">${TRADES.map((t, i) => pair(t.label, t.second, i % 2 ? t.second.own : t.second.draft))}</div>
</div></section>

<section class="band bond" id="leave-out"><div class="wrap split top">
<div><h2>What to leave out</h2>${crosses(["The customer's address, phone number or what they paid.", "Job details they didn't mention themselves.", "Discounts or free work to make a bad review go away.", "An argument about who said what.", "Links and sales talk."])}</div>
<div><h2>Good habits</h2>${list(["Answer within a couple of days, while they remember you.", "Answer the good ones too, not only the complaints.", "If you're annoyed, write it now and post it tomorrow.", "Read it out loud. If you wouldn't say it at their door, change it."])}</div>
</div></section>

<section class="band canary closing"><div class="wrap"><h2>Or have the reply written for you.</h2><p>Profile Pilot texts you a reply to each new review. You text back YES and it's posted. Free for ${f.trialDays} days, then $${PRICE.pilot} a month.${byInvite(f)}</p><p class="cta"><a class="btn" href="/start">Start free trial</a><a class="btn btn-line" href="/#demo">Try it on the home page</a></p></div></section>`;
  return sitePage(f, { path: "/reply-to-google-reviews", title: "How to reply to Google reviews: 10 examples for the trades | Profile Pilot", description: "Ten example replies to good and bad Google reviews, for plumbers, HVAC, electricians, roofers and landscapers. Plus how to post one and what to leave out.", top: "canary", jsonLd: [crumbs(f, "/reply-to-google-reviews", "How to reply to Google reviews")] }, body);
}

// ---------- Missed calls ----------

export function callsPage(f: SiteFacts): string {
  const biz = plumbing.business;
  const slot = "0000000000";
  // What holds for any carrier is said once, under the codes.
  const everyPhone = forwardingSteps("AT&T", slot).tips;
  const code = (c: string): Html => {
    const [a, b] = c.split(slot);
    return b === undefined ? html`<code>${c}</code>` : html`<code>${a}<i>your line</i>${b}</code>`;
  };
  const body = html`
<section class="band pink page-top"><div class="wrap split">
<div><h1>Missed the call. Got the job details.</h1>
<p class="lead">When you can't pick up, your caller hears your business name and three questions: who they are, what they need and how urgent it is. You get the answers as a text, usually within a minute of them hanging up.</p>
<p class="cta"><a class="btn" href="/start">Start free trial</a></p>
<p class="price-line">Free for ${f.trialDays} days, then $${PRICE.calls} a month with everything in Pilot. For calls to a mobile phone, not a landline or an office phone system.</p></div>
${wywo()}
</div></section>

<section class="band white" id="what-happens"><div class="wrap">
<h2>What happens on a missed call</h2>
<ol class="callflow">
<li><h3>It rings, and you can't get to it</h3><p>Customers dial the same number as always. After a few rings, your phone company passes the call to your Profile Pilot line instead of voicemail.</p></li>
<li><h3>The caller hears your business name</h3><blockquote>${CALL_PROMPTS.name(biz)}</blockquote><blockquote>${CALL_PROMPTS.job(biz)}</blockquote><blockquote>${CALL_PROMPTS.urgency(biz)}</blockquote><blockquote>Thanks. ${plumbing.owner} will get back to you soon. Goodbye.</blockquote><p>It's a computer voice.</p></li>
<li><h3>You get the short version</h3><div class="thread open">${msg("in", T.missed(plumbing.call))}</div><p>The email also has what they said to each question, typed up automatically.</p></li>
</ol></div></section>

<section class="band ink" id="who-for"><div class="wrap split top">
<div><h2>Good for you if</h2>${list(["You work alone or with a small crew, and nobody sits by the phone.", "Callers hang up on your voicemail.", "You want the job and the address before you call back."])}</div>
<div><h2>Not for you if</h2>${crosses(["You want someone to chat with callers or book the job.", "Customers call you on a landline or an office phone system.", "You already answer nearly every call. Get Pilot instead."])}</div>
</div></section>
<section class="band bond" id="good-to-know"><div class="wrap">
<h2>Good to know</h2>
<dl class="facts">
<div><dt>They hang up without talking</dt><dd>You still get their number, unless they've hidden it. If the same number hangs up again within 15 minutes, we don't text you twice.</dd></div>
<div><dt>Robocalls</dt><dd>Hang-up alerts stop at 15 an hour. We text you up to 60 missed calls a day, and any past that go to your email.</dd></div>
<div><dt>Calling back</dt><dd>That's up to you. We never text or call your callers, and we don't book jobs.</dd></div>
<div><dt>Calls are recorded</dt><dd>The greeting tells every caller so.</dd></div>
<div><dt>Typed up automatically</dt><dd>So there can be mistakes. The phone number comes from the call itself. If they say a different one, you get that too, on its own line.</dd></div>
<div><dt>Kept ${f.callRetentionDays} days</dt><dd>Then we delete the recording, the words and the caller's name. We keep the number, the time and how urgent it was.</dd></div>
<div><dt>Your Monday report</dt><dd>Shows how many calls were caught and how many left a message. The email lists each one.</dd></div>
<div><dt>If you go back to Pilot</dt><dd>We text you the code that turns forwarding off, and hold your line for 30 days in case you return. Dial it before then, because after that the number is given up.</dd></div>
</dl></div></section>

<section class="band white" id="forwarding"><div class="wrap">
<h2>To turn it on, dial one to three short codes</h2>
<p class="intro">You dial them once, on your own phone. After that, calls you don't answer go to your Profile Pilot line, and so do calls while you're on the phone. Your setup page has the real codes with your line's number in them.</p>
<div class="faq"><details id="codes"><summary>See the codes for your phone company</summary><div>
<div class="carrier" id="carrier">
<div class="field" id="carrier-pick"><label for="carrier-sel">Your phone company</label><select id="carrier-sel">${CARRIER_CHOICES.map((c, i) => html`<option value="c${i}">${c}</option>`)}</select></div>
${CARRIER_CHOICES.map((c, i) => {
    const s = forwardingSteps(c === "Other carrier" ? null : c, slot);
    return html`<section class="carrier-card paper${i ? "" : " show"}" id="c${i}"><h3>${c}</h3>
${s.pickOne ? html`<p>${c === "Other carrier" ? "Dial the one for the network your phone runs on." : `${c} phones can run on more than one network, so your setup page shows both.`}</p>` : ""}
${s.dial.length ? html`<ul class="codes">${s.dial.map((d) => html`<li>${code(d.code)}<span>${d.what}</span></li>`)}</ul>` : ""}
${s.turnOff ? html`<p>To turn it off again: <code>${s.turnOff}</code></p>` : ""}
${s.tips.filter((t) => !everyPhone.includes(t)).map((t) => html`<p class="fine">${t}</p>`)}</section>`;
  })}
</div>
<h3>Check these settings first</h3>${list(everyPhone)}</div></details></div>
<div class="two">
<div><h3>Then test it</h3><p>Tap a button on your setup page and we call you. Let it ring. If the call reaches your Profile Pilot line, forwarding works and we text you to say so. If it doesn't, we text you what to try next.</p></div>
<div><h3>Turn it off any time</h3><p>One more code sends missed calls back to your own voicemail. It's on your setup page, and we text it to you if you leave.</p></div>
</div></div></section>

${closing(f, "calls")}`;
  return sitePage(f, { path: "/missed-calls", title: "Missed calls texted to you | Profile Pilot", description: `Missed calls go to your own line, which asks for the caller's name and job and texts you the answers. $${PRICE.calls} a month after a ${f.trialDays}-day free trial.`, top: "pink", jsonLd: [crumbs(f, "/missed-calls", "Missed calls")] }, body);
}

// ---------- Pricing ----------

export function pricingPage(f: SiteFacts): string {
  const billing = faqs(f).find((g) => g.id === "q-billing")!.items;
  const body = html`
<section class="band canary page-top"><div class="wrap">
<h1>${f.calls ? `$${PRICE.pilot} a month, or $${PRICE.calls} with missed calls.` : `One plan, $${PRICE.pilot} a month.`}</h1>
<p class="lead">Free for ${f.trialDays} days. After that it's a flat price, however many reviews you get or photos you send. No contract and no setup fee.</p>
<h2 class="sr">${f.calls ? "The two plans" : "The plan"}</h2>
${plans(f)}
<p class="fine center">Prices in US dollars. One business profile per account, and one free trial per person and business. Your phone company's message rates apply.</p>
</div></section>

<section class="band white" id="trial"><div class="wrap">
<h2>How the free trial goes</h2>
<ol class="timeline three-up">
<li><p class="day">Today</p><h3>You add a card and pay $0</h3><p>Everything on your plan works as soon as you finish setting up.</p></li>
<li><p class="day">Day ${f.trialDays - 2}</p><h3>We remind you</h3><p>The date your trial ends, the price, and what's been posted so far. Reply CANCEL before it ends and you won't be charged.${f.trialDays >= 8 ? " We also email you the date and the price a week before." : ""}</p></li>
<li><p class="day">Day ${f.trialDays}</p><h3>Your plan starts</h3><p>Your card is charged for the month${f.pilotYearly ? " or the year, whichever you picked" : ""}. It renews until you cancel.</p></li>
</ol>
<p class="intro">If a payment fails, we text you a link to update your card.</p>
</div></section>

<section class="band bond" id="billing-questions"><div class="wrap narrow">
<h2>Questions about price</h2>
${faqItems(billing)}
<p><a class="more" href="/questions">All questions</a></p>
</div></section>
${closing(f)}`;
  return sitePage(f, { path: "/pricing", title: `Google review replies ${f.calls ? "from" : "for"} $${PRICE.pilot} a month: pricing | Profile Pilot`, description: `Pilot is $${PRICE.pilot} a month${f.calls ? ` and Pilot + Calls is $${PRICE.calls} a month` : ""}, after a ${f.trialDays}-day free trial. See what's included and how the trial works.`, top: "canary", jsonLd: [crumbs(f, "/pricing", "Pricing")] }, body);
}

// ---------- Questions ----------

export function questionsPage(f: SiteFacts): string {
  const groups = faqs(f);
  const body = html`
<section class="band canary page-top"><div class="wrap">
<h1>Questions</h1>
<p class="lead">Straight answers. If yours isn't here, write to <a href="mailto:${f.supportEmail}">${f.supportEmail}</a>. ${f.supportHours}</p>
<nav class="jump" aria-label="Question groups">${groups.map((g) => html`<a href="#${g.id}">${g.title}</a>`)}</nav>
</div></section>
<section class="band white"><div class="wrap narrow">
${groups.map((g) => html`<section class="q-group" id="${g.id}"><h2>${g.title}</h2>${faqItems(g.items)}</section>`)}
</div></section>
${closing(f)}`;
  return sitePage(
    f,
    {
      path: "/questions",
      title: "Questions about review replies, photos and price | Profile Pilot",
      description: "What gets posted without you, what happens to bad reviews, which photos work, what it costs and how to cancel.",
      top: "canary",
      jsonLd: [
        crumbs(f, "/questions", "Questions"),
        { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: groups.flatMap((g) => g.items).map((i) => ({ "@type": "Question", name: i.q, acceptedAnswer: { "@type": "Answer", text: i.a.join(" ") } })) },
      ],
    },
    body,
  );
}

// ---------- Start ----------

export function startPage(f: SiteFacts, token: string, error?: string, values: FormValues = {}): string {
  const body = html`
<section class="band canary page-top fill"><div class="wrap start-grid">
<div class="start-intro"><h1>Start your free trial</h1>
${f.invited ? html`<p class="lead">${f.invited.name ? `${f.invited.name}, your` : "Your"} first ${f.trialDays} days are free.</p>` : ""}<p class="lead">Tell us where to reach you, and finish the rest from the link we email you.${byInvite(f)}</p></div>
<div class="start-form">${signupForm(f, token, error, values)}</div>
<div class="start-next"><h2 class="small">What happens next</h2>
<ol class="next">${setupSteps(f).slice(1).map(([h, p]) => html`<li><span><strong>${h}.</strong> ${p}</span></li>`)}</ol>
<p>${f.calls ? `Pilot is $${PRICE.pilot} a month and Pilot + Calls is $${PRICE.calls}` : `It's $${PRICE.pilot} a month`} after ${f.trialDays} days.</p>
<p>Stopped part way? Fill in the form again with the same mobile and we'll send you a new link. All set up? <a href="/login">Sign in</a></p></div>
</div></section>`;
  return sitePage(f, { path: "/start", title: `${error ? "Error: " : ""}Start your free trial | Profile Pilot`, description: `Try Profile Pilot free for ${f.trialDays} days. Review replies, job photos and your Google numbers, all by text.`, top: "canary", noindex: Boolean(error || f.invited) }, body);
}

/** Public pages that aren't about selling: terms, privacy, "check your email", errors. */
export function plainPage(f: SiteFacts, path: string, title: string, description: string, body: Html, noindex = false): string {
  return sitePage(f, { path, title: `${title} | Profile Pilot`, description, top: "white", noindex }, html`<section class="band white page-top fill"><div class="wrap doc">${body}</div></section>`);
}

/** The answer to every sign-up, whether or not the number already has an account. */
export function checkEmailPage(f: SiteFacts, form = "/start", typed?: string): string {
  return plainPage(
    f,
    "/signup",
    "Check your email",
    "Your setup link is on its way.",
    html`<h1>Check your email</h1><p class="lead">We've emailed you a link to continue setting up Profile Pilot. It works once and expires after an hour.</p>${typed ? html`
<p>You gave us <strong>${typed}</strong>. Not right? <a href="${form}">Fill in the form again</a>.</p>` : ""}
<p>If that mobile number already has a Profile Pilot account, the link goes to the email address on that account instead. Nothing arrived after a few minutes? Check your spam folder, or <a href="${form}">sign up again</a>.</p>`,
    true,
  );
}

export function notFoundPage(f: SiteFacts): string {
  return plainPage(f, "/404", "Page not found", "That page doesn't exist.", html`<h1>Page not found</h1><p>That page isn't here, or it has moved.</p><a class="btn" href="/">Go to the home page</a>`, true);
}

function closing(f: SiteFacts, about: "reviews" | "calls" = "reviews"): Html {
  const [head, price] = about === "calls" ? ["Catch the next call you miss.", PRICE.calls] : ["Try it on your next review.", PRICE.pilot];
  return html`<section class="band canary closing"><div class="wrap"><h2>${head}</h2><p>Free for ${f.trialDays} days, then $${price} a month. Text CANCEL any time.${byInvite(f)}</p><p class="cta"><a class="btn" href="/start">Start free trial</a></p></div></section>`;
}

function crumbs(f: SiteFacts, path: string, name: string) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Profile Pilot", item: `${f.baseUrl}/` },
      { "@type": "ListItem", position: 2, name, item: `${f.baseUrl}${path}` },
    ],
  };
}

/** Pages search engines should know about. */
export function sitemap(f: SiteFacts): string {
  const paths = ["/", ...nav(f).map(([p]) => p), "/reply-to-google-reviews", "/start", "/terms", "/privacy"];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.map((p) => `<url><loc>${esc(f.baseUrl + p)}</loc></url>`).join("\n")}\n</urlset>\n`;
}
