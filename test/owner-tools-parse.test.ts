import { describe, expect, it } from "vitest";
import { changeText, commandDates, HOLIDAYS, parseHours, type Today, weekdayOf } from "../src/lib/hours-parse.js";
import { isoDate, type LocalDate } from "../src/lib/time.js";

const day = (year: number, month: number, d: number): Today => ({ year, month, day: d, weekday: weekdayOf({ year, month, day: d }) });
const WED = day(2026, 12, 2);
const DEC30 = day(2026, 12, 30); // a Wednesday
const says = (text: string, today = WED) => {
  const r = parseHours(text, today);
  return r === null ? null : r.ok ? changeText(r.change, today) : (r.problem ?? "unclear");
};

describe("reading an hours change", () => {
  it("reads the ways an owner says it, with real dates", () => {
    const cases: Array<[string, string]> = [
      ["closed Friday", "closed Friday, Dec 4"],
      ["We're closed Friday!", "closed Friday, Dec 4"],
      ["We’re closed on fri.", "closed Friday, Dec 4"],
      ["closed this Friday please", "closed Friday, Dec 4"],
      ["closed Dec 25", "closed Friday, Dec 25"],
      ["Closed 12/25", "closed Friday, Dec 25"],
      ["closed Friday, Dec 25", "closed Friday, Dec 25"],
      ["closed christmas day", "closed Friday, Dec 25"],
      ["closed Dec 24 to 26", "closed Thu Dec 24 to Sat Dec 26 (3 days)"],
      ["closed Dec 24–26", "closed Thu Dec 24 to Sat Dec 26 (3 days)"],
      ["closed 12/24-12/26", "closed Thu Dec 24 to Sat Dec 26 (3 days)"],
      ["closed Christmas Eve and Christmas", "closed Thu Dec 24 and Fri Dec 25"],
      ["closed Dec 24, 26 and 31", "closed Thu Dec 24, Sat Dec 26 and Thu Dec 31"],
      ["closed today", "closed Wednesday, Dec 2"],
      ["closed tomorrow", "closed Thursday, Dec 3"],
      ["closed the 5th", "closed Saturday, Dec 5"],
      ["closed the 1st", "closed Friday, Jan 1"],
      ["open Dec 24 8-12", "open Thursday, Dec 24, 8 AM to noon"],
      ["open Dec 24, 8am to 12pm", "open Thursday, Dec 24, 8 AM to noon"],
      ["open 8-12 Dec 24", "open Thursday, Dec 24, 8 AM to noon"],
      ["open Dec 24 to 26 9-5pm", "open Thu Dec 24 to Sat Dec 26 (3 days), 9 AM to 5 PM"],
      ["open Friday", "back to your usual hours on Friday, Dec 4"],
      ["open Dec 8-12", "back to your usual hours on Tue Dec 8 to Sat Dec 12 (5 days)"],
    ];
    for (const [text, want] of cases) expect(says(text), text).toBe(want);
  });

  it("works out AM and PM, and hours past midnight", () => {
    const span = (s: string) => says(`open Dec 24 ${s}`)?.replace("open Thursday, Dec 24, ", "");
    expect(span("7:30-4")).toBe("7:30 AM to 4 PM");
    expect(span("8-8")).toBe("8 AM to 8 PM");
    expect(span("1-5")).toBe("1 PM to 5 PM");
    expect(span("11-3pm")).toBe("11 AM to 3 PM");
    expect(span("18:00-22:00")).toBe("6 PM to 10 PM");
    expect(span("6pm-2am")).toBe("6 PM to 2 AM");
    expect(span("5pm-12am")).toBe("5 PM to midnight");
    expect(span("noon to 4")).toBe("noon to 4 PM");
    expect(span("5-9")).toContain("morning or the evening");
    expect(says("open Dec 24 24 hours")).toContain("doesn't take a full 24 hours");
    expect(says("open Dec 24 8am-8am")).toContain("doesn't take a full 24 hours");
    const r = parseHours("open Dec 24 6pm-2am", WED);
    expect(r).toEqual({ ok: true, change: { kind: "open", dates: [{ year: 2026, month: 12, day: 24 }], open: 1080, close: 1560 } });
  });

  it("rolls over the year, and asks about a date that has just gone", () => {
    expect(says("closed Jan 1", DEC30)).toBe("closed Friday, Jan 1");
    expect(says("closed Dec 31 to Jan 2", DEC30)).toBe("closed Thu Dec 31 to Sat Jan 2 (3 days)");
    expect(says("closed Dec 31 to 2", DEC30)).toBe("closed Thu Dec 31 to Sat Jan 2 (3 days)");
    expect(says("closed new years", DEC30)).toBe("closed Friday, Jan 1");
    expect(says("closed Dec 25", DEC30)).toBe("Dec 25 has already passed. If you mean next year, text it with the year, like Dec 25 2027.");
    expect(says("closed Dec 25 2027", DEC30)).toBe("closed Saturday, Dec 25 2027");
    expect(says("closed Christmas", DEC30)).toContain("already passed");
    expect(says("closed July 4", DEC30)).toBe("closed Sunday, Jul 4 2027");
    expect(says("closed Feb 29", day(2028, 1, 10))).toBe("closed Tuesday, Feb 29");
    expect(says("closed Feb 29", day(2027, 1, 10))).toContain("more than a year away"); // no such day in 2027
    expect(says("closed Jan 4 2029", DEC30)).toContain("more than a year away");
  });

  it("asks rather than guesses", () => {
    expect(says("closed Wednesday")).toBe("Do you mean today or Wednesday, Dec 9? Text it again with the date.");
    expect(says("closed next Friday")).toBe("Do you mean Friday, Dec 4 or Friday, Dec 11? Text it again with the date.");
    expect(says("closed Thursday, Dec 25")).toBe("Dec 25 is a Friday, not a Thursday. Text it again with the right date.");
    expect(says("closed Dec 20 to Jan 2")).toContain("up to 6 closed days in a row");
    for (const s of ["closed early Friday", "closed Friday at 2", "open Friday 8am", "closed Dec 24 and 20", "closed next week", "closed Dec 26 to 24", "closed Feb 30"]) expect(says(s), s).toBe("unclear");
  });

  it("never reads an ordinary reply as a command", () => {
    for (const s of [
      "Closed deals fast, thanks!",
      "Closed that one out quickly, glad you're happy",
      "Open to feedback any time",
      "Open communication matters to us. Thank you!",
      "Closed",
      "open",
      "Thanks! We're open Friday if you need us",
      "Sorry we were closed on Friday, call me and I'll make it right",
      "Thank you Sam, see you Dec 25",
      "We opened Friday just for you",
      "Closing the loop on this: we fixed the leak on Friday and the drywall is done",
      "YES",
      "SKIP",
      "We appreciate you",
      "Great working with you, Friday was fun",
    ]) {
      expect(parseHours(s, WED), s).toBeNull();
    }
    // These name a day after "open" or "closed", so they're never acted on, only asked about when no draft is waiting.
    for (const s of ["Open Friday if you want to stop by", "Closed on Friday but they still came out"]) expect(parseHours(s, WED)?.ok ?? false, s).toBe(false);
  });

  it("what it tells the owner to text to undo a change means the same days", () => {
    for (const [s, today] of [["closed Friday", WED], ["closed Dec 24 to 26", WED], ["closed Dec 24, 26 and 31", WED], ["closed Dec 31 to Jan 2", DEC30], ["closed July 4", DEC30], ["closed Jan 1", DEC30]] as const) {
      const a = parseHours(s, today);
      if (!a?.ok) throw new Error(s);
      const b = parseHours(`open ${commandDates(a.change.dates, today)}`, today);
      expect(b, s).toEqual({ ok: true, change: { kind: "usual", dates: a.change.dates } });
    }
  });

  it("knows the holidays", () => {
    const on = (year: number) => Object.fromEntries(HOLIDAYS.map((h) => [h.key, isoDate(h.on(year) as LocalDate)]));
    expect(on(2026)).toEqual({ new_year: "2026-01-01", memorial_day: "2026-05-25", july_4: "2026-07-04", labor_day: "2026-09-07", thanksgiving: "2026-11-26", christmas: "2026-12-25" });
    expect(on(2027)).toEqual({ new_year: "2027-01-01", memorial_day: "2027-05-31", july_4: "2027-07-04", labor_day: "2027-09-06", thanksgiving: "2027-11-25", christmas: "2027-12-25" });
  });
});
