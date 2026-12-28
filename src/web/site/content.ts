import { PLAN_PRICE, PLAN_YEARLY_PRICE } from "../../services/billing.js";

/**
 * Every fact and sample the marketing pages use, in one place. The texts in the demo use the
 * app's own wording (test/site.test.ts checks them against the services), and everything about a
 * business, a customer or a number here is made up and marked as an example on the page.
 */

/** What the site may say, from the running configuration. */
export type SiteFacts = {
  /** Pilot + Calls is on sale (CALLS_TIER_ENABLED). When it isn't, the site doesn't mention it. */
  calls: boolean;
  pilotYearly: boolean;
  callsYearly: boolean;
  trialDays: number;
  retentionDays: number;
  callRetentionDays: number;
  /** Hours of answered calls in a month after which a line takes no more messages (CALLS_MINUTES_MAX). */
  callHoursMax: number;
  approvalHours: number;
  stopGraceDays: number;
  summaryHour: string;
  supportEmail: string;
  baseUrl: string;
  /** Days a lapsed subscription can be restarted before the account closes. */
  billingGraceDays: number;
  /** Years that consent records outlive the account. */
  consentYears: number;
  /** Encrypted copies of the database are kept this long. Unset while none are made. */
  copyDays?: number;
  /** Stripe Tax is on, so prices are before sales tax. */
  salesTax: boolean;
  /** What happens to money already paid when someone leaves, in one or two sentences. */
  refundPolicy: string;
  /** Someone who never finishes setup has their trial cancelled instead of being charged. */
  unfinishedCancelled: boolean;
  /** "We answer within one business day." Shown beside the support address. */
  supportHours: string;
  /** "December 26, 2026": when the terms and privacy pages took effect. */
  legalDate: string;
  /** Sign-up asks for an invite code (the beta, or a pause in new sign-ups). */
  inviteOnly?: boolean;
  /** This visitor came with a personal invite: the form carries its token, and trialDays is what it promises. */
  invited?: { token: string; name?: string };
  companyName?: string;
  companyAddress?: string;
};

export const PRICE = PLAN_PRICE;
export const YEARLY = PLAN_YEARLY_PRICE;

export type SceneName = "heater" | "condenser" | "panel" | "roof" | "patio";

export type Trade = {
  id: string;
  label: string;
  business: string;
  owner: string;
  scene: SceneName;
  /** Alt text for the example photo. */
  sceneAlt: string;
  first: { who: string; full: string; stars: number; text: string; draft: string; own: string };
  second: { who: string; full: string; stars: number; text: string; draft: string; own: string };
  /** An earlier review, already answered, so the example profile isn't empty. */
  older: { full: string; text: string; reply: string };
  photoNote: string;
  caption: string;
  week: { calls: [number, string]; clicks: [number, string]; directions: [number, string]; reviews: number; rating: string; total: number; replies: number; photos: number; missed: number; left: number };
  call: { name: string; phone: string; summary: string; urgent: boolean; job: string; urgency: string };
};

