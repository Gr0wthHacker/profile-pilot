import { SIGNUP_SMS_DISCLOSURE } from "../legal.js";
import { Html, html } from "../views.js";
import { assetUrl } from "./assets.js";
import { PRICE, type SiteFacts, T, type Trade, YEARLY } from "./content.js";

/**
 * Pieces shared by several pages. The look comes from job paperwork: white, yellow and pink
 * copies, ruled lines and ballpoint blue.
 */

const STAR = "M10 1.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L10 14.9l-5.2 2.7 1-5.8L1.6 7.7l5.8-.8z";

export const stars = (n: number): Html =>
  html`<span class="stars" role="img" aria-label="${n} out of 5 stars">${[1, 2, 3, 4, 5].map((i) => html`<svg viewBox="0 0 20 20" class="${i <= n ? "on" : ""}" aria-hidden="true"><path d="${STAR}"/></svg>`)}</span>`;

export const tick = html`<svg class="tick" viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 10.8l4.2 4.2L16.8 5.2" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export const scene = (t: Pick<Trade, "scene" | "sceneAlt">): Html =>
  html`<img src="${assetUrl(`job-${t.scene}.svg`)}" alt="Example job photo: ${t.sceneAlt}" width="640" height="480" loading="lazy" decoding="async">`;

export const list = (items: Array<Html | string>): Html => html`<ul class="ticks">${items.map((i) => html`<li>${tick}<span>${i}</span></li>`)}</ul>`;

export const msg = (from: "in" | "out", body: Html | string): Html => html`<div class="msg ${from}"><span class="sr">${from === "in" ? "Profile Pilot: " : "You: "}</span>${body}</div>`;

/** The phone on the home page. Without JavaScript it shows one finished exchange; site.js turns it into the working demo. */
export function phone(t: Trade): Html {
  return html`<div class="phone" id="phone">
<div class="phone-top"><span class="avatar" aria-hidden="true">P</span><span><strong>Profile Pilot</strong><small>Text message</small></span></div>
<div class="thread" id="thread" role="log" aria-label="Example text conversation" tabindex="0">
<p class="stamp">Tuesday 2:14 PM</p>
${msg("in", T.review(t.first.stars, t.first.who, t.first.text, t.first.draft))}
${msg("out", "YES")}
${msg("in", T.posted(t.first.who))}
</div>
<div class="compose" id="compose" hidden>
<div class="chips" id="chips"></div>
<form id="say"><label class="sr" for="say-text">Your text</label><input id="say-text" type="text" autocomplete="off" maxlength="300" placeholder="Or type your own answer"><button type="submit">Send</button></form>
</div></div>`;
}

const earlier = (o: Trade["older"]): Html =>
  html`<article class="rev"><p class="who">${o.full} ${stars(5)}</p><p>${o.text}</p><div class="reply"><p class="who">Reply from the owner</p><p>${o.reply}</p></div></article>`;

export function listing(t: Trade): Html {
  return html`<section class="listing" id="listing" aria-label="What customers see on the example profile">
<p class="listing-tag">On your Google profile</p>
<h2 id="l-name">${t.business}</h2>
<p class="rate"><strong id="l-rating">${t.week.rating}</strong> ${stars(5)} <span id="l-total">${t.week.total} reviews</span></p>
<div id="l-items"><article class="rev"><p class="who">${t.first.full} ${stars(t.first.stars)}</p><p>${t.first.text}</p><div class="reply"><p class="who">Reply from the owner</p><p>${t.first.draft}</p></div></article>${earlier(t.older)}</div>
</section>`;
}

/** Everything the demo script needs, with the app's wording already filled in. "{t}" marks the visitor's own text. */
export function demoData(trades: Trade[], calls: boolean): Html {
  const review = (r: Trade["first"]) => ({
    who: r.who,
    full: r.full,
    stars: r.stars,
    text: r.text,
    draft: r.draft,
    own: r.own,
    prompt: T.review(r.stars, r.who, r.text, r.draft),
    posted: T.posted(r.who),
    readBack: T.readBack(r.who, "{t}"),
    notThat: T.notThat(r.draft),
  });
  const data = {
    skipped: T.skipped,
    idle: T.idle,
    trades: Object.fromEntries(
      trades.map((t) => [
        t.id,
        {
          business: t.business,
          rating: t.week.rating,
          total: t.week.total,
          older: t.older,
          reviews: [review(t.first), review(t.second)],
          photo: { src: assetUrl(`job-${t.scene}.svg`), alt: `Example job photo: ${t.sceneAlt}`, note: t.photoNote, caption: t.caption, posted: T.photo(t.caption) },
          week: T.week(t.week, calls),
          call: calls ? T.missed(t.call) : null,
        },
      ]),
    ),
  };
  return new Html(`<script type="application/json" id="demo-data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`);
}

