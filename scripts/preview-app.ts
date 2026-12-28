/**
 * The pages behind the sign-in, for the preview: an owner's setup, account and history, and the operator console.
 * The real server renders every one of them, on in-process Postgres with each outside service mocked, after a
 * made-up week. Each page comes back with what its links and buttons lead to, so the preview can say it.
 */
import { randomUUID } from "node:crypto";
import type { CaptionInput, DraftInput, StarRating } from "../src/adapters/types.js";
import { newKeyPair } from "../src/lib/sealed.js";
import { DAY, HOUR } from "../src/lib/time.js";
import type { Account } from "../src/services/accounts.js";
import { recordAddressEvent } from "../src/services/delivery.js";
import { checkIn } from "../src/services/health.js";
import { createInvite, listInvites } from "../src/services/invite-console.js";
import { noteInviteOpened } from "../src/services/invites.js";
import type { Finding } from "../src/preflight/index.js";
import { runAction, sendNotice, testNotice, writeNotice } from "../src/services/operator.js";
import { handleReviewNotification } from "../src/services/reviews.js";
import { sendWeeklySummary } from "../src/services/summary.js";
import { TRADES } from "../src/web/site/content.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, ownerTexts, type TestEnv } from "../test/helpers.js";
import { browser, field, signIn, useLink } from "../test/review1-web.js";

/** What pressing something does: go to a page of the preview, or say what the real app would do (and maybe offer the page after it). */
export type Act = { go: string; say?: undefined } | { say: string; go?: string };
export type AppPage = { id: string; group: string; label: string; note: string; title: string; style: string; body: string; acts: Record<string, Act> };

const MIN = 60_000;
const OP = "founder@example.com";
export const PREVIEW_ENV = { PUBLIC_BASE_URL: "https://profilepilot.example", SUPPORT_EMAIL: "help@profilepilot.example", CALLS_TIER_ENABLED: "false" };
const SETUP = "Setting up, step by step";
const OWNER = "The owner's pages";
const CONSOLE = "Your console";

/** Console addresses with an id in them, and the page of the preview each one is. */
type Made = Map<string, string>;
type Saved = Pick<AppPage, "id" | "group" | "label" | "note"> & { html: string };

export async function appPages(): Promise<AppPage[]> {
  const saved: Saved[] = [];
  const save = (group: string, id: string, label: string, note: string, html: string) => void saved.push({ group, id: `app-${id}`, label, note, html });
  await setupPages((...a) => save(SETUP, ...a));
  const made = await ownerAndConsole(save);
  const known = new Set(saved.map((s) => s.id));
  return saved.map(({ html, ...p }) => ({ ...p, ...parts(html, p.id, (key) => actFor(key, p.id, made, known)) }));
}

// ---------- Setup, as a new customer goes through it ----------

async function setupPages(save: (id: string, label: string, note: string, html: string) => void): Promise<void> {
  const walk = async (ticked: boolean) => {
    const t = await createTestEnv(PREVIEW_ENV);
    t.mocks.google.locations = [
      { accountName: "accounts/1001", locationId: "2002", title: "Rivera Plumbing", websiteUri: "https://riveraplumbing.example" },
      { accountName: "accounts/1001", locationId: "2003", title: "Hill Country Community Garden", websiteUri: "" },
    ];
    const b = await browser(t);
    const keep = ticked ? save : () => undefined;
    const form = await b.go("GET", "/start");
    await b.go("POST", "/signup", { form_token: field(form.body, "form_token"), owner_name: "Maria Rivera", mobile: "(512) 555-0142", email: "maria@example.com", timezone: "America/Chicago", ...(ticked ? { sms_consent: "yes" } : {}) });
    await drain(t.ctx);
    const token = /resume\?t=(\S+)/.exec(t.mocks.email.sent.at(-1)!.text)![1]!;
    keep("setup-1", "1. The link in the email", "The sign-up form emails a link. This is where it opens.", (await b.go("GET", `/resume?t=${token}`)).body);
    await useLink(t, b);
    keep("setup-2", "2. Pick a plan and add a card", "Stripe takes the card. The trial starts then, and nothing is charged for 14 days.", (await b.follow("/onboarding")).body);
    await b.follow("/onboarding/billing");
    keep("setup-3", "3. Connect Google", "The owner signs in with the Google account that manages the business.", (await b.follow("/onboarding")).body);
    const list = (await b.follow("/auth/google/start")).body;
    keep("setup-4", "4. Pick the business", "Only for someone who manages more than one. With one, it is picked for them.", list);
    await b.go("POST", "/onboarding/location", { csrf: field(list, "csrf"), location: "accounts/1001|2002" });
    const consent = (await b.follow("/onboarding")).body;
    keep("setup-5", "5. Permission to post", "We keep the exact words they agreed to. The second box is optional.", consent);
    await b.go("POST", "/onboarding/consent", { csrf: field(consent, "csrf"), consent: "yes" });
    await drain(t.ctx);
    const last = (await b.follow("/onboarding")).body;
    if (ticked) save("setup-6", "6. Answer YES by text", "For someone who ticked the texting box when they signed up.", last);
    else save("setup-6b", "6. Or text START first", "For someone who left the box empty. We never text them until they do this.", last);
    await b.close();
  };
  await walk(true);
  await walk(false);
}