export const TRADES: Trade[] = [
  {
    id: "plumbing",
    label: "Plumbing",
    business: "Rivera Plumbing",
    owner: "Maria",
    scene: "heater",
    sceneAlt: "a new tankless water heater on a garage wall, with copper pipes running down to the shutoff valves",
    first: {
      who: "Sam C.",
      full: "Sam Carter",
      stars: 5,
      text: "Fixed our burst pipe on a Sunday. Fast and fair.",
      draft: "Thanks so much, Sam! A burst pipe on a Sunday is no fun, and we're glad we could get it fixed for you. -\u00a0Maria",
      own: "Thanks Sam! Glad you caught it early. Call us any time.",
    },
    second: {
      who: "Dana L.",
      full: "Dana Lee",
      stars: 3,
      text: "Good work but arrived an hour late.",
      draft: "Dana, thank you for the honest feedback. I'd like to hear more about the wait. Please give us a call. -\u00a0Maria",
      own: "Thanks Dana, sorry about the wait. We've changed how we schedule Sunday calls.",
    },
    older: { full: "Beth Marsh", text: "Kind, quick, and cleaned up after. Our dogs loved Maria too.", reply: "Thank you so much, Beth! It was a pleasure meeting you and the dogs. -\u00a0Maria" },
    photoNote: "new tankless heater in a garage",
    caption: "We put in a new tankless water heater on this garage wall, with fresh copper lines down to the shutoffs.",
    week: { calls: [21, "up 7"], clicks: [28, "same as the week before"], directions: [4, "up 1"], reviews: 2, rating: "4.8", total: 64, replies: 2, photos: 1, missed: 3, left: 2 },
    call: { name: "Luis Ortega", phone: "(512) 555-0187", summary: "Burst pipe under the kitchen sink at 12 Oak St, water leaking now.", urgent: true, job: "Burst pipe under the kitchen sink, 12 Oak Street", urgency: "It's leaking right now" },
  },
  {
    id: "hvac",
    label: "Heating and air",
    business: "Northside Heating & Air",
    owner: "Ray",
    scene: "condenser",
    sceneAlt: "a new air conditioning condenser on a concrete pad beside a house",
    first: {
      who: "Priya N.",
      full: "Priya Nair",
      stars: 5,
      text: "AC died in the middle of a heat wave. Ray had it cold again the same afternoon.",
      draft: "Appreciate it, Priya. No one should sit through a heat wave without AC. Stay cool. -\u00a0Ray",
      own: "Thanks Priya. Swap that filter every couple of months and she'll run fine.",
    },
    second: {
      who: "Tom B.",
      full: "Tom Becker",
      stars: 2,
      text: "Quote came in higher than I expected.",
      draft: "Tom, thanks for telling us. I'd like to go over the quote with you line by line. Give us a call when it suits you. -\u00a0Ray",
      own: "Tom, that's fair to ask about. Call me and I'll walk you through every line of it.",
    },
    older: { full: "Lisa Ford", text: "Tune-up took half an hour and he showed me how to swap the filter.", reply: "Thanks Lisa. Call any time. -\u00a0Ray" },
    photoNote: "new 3 ton condenser, side yard",
    caption: "New 3-ton condenser, set level on its own pad in the side yard and ready to run.",
    week: { calls: [34, "up 9"], clicks: [41, "up 6"], directions: [7, "down 2"], reviews: 2, rating: "4.7", total: 118, replies: 2, photos: 1, missed: 5, left: 4 },
    call: { name: "Grace Kim", phone: "(614) 555-0133", summary: "No heat since this morning at 48 Birch Ln, two small kids in the house.", urgent: true, job: "No heat since this morning, 48 Birch Lane", urgency: "Today if you can, we have two little kids" },
  },
  {
    id: "electrical",
    label: "Electrical",
    business: "Brightline Electric",
    owner: "Andre",
    scene: "panel",
    sceneAlt: "an open electrical panel with two neat rows of breakers",
    first: {
      who: "Helen W.",
      full: "Helen Wu",
      stars: 5,
      text: "Replaced our old panel. Tidy, on time, and explained everything.",
      draft: "Thank you, Helen! We're happy the new panel is in and that it all made sense. Enjoy it. -\u00a0Andre",
      own: "Thanks Helen! Call if you ever want that EV charger put in.",
    },
    second: {
      who: "Marcus J.",
      full: "Marcus James",
      stars: 3,
      text: "Work is fine, took two visits to finish.",
      draft: "Marcus, thanks for the feedback. I'd be glad to talk through how the two visits went. Please give us a call. -\u00a0Andre",
      own: "Fair point, Marcus. The part was on back order, and I should have told you sooner.",
    },
    older: { full: "Omar Diaz", text: "Put in six recessed lights and left no mess.", reply: "Thanks, Omar! Enjoy the new lights. -\u00a0Andre" },
    photoNote: "200 amp panel swap, all labeled",
    caption: "We swapped in a new 200 amp panel, with every breaker labeled so it's easy to find the right one.",
    week: { calls: [17, "up 3"], clicks: [22, "up 5"], directions: [2, "same as the week before"], reviews: 2, rating: "4.9", total: 47, replies: 2, photos: 1, missed: 2, left: 1 },
    call: { name: "Joan Pratt", phone: "(303) 555-0119", summary: "Half the outlets in the kitchen stopped working at 9 Elm Ct, wants someone this week.", urgent: false, job: "Half the kitchen outlets stopped working, 9 Elm Court", urgency: "Some time this week" },
  },
  {
    id: "roofing",
    label: "Roofing",
    business: "Summit Roofing Co.",
    owner: "Kate",
    scene: "roof",
    sceneAlt: "a house with a newly shingled roof and a ladder against the gutter",
    first: {
      who: "Bill A.",
      full: "Bill Adams",
      stars: 5,
      text: "New roof in two days and not one nail left in the driveway.",
      draft: "Thank you, Bill! Two days and a clean driveway is how we like to leave a job. -\u00a0Kate",
      own: "Thanks Bill! We run the magnet over the driveway twice. Enjoy the new roof.",
    },
    second: {
      who: "Rosa M.",
      full: "Rosa Mendez",
      stars: 3,
      text: "Roof looks great but the crew started really early.",
      draft: "Rosa, thank you, and I appreciate you being straight with us. I'd like to hear more about the early start. Please give us a call. -\u00a0Kate",
      own: "Rosa, you're right about the early start. We'll check with neighbors on timing next time.",
    },
    older: { full: "Carol Shaw", text: "Found the leak in ten minutes and fixed it the same day.", reply: "Thank you, Carol! Glad you're dry again. -\u00a0Kate" },
    photoNote: "finished today, charcoal shingles",
    caption: "Finished today: a full new roof in charcoal shingles, with clean lines right down to the gutters.",
    week: { calls: [12, "up 4"], clicks: [36, "up 11"], directions: [3, "up 1"], reviews: 2, rating: "4.8", total: 82, replies: 2, photos: 1, missed: 4, left: 3 },
    call: { name: "Pete Nolan", phone: "(918) 555-0164", summary: "Leak over the back bedroom at 230 Hill Rd after last night's storm.", urgent: true, job: "Leak over the back bedroom after the storm, 230 Hill Road", urgency: "It's dripping, so as soon as you can" },
  },
  {
    id: "landscaping",
    label: "Landscaping",
    business: "Green Acre Landscapes",
    owner: "Jo",
    scene: "patio",
    sceneAlt: "a new paver patio with planting beds and a young tree",
    first: {
      who: "Nina F.",
      full: "Nina Foster",
      stars: 5,
      text: "Our backyard finally looks like a backyard. The patio is perfect.",
      draft: "Nina, thank you! We're so happy you love the patio. Enjoy the evenings out there. -\u00a0Jo",
      own: "Thanks Nina! Water the new beds every other day for the first two weeks.",
    },
    second: {
      who: "Greg S.",
      full: "Greg Stone",
      stars: 3,
      text: "Nice patio, but they left some dirt on the walkway.",
      draft: "Greg, thanks for letting us know. I'd like to put that right. Please give us a call. -\u00a0Jo",
      own: "Thanks Greg. We'll come by and wash that walkway down.",
    },
    older: { full: "Dee Marsh", text: "They saved our sad front yard.", reply: "Thank you, Dee! It was a fun one. -\u00a0Jo" },
    photoNote: "paver patio and beds, done",
    caption: "Paver patio and new planting beds, all done and ready to sit out on.",
    week: { calls: [9, "up 2"], clicks: [31, "up 8"], directions: [5, "up 2"], reviews: 2, rating: "4.9", total: 39, replies: 2, photos: 1, missed: 2, left: 2 },
    call: { name: "Amy Tran", phone: "(971) 555-0142", summary: "Wants a quote for a retaining wall at 77 Cedar Ave, no rush.", urgent: false, job: "Quote for a retaining wall, 77 Cedar Avenue", urgency: "No rush" },
  },
];

