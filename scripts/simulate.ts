/**
 * A walk through the whole Pilot tier with every outside service mocked.
 * Runs on in-process Postgres (PGlite); nothing is sent anywhere.
 *   npm run simulate
 */
import { enqueue } from "../src/queue/queue.js";
import { schedulerTick } from "../src/queue/worker.js";
import { addDays, isoDate } from "../src/lib/time.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, ownerTexts } from "../test/helpers.js";

const t = await createTestEnv();
let shown = 0;
const show = (title: string) => {
  console.log(`\n=== ${title}`);
  for (const m of t.mocks.sms.sent.slice(shown)) console.log(`\n[text to ${m.to}]\n${m.text}`);
  shown = t.mocks.sms.sent.length;
};
const owner = (text: string) => console.log(`\n[owner texts] ${text || "(photo)"}`);

const a = await createActiveAccount(t);
console.log(`Account ready: ${a.business_name}, texting line ${a.texting_line}`);

const r1 = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Fixed our burst pipe on a Sunday. Fast and fair.", createTime: t.clock.now() });
const r2 = t.mocks.google.addReview({ reviewerName: "Dana Lee", starRating: 3, comment: "Good work but arrived an hour late.", createTime: t.clock.now() });
await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r1.name, notificationType: "NEW_REVIEW" });
await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r2.name, notificationType: "NEW_REVIEW" });
await drain(t.ctx);
show("Two new reviews arrive; one draft is sent at a time");

owner("YES");
await ownerTexts(t, "YES");
show("Owner approves the first draft");

owner("Thanks Dana, sorry about the wait. We've changed how we schedule Sunday calls.");
await ownerTexts(t, "Thanks Dana, sorry about the wait. We've changed how we schedule Sunday calls.");
show("Owner writes their own reply to the second");

owner("YES");
await ownerTexts(t, "YES");
show("And approves the read-back");

const r3 = t.mocks.google.addReview({ reviewerName: "Ana López", starRating: 5, comment: "Excelente trabajo, llegaron muy rápido y todo quedó bien.", createTime: t.clock.now() });
await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r3.name, notificationType: "NEW_REVIEW" });
await drain(t.ctx);
show("A review in Spanish");

owner("Yes but make it shorter");
await ownerTexts(t, "Yes but make it shorter");
owner("YES");
await ownerTexts(t, "YES");
show("Owner asks for a change, then approves it");

const url = "https://media.telnyx.example/job.jpg";
t.mocks.sms.media.set(url, { data: fakeJpeg(1600, 1200), contentType: "image/jpeg" });
owner("new tankless heater in a garage");
await ownerTexts(t, "new tankless heater in a garage", { media: [{ url, contentType: "image/jpeg" }] });
show("Owner texts a job photo");

owner("LINK");
await ownerTexts(t, "LINK");
show("Owner asks for their review link");

t.mocks.google.profile.regularHours = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));
owner("closed Dec 24");
await ownerTexts(t, "closed Dec 24");
owner("YES");
await ownerTexts(t, "YES");
show("Owner closes for a day");

// The daily look at the profile: the first one only remembers it. A later one has to see a change twice before it texts.
const nextDay = async () => {
  for (let h = 0; h < 24; h++) {
    t.clock.advance(3600_000);
    await schedulerTick(t.ctx);
    await drain(t.ctx);
  }
};
await nextDay();
t.mocks.google.profile.primaryPhone = "(512) 555-0199";
await nextDay();
show("Someone changes the phone number on the profile");

for (let i = 0; i < 14; i++) {
  const date = isoDate(addDays({ year: 2026, month: 11, day: 19 }, i));
  t.mocks.google.metrics.CALL_CLICKS.push({ date, value: i < 7 ? 2 : 3 });
  t.mocks.google.metrics.WEBSITE_CLICKS.push({ date, value: 4 });
  t.mocks.google.metrics.BUSINESS_DIRECTION_REQUESTS.push({ date, value: i % 2 });
}
t.clock.set(new Date("2026-12-07T13:05:00Z"));
await schedulerTick(t.ctx);
await drain(t.ctx);
show("Monday 8 AM local: weekly summary");

console.log(`\nGoogle now has ${t.mocks.google.replies.length} replies and ${t.mocks.google.posts.length} post; ${t.mocks.email.sent.length} email copies were made.`);
await t.ctx.db.close();