// ---------- One owner's week, then the console with everyone else ----------

/** A Central Time date in December 2026 or January 2027. */
const central = (day: string, time: string) => new Date(`${day}T${time}:00-06:00`);

const DRAFTS: Record<string, { reply: string; language?: string; reviewEnglish?: string; replyEnglish?: string }> = {
  Sam: { reply: TRADES[0]!.first.draft.replace("\u00a0", " ") },
  Dana: { reply: TRADES[0]!.second.draft.replace("\u00a0", " ") },
  Ana: { reply: "¡Muchas gracias, Ana! Nos alegra que todo quedara bien. - Maria", language: "es", reviewEnglish: "Excellent work, they came very fast and everything turned out well.", replyEnglish: "Thank you very much, Ana! We're glad everything turned out well. - Maria" },
};

async function ownerAndConsole(save: (group: string, id: string, label: string, note: string, html: string) => void): Promise<Made> {
  const t = await createTestEnv({ ...PREVIEW_ENV, OPERATOR_EMAILS: OP, BACKUP_PUBLIC_KEY: newKeyPair().publicKey });
  const { google, llm, sms } = t.mocks;
  const plain = llm.draftReviewReply.bind(llm);
  llm.draftReviewReply = async (i: DraftInput) => {
    const d = DRAFTS[i.reviewerFirstName ?? ""];
    return d ? { language: "en", ...d } : plain(i);
  };
  llm.writeCaption = async (_i: CaptionInput) => ({ caption: TRADES[0]!.caption });
  google.profile.regularHours = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));
  google.metrics = weeklyNumbers();

  t.clock.set(central("2026-12-01", "09:12"));
  const a = await createActiveAccount(t);
  await t.ctx.db.query(
    `UPDATE accounts SET timezone = 'America/Chicago', email_confirmed_at = $2, google_email = 'maria@example.com', billing_status = 'active', billing_event_at = $3, subscription_started_at = $2, trial_ends_at = $3, first_paid_at = $4 WHERE id = $1`,
    [a.id, t.clock.now(), central("2026-12-15", "09:12"), central("2026-12-16", "10:00")],
  );
  await livedInWeek(t, a);
  await otherCustomers(t);

  const now = central("2026-12-21", "08:20");
  t.clock.set(now);
  const b = await signIn(t);
  const page = async (id: string, label: string, note: string, url: string) => save(OWNER, id, label, note, (await b.follow(url)).body);
  await page("history", "History", "What was texted and posted, newest first. The owner never needs it: it is there to look back.", "/history");
  await page("card", "QR code to print", "Three sizes, for a business card, an invoice and a van. The codes here are examples.", "/card");
  await page("account", "Account settings", "Change the phone, email, name or Google profile, or download everything.", "/account");
  await page("cancel", "Cancel", "One button, no phone call. Afterwards one optional question asks why.", "/account/cancel");
  save(OWNER, "login", "Sign in", "By a link we email, or with Google. There is no password.", (await (await browser(t)).go("GET", "/login")).body);

  const made = await consolePages(t, a, (id, label, note, html) => save(CONSOLE, id, label, note, html));

  // Last, because it closes the account.
  const csrf = field((await b.go("GET", "/account/cancel")).body, "csrf");
  save(OWNER, "closed", "After cancelling", "What the owner sees once it is done. An email says the same.", (await b.go("POST", "/account/cancel", { csrf })).body);
  await b.close();
  return made;
}

/** Four weeks of calls, clicks and directions, so both Monday reports have something to compare with. */
function weeklyNumbers() {
  const out = { CALL_CLICKS: [], WEBSITE_CLICKS: [], BUSINESS_DIRECTION_REQUESTS: [] } as TestEnv["mocks"]["google"]["metrics"];
  const calls = [1, 2, 3, 2, 4, 1, 1];
  for (let i = 0; i < 35; i++) {
    const date = new Date(Date.UTC(2026, 10, 15 + i)).toISOString().slice(0, 10);
    const later = Math.floor(i / 7);
    out.CALL_CLICKS.push({ date, value: calls[i % 7]! + (later > 2 ? 1 : 0) });
    out.WEBSITE_CLICKS.push({ date, value: 2 + ((i * 3 + later) % 5) });
    out.BUSINESS_DIRECTION_REQUESTS.push({ date, value: (i + later) % 3 ? 0 : 1 });
  }
  return out;
}