// ---------- The texts the app sends, filled in for the demo ----------

export const T = {
  review: (stars: number, who: string, text: string, draft: string) =>
    `New ${stars}-star review from ${who}: "${text}"\n\nDraft reply: "${draft}"\n\nReply YES to post it, SKIP to skip, or text your own reply.`,
  posted: (who: string) => `Posted your reply to ${who}'s review on Google. It usually shows within 10 minutes.`,
  skipped: "OK, skipped. That review won't get a reply from us.",
  readBack: (who: string, t: string) => `I'll post this as your reply to ${who}: "${t}"\n\nReply YES to post it, NO to keep the original draft, or text a different reply.`,
  notThat: (draft: string) => `OK, I won't post that. Reply YES to post this draft instead: "${draft}"\n\nOr reply SKIP to skip the review, or text a different reply.`,
  photo: (caption: string) => `Posted your photo to Google with this caption: "${caption}"`,
  reaction: "Reactions don't come through as a reply. Text YES to post the draft, SKIP to skip, or text your own reply.",
  short: "Reply YES to post the draft, SKIP to skip, or text the reply you'd like posted.",
  help: (f: Pick<SiteFacts, "baseUrl" | "supportEmail">) =>
    `Profile Pilot posts your Google review replies and job photos. Reply YES to approve a draft, SKIP to skip it. Text a photo to post it, "closed Dec 25" to change hours, or LINK for your review link. Account: ${f.baseUrl}/history. Help: ${f.supportEmail}. Reply STOP to cancel.`,
  autoOn: "Auto-replies are on: 4 and 5 star reviews with no written comment get a short thank-you straight away, and I'll text you what was posted. Everything else still waits for your YES. Text AUTO OFF to stop.",
  autoOff: "Auto-replies are off. Every review reply will wait for your YES. Text AUTO ON to turn them back on.",
  /** "{d}" is the closing date. */
  stopped: "Profile Pilot: you're unsubscribed and won't get more texts. Your account will be cancelled and our access to your Google profile removed on {d}. Changed your mind? Reply START before then.",
  started: "Profile Pilot: you're back on. Your account stays open and review drafts will come here again. Reply HELP for help, STOP to cancel.",
  idle: "Nothing is waiting on you right now. Text me a job photo and I'll post it to Google, and new review drafts will come here. Reply HELP for more.",
  /** LINK: the first of the two texts it brings. */
  link: (f: Pick<SiteFacts, "baseUrl">) =>
    `Your Google review link: https://g.page/r/example/review\n\nThe other text is one to forward to customers. Ask everyone, and offer nothing for a review: Google doesn't allow it.\n\nQR code to print: ${f.baseUrl}/card`,
  linkForward: (owner: string, business: string) => `Hi, it's ${owner} from ${business}. Thanks for having us out. Would you leave us an honest Google review? https://g.page/r/example/review`,
  /** A closed day. "{day}" is like "Friday, Dec 25", "{short}" like "Dec 25". */
  hoursAsk: "Closed {day}. Post this to Google? Reply YES, or NO to leave your hours as they are.",
  hoursDraft: " We'll come back to your review draft after.",
  hoursDone: "Sent to Google: closed {day}. It usually shows within 10 minutes. To undo it, text: open {short}.",
  hoursKept: "OK, your hours on Google stay as they are.",
  hoursNext: (who: string) => `\n\nThe reply to ${who}'s review is still waiting. Reply YES to post that one, or SKIP.`,
  autoReply: (reply: string, who: string, stars: number) => `Auto-reply: posted "${reply}" on ${who}'s ${stars}-star review (stars only, no comment). Text AUTO OFF to stop auto-replies.`,
  missed: (c: Trade["call"]) => `${c.urgent ? "URGENT. " : ""}Missed call from ${c.name}, ${c.phone}: ${c.summary}\n\nCall back: ${c.phone}`,
  week: (w: Trade["week"], calls: boolean) =>
    [
      "Your Google week, Dec 3 to Dec 9:",
      `Call taps: ${w.calls[0]} (${w.calls[1]})`,
      ...(calls ? [`Missed calls we caught (last 7 days): ${w.missed}, ${w.left} left a message`] : []),
      `Website clicks: ${w.clicks[0]} (${w.clicks[1]})`,
      `Directions: ${w.directions[0]} (${w.directions[1]})`,
      "",
      `Last 7 days: ${w.reviews} new ${w.reviews === 1 ? "review" : "reviews"}, ${w.replies} ${w.replies === 1 ? "reply" : "replies"} and ${w.photos} ${w.photos === 1 ? "photo" : "photos"} posted`,
      `Your rating: ${w.rating} stars from ${w.total} reviews`,
    ].join("\n"),
};

