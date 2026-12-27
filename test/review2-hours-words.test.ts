import { describe, expect, it } from "vitest";
import type { GoogleHoursPeriod } from "../src/adapters/types.js";
import { changeText, mentionsHours, parseHours, type Today, weekdayOf } from "../src/lib/hours-parse.js";
import { enqueue } from "../src/queue/queue.js";
import { isLinkText } from "../src/services/review-link.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, textsTo } from "./helpers.js";

const on = (year: number, month: number, day: number): Today => ({ year, month, day, weekday: weekdayOf({ year, month, day }) });
/** What the owner would be asked to confirm, the question they'd get back, "how to" for a polite refusal, or null. */
function read(text: string, today: Today): string | null {
  const p = parseHours(text, today);
  if (!p) return mentionsHours(text) ? "how to" : null;
  return p.ok ? changeText(p.change, today) : (p.problem ?? "how to");
}

const NEW_YEAR: Array<[string, string]> = [
  ["closed Friday", "closed Friday, Jan 1"],
  ["We're closed new years day", "closed Friday, Jan 1"],
  ["closed new year's eve and new year's day", "closed Thu Dec 31 and Fri Jan 1"],
  ["closed 12/31-1/2", "closed Thu Dec 31 to Sat Jan 2 (3 days)"],
  ["closed from Dec 31 to Jan 2", "closed Thu Dec 31 to Sat Jan 2 (3 days)"],
  ["closed dec 31 thru jan 3", "closed Thu Dec 31 to Sun Jan 3 (4 days)"],
  ["closed Dec 31 to 2", "closed Thu Dec 31 to Sat Jan 2 (3 days)"],
  ["closed 1/1/27", "closed Friday, Jan 1"],
  ["closed the 1st", "closed Friday, Jan 1"],
  ["closed today", "closed Wednesday, Dec 30"],
  ["closed tmrw", "closed Thursday, Dec 31"],
  ["closed thurs, fri", "closed Thu Dec 31 and Fri Jan 1"],
  ["closed all day friday, thanks", "closed Friday, Jan 1"],
  ["Shut Friday", "closed Friday, Jan 1"],
  ["open new years eve 8-noon", "open Thursday, Dec 31, 8 AM to noon"],
  ["open Dec 31 9-5pm", "open Thursday, Dec 31, 9 AM to 5 PM"],
  ["open Dec 31 6pm-2am", "open Thursday, Dec 31, 6 PM to 2 AM"],
  ["open 8am-12pm friday", "open Friday, Jan 1, 8 AM to noon"],
  ["open Dec 31 5pm-midnight", "open Thursday, Dec 31, 5 PM to midnight"],
  ["open friday", "back to your usual hours on Friday, Jan 1"],
  ["closed next friday", "Do you mean Friday, Jan 1 or Friday, Jan 8? Text it again with the date."],
  ["closed Weds", "Do you mean today or Wednesday, Jan 6? Text it again with the date."],
  ["closed Friday Jan 2", "Jan 2 is a Saturday, not a Friday. Text it again with the right date."],
  ["closed Christmas", "Dec 25 has already passed. If you mean next year, text it with the year, like Dec 25 2027."],
  ["open Dec 31 5-9", "Is that 5 in the morning or the evening? Text it with AM or PM, like 5pm-9pm."],
  ["closing early friday", "how to"],
  ["closed friday morning", "how to"],
  ["closed until Monday", "how to"],
  ["closed tonight", "how to"],
  ["closed friday open saturday", "how to"],
  ["closed mondays", "how to"],
  ["we won't be open friday", "how to"],
  ["not open friday", "how to"],
  ["friday closed", "how to"],
  ["off Friday", "how to"],
  ["friday hours 8am-12pm", "how to"],
];

