import { CARRIER_CHOICES, forwardingSteps } from "../../calls/forwarding.js";
import { CALL_PROMPTS } from "../../calls/prompts.js";
import { esc, type Html, html } from "../views.js";
import { assetUrl } from "./assets.js";
import { type FaqGroup, faqs, PRICE, type SiteFacts, T, TRADES, YEARLY } from "./content.js";
import { nav, sitePage } from "./layout.js";
import { crosses, demoData, type FormValues, list, listing, msg, phone, plans, scene, signupForm, stars, tick } from "./parts.js";

/** The public pages. Copy rule: say only what the code does today. */

const plumbing = TRADES[0]!;
const hvac = TRADES[1]!;
const roofing = TRADES[3]!;

const faqItems = (items: FaqGroup["items"]): Html =>
  html`<div class="faq">${items.map((i) => html`<details id="${i.id}"><summary>${i.q}</summary><div>${i.a.map((p) => html`<p>${p}</p>`)}</div></details>`)}</div>`;

const priceLine = (f: SiteFacts) => `$${PRICE.pilot} a month after a ${f.trialDays}-day free trial`;

// ---------- Home ----------

export function homePage(f: SiteFacts, token: string): string {
  const week = T.week(plumbing.week, f.calls).split("\n");
  const homeFaqs = faqs(f)
    .flatMap((g) => g.items)
    .filter((i) => i.home);

  const body = html`
<section class="hero"><div class="wrap">
<div class="hero-copy">
<h1>Your Google profile, run by text.</h1>
<p class="lead">A customer leaves a review and we text you a reply. Answer YES and it's posted. Text us a job photo and that goes up too. You never open an app.</p>
<p class="cta"><a class="btn" href="/start">Start ${f.trialDays}-day free trial</a><a class="btn btn-line" href="/how-it-works">See how it works</a></p>
<p class="fine">${priceLine(f)}. Card needed to start. Text CANCEL to leave.</p>
</div>
<div class="stage" id="demo">
<fieldset class="trades" id="trades"><legend>Try it as the owner. What's your trade?</legend>
${TRADES.map((t, i) => html`<input type="radio" name="trade" id="trade-${t.id}" value="${t.id}"${i === 0 ? html` checked` : ""}><label for="trade-${t.id}">${t.label}</label>`)}</fieldset>
<div class="stage-pair">${phone(plumbing)}${listing(plumbing)}</div>
<p class="fine">An example. The business, customers and reviews are made up, but the texts are worded the way you'd get them.</p>
</div>
</div></section>

<section class="band white" id="reviews"><div class="wrap split">
<div><h2>Every new review comes with a reply ready. You say what goes up.</h2>
<p>When a review comes in, we write a reply in your voice and text it to you. One word posts it.</p>
${list([
  html`<strong>YES</strong> posts it. <strong>SKIP</strong> drops it.`,
  "Text your own words instead and we read them back before anything goes up.",
  "Every written review waits for you, good or bad.",
  "You get one draft at a time, so you always know which review you're answering.",
])}
<p><a class="more" href="/how-it-works#replies">How replies work</a></p></div>
<div class="paper review-slip">
<p class="slip-head"><span>Customer review</span><span class="no">Example</span></p>
<p class="who">${plumbing.second.full} ${stars(plumbing.second.stars)}</p><p class="quote">${plumbing.second.text}</p>
<p class="slip-row"><span>Our draft</span><span class="struck">${plumbing.second.draft}</span></p>
<p class="slip-row"><span>You texted</span><span class="pen">${plumbing.second.own}</span></p>
<p class="slip-row"><span>Posted</span><span>${tick} Your words, exactly as you wrote them</span></p>
</div></div></section>

<section class="band tape" id="photos"><div class="wrap split flip">
<div><h2>Text a job photo and we put it on your profile.</h2>
<p>Snap it, send it, say a few words if you like. It goes into your profile's photos and up as a post with a Call button.</p>
${list([
  "We write a short caption from the picture and what you told us.",
  "It's told not to guess the town, the customer, the brand or the price.",
  "We text you the caption as soon as it's posted.",
  "Nothing new in 30 days? We send a nudge, once a month at most.",
])}
<p><a class="more" href="/how-it-works#photos-rules">Which photos work</a></p></div>
<div class="print">${scene(roofing)}<div class="print-cap"><p class="slip-head"><span>Job photo</span><span class="no">Example</span></p><p class="slip-row"><span>You texted</span><span class="pen">${roofing.photoNote}</span></p><p class="slip-row"><span>Caption</span><span>${roofing.caption}</span></p></div></div>
</div></section>

<section class="band canary" id="monday"><div class="wrap split">
<div><h2>Your numbers, every Monday at ${f.summaryHour}.</h2>
<p>One text with your latest full week on Google. No charts and no login, and a copy goes to your email.</p>
${list([
  "People who tapped Call, clicked to your website or asked for directions.",
  "Each number next to the week before.",
  "New reviews, your rating, and what we posted for you.",
])}
<p><a class="more" href="/how-it-works#monday-lines">Read a report line by line</a></p></div>
<div class="paper weekly"><p class="slip-head"><span>Monday report</span><span class="no">Example</span></p>
<table><caption class="sr">Example Monday report</caption><tbody>${week.slice(1, -2).map((l) => {
    const m = /^(.+?): ([\d]+)(?: \((.+)\)|, (.+))?$/.exec(l);
    return m ? html`<tr><th scope="row">${m[1]}</th><td class="num">${m[2]}</td><td>${m[3] ?? m[4] ?? ""}</td></tr>` : "";
  })}</tbody></table>
<p>${week.at(-1)}</p></div>
</div></section>

${
  f.calls
    ? html`<section class="band pink" id="calls"><div class="wrap split flip">
<div><h2>On a roof when it rings? Get the job by text.</h2>
<p>With Pilot + Calls, calls you miss go to your Profile Pilot line. The caller answers three questions, and you get a text you can act on.</p>
${list([
  "Their name, the job and the address.",
  "Texts about jobs that sound urgent start with URGENT.",
  "Customers keep dialing the number they already have.",
  "We never text or call them. You do, when you're ready.",
])}
<p><a class="more" href="/missed-calls">How missed calls work</a></p></div>
${wywo()}
</div></section>`
    : ""
}

<section class="band white" id="week"><div class="wrap">
<h2>A week with Profile Pilot</h2>
<p class="intro">An example week, to show when you'd hear from us and what you'd do.</p>
<ol class="week">
${weekDays(f).map(([day, time, head, what]) => html`<li><p class="day">${day}</p><p class="time">${time}</p><p><strong>${head}</strong> ${what}</p></li>`)}
</ol></div></section>

<section class="band bond" id="voice"><div class="wrap">
<h2>It sounds like you, because it reads you first.</h2>
<p class="intro">Before each draft we read up to 10 of the latest replies on your profile. Here's an example: one review, and the drafts two different owners might get.</p>
<div class="voice">
<div class="voice-review paper"><p class="who">Karen Ellis ${stars(5)}</p><p class="quote">Had our water heater swapped the same day. So happy!</p></div>
<div class="voice-col"><h3>Ray keeps it short</h3>
<p class="lab">What Ray wrote before</p><ul><li>Appreciate it, Tom. - Ray</li><li>Thanks Lisa. Call any time. - Ray</li><li>Good to hear. Thanks, Bob. - Ray</li></ul>
<p class="lab">The draft he gets</p><p class="draft">Appreciate it, Karen. Enjoy the hot water. - Ray</p></div>
<div class="voice-col"><h3>Maria likes a chat</h3>
<p class="lab">What Maria wrote before</p><ul><li>Thank you so much, Beth! It was a pleasure meeting you and the dogs. - Maria</li><li>Aw, this made our day. Thank you, Jim! - Maria</li><li>So glad we could help, Ana! See you in the spring. - Maria</li></ul>
<p class="lab">The draft she gets</p><p class="draft">Karen, thank you so much! We're so happy you've got hot water again, and the same day too. Enjoy it! - Maria</p></div>
</div></div></section>

<section class="band ink" id="control"><div class="wrap">
<h2>Your name's on the truck. You have the last word.</h2>
<dl class="rules">
<div><dt>Written reviews wait for you</dt><dd>A reply goes up only when you answer YES.</dd></div>
<div><dt>No answer means no</dt><dd>After ${f.approvalHours} hours a draft drops and nothing is posted.</dd></div>
<div><dt>No drafts at night</dt><dd>They come between 8 AM and 9 PM your time.</dd></div>
<div><dt>No made-up offers</dt><dd>The AI is told never to add prices, offers, promises or job details that weren't in the review.</dd></div>
<div><dt>We don't contact your customers</dt><dd>We only ever text you.</dd></div>
<div><dt>Leave with one word</dt><dd>Text CANCEL and we stop. What's already on Google stays there. <a href="/how-it-works#leaving">What happens next</a></dd></div>
</dl></div></section>

<section class="band white" id="setup"><div class="wrap">
<h2>Setting up is six short steps.</h2>
<p class="intro">Have your phone, a card and your Google sign-in handy.</p>
${setupSteps(f)}
</div></section>

<section class="band bond" id="price"><div class="wrap">
<h2>${f.calls ? "Two plans. Both start free." : "One plan. It starts free."}</h2>
<p class="intro">${f.trialDays} days free, then month to month${f.pilotYearly ? " or yearly" : ""}. No setup fee.</p>
${plans(f)}
<p class="center"><a class="more" href="/pricing">Everything that's included</a></p>
</div></section>

<section class="band white" id="faq"><div class="wrap narrow">
<h2>Common questions</h2>
${faqItems(homeFaqs)}
<p><a class="more" href="/questions">All questions</a></p>
</div></section>

<section class="band canary" id="start"><div class="wrap split form-split">
<div><h2>Start with your next review.</h2>
<p>Fill this in and we email you a link to finish setting up. If your profile has reviews, you get a first draft to try as soon as you're done.</p>
${list([`Free for ${f.trialDays} days`, "A text two days before the trial ends", "Cancel by text or on the website"])}
</div>
${signupForm(token)}
</div></section>
${demoData(TRADES, f)}`;

  return sitePage(
    f,
    {
      path: "/",
      title: "Profile Pilot: your Google profile, run by text",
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

function weekDays(f: SiteFacts): Array<[string, string, string, string]> {
  return [
    ["Mon", "8:00 AM", "Your report lands.", "21 call taps, up 7 on the week before."],
    ["Tue", "2:14 PM", "A 5-star review.", "You read the draft under a sink and text YES."],
    ["Wed", "4:40 PM", "Job done, photo sent.", "It goes up with a caption, and we text you what it says."],
    ["Thu", "11:20 PM", "A 3-star review.", "You're asleep. It waits."],
    ["Fri", "8:00 AM", "The draft comes in.", "You'd rather say it yourself, so you do. We read it back, and you text YES."],
    f.calls
      ? ["Sat", "6:12 PM", "You miss a call.", "Soon after they hang up you get a name, an address and URGENT. Burst pipe."]
      : ["Sat", "6:12 PM", "A 4-star rating, no words.", "You turned auto-replies on, so a thank-you is already up and you get a text saying so."],
    ["Sun", "All day", "Quiet.", "No news, no text."],
  ];
}

function setupSteps(f: SiteFacts): Html {
  const steps: Array<[string, string]> = [
    ["Fill in the form", "Your name, business, mobile and email."],
    ["Open the link we email you", "The link works once and expires after an hour."],
    ["Add a card", `Your ${f.trialDays} free days start here.${f.calls ? " This is also where you pick your plan." : ""}`],
    ["Connect Google", "Sign in with the account that runs your business profile, and pick the profile."],
    ["Give your OK", "Tick the box that lets us post what you approve. Auto-replies are a separate box, and it's optional."],
    ["Answer our first text with YES", "If you have reviews, we text you a first draft. If one is still waiting for a reply, you can post it on the spot."],
  ];
  return html`<ol class="steps">${steps.map(([h, p]) => html`<li><h3>${h}</h3><p>${p}</p></li>`)}</ol>`;
}

/** The pink "while you were out" slip every front desk used to have. */
function wywo(): Html {
  const c = plumbing.call;
  return html`<div class="paper wywo"><p class="slip-title">While you were out</p>
<dl><div><dt>To</dt><dd>${plumbing.owner}</dd></div><div><dt>Time</dt><dd>Sat 6:12 PM</dd></div>
<div class="full"><dt>Caller</dt><dd>${c.name}</dd></div><div class="full"><dt>Phone</dt><dd>${c.phone}</dd></div>
<div class="full"><dt>Job and address</dt><dd>${c.job}</dd></div><div class="full"><dt>How urgent</dt><dd>${c.urgency}</dd></div></dl>
<p class="checks"><span><span class="box">${tick}</span>Urgent</span> <span><span class="box"></span>This week</span> <span><span class="box"></span>No rush</span></p>
<p class="fine">Example. You'd get this as a text and an email.</p></div>`;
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
    [`New reviews: ${plumbing.week.reviews}, rated ${plumbing.week.rating} stars from ${plumbing.week.total}`, "New ones that week, then your rating and total today."],
    ["In the last 7 days we posted 2 replies and 1 photo.", "What we did on your profile. If the answer is nothing, we remind you to send a photo."],
  ];

  const body = html`
<section class="band canary page-top"><div class="wrap">
<h1>How it works</h1>
<p class="lead">You text, we do the typing. This page has the full rules, so you know what happens before it happens.</p>
<nav class="jump" aria-label="On this page"><a href="#replies">Replies</a><a href="#photos-rules">Photos</a><a href="#monday-lines">Monday report</a><a href="#first-two-weeks">First two weeks</a><a href="#leaving">Leaving</a></nav>
</div></section>

<section class="band white" id="replies"><div class="wrap">
<h2>From new review to posted reply</h2>
<p class="intro">Google tells us when a review comes in. We read it, look at up to 10 of your latest replies for your tone, and draft one to three sentences. The texts on this page are examples.</p>
<div class="thread-doc">
<div class="thread open">${msg("in", T.review(r.stars, r.who, r.text, r.draft))}</div>
<div class="answers">
<div><h3>You text YES</h3><p>It's posted, and you get a text to confirm. <q>Looks good</q>, <q>post it</q> or a thumbs-up you type work too. Reacting to our text doesn't count.</p></div>
<div><h3>You text SKIP or NO</h3><p>The draft is dropped and that review gets no reply from us.</p></div>
<div><h3>You text your own reply</h3><p>We read it back. YES posts it word for word. NO brings back our draft. You get another ${f.approvalHours} hours to decide.</p></div>
<div><h3>You don't answer</h3><p>After ${f.approvalHours} hours the draft drops. Nothing is posted and nobody chases you.</p></div>
</div></div>
<h3 class="sub">When it isn't that simple</h3>
<dl class="facts">
<div><dt>Several reviews at once</dt><dd>You get one draft at a time. The rest wait in line, oldest first.</dd></div>
<div><dt>A review comes in at night</dt><dd>The draft waits until 8 AM your time, and the ${f.approvalHours} hours start then.</dd></div>
<div><dt>1 to 3 stars</dt><dd>The AI is told to stay calm, not argue or admit fault, and ask the customer to get in touch. Then it's your call.</dd></div>
<div><dt>The customer changes the review</dt><dd>If you haven't answered yet, we write a new draft. If you'd already sent your own wording, we keep it and ask again. If the reply is already posted, we leave it.</dd></div>
<div><dt>You already replied on Google</dt><dd>We see it and leave it alone.</dd></div>
<div><dt>Google rejects a reply</dt><dd>We watch for about a day after posting. If Google rejects it, we ask you for new wording.</dd></div>
<div><dt>The draft can't be written</dt><dd>You still get the review, and you can text the reply yourself.</dd></div>
<div><dt>Words that mean something else</dt><dd>HELP gets you help. STOP, CANCEL, END and QUIT close your account, so don't use them as a reply.</dd></div>
</dl>
<div class="aside"><div><h3>Auto-replies, if you want them</h3>
<p>Some reviews are just stars, with nothing written. If you switch this on, 4 and 5 star reviews with no comment get a short thank-you right away, day or night, and we text you what was posted. It's off unless you tick the box at setup or text <strong>AUTO ON</strong>. <strong>AUTO OFF</strong> stops it.</p></div>
<div class="thread open">${msg("in", T.autoReply("Thank you, Ben! We appreciate it. - Maria", "Ben K.", 5))}</div></div>
</div></section>

<section class="band tape" id="photos-rules"><div class="wrap">
<h2>From your phone to your profile</h2>
<p class="intro">Text a picture to the same number the drafts come from.</p>
<div class="three">
<figure class="print">${scene(hvac)}<figcaption>You send it with a few words: <span class="pen">${hvac.photoNote}</span></figcaption></figure>
<div class="paper"><p class="slip-head"><span>What we do</span></p>${list(["Check it against Google's photo limits.", "Write a caption from the picture and your words.", "Add it to your profile's photos.", "Put it up as a post with a Call button.", "Text you the caption, plus the link when Google gives us one."])}</div>
<div class="paper"><p class="slip-head"><span>What works</span></p><dl class="mini"><div><dt>Type</dt><dd>JPG or PNG. No videos.</dd></div><div><dt>Size</dt><dd>10 KB to 5 MB</dd></div><div><dt>Smallest side</dt><dd>250 pixels</dd></div><div><dt>How many</dt><dd>One per text. If you send more, the first is posted.</dd></div><div><dt>Words after</dt><dd>Sent the photo on its own? What you text in the next minute helps write its caption.</dd></div></dl></div>
</div>
<p class="callout"><strong>Sending it is the yes.</strong> Photos go up without a second question, so leave out faces, house numbers and license plates your customer wouldn't want online.</p>
</div></section>

<section class="band canary" id="monday-lines"><div class="wrap">
<h2>Your Monday report, line by line</h2>
<p class="intro">It comes at ${f.summaryHour} your time, by text and by email. The numbers come from Google, except the lines about what we did.</p>
<div class="paper annotated"><dl>${weekLines.map(([l, w]) => html`<div><dt>${l}</dt><dd>${w}</dd></div>`)}</dl></div>
</div></section>

<section class="band white" id="first-two-weeks"><div class="wrap">
<h2>The first two weeks</h2>
<ol class="timeline">
<li><p class="day">Day 1</p><h3>You're live</h3><p>You text YES. If you have reviews, we send a first draft in your voice.</p>${f.calls ? html`<p>On Pilot + Calls, your line is set up and we text you the page with your forwarding codes.</p>` : ""}</li>
<li><p class="day">Day 3</p><h3>A quick check-in</h3><p>If reviews came in, you hear how many got a reply. If not, and you haven't sent a photo yet, we ask for one.</p></li>
<li><p class="day">Every Monday</p><h3>Your numbers</h3><p>The report starts with your first Monday.</p></li>
<li><p class="day">Day ${f.trialDays - 2}</p><h3>We remind you</h3><p>A text with the date your trial ends, the price, and what we've posted so far. To leave, reply CANCEL.</p></li>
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
<p>Text CANCEL or STOP and we stop texting and posting at once. The account closes ${f.stopGraceDays} days later, or just before your trial ends if that's sooner. Changed your mind? Text START before then and your account carries on.</p>
<p>You can also cancel on the website, and that closes it right away. Do it there if your plan renews in the next ${f.stopGraceDays} days, so the renewal isn't charged.</p>${f.calls ? html`<p>On Pilot + Calls, your line keeps taking messages until the account closes, and those come by email. Then we send the code that turns forwarding off. Until you dial it, callers hear that the line can't take a message.</p>` : ""}</div>
<div><h3>When the account closes</h3>${list(["We remove our access to your Google profile.", "Your subscription is cancelled.", "Stored photos, review text and drafts are deleted.", "Replies and photos already on Google stay there."])}</div>
</div></section>
${closing(f)}`;

  return sitePage(f, { path: "/how-it-works", title: "How it works | Profile Pilot", description: `How Profile Pilot answers Google reviews, posts job photos and reports your numbers by text: what each answer does, when texts arrive, and how to leave.`, top: "canary", jsonLd: [crumbs(f, "/how-it-works", "How it works")] }, body);
}

// ---------- Missed calls ----------

export function callsPage(f: SiteFacts): string {
  const biz = plumbing.business;
  const slot = "0000000000";
  const code = (c: string): Html => {
    const [a, b] = c.split(slot);
    return b === undefined ? html`<code>${c}</code>` : html`<code>${a}<i>your line</i>${b}</code>`;
  };
  const body = html`
<section class="band pink page-top"><div class="wrap split">
<div><h1>Missed the call. Got the job details.</h1>
<p class="lead">Calls you miss go to your Profile Pilot line. The caller says who they are and what's wrong, and you get it as a text, usually within a minute of them hanging up.</p>
<p class="cta"><a class="btn" href="/start">Start ${f.trialDays}-day free trial</a></p>
<p class="fine">Part of Pilot + Calls, $${PRICE.calls} a month after the trial.</p></div>
${wywo()}
</div></section>

<section class="band white" id="what-happens"><div class="wrap">
<h2>What happens on a missed call</h2>
<ol class="callflow">
<li><h3>It rings, and you can't get to it</h3><p>Customers dial the same number as always. After a few rings, your phone company passes the call to your Profile Pilot line instead of voicemail.</p></li>
<li><h3>The caller hears your business name</h3><blockquote>${CALL_PROMPTS.name(biz)}</blockquote><blockquote>${CALL_PROMPTS.job(biz)}</blockquote><blockquote>${CALL_PROMPTS.urgency(biz)}</blockquote><blockquote>Thanks. ${plumbing.owner} will get back to you soon. Goodbye.</blockquote><p>It's a computer voice.</p></li>
<li><h3>You get the short version</h3><div class="thread open">${msg("in", T.missed(plumbing.call))}</div><p>The email also has what they said to each question, typed up automatically.</p></li>
</ol></div></section>

<section class="band bond" id="good-to-know"><div class="wrap">
<h2>Good to know</h2>
<dl class="facts">
<div><dt>They hang up without talking</dt><dd>You still get their number, unless they've hidden it. If the same number hangs up again within 15 minutes, we don't text you twice.</dd></div>
<div><dt>Robocalls</dt><dd>Hang-up alerts stop at 15 an hour. We text you up to 60 missed calls a day, and any past that are counted in your Monday report.</dd></div>
<div><dt>Calling back</dt><dd>That's up to you. We never text or call your callers, and we don't book jobs.</dd></div>
<div><dt>Calls are recorded</dt><dd>The greeting tells every caller so.</dd></div>
<div><dt>Typed up automatically</dt><dd>So there can be mistakes. The phone number comes from the call itself, not from what they said.</dd></div>
<div><dt>Kept ${f.callRetentionDays} days</dt><dd>Then we delete the recording, the words and the caller's name. We keep the number, the time and how urgent it was.</dd></div>
<div><dt>Your Monday report</dt><dd>Shows how many calls were caught and how many left a message. The email lists each one.</dd></div>
<div><dt>If you go back to Pilot</dt><dd>We text you the code that turns forwarding off, and hold your line for 30 days in case you return.</dd></div>
</dl></div></section>

<section class="band white" id="forwarding"><div class="wrap">
<h2>Turning it on takes a few short codes</h2>
<p class="intro">You dial them once, on your own phone. After that, calls you don't answer go to your Profile Pilot line, and so do calls while you're on the phone. Your setup page has the real codes with your line's number in them.</p>
<div class="carrier" id="carrier">
<div class="field" id="carrier-pick"><label for="carrier-sel">Your phone company</label><select id="carrier-sel">${CARRIER_CHOICES.map((c, i) => html`<option value="c${i}">${c}</option>`)}</select></div>
${CARRIER_CHOICES.map((c, i) => {
    const s = forwardingSteps(c === "Other carrier" ? null : c, slot);
    return html`<section class="carrier-card paper${i ? "" : " show"}" id="c${i}"><h3>${c}</h3>
${s.pickOne ? html`<p>${c === "Other carrier" ? "Dial the one for the network your phone runs on." : `${c} phones can run on more than one network, so your setup page shows both.`}</p>` : ""}
<ul class="codes">${s.dial.map((d) => html`<li>${code(d.code)}<span>${d.what}</span></li>`)}</ul>
${s.turnOff ? html`<p>To turn it off again: <code>${s.turnOff}</code></p>` : ""}
${s.tips.slice(2).map((t) => html`<p class="fine">${t}</p>`)}</section>`;
  })}
</div>
<div class="two">
<div><h3>Then test it</h3><p>Tap a button on your setup page and we call you. Let it ring. If the call reaches your Profile Pilot line, forwarding works and we text you to say so. If it doesn't, we text you what to try next.</p></div>
<div><h3>Two settings to check</h3><p>On an iPhone, turn off Live Voicemail. On a Google Pixel, turn off automatic Call Screen. Either one can pick up before the call is forwarded.</p></div>
</div></div></section>

<section class="band ink" id="who-for"><div class="wrap split top">
<div><h2>Good for you if</h2>${list(["You work alone or with a small crew, and nobody sits by the phone.", "Callers hang up on your voicemail.", "You want the job and the address before you call back."])}</div>
<div><h2>Not for you if</h2>${crosses(["You want someone to chat with callers or book the job.", "Your number is a landline or office system. The codes here are for mobile phones.", "You already answer nearly every call. Pilot will do."])}</div>
</div></section>
${closing(f)}`;
  return sitePage(f, { path: "/missed-calls", title: "Missed calls texted to you | Profile Pilot", description: `Missed calls go to your own line, which asks for the caller's name and job and texts you the answers. $${PRICE.calls} a month after a ${f.trialDays}-day free trial.`, top: "pink", jsonLd: [crumbs(f, "/missed-calls", "Missed calls")] }, body);
}

// ---------- Pricing ----------

export function pricingPage(f: SiteFacts): string {
  const yes = html`<span class="yes">${tick}<span class="sr">Included</span></span>`;
  const no = html`<span class="none">Not included</span>`;
  const rows: Array<[string, Array<[string, boolean]>]> = [
    [
      "Reviews",
      [
        ["Reply drafts by text, posted on your YES", true],
        ["Drafts in the tone of your past replies", true],
        ["Your own wording read back, then posted as written", true],
        ["Optional auto-replies to star-only reviews", true],
        ["A text if Google rejects a reply", true],
      ],
    ],
    [
      "Photos and numbers",
      [
        ["Job photos added to your profile and posted with a caption", true],
        ["Monday report by text and email", true],
        ["Email copy of every text we send you", true],
        ["History page with your latest texts and photos", true],
      ],
    ],
    [
      "Missed calls",
      [
        ["Your own missed-call line", false],
        ["Three questions for the caller, summed up in a text", false],
        ["Test call to check forwarding works", false],
        ["Each missed call listed in the Monday email", false],
      ],
    ],
  ];
  const billing = faqs(f).find((g) => g.id === "q-billing")!.items;
  const body = html`
<section class="band canary page-top"><div class="wrap">
<h1>${f.calls ? "Two plans, one difference: missed calls." : "One plan with everything in it."}</h1>
<p class="lead">Free for ${f.trialDays} days. After that it's a flat price, however many reviews you get or photos you send.</p>
${plans(f)}
<p class="fine center">Prices in US dollars. One business profile per account. Your phone company's message rates apply.</p>
</div></section>

${
  f.calls
    ? html`<section class="band white" id="compare"><div class="wrap">
<h2>Side by side</h2>
<section class="scroll" tabindex="0" aria-label="Plan comparison"><table class="compare"><thead><tr><th scope="col"><span class="sr">What you get</span></th><th scope="col">Pilot</th><th scope="col">Pilot + Calls</th></tr></thead>
${rows.map(([g, rs]) => html`<tbody><tr class="group"><th colspan="3" scope="rowgroup">${g}</th></tr>${rs.map(([l, inPilot]) => html`<tr><th scope="row">${l}</th><td>${inPilot ? yes : no}</td><td>${yes}</td></tr>`)}</tbody>`)}
<tfoot><tr><th scope="row">A month</th><td>$${PRICE.pilot}</td><td>$${PRICE.calls}</td></tr>${f.pilotYearly && f.callsYearly ? html`<tr><th scope="row">A year, paid up front</th><td>$${YEARLY.pilot}</td><td>$${YEARLY.calls}</td></tr>` : ""}</tfoot></table></section>
</div></section>`
    : ""
}

<section class="band ${f.calls ? "bond" : "white"}" id="trial"><div class="wrap">
<h2>How the free trial goes</h2>
<ol class="timeline three-up">
<li><p class="day">Today</p><h3>You add a card and pay $0</h3><p>Everything on your plan works as soon as you finish setting up.</p></li>
<li><p class="day">Day ${f.trialDays - 2}</p><h3>We text you</h3><p>The date your trial ends, the price, and what's been posted so far. Reply CANCEL before it ends and you won't be charged.</p></li>
<li><p class="day">Day ${f.trialDays}</p><h3>Your plan starts</h3><p>Your card is charged for the month${f.pilotYearly ? " or the year, whichever you picked" : ""}. It renews until you cancel.</p></li>
</ol>
<p class="intro">If a payment fails, we text you a link to update your card.</p>
</div></section>

<section class="band white" id="billing-questions"><div class="wrap narrow">
<h2>Questions about price</h2>
${faqItems(billing)}
<p><a class="more" href="/questions">All questions</a></p>
</div></section>
${closing(f)}`;
  return sitePage(f, { path: "/pricing", title: "Pricing | Profile Pilot", description: `Pilot is $${PRICE.pilot} a month${f.calls ? ` and Pilot + Calls is $${PRICE.calls} a month` : ""}, after a ${f.trialDays}-day free trial. See what's included and how the trial works.`, top: "canary", jsonLd: [crumbs(f, "/pricing", "Pricing")] }, body);
}

// ---------- Questions ----------

export function questionsPage(f: SiteFacts): string {
  const groups = faqs(f);
  const body = html`
<section class="band canary page-top"><div class="wrap">
<h1>Questions</h1>
<p class="lead">Straight answers. If yours isn't here, write to <a href="mailto:${f.supportEmail}">${f.supportEmail}</a>.</p>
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
      title: "Questions and answers | Profile Pilot",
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
<section class="band canary page-top fill"><div class="wrap split form-split">
<div><h1>Start your free trial</h1>
<p class="lead">Tell us where to reach you, and finish the rest from the link we email you.</p>
<h2 class="small">What happens next</h2>
<ol class="next"><li>Open the link in your email. It works once and expires after an hour.</li><li>${f.calls ? "Pick a plan and add" : "Add"} a card. You pay $0 today.</li><li>Sign in to Google and choose your business profile.</li><li>Answer our first text with YES.</li></ol>
<p>${f.calls ? `Pilot is $${PRICE.pilot} a month and Pilot + Calls is $${PRICE.calls}` : `It's $${PRICE.pilot} a month`} after ${f.trialDays} days.</p>
<p>Already signed up? <a href="/login">Sign in with Google</a></p></div>
${signupForm(token, error, values)}
</div></section>`;
  return sitePage(f, { path: "/start", title: `${error ? "Error: " : ""}Start your free trial | Profile Pilot`, description: `Try Profile Pilot free for ${f.trialDays} days. Review replies, job photos and your Google numbers, all by text.`, top: "canary", noindex: Boolean(error) }, body);
}

/** Public pages that aren't about selling: terms, privacy, "check your email", errors. */
export function plainPage(f: SiteFacts, path: string, title: string, description: string, body: Html, noindex = false): string {
  return sitePage(f, { path, title: `${title} | Profile Pilot`, description, top: "white", noindex }, html`<section class="band white page-top fill"><div class="wrap doc">${body}</div></section>`);
}

/** The answer to every sign-up, whether or not the number already has an account. */
export function checkEmailPage(f: SiteFacts): string {
  return plainPage(
    f,
    "/signup",
    "Check your email",
    "Your setup link is on its way.",
    html`<h1>Check your email</h1><p class="lead">We've emailed you a link to continue setting up Profile Pilot. It works once and expires after an hour.</p>
<p>If that mobile number already has a Profile Pilot account, the link goes to the email address on that account instead. Nothing arrived after a few minutes? Check your spam folder, or <a href="/start">sign up again</a>.</p>`,
    true,
  );
}

export function notFoundPage(f: SiteFacts): string {
  return plainPage(f, "/404", "Page not found", "That page doesn't exist.", html`<h1>Page not found</h1><p>That page isn't here, or it has moved.</p><a class="btn" href="/">Go to the home page</a>`, true);
}

function closing(f: SiteFacts): Html {
  return html`<section class="band canary closing"><div class="wrap"><h2>See what it writes for you.</h2><p>${f.trialDays} days free. Text CANCEL if it's not for you.</p><p class="cta"><a class="btn" href="/start">Start free trial</a></p></div></section>`;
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
  const paths = ["/", ...nav(f).map(([p]) => p), "/start", "/terms", "/privacy"];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.map((p) => `<url><loc>${esc(f.baseUrl + p)}</loc></url>`).join("\n")}\n</urlset>\n`;
}