// ---------- Questions ----------

export type Faq = { id: string; q: string; a: string[]; home?: boolean };
export type FaqGroup = { id: string; title: string; items: Faq[] };

const money = (n: number) => `$${n}`;

export function faqs(f: SiteFacts): FaqGroup[] {
  const yearly = f.pilotYearly ? ` or ${money(YEARLY.pilot)} a year` : "";
  const groups: FaqGroup[] = [
    {
      id: "q-basics",
      title: "The basics",
      items: [
        {
          id: "q-allowed",
          q: "Does Google allow this?",
          home: true,
          a: [
            "Yes, with your permission. Google has an official way for owners to let a service manage their profile. You approve it on Google's own sign-in page, and we never see your Google password.",
            "Google's rules say a service needs your OK before it answers a review for you. That's what your YES is for. You can take our access away any time in your Google account.",
          ],
        },
        {
          id: "q-app",
          q: "Do I have to install an app?",
          a: ["No. Everything day to day happens in your normal text messages. There's a small website for signing up, seeing what was posted and managing your card, and that's all."],
        },
        {
          id: "q-need",
          q: "What do I need to start?",
          a: [
            "A Google Business Profile that Google has verified, the Google account that owns or manages it, a US mobile number and a card for the trial.",
            ...(f.inviteOnly ? [`Sign-up is by invitation for now, so you also need an invite code. To ask for one, write to ${f.supportEmail}.`] : []),
            "If you don't have a profile yet, set one up and verify it with Google first. It's free, and you don't need us for that part.",
          ],
        },
        {
          id: "q-trades",
          q: "Is it only for trades?",
          a: ["It's written for people who work with their hands and can't sit at a desk: plumbing, heating and air, electrical, roofing, landscaping and similar. If you have a Google Business Profile and customers who leave reviews, it works the same way."],
        },
        {
          id: "q-google",
          q: "Are you part of Google?",
          a: ["No. Google Business Profile is a free service from Google. Profile Pilot is an independent service and isn't affiliated with or endorsed by Google. You're paying us to keep the profile looked after, not for the profile itself."],
        },
        {
          id: "q-else",
          home: true,
          q: "Do you change anything else on my profile?",
          a: [
            "Only your hours, and only when you ask. Text \"closed Dec 25\" and we read it back. Nothing changes until you answer YES. Before a holiday we may ask if you're closed.",
            "We don't touch your services, phone number or address. We do look at your profile once a day. If the name, phone number, website, category or hours have changed, or Google has taken the profile down, we text you what's different. We never change it back ourselves.",
          ],
        },
        {
          id: "q-manager",
          q: "Someone else already looks after my profile. Can I still use this?",
          a: ["Yes, if your own Google account is an owner or manager of the profile. They keep their access. If they've already answered a review, we leave it alone. You'd both be watching the same reviews, so tell them first."],
        },
        {
          id: "q-many",
          q: "I have more than one location. Can you run them all?",
          a: ["Not yet. Each account runs one business profile, and needs its own Google sign-in and mobile number."],
        },
        {
          id: "q-new-phone",
          q: "What if I get a new phone number?",
          a: ["Sign in on the website, with a link we email you or with Google, and move your account to the new number. It takes over once you reply YES from the new phone. This works even if the old phone is lost."],
        },
      ],
    },
    {
      id: "q-reviews",
      title: "Review replies",
      items: [
        {
          id: "q-approve",
          q: "Will anything go on my profile that I haven't seen?",
          home: true,
          a: [
            "No reply to a written review goes up until you answer YES. If you text your own wording, we read it back and wait for a YES on that too.",
            "Two things do go up first, and we text you right after. A photo you send is posted with a caption we write. And if you turn on auto-replies, 4 and 5 star reviews with no written comment get a short thank-you.",
          ],
        },
        {
          id: "q-ai",
          q: "Who writes the replies?",
          home: true,
          a: [
            "An AI model writes the draft. First it reads up to 10 of your latest replies on your profile, to pick up how you talk and how you sign off. You decide what gets posted.",
            "Never answered a review before? The first drafts are plain and polite. Once a few replies are up, it follows how those sound.",
            "It's told never to make up job details, prices, offers or promises. We take out links, email addresses and phone numbers before you see the draft.",
          ],
        },
        {
          id: "q-bad",
          q: "What about a bad review?",
          a: ["It waits for you, like every written review. The AI is told to stay calm, not argue, not admit fault, and ask the customer to get in touch. You can post the draft, write your own, or skip it."],
        },
        {
          id: "q-language",
          q: "What if a review is in Spanish?",
          a: ["You get the review in English, a reply written in Spanish, and what that reply says in English. YES posts the Spanish one. It works the same way for other languages."],
        },
        {
          id: "q-ignore",
          q: "What if I'm on a job and don't answer?",
          home: true,
          a: [`That's fine. A draft waits ${f.approvalHours} hours. After that we drop it and nothing is posted. You can still reply yourself in the Google Maps app.`],
        },
        {
          id: "q-late",
          q: "Will you text me at 2 in the morning?",
          a: [`Not with a draft. Those come between 8 AM and 9 PM your time. A review that arrives at night waits for the morning, and the ${f.approvalHours} hours start then.`, `At night you only hear from us ${f.calls ? "about a missed call, or " : ""}when you've just texted us yourself. The rest waits for 8 AM.`],
        },
        {
          id: "q-reject",
          q: "Can Google reject a reply?",
          a: ["It can, and Google may take up to 30 days to decide. Most replies show within about 10 minutes. We keep checking, and if yours is rejected we text you and ask for new wording."],
        },
        {
          id: "q-old",
          q: "Can you answer my old reviews too?",
          a: ["During setup you get a draft for your newest unanswered review, and you can post it with YES. After that we handle new reviews as they come in.", "If at least three from the past year have no reply, we ask once whether you'd like to go through them. Text CATCHUP and you get drafts for those, up to three a day."],
        },
        {
          id: "q-ask",
          home: true,
          q: "Do you ask my customers for reviews?",
          a: ["No. We never text, email or call your customers. We only ever text you.", "If you'd like to ask them yourself, text LINK. You get your Google review link, a message to forward and a QR code to print."],
        },
      ],
    },
    {
      id: "q-photos",
      title: "Job photos and the Monday report",
      items: [
        {
          id: "q-photo",
          q: "What happens when I text a photo?",
          a: [
            "It goes into your profile's photos and up as a post with a Call button, with a short caption written from the picture and whatever you said about it. You get the caption back by text, and a link to the post when Google gives us one.",
            "The photo goes up without waiting for a YES, because sending it is the yes. So only text pictures you're happy to have in public. If a caption isn't right, you can change the post in Google. If Google turns a post down, we text you.",
          ],
        },
        {
          id: "q-photo-size",
          q: "What kind of photos work?",
          a: ["JPG or PNG, up to 5 MB and at least 250 pixels on each side. Those are Google's limits. If a picture doesn't fit, or looks like it shows a document or someone's details, we tell you why and it isn't posted. If you attach several to one text, up to ten, they all go in your photos and the first gets the post. We can't post videos."],
        },
        {
          id: "q-monday",
          q: "What's in the Monday report?",
          a: ["How many people tapped Call on your profile, clicked through to your website and asked for directions, each compared with the week before, plus new reviews and your rating. Google's numbers run a few days behind, so each report covers the seven days up to the Wednesday before."],
        },
      ],
    },
    ...(f.calls
      ? [
          {
            id: "q-calls",
            title: "Missed calls",
            items: [
              {
                id: "q-already",
                q: "My phone already shows missed calls. What's different?",
                home: true,
                a: ["Your phone shows a number. We ask the caller's name, what they need and where, and how urgent it is, and text you the answers. You can see which one is the burst pipe before you call anyone back. If they hang up without talking, you still get their number, unless it's hidden."],
              },
              {
                id: "q-number",
                q: "Do I have to change my phone number?",
                home: true,
                a: ["No. Customers keep calling the number they have. You dial one to three short codes, once. After that, calls you miss go to your Profile Pilot line instead of your voicemail. It works for calls to a mobile phone, not a landline or an office phone system."],
              },
              {
                id: "q-caller",
                q: "What does the caller hear?",
                a: ["A computer voice gives your business name, says the call is recorded and asks three things: their name, what they need done and where, and how urgent it is. It ends by saying you'll get back to them soon. We never text or call them, so that part is yours."],
              },
              {
                id: "q-carrier",
                q: "Does it work with my phone company?",
                a: ["AT&T, T-Mobile, Verizon and the brands that run on them can forward missed calls, and your setup page shows the codes for yours. On Verizon and the brands that use its network, calls while your phone is off or has no signal still go to your carrier's voicemail. Google Fi can't forward only the calls you miss, and some Boost phones can't either, so ask Boost first. Run the test call during your trial."],
              },
              {
                id: "q-recordings",
                q: "How long are recordings kept?",
                a: [`${f.callRetentionDays} days. Then we delete the recording, the words and the caller's name. We keep the number, the time and how urgent it was. The emails we sent you stay in your inbox.`],
              },
            ],
          },
        ]
      : []),
    {
      id: "q-billing",
      title: "Price and leaving",
      items: [
        {
          id: "q-cost",
          q: "What does it cost?",
          a: [
            `Pilot is ${money(PRICE.pilot)} a month${yearly}.${f.calls ? ` Pilot + Calls is ${money(PRICE.calls)} a month${f.callsYearly ? ` or ${money(YEARLY.calls)} a year` : ""}.` : ""} The first ${f.trialDays} days are free. After that your plan renews until you cancel. ${f.salesTax ? "Sales tax is added where it applies. " : ""}Your phone company's normal message rates apply.`,
          ],
        },
        {
          id: "q-card",
          q: "Why do you need a card for a free trial?",
          a: [`It lets the service carry on without a gap if you like it, and it helps stop fake sign-ups. You aren't charged for the first ${f.trialDays} days. The trial starts when you add the card, so finish setting up soon after.${f.unfinishedCancelled ? " If you never finish, we cancel the trial and don't charge you." : ""} We ${f.trialDays >= 8 ? "email you a week before it ends and " : ""}text you two days before${f.trialDays >= 8 ? "" : " it ends"}, with the date and the price.`],
        },
        ...(f.calls || f.pilotYearly
          ? [
              {
                id: "q-switch",
                q: `Can I change ${f.calls ? "plans" : "between monthly and yearly"} later?`,
                a: [`Yes. Sign in and open Manage billing, or write to ${f.supportEmail} and we'll help.${f.calls ? " If you go down to Pilot, we text you the code that turns call forwarding off." : ""}`],
              },
            ]
          : []),
        {
          id: "q-cancel",
          q: "How do I cancel?",
          home: true,
          a: [
            `Text CANCEL or STOP, or use the cancel button on the website. By text, we stop texting and posting at once. The account closes ${f.stopGraceDays} days later, or just before your next charge if that's sooner. Text START before then to keep it.`,
            "On the website it closes right away. Either way the service stops then, even if you've paid for more time. To keep it until the end of what you've paid for, sign in, open Manage billing and cancel there instead.",
            "Replies and photos already on Google stay there. They're yours.",
          ],
        },
        {
          id: "q-refund",
          q: "Can I get my money back?",
          home: true,
          a: [f.refundPolicy],
        },
        {
          id: "q-data",
          q: "What happens to my data?",
          a: [
            `We delete our copy of each review after ${f.retentionDays} days. When you leave, we remove our access to your Google profile and delete your stored photos, review text and drafts. Your Google sign-in is stored encrypted, and we don't sell your data.`,
            `After you leave we keep your name, business name, contact details and the record of your permissions for ${f.consentYears} years, plus a scrambled record that you've had a trial. Then we delete those too. While you're with us you can download a copy of your data on your account page.`,
          ],
        },
        {
          id: "q-trial-twice",
          q: "Can I have a second trial?",
          a: ["No. It's one trial per person and business."],
        },
      ],
    },
  ];
  return groups;
}