/** Things owners write in answer to a review. With a draft waiting, "how to" isn't sent: they are read back as the reply. */
const REPLIES = `Closed deals fast, thanks!
Thanks Sam, we were closed Friday but glad we could help Saturday
We're open Saturday too if you ever need us
We are open 7 days a week, call anytime
Open and honest is how we work, thanks Bob
We're closed Sundays but always happy to help
Closing the job on Friday was a pleasure
Closed up the wall nicely, glad you like it
Open for business and happy to help
Opening the drain took a while, thanks for your patience
Close call with that pipe! Glad we got there in time
We are open Saturday and would love to come back
We're open tomorrow if you'd like us to take another look
Thanks for the link!
Thanks for sharing the link with your neighbors
Our link is on the website, thanks
Thank you for the review
Thanks for the kind review Sam
Send my thanks to the family
Thanks so much Sam, see you Friday
See you Dec 24
Happy holidays Sam, thanks for the review
Happy Thanksgiving to you and yours
Merry Christmas Sam!
Happy New Year, Jenny!
We appreciate it, closed today but back tomorrow
Closed today, will call you tomorrow
Closed Monday for training, sorry we missed you
We were closed on Christmas, sorry we missed your call
Sorry, we were closed that day
We're closed on weekends, sorry about that
We are closed Sunday, so sorry we missed you
Open Monday, come see us
Open tomorrow at 8, come by
Open Friday, stop in anytime
Hours were long but worth it
Your hours of patience meant a lot
Thanks for the 5 stars!
It was a pleasure
You're welcome Sam
Anytime Sam
Glad we could get your heat back on before Christmas
Stop by anytime!
Stop in and say hi
End of story, you're the best
Great customer, great job
Great, thanks Sam
Yes we did our best, thank you
No problem Sam
No worries, thanks
Pass our thanks to your wife
Skip was glad to help, thanks
Post a picture of the new sink sometime!
Say hi to the kids for me
More to come!
Just doing our job, thanks
Too kind, thank you!
Holidays are busy but worth it
Hours of work went into that one
Open 24/7 for emergencies
We're open till 6 most days
Closed the leak on Friday
Close to Christmas and you still waited for us, thanks
Closing Friday with a great review, thank you
Shut the water off Friday
Help was on the way
Auto on point as always`.split("\n");

describe("closed and open, as owners say it", () => {
  it.each(NEW_YEAR)("two days before New Year: %s", (text, want) => expect(read(text, on(2026, 12, 30))).toBe(want));

  it("on New Year's Day, Dec 31 was yesterday, not a year away", () => {
    const today = on(2027, 1, 1);
    const gone = "Dec 31 has already passed. If you mean next year, text it with the year, like Dec 31 2027.";
    expect(["closed Dec 31", "closed new years eve", "closed Dec 31 to Jan 2"].map((x) => read(x, today))).toEqual([gone, gone, gone]);
    expect(read("closed Dec 31 2027", today)).toBe("closed Friday, Dec 31 2027");
    expect(read("closed today", today)).toBe("closed Friday, Jan 1");
    expect(read("closed July 4", today)).toBe("closed Sunday, Jul 4 2027");
  });

  it("weekends when the clocks change keep every day", () => {
    expect(read("closed Mar 13 to 15", on(2027, 3, 12))).toBe("closed Sat Mar 13 to Mon Mar 15 (3 days)");
    expect(read("closed Sunday", on(2027, 3, 12))).toBe("closed Sunday, Mar 14");
    expect(read("open Mar 14 1am-3am", on(2027, 3, 12))).toBe("open Sunday, Mar 14, 1 AM to 3 AM");
    expect(read("closed tomorrow and monday", on(2027, 11, 6))).toBe("closed Sun Nov 7 and Mon Nov 8");
  });
});

describe("ordinary replies to a review", () => {
  it("none of them is an hours change, a question about hours, or LINK", () => {
    for (const text of REPLIES) {
      const p = parseHours(text, on(2026, 12, 2));
      expect(p === null || (!p.ok && p.problem === null), text).toBe(true);
      expect(isLinkText(text), text).toBe(false);
    }
  });
});

const WEEKDAYS: GoogleHoursPeriod[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((d) => ({ openDay: d, openTime: { hours: 8 }, closeDay: d, closeTime: { hours: 17 } }));
const HOW = "To change one day's hours, text it like: closed Dec 25, closed Dec 24 to 26, or open Dec 24 8am-12pm. I'll check with you before anything changes.";

describe("hours in words we don't take as a command", () => {
  it("the owner is told nothing changed, not that nothing is waiting", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.google.profile.regularHours = structuredClone(WEEKDAYS);
    await ownerTexts(t, "hello there");
    await ownerTexts(t, "We won't be open Friday");
    expect(lastText(t)).toBe(`I haven't changed anything. ${HOW}`);
  });

  it("with a draft waiting it is still their reply, read back first", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great", createTime: t.clock.now() });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    await ownerTexts(t, "Sorry, we were off Friday");
    expect(lastText(t)).toContain('I\'ll post this as your reply to Sam C.: "Sorry, we were off Friday"');
  });

  it.each(["We're closed today and back tomorrow", "Our office is closed today"])("an automatic reply (%s) is answered a few times, not for ever", async (auto) => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    for (let i = 0; i < 12; i++) await ownerTexts(t, auto);
    expect(textsTo(t).length).toBe(5);
  });
});