// ---------- Prices ----------

const termed = (month: Html | string, year: Html | string): Html => html`<span class="m">${month}</span><span class="y">${year}</span>`;

const anyYearly = (f: SiteFacts) => f.pilotYearly || (f.calls && f.callsYearly);

/** Monthly / yearly switch. Radio buttons and CSS only, so it works without JavaScript. */
export function termSwitch(f: SiteFacts): Html {
  if (!anyYearly(f)) return html``;
  return html`<fieldset class="term"><legend class="sr">Show prices</legend>
<input type="radio" name="term" id="term-m" checked><label for="term-m">Monthly</label>
<input type="radio" name="term" id="term-y"><label for="term-y">Yearly, two months free</label></fieldset>`;
}

/** A plan as an invoice. */
export function planCard(f: SiteFacts, plan: "pilot" | "calls"): Html {
  const yearly = plan === "calls" ? f.callsYearly : f.pilotYearly;
  const lines: string[] =
    plan === "pilot"
      ? ["Review replies, posted on your YES", "Drafts in your own voice", "Job photos posted with a caption", "Monday report by text and email", "Email copy of every text we send you"]
      : ["Everything in Pilot", "Your own missed-call line", "Callers answer three short questions", "Name, job and urgency texted to you", "Missed calls listed in your Monday report"];
  const month = `$${PRICE[plan]}`;
  const year = `$${YEARLY[plan]}`;
  return html`<article class="invoice ${plan}">
<h3>${plan === "pilot" ? "Pilot" : "Pilot + Calls"}</h3>
<p class="for">${plan === "pilot" ? "Reviews, photos and your weekly numbers." : "For owners who can't always pick up."}</p>
<p class="price">${termed(html`<strong>${month}</strong> a month`, yearly ? html`<strong>${year}</strong> a year` : html`<strong>${month}</strong> a month`)}</p>
<ul class="lines">${lines.map((l) => html`<li>${tick}<span>${l}</span></li>`)}</ul>
<dl class="due"><div><dt>Due today</dt><dd>$0</dd></div><div><dt>After ${f.trialDays} days</dt><dd>${termed(month, yearly ? year : month)}</dd></div></dl>
${!yearly && anyYearly(f) ? html`<p class="only y">This plan is billed monthly only.</p>` : ""}
<a class="btn" href="/start">Start free trial</a>
</article>`;
}

export function plans(f: SiteFacts): Html {
  return html`<div class="plans">${termSwitch(f)}<div class="invoices${f.calls ? "" : " one"}">${planCard(f, "pilot")}${f.calls ? planCard(f, "calls") : ""}</div></div>`;
}

// ---------- Sign-up ----------

export type FormValues = Record<string, string | undefined>;

export function signupForm(token: string, error?: string, values: FormValues = {}): Html {
  return html`<form class="ticket" method="post" action="/signup" id="signup">
<input type="hidden" name="form_token" value="${token}">
<input type="hidden" name="timezone" id="tz">
${error ? html`<p class="error" role="alert">${error}</p>` : ""}
<div class="field"><label for="owner_name">Your name</label><input id="owner_name" name="owner_name" type="text" autocomplete="name" required value="${values.owner_name ?? ""}"></div>
<div class="field"><label for="business_name">Business name</label><input id="business_name" name="business_name" type="text" autocomplete="organization" value="${values.business_name ?? ""}"></div>
<div class="field"><label for="mobile">Mobile number</label><input id="mobile" name="mobile" type="tel" inputmode="tel" autocomplete="tel" required aria-describedby="mobile-h" value="${values.mobile ?? ""}"><small id="mobile-h">US numbers only. This is the phone we text.</small></div>
<div class="field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required aria-describedby="email-h" value="${values.email ?? ""}"><small id="email-h">Your setup link goes here, and so does a copy of every text.</small></div>
<button class="btn" type="submit">Start free trial</button>
<p class="fine">You add a card on a later step. Cancel any time by texting CANCEL.</p>
<p class="fine">${SIGNUP_SMS_DISCLOSURE} See our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.</p>
</form>`;
}