async function livedInWeek(t: TestEnv, a: Account): Promise<void> {
  const at = (day: string, time: string) => t.clock.set(central(day, time));
  /** The words of a text, then what the owner answers a few minutes later. */
  const review = async (reviewerName: string, starRating: StarRating, comment: string) => {
    const r = t.mocks.google.addReview({ reviewerName, starRating, comment, createTime: t.clock.now() });
    t.clock.advance(2 * MIN);
    await handleReviewNotification(t.ctx, { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
  };
  const says = async (text: string, after = 4) => {
    t.clock.advance(after * MIN);
    await ownerTexts(t, text);
  };
  // Older reviews, already answered on Google before they signed up: they give the rating and the owner's voice.
  for (let i = 0; i < 61; i++) {
    const r = t.mocks.google.addReview({ reviewerName: `Customer ${i}`, starRating: i % 9 ? 5 : i % 2 ? 4 : 3, comment: "Good job.", createTime: new Date(Date.parse("2026-11-20") - i * 9 * DAY) });
    r.reply = { comment: "Thank you! - Maria", updateTime: r.createTime };
  }
  at("2026-12-14", "08:00");
  await sendWeeklySummary(t.ctx, a.id, "2026-W51");
  await drain(t.ctx);
  at("2026-12-15", "14:12");
  await review(TRADES[0]!.first.full, 5, TRADES[0]!.first.text);
  await says("YES", 6);
  at("2026-12-16", "16:40");
  t.mocks.sms.media.set("https://media.telnyx.com/heater.jpg", { data: fakeJpeg(1600, 1200), contentType: "image/jpeg" });
  await ownerTexts(t, TRADES[0]!.photoNote, { media: [{ url: "https://media.telnyx.com/heater.jpg", contentType: "image/jpeg" }] });
  at("2026-12-17", "11:03");
  await review(TRADES[0]!.second.full, 3, TRADES[0]!.second.text);
  await says(TRADES[0]!.second.own, 21);
  await says("YES", 1);
  at("2026-12-18", "09:15");
  await ownerTexts(t, "closed Dec 24 to 25");
  await says("YES", 1);
  at("2026-12-19", "10:26");
  await review("Ana López", 5, "Excelente trabajo, llegaron muy rápido y todo quedó bien.");
  await says("YES", 3);
  at("2026-12-20", "15:30");
  await ownerTexts(t, "LINK");
  at("2026-12-21", "08:00");
  await sendWeeklySummary(t.ctx, a.id, "2026-W52");
  await drain(t.ctx);
}

type Seed = { business: string; owner: string; days: number; set: string[]; quiet?: boolean };
const PAYING = `status = 'active', billing_status = 'active', trial_ends_at = created_at + interval '14 days', first_paid_at = created_at + interval '15 days'`;
const TRIAL = `status = 'active', billing_status = 'trialing', trial_ends_at = created_at + interval '14 days'`;
const CARD = `billing_status = 'trialing', trial_ends_at = created_at + interval '14 days'`;
const NO_GOOGLE = `google_refresh_token_enc = NULL, google_location_id = NULL, google_location_title = NULL, consent_at = NULL, sms_opt_in_at = NULL`;

/** About forty made-up businesses at every stage, so the console shows what a few months in could look like. */
const SEEDS: Seed[] = [
  ...(
    [
      ["Cedar Fork Plumbing", "Luis Ortega", 97], ["Summit Ridge Roofing", "Kate Doyle", 94], ["Brightside Electric Co.", "Andre Bell", 91], ["Northfield Heating and Air", "Ray Kowalski", 88],
      ["Green Acre Lawn and Patio", "Jo Whitman", 85], ["Two Rivers Drain Cleaning", "Hank Pruitt", 80], ["Blue Door Garage Repair", "Tasha Greene", 76], ["Old Mill Septic", "Walt Jensen", 73],
      ["Ironwood Fence", "Marco Silva", 69], ["Lakeshore Gutters", "Dee Marsh", 66], ["Pine Street Painting", "Owen Clarke", 62], ["Desert Star Cooling", "Elena Ruiz", 59],
      ["Harbor Light Electric", "Sam Whitaker", 55], ["Copper Creek Plumbing", "Nina Foster", 52], ["High Plains Roofing", "Bill Adams", 47], ["Maple Grove Tree Care", "Greg Stone", 44],
      ["Redbrick Masonry", "Tony Russo", 40], ["Clearwater Pool Service", "Amy Tran", 36], ["Stonebridge Concrete", "Pete Nolan", 31], ["Valley View Windows", "Rosa Mendez", 27], ["Sunrise Pest Control", "Carol Shaw", 22],
    ] as const
  ).map(([business, owner, days], i) => ({ business, owner, days, set: i % 6 === 2 ? [PAYING, `billing_interval = 'year'`] : [PAYING] })),
  { business: "Big Oak Tree Service", owner: "Marcus James", days: 12, set: [TRIAL] },
  { business: "Riverside Appliance Repair", owner: "Priya Nair", days: 11, set: [TRIAL] },
  { business: "Granite State Plumbing", owner: "Tom Becker", days: 8, set: [TRIAL] },
  { business: "All Seasons Heating", owner: "Lisa Ford", days: 6, set: [TRIAL] },
  { business: "Bayview Electric", owner: "Omar Diaz", days: 3, set: [TRIAL] },
  { business: "Ridgeline Siding", owner: "Helen Wu", days: 50, set: [PAYING, `billing_status = 'past_due', billing_event_at = $2::timestamptz - interval '9 hours'`] },
  { business: "Westgate Locksmith", owner: "Joan Pratt", days: 71, set: [PAYING, `disputed_at = $2::timestamptz - interval '20 hours'`] },
  { business: "Prairie Wind Fencing", owner: "Grace Kim", days: 64, set: [PAYING, `billing_status = 'canceled', billing_ended_at = $2::timestamptz - interval '4 days', offboard_at = $2::timestamptz + interval '10 days', deletion_requested_at = $2::timestamptz + interval '10 days'`] },
  { business: "Hometown Handyman", owner: "Beth Marsh", days: 38, set: [PAYING, `sms_opted_out_at = $2::timestamptz - interval '15 hours', offboard_at = $2::timestamptz + interval '57 hours', deletion_requested_at = $2::timestamptz - interval '15 hours'`] },
  { business: "Keystone Carpentry", owner: "Neil Abbott", days: 4, quiet: true, set: [`status = 'pending'`, CARD, NO_GOOGLE] },
  { business: "Silver Lake Flooring", owner: "Ivy Chen", days: 1.2, quiet: true, set: [`status = 'pending'`, CARD, `sms_opt_in_at = NULL, opt_in_prompted_at = $2::timestamptz - interval '26 hours'`] },
  { business: "Canyon Road Welding", owner: "Rob Tate", days: 0.4, quiet: true, set: [`status = 'pending', billing_status = 'none', stripe_customer_id = NULL, stripe_subscription_id = NULL`, NO_GOOGLE] },
  { business: "First Light Solar Cleaning", owner: "Gina Lopez", days: 45, quiet: true, set: [PAYING, `status = 'deleted', billing_status = 'canceled'`, NO_GOOGLE, `deletion_requested_at = $2::timestamptz - interval '13 days', deleted_at = $2::timestamptz - interval '13 days'`] },
  { business: "Corner Lot Paving", owner: "Dale Hicks", days: 30, quiet: true, set: [CARD, `status = 'deleted', billing_status = 'canceled'`, NO_GOOGLE, `setup_cancelled_at = created_at + interval '13 days', deletion_requested_at = created_at + interval '13 days', deleted_at = created_at + interval '13 days'`] },
  // Tried it and left during the trial.
  ...(
    [
      ["Meadow Lane Cleaning", "Tina Boyd", 33], ["Foxglove Gardens", "Iris Webb", 41], ["Tall Pines Logging", "Carl Dunn", 49], ["Northstar Insulation", "Paula Reyes", 57], ["River Bend Decks", "Joe Hart", 63],
      ["Sandstone Tile", "Mia Park", 70], ["Hilltop Chimney", "Fred Lang", 78], ["Quick Creek Hauling", "Lena Ortiz", 86],
    ] as const
  ).map(([business, owner, days]) => ({ business, owner, days, quiet: true, set: [CARD, `status = 'deleted', billing_status = 'canceled'`, NO_GOOGLE, `deletion_requested_at = created_at + interval '10 days', deleted_at = created_at + interval '10 days'`] })),
];
const AREAS = ["303", "312", "404", "503", "602", "614", "704", "816", "918"];

async function otherCustomers(t: TestEnv): Promise<void> {
  const q = (sql: string, params: unknown[] = []) => t.ctx.db.query(sql, params);
  const now = central("2026-12-21", "08:20");
  const ids = new Map<string, string>();
  for (const [i, s] of SEEDS.entries()) {
    const id = randomUUID();
    ids.set(s.business, id);
    const email = `${s.owner.split(" ")[0]!.toLowerCase()}@${s.business.toLowerCase().replace(/[^a-z]+/g, "")}.example`;
    await q(
      `INSERT INTO accounts (id, created_at, owner_name, business_name, mobile, email, timezone, status, texting_line, email_confirmed_at, consent_at, sms_opt_in_at, google_refresh_token_enc, google_account_name, google_location_id, google_location_title, stripe_customer_id, stripe_subscription_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'America/New_York', 'active', '+15555550100', $2, $2, $2, 'made-up', $7, $8, $4, $9, $10)`,
      [id, new Date(now.getTime() - s.days * DAY), s.owner, s.business, `+1${AREAS[i % AREAS.length]}55501${String(10 + i)}`, email, `accounts/9${i}`, `loc-${i}`, `cus_${i}`, `sub_${i}`],
    );
    for (const set of s.set) await q(`UPDATE accounts SET ${set} WHERE id = $1 AND $2::timestamptz IS NOT NULL`, [id, now]);
  }
  // A month of ordinary traffic for everyone who is up and running.
  const busy = SEEDS.filter((s) => !s.quiet).map((s) => ids.get(s.business)!);
  for (const [i, id] of busy.entries()) {
    const reviews = 2 + (i % 6);
    await q(
      `INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, decision, created_at, prompted_at, decided_at, posted_at)
       SELECT a.id, 'r' || $2 || '-' || n, 5, 'Thank you for the kind words!', 'posted', 'yes', d.at, d.at + ($2 % 5 + 1) * interval '1 minute', d.at + ($2 % 5 + 40) * interval '1 minute', d.at + ($2 % 5 + 41) * interval '1 minute'
       FROM accounts a, generate_series(1, $3::int) n, LATERAL (SELECT $4::timestamptz - (n * 3.7 + $2 * 0.11) * interval '1 day' AS at) d WHERE a.id = $1 AND d.at > a.created_at`,
      [id, i, reviews, now],
    );
    await q(
      `INSERT INTO messages (account_id, direction, kind, body, status, email_copy_status, created_at, sent_at)
       SELECT a.id, CASE WHEN n % 3 = 0 THEN 'in' ELSE 'out' END, CASE WHEN n % 3 = 0 THEN 'owner_text' ELSE 'review_prompt' END, CASE WHEN n % 3 = 0 THEN 'YES' ELSE repeat('Made-up text. ', 14 + n % 9) END,
         CASE WHEN n % 3 = 0 THEN 'logged' ELSE 'sent' END, CASE WHEN n % 3 <> 0 THEN 'sent' END, d.at, d.at
       FROM accounts a, generate_series(0, $3::int) n, LATERAL (SELECT $4::timestamptz - (n * 0.62 + $2 * 0.031) * interval '1 day' AS at) d WHERE a.id = $1 AND d.at > a.created_at`,
      [id, i, 24 + reviews * 3, now],
    );
  }
  const of = (business: string) => ids.get(business)!;
  const ago = (hours: number) => new Date(now.getTime() - hours * HOUR);
  // Things for the operator to deal with.
  await q(`INSERT INTO billing_disputes (id, account_id, charge_id, status, reason, amount, currency, created_at) VALUES ('dp_1', $1, 'ch_1', 'needs_response', 'unrecognized', 3900, 'usd', $2)`, [of("Westgate Locksmith"), ago(20)]);
  await q(`INSERT INTO messages (account_id, direction, kind, body, created_at) VALUES ($1, 'in', 'refund_request', 'Can I get my money back? Never had time to use it', $2)`, [of("Valley View Windows"), ago(14)]);
  await q(`UPDATE review_drafts SET status = 'awaiting', posted_at = NULL, decided_at = NULL WHERE review_name IN ('r1-1', 'r4-1', 'r7-1', 'r12-1')`);
  const draft = (await q(`INSERT INTO review_drafts (account_id, review_name, star_rating, draft_text, status, decision, created_at, prompted_at, decided_at) VALUES ($1, 'stuck', 4, 'Thanks for having us out!', 'approved', 'yes', $2, $2, $2) RETURNING id`, [of("Lakeshore Gutters"), ago(13)])).rows[0] as { id: string };
  const job = (type: string, payload: object, status: string, attempts: number, error: string | null, at: Date) =>
    q(`INSERT INTO jobs (type, payload, status, attempts, max_attempts, last_error, run_at, created_at, finished_at) VALUES ($1, $2, $3, $4, 5, $5, $6, $6, $7)`, [type, JSON.stringify(payload), status, attempts, error, at, status === "queued" ? null : at]);
  await job("review.post_reply", { draftId: draft.id, accountId: of("Lakeshore Gutters") }, "failed", 5, "Google returned 503: The service is currently unavailable.", ago(12));
  await job("review.reconcile", { accountId: of("Old Mill Septic") }, "failed", 5, "Google returned 429: Quota exceeded for quota metric 'Requests' and limit 'Requests per minute'.", ago(70));
  await job("scheduler.tick", {}, "done", 1, null, ago(2 / 60));
  for (let i = 0; i < 23; i++) await job("review.check_state", {}, "queued", 0, null, ago(-1 - i / 2));
  await q(`INSERT INTO backups (name, started_at, finished_at, bytes, row_count) VALUES ('copy', $1, $1, 1240000, 21800)`, [ago(53)]);
}

/** What the setup check could say halfway through setting up. */
const SETUP_CHECK: Finding[] = [
  { area: "Stripe", name: "Yearly price", status: "fix", text: "It charges $309.00 a year. The site promises $390.", act: "In Stripe, add a $390 yearly price to the product and put its ID in STRIPE_PRICE_PILOT_ANNUAL." },
  { area: "Telnyx (texts)", name: "Campaign", status: "todo", text: "The texting number isn't on an approved campaign yet, so carriers will block its texts.", act: "In Telnyx, assign the number to the campaign once it's approved." },
  { area: "Google", name: "API access", status: "look", text: "Only a real sign-in can show whether Google has approved the project." },
  { area: "The app", name: "Database", status: "ok", text: "Every change to the database is in." },
  { area: "Postmark (email)", name: "Server token", status: "ok", text: "It works." },
  { area: "Storage", name: "Photo bucket", status: "ok", text: "Saved, read back and deleted a test file." },
];

async function consolePages(t: TestEnv, a: Account, save: (id: string, label: string, note: string, html: string) => void): Promise<Made> {
  const now = t.clock.now();
  // One notice that went out last week and one still being written.
  t.clock.set(central("2026-12-17", "09:30"));
  const input = { subject: "Our terms change on February 1", body: "We've made the part about photos clearer: you keep every right to the photos you text us, and we use them only for your own profile. The price and everything else stay the same.", audience: "all", effectiveOn: "2027-02-01" };
  const { id } = await writeNotice(t.ctx, OP, input);
  await testNotice(t.ctx, id!, OP, OP);
  await drain(t.ctx);
  // Whoever signed up since wasn't here yet.
  await t.ctx.db.query(`UPDATE accounts SET billing_status = 'none' WHERE created_at > $1 AND billing_status = 'trialing'`, [t.clock.now()]);
  const words = /SEND \d+/.exec((await sendNotice(t.ctx, id!, OP, "")).message)![0];
  await sendNotice(t.ctx, id!, OP, words);
  for (let i = 0; i < 40; i++) {
    t.clock.advance(MIN);
    await t.ctx.db.query(`UPDATE jobs SET run_at = $1 WHERE type = 'announcement.send' AND status = 'queued'`, [t.clock.now()]);
    if (!(await drain(t.ctx))) break;
  }
  await t.ctx.db.query(`UPDATE accounts SET billing_status = 'trialing' WHERE created_at > $1 AND stripe_subscription_id IS NOT NULL`, [central("2026-12-17", "09:30")]);
  const bounced = t.mocks.email.sent.find((m) => m.to.startsWith("walt@"))!.to;
  await recordAddressEvent(t.ctx, { address: bounced, dead: true, reason: "bounce" });
  await drain(t.ctx);
  t.clock.set(new Date(now.getTime() - 30 * MIN));
  const next = await writeNotice(t.ctx, OP, { subject: "Yearly plans: a longer time to change your mind", body: "From March 1, the refund for a yearly plan covers the first 45 days instead of 30. You don't need to do anything.", audience: "pilot", effectiveOn: "2027-03-01" });
  t.clock.set(now);
  await checkIn(t.ctx, "worker-1", new Date(now.getTime() - 3 * DAY));
  await t.ctx.db.query(`UPDATE worker_heartbeats SET seen_at = $1`, [new Date(now.getTime() - 20_000)]);

  const b = await browser(t);
  t.mocks.google.identity = { sub: "operator", email: OP, emailVerified: true };
  await b.follow("/ops/login");
  const page = async (pid: string, label: string, note: string, url: string) => save(pid, label, note, (await b.follow(url)).body);
  await page("ops", "Overview", "Your start page. The top of it is also your morning email, sent only when something needs you.", "/ops");
  await page("ops-customers", "Customers", "Everyone, newest first. Search by name, business, number or email.", "/ops/customers");
  await page("ops-customer", "One customer", "What is wrong, in plain words, what you can do about it, and everything that happened.", `/ops/customers/${a.id}`);
  await page("ops-hold", "Before an action", "Every action says what it will do and asks why. The answer goes in the log.", `/ops/customers/${a.id}/hold`);
  for (const [firstName, businessName, note] of [["Dave", "Lakeside Plumbing", "Did our water heater in the spring"], ["Ann", "Porter Roofing", ""], ["Chris", "Bright Spark Electric", "Friend of Dave's"]] as const) {
    t.clock.set(new Date(t.clock.now().getTime() + MIN));
    await createInvite(t.ctx, OP, { firstName, businessName, note, mobile: "", email: "" });
  }
  const invites = await listInvites(t.ctx);
  const dave = invites.find((i) => i.first_name === "Dave")!;
  await noteInviteOpened(t.ctx, dave.id);
  await page("ops-invites", "Invites", "A link with a free month for each owner you know. You send it yourself, and see how far they got.", "/ops/invites");
  await page("ops-invite", "One invite", "The message to copy into your own phone, and where that owner is now.", `/ops/invites/${dave.id}`);
  await t.ctx.db.query(`INSERT INTO setup_checks (requested_at, requested_by, options, finished_at, findings) VALUES ($1, $2, $3, $1, $4)`, [new Date(t.clock.now().getTime() - 6 * MIN), OP, JSON.stringify({ stage: "setup", askAi: false }), JSON.stringify(SETUP_CHECK)]);
  await page("ops-setup", "Setup check", "Compares every setting and account with what the app needs, before a customer finds the mistake.", "/ops/setup");
  await page("ops-jobs", "Failed jobs", "Work that gave up after several tries, and whether trying again would help.", "/ops/jobs");
  await page("ops-notices", "Notices", "Emails about a price or terms change. The terms promise 30 days' warning.", "/ops/notices");
  await page("ops-notice-sent", "A notice that went out", "Who got it, and who has to be reached another way.", `/ops/notices/${id}`);
  await page("ops-notice-draft", "A notice being written", "You read it, send yourself a test, then type the number of people it goes to.", `/ops/notices/${next.id}`);
  await page("ops-notice-new", "Write a notice", "The form behind the Write one button.", "/ops/notices/new");
  await runAction(t.ctx, a.id, "sign-in-email", { operator: OP, reason: "She changed phones and couldn't find the link" });
  await page("ops-log", "Log", "Every page you open and every action you take is written down.", "/ops/audit");
  await b.close();
  return new Map([
    [`/ops/customers/${a.id}`, "app-ops-customer"],
    [`/ops/notices/${id}`, "app-ops-notice-sent"],
    [`/ops/notices/${next.id}`, "app-ops-notice-draft"],
    ...invites.map((i): [string, string] => [`/ops/invites/${i.id}`, "app-ops-invite"]),
  ]);
}

// ---------- From a served page to a page of the preview ----------

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');

/** The parts the preview needs, with scripts, tokens and anything fetched from the server taken out. */
function parts(doc: string, id: string, act: (key: string) => Act): Pick<AppPage, "title" | "style" | "body" | "acts"> {
  if (/http-equiv="refresh"/.test(doc)) throw new Error(`${id}: a page that moves on by itself can't be previewed`);
  const body = /<body[^>]*>([\s\S]*)<\/body>/
    .exec(doc)![1]!
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "")
    .replace(/ autofocus(?:="")?/g, "")
    .replace(/(<button type="button" id="print") hidden/, "$1")
    .replace(/(<input type="hidden" name="(?:csrf|form_token|t)" value=")[^"]*/g, "$1");
  const acts: Record<string, Act> = {};
  for (const [, href] of body.matchAll(/<a\b[^>]*? href="([^"]*)"/g)) if (!href!.startsWith("#")) acts[`GET ${decode(href!)}`] = act(`GET ${decode(href!)}`);
  for (const [tag] of body.matchAll(/<form\b[^>]*>/g)) {
    const key = `${(/ method="(\w+)"/.exec(tag)?.[1] ?? "get").toUpperCase()} ${decode(/ action="([^"]*)"/.exec(tag)![1]!)}`;
    acts[key] = act(key);
  }
  for (const [, name] of body.matchAll(/<button type="button" id="(\w+)"/g)) acts[`BUTTON ${name}`] = act(`BUTTON ${name}`);
  return { title: decode(/<title>([^<]*)/.exec(doc)![1]!), style: /<style>([\s\S]*?)<\/style>/.exec(doc)![1]!, body, acts };
}

/** Pages with an address of their own. */
const PLACES: Array<[RegExp, string]> = [
  [/^\/history$/, "app-history"],
  [/^\/card$/, "app-card"],
  [/^\/account(?:#data)?$/, "app-account"],
  [/^\/account\/cancel$/, "app-cancel"],
  [/^\/login$/, "app-login"],
  [/^\/ops$/, "app-ops"],
  [/^\/ops\/customers$/, "app-ops-customers"],
  [/^\/ops\/jobs$/, "app-ops-jobs"],
  [/^\/ops\/notices$/, "app-ops-notices"],
  [/^\/ops\/notices\/new$/, "app-ops-notice-new"],
  [/^\/ops\/audit$/, "app-ops-log"],
  [/^\/ops\/invites$/, "app-ops-invites"],
  [/^\/ops\/setup$/, "app-ops-setup"],
];

/** What the rest do. First match wins. */
const DOES: Array<[RegExp, string, string?]> = [
  [/^POST \/resume$/, "opens your setup. The link works once.", "app-setup-2"],
  [/^GET \/onboarding\/billing\b/, "opens Stripe's page to add a card. The trial starts when that's done.", "app-setup-3"],
  [/^GET \/(?:auth\/google\/start|login\/google)$/, "opens Google's own sign-in page.", "app-setup-4"],
  [/^GET \/onboarding\/location$/, "lists the businesses that Google account manages.", "app-setup-4"],
  [/^POST \/onboarding\/location$/, "saves the business you picked.", "app-setup-5"],
  [/^POST \/onboarding\/consent$/, "keeps the permission word for word, then goes to the last step.", "app-setup-6"],
  [/^GET \/onboarding$/, "checks for the YES, sends the welcome text and opens the history page.", "app-history"],
  [/^POST \/onboarding\/resend$/, "sends the same text again, three times a day at most."],
  [/^POST \/onboarding\/mobile$/, "changes the number and texts the new one, if the box is ticked."],
  [/^GET tel:/, "calls that number from your phone."],
  [/^GET sms:[^?]*$/, "opens your phone's texting app, to write to them yourself."],
  [/^GET sms:.*body=(?!START)/, "opens your phone's texting app with these words in it."],
  [/^GET sms:/, "opens the phone's texting app with START typed in."],
  [/^GET mailto:/, "starts an email to that address."],
  [/^POST \/billing\/portal$/, "opens Stripe's page for the card and receipts."],
  [/^POST \/logout$/, "signs the owner out on every device.", "app-login"],
  [/^POST \/login$/, "emails a link that signs them in.", "app-history"],
  [/^POST \/account\/mobile$/, "texts the new number. It takes over once that phone answers YES."],
  [/^POST \/account\/email$/, "emails a link to the new address. It takes over once the link is opened."],
  [/^POST \/account\/details$/, "saves the name and time zone."],
  [/^POST \/account\/export$/, "downloads everything we hold about them as one file."],
  [/^POST \/account\/cancel$/, "closes the account and cancels the subscription straight away.", "app-closed"],
  [/^BUTTON print$/, "opens the print window."],
  [/^GET https:\/\/g\.page\//, "opens the business's review form on Google."],
  [/^GET https:\/\/local\.google\.com\//, "opens the post on Google."],
  [/^GET https:\/\/dashboard\.stripe\.com\//, "opens this customer in Stripe."],
  [/^POST \/ops\/logout$/, "signs you out on every device."],
  [/^GET \/ops\?all=1$/, "shows every line of each list.", "app-ops"],
  [/^GET \/ops\/audit\?before=/, "shows what happened before that.", "app-ops-log"],
  [/^GET \/ops\/customers\?google=/, "lists the customers whose Google connection is gone.", "app-ops-customers"],
  [/^GET \/ops\/customers\?(?:.*&)?page=/, "shows the next or the last fifty.", "app-ops-customers"],
  [/^GET \/ops\/customers\?state=/, "lists the customers at that stage.", "app-ops-customers"],
  [/^GET \/ops\/customers\/[\w-]+\?before=/, "shows what happened before that."],
  [/^GET \/ops\/customers\/[\w-]+\/[\w-]+$/, "opens a page that says what the action does and asks why.", "app-ops-hold"],
  [/^POST \/ops\/customers\/[\w-]+\/hold$/, "stops drafts and posts for this customer until you take the hold off."],
  [/^GET \/ops\/customers\/[\w-]+$/, "opens that customer's page. This preview has one, Rivera Plumbing.", "app-ops-customer"],
  [/^GET \/ops\/jobs\/[\w-]+\/retry$/, "asks why, then runs the job again."],
  [/^POST \/ops\/invites$/, "makes the link and shows you the message to send.", "app-ops-invite"],
  [/^POST \/ops\/invites\/[\w-]+\/withdraw$/, "stops the link and deletes the details you typed.", "app-ops-invites"],
  [/^POST \/ops\/setup$/, "runs the check and shows what it found, in about a minute."],
  [/^POST \/leaving$/, "keeps the answer for you to read. Skipping it is fine."],
  [/^POST \/ops\/notices\/[\w-]+\/test$/, "emails you the notice exactly as customers would get it."],
  [/^POST \/ops\/notices\/[\w-]+\/send$/, "sends it, once the words you typed match."],
  [/^POST \/ops\/notices$/, "saves it and shows it to you to read.", "app-ops-notice-draft"],
  [/^GET \/ops\/notices\/[\w-]+\/edit$/, "opens the words to change.", "app-ops-notice-new"],
];

/** Pages of the public site that these pages link to. */
const SITE = new Set(["/", "/terms", "/privacy", "/start", "/pricing"]);
export const sitePageId = (path: string) => `page-${path === "/" ? "home" : path.slice(1)}`;

/** Where an address of the app is in the preview, for links from the public site. */
export const placeOf = (path: string): string | undefined => PLACES.find(([re]) => re.test(path))?.[1];

/** Every link and button has to be known here: one that isn't stops the build, so none is ever dead. */
function actFor(key: string, from: string, made: Made, known: Set<string>): Act {
  const [method, path] = [key.slice(0, key.indexOf(" ")), key.slice(key.indexOf(" ") + 1)];
  let act: Act | undefined;
  if (method === "GET" && SITE.has(path)) return { go: sitePageId(path) };
  if (key === "GET /ops/customers" && from === "app-ops-customers") act = { say: "searches." }; // the search form has the page's own address
  else if (method === "GET" && placeOf(path)) act = { go: placeOf(path)! };
  else if (method === "GET" && made.has(path)) act = { go: made.get(path)! };
  else {
    const d = DOES.find(([re]) => re.test(key));
    if (d) act = d[2] && d[2] !== from ? { say: d[1], go: d[2] } : { say: d[1] };
  }
  if (!act) throw new Error(`${from}: nothing says what "${key}" does`);
  if (act.go && !known.has(act.go)) throw new Error(`${from}: "${key}" leads to ${act.go}, which isn't there`);
  return act;
}
