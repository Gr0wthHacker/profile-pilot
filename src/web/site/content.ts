import { PLAN_PRICE, PLAN_YEARLY_PRICE } from "../../services/billing.js";

/**
 * Every fact and sample the marketing pages use, in one place. The texts in the demo use the
 * app's own wording (test/site.test.ts compares them with the services), and everything about a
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
  approvalHours: number;
  stopGraceDays: number;
  summaryHour: string;
  supportEmail: string;
  baseUrl: string;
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
      draft: "Thanks so much, Sam! A burst pipe on a Sunday is no fun, and we're glad we could get it fixed for you. - Maria",
      own: "Thanks Sam! Glad you caught it early. Call us any time.",
    },
    second: {
      who: "Dana L.",
      full: "Dana Lee",
      stars: 3,
      text: "Good work but arrived an hour late.",
      draft: "Dana, thank you for the honest feedback. I'd like to hear more about the wait. Please give us a call. - Maria",
      own: "Thanks Dana, sorry about the wait. We've changed how we schedule Sunday calls.",
    },
    older: { full: "Beth Marsh", text: "Kind, quick, and cleaned up after. Our dogs loved Maria too.", reply: "Thank you so much, Beth! It was a pleasure meeting you and the dogs. - Maria" },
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
      draft: "Appreciate it, Priya. No one should sit through a heat wave without AC. Stay cool. - Ray",
      own: "Thanks Priya. Swap that filter every couple of months and she'll run fine.",
    },
    second: {
      who: "Tom B.",
      full: "Tom Becker",
      stars: 2,
      text: "Quote came in higher than I expected.",
      draft: "Tom, thanks for telling us. I'd like to go over the quote with you line by line. Give us a call when it suits you. - Ray",
      own: "Tom, that's fair to ask about. Call me and I'll walk you through every line of it.",
    },
    older: { full: "Lisa Ford", text: "Tune-up took half an hour and he showed me how to swap the filter.", reply: "Thanks Lisa. Call any time. - Ray" },
    photoNote: "new 3 ton condenser, side yard",
    caption: "New 3-ton condenser, set level on its own pad in the side yard and ready to run.",
    week: { calls: [34, "up 9"], clicks: [41, "up 6"], directions: [7, "down 2"], reviews: 3, rating: "4.7", total: 118, replies: 3, photos: 2, missed: 5, left: 4 },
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
      draft: "Thank you, Helen! We're happy the new panel is in and that it all made sense. Enjoy it. - Andre",
      own: "Thanks Helen! Call if you ever want that EV charger put in.",
    },
    second: {
      who: "Marcus J.",
      full: "Marcus James",
      stars: 3,
      text: "Work is fine, took two visits to finish.",
      draft: "Marcus, thanks for the feedback. I'd be glad to talk through how the two visits went. Please give us a call. - Andre",
      own: "Fair point, Marcus. The part was on back order, and I should have told you sooner.",
    },
    older: { full: "Omar Diaz", text: "Put in six recessed lights and left no mess.", reply: "Thanks, Omar! Enjoy the new lights. - Andre" },
    photoNote: "200 amp panel swap, all labeled",
    caption: "We swapped in a new 200 amp panel, with every breaker labeled so it's easy to find the right one.",
    week: { calls: [17, "up 3"], clicks: [22, "up 5"], directions: [2, "same as the week before"], reviews: 1, rating: "4.9", total: 47, replies: 1, photos: 1, missed: 2, left: 1 },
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
      draft: "Thank you, Bill! Two days and a clean driveway is how we like to leave a job. - Kate",
      own: "Thanks Bill! We run the magnet over the driveway twice. Enjoy the new roof.",
    },
    second: {
      who: "Rosa M.",
      full: "Rosa Mendez",
      stars: 3,
      text: "Roof looks great but the crew started really early.",
      draft: "Rosa, thank you, and I appreciate you being straight with us. I'd like to hear more about the early start. Please give us a call. - Kate",
      own: "Rosa, you're right about the early start. We'll check with neighbors on timing next time.",
    },
    older: { full: "Carol Shaw", text: "Found the leak in ten minutes and fixed it the same day.", reply: "Thank you, Carol! Glad you're dry again. - Kate" },
    photoNote: "finished today, charcoal shingles",
    caption: "Finished today: a full new roof in charcoal shingles, with clean lines right down to the gutters.",
    week: { calls: [12, "up 4"], clicks: [36, "up 11"], directions: [3, "up 1"], reviews: 1, rating: "4.8", total: 82, replies: 1, photos: 2, missed: 4, left: 3 },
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
      draft: "Nina, thank you! We're so happy you love the patio. Enjoy the evenings out there. - Jo",
      own: "Thanks Nina! Water the new beds every other day for the first two weeks.",
    },
    second: {
      who: "Greg S.",
      full: "Greg Stone",
      stars: 3,
      text: "Nice patio, but they left some dirt on the walkway.",
      draft: "Greg, thanks for letting us know. I'd like to put that right. Please give us a call. - Jo",
      own: "Thanks Greg. We'll come by and wash that walkway down.",
    },
    older: { full: "Dee Marsh", text: "They saved our sad front yard.", reply: "Thank you, Dee! It was a fun one. - Jo" },
    photoNote: "paver patio and beds, done",
    caption: "Paver patio and new planting beds, all done. We finished the edges by hand.",
    week: { calls: [9, "up 2"], clicks: [31, "up 8"], directions: [5, "up 2"], reviews: 2, rating: "4.9", total: 39, replies: 2, photos: 3, missed: 2, left: 2 },
    call: { name: "Amy Tran", phone: "(971) 555-0142", summary: "Wants a quote for a retaining wall at 77 Cedar Ave, no rush.", urgent: false, job: "Quote for a retaining wall, 77 Cedar Avenue", urgency: "No rush" },
  },
];

// ---------- The texts the app sends, filled in for the demo ----------

export const T = {
  review: (stars: number, who: string, text: string, draft: string) =>
    `New ${stars}-star review from ${who}: "${text}"\n\nDraft reply: "${draft}"\n\nReply YES to post it, SKIP to skip, or text your own reply.`,
  posted: (who: string) => `Posted your reply to ${who}'s review on Google.`,
  skipped: "OK, skipped. That review won't get a reply from us.",
  readBack: (who: string, t: string) => `I'll post this as your reply to ${who}: "${t}"\n\nReply YES to post it, NO to keep the original draft, or text a different reply.`,
  notThat: (draft: string) => `OK, I won't post that. Reply YES to post this draft instead: "${draft}"\n\nOr reply SKIP to skip the review, or text a different reply.`,
  photo: (caption: string) => `Posted your photo to Google with this caption: "${caption}"`,
  idle: "Nothing is waiting on you right now. Text me a job photo and I'll post it to Google, and new review drafts will come here. Reply HELP for more.",
  autoReply: (reply: string, who: string, stars: number) => `Auto-reply: posted "${reply}" on ${who}'s ${stars}-star review (stars only, no comment). Text AUTO OFF to stop auto-replies.`,
  missed: (c: Trade["call"]) => `${c.urgent ? "URGENT. " : ""}Missed call from ${c.name}, ${c.phone}: ${c.summary}\n\nCall back: ${c.phone}`,
  week: (w: Trade["week"], calls: boolean) =>
    [
      "Your Google week, Dec 3 to Dec 9:",
      `Call taps: ${w.calls[0]} (${w.calls[1]})`,
      ...(calls ? [`Missed calls we caught (last 7 days): ${w.missed}, ${w.left} left a message`] : []),
      `Website clicks: ${w.clicks[0]} (${w.clicks[1]})`,
      `Directions: ${w.directions[0]} (${w.directions[1]})`,
      `New reviews: ${w.reviews}, rated ${w.rating} stars from ${w.total}`,
      "",
      `In the last 7 days we posted ${w.replies} ${w.replies === 1 ? "reply" : "replies"} and ${w.photos} ${w.photos === 1 ? "photo" : "photos"}.`,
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
          id: "q-app",
          q: "Do I have to install an app?",
          home: true,
          a: ["No. Everything day to day happens in your normal text messages. There's a small website for signing up, seeing what was posted and managing your card, and that's all."],
        },
        {
          id: "q-need",
          q: "What do I need to start?",
          a: [
            "A business profile on Google, the Google account that owns or manages it, a US mobile number and a card for the trial.",
            "If you don't have a profile yet, set one up with Google first. It's free, and you don't need us for that part.",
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
          id: "q-many",
          q: "I have more than one location. Can you run them all?",
          a: ["Not on one account. Each account runs one business profile for now."],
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
            "There's one exception, and it's off unless you turn it on: 4 and 5 star reviews with no written comment can get a short thank-you straight away. We text you what was posted.",
          ],
        },
        {
          id: "q-ai",
          q: "Who writes the replies?",
          home: true,
          a: [
            "An AI model writes the draft. It reads your last 10 replies on your profile first, so it picks up how you talk and how you sign off. You decide what gets posted.",
            "It's told never to make up job details, prices, offers or promises, and we strip out links, email addresses and phone numbers before you see the draft.",
          ],
        },
        {
          id: "q-bad",
          q: "What about a bad review?",
          a: ["Reviews with 1 to 3 stars always wait for you, with no exceptions. The draft stays calm, doesn't argue and doesn't admit fault, and invites the customer to call you. You can post it, change it, or skip it."],
        },
        {
          id: "q-ignore",
          q: "What if I don't answer?",
          home: true,
          a: [`Nothing gets posted. A draft waits ${f.approvalHours} hours, then quietly drops. You can still reply yourself in the Google Maps app.`],
        },
        {
          id: "q-late",
          q: "Will you text me at 2 in the morning?",
          home: true,
          a: ["Not about reviews. Drafts are texted between 8 AM and 9 PM your time. One that comes in at night waits for the morning, and the clock on it starts then."],
        },
        {
          id: "q-reject",
          q: "Can Google turn a reply down?",
          a: ["Yes. Google checks replies before they show. We watch for about a day after posting, and if yours is turned down we text you and ask for new wording."],
        },
        {
          id: "q-old",
          q: "Can you answer my old reviews too?",
          a: ["During setup you get a draft for your newest unanswered review, and you can post it with YES. After that we handle new reviews as they come in. We don't work through the whole backlog."],
        },
        {
          id: "q-ask",
          q: "Do you ask my customers for reviews?",
          a: ["No. We never text, email or call your customers. We only ever text you."],
        },
      ],
    },
    {
      id: "q-photos",
      title: "Job photos and the Monday text",
      items: [
        {
          id: "q-photo",
          q: "What happens when I text a photo?",
          a: [
            "It goes into your profile's photos and up as a post with a Call button, with a short caption written from the picture and whatever you said about it. You get the caption back by text, and a link to the post when Google gives us one.",
            "The photo goes up without waiting for a YES, because sending it is the yes. So only text pictures you're happy to have in public.",
          ],
        },
        {
          id: "q-photo-size",
          q: "What kind of photos work?",
          a: ["JPG or PNG, up to 5 MB and at least 250 pixels on each side. Those are Google's limits. If a picture doesn't fit, we tell you why and nothing is posted. Send them one at a time: if you attach several, the first one is posted. We can't post videos."],
        },
        {
          id: "q-monday",
          q: "What's in the Monday text?",
          a: ["How many people tapped Call on your listing, clicked through to your website and asked for directions, each compared with the week before, plus new reviews and your rating. Google's numbers run a few days behind, so each report covers the seven days up to the Wednesday before."],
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
                id: "q-number",
                q: "Do I have to change my phone number?",
                home: true,
                a: ["No. Customers keep calling the number they have. You dial a short code once, and calls you don't answer go to your Profile Pilot line instead of your voicemail."],
              },
              {
                id: "q-caller",
                q: "What does the caller hear?",
                a: ["A short greeting with your business name that says the call is recorded, then three questions: their name, what they need done and where, and how urgent it is. We never text or call them back. That's yours to do."],
              },
              {
                id: "q-carrier",
                q: "Does it work with my phone company?",
                a: ["AT&T, T-Mobile, Verizon and the brands that run on them can forward missed calls, and the setup page shows the code for yours. Boost and Xfinity support it less well, so run the test call. If it doesn't get through, stay on Pilot or move back to it."],
              },
              {
                id: "q-recordings",
                q: "How long are recordings kept?",
                a: [`${f.callRetentionDays} days, then the recording, the transcript and what the caller said are deleted. We keep only that a call came in, from which number and when.`],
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
            `Pilot is ${money(PRICE.pilot)} a month${yearly}.${f.calls ? ` Pilot + Calls is ${money(PRICE.calls)} a month${f.callsYearly ? ` or ${money(YEARLY.calls)} a year` : ""}.` : ""} The first ${f.trialDays} days are free. Your phone company's normal message rates apply.`,
          ],
        },
        {
          id: "q-card",
          q: "Why do you need a card for a free trial?",
          home: true,
          a: [`It lets the service carry on without a gap if you like it, and it stops anyone signing up a phone that isn't theirs for a joke. You aren't charged for the first ${f.trialDays} days, and we text you two days before the trial ends with the date and the price.`],
        },
        {
          id: "q-cancel",
          q: "How do I cancel?",
          home: true,
          a: [
            `Text CANCEL or STOP, or use the cancel button on the website. By text, everything stops at once and the account closes ${f.stopGraceDays} days later, in case you change your mind: text START before then and it stays open. On the website it closes straight away.`,
            "Replies and photos already on Google stay there. They're yours.",
          ],
        },
        {
          id: "q-data",
          q: "What happens to my data?",
          a: [
            `Review text and reviewer names are deleted after ${f.retentionDays} days. When you leave, we give up our access to your Google profile and delete your stored photos, review text and drafts. Your Google sign-in is stored encrypted, and we don't sell your data.`,
          ],
        },
        {
          id: "q-trial-twice",
          q: "Can I have a second trial?",
          a: ["One trial per person and per business. If you come back later you can start again on a paid plan."],
        },
      ],
    },
  ];
  return groups;
}
