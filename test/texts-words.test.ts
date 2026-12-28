import { describe, expect, it } from "vitest";
import { draftProblems, publicCaption } from "../src/lib/draft-check.js";
import { parseHours } from "../src/lib/hours-parse.js";
import { asideOf, holdsPhoto, isAutoReply, looksLikeLateReply, soundsLikeAReply, takesPhotoBack } from "../src/lib/owner-talk.js";
import { changeRequest, isBareChange, isLooseYes, isMaybeYes, isNo, isSkip, isStopPhrase, isWrongNumber, isYes } from "../src/lib/replies.js";
import { smsSegments, toSmsText } from "../src/lib/text.js";

/** What an owner's text is taken for, reading it the way a phone keyboard or voice typing writes it. */
const list = (s: string) => s.split("|");

describe("words owners type", () => {
  it.each(list("yes!|Yea|yeah|Yeah that looks good go ahead and post that one thank you|yes please post that|YES YES|yes sir|yessir|that works|works for me|looks great|love it|go for it|absolutely|yes to both|post them all|ok send it|Kk|hey yeah post it|Yes, thanks. Post it."))("yes: %s", (x) => expect(isYes(x)).toBe(true));
  it.each(list("yes thank you so much|Yes we can fix that Tuesday|yes no|yes but shorter|Great working with you|Good job Sam|Thanks|yes?|Yes it was a pleasure|OK so she never paid|Perfect customer, thanks Ann|do it yourself|send it to her"))("not a yes: %s", (x) => expect(isYes(x)).toBe(false));
  it.each(list("that works|looks great|ok|👍|absolutely|Kk|love it"))("a yes that may be a comment: %s", (x) => expect(isLooseYes(x)).toBe(true));
  it.each(list("cool|Nice|fine|10-4|yes?|got it"))("asked about first: %s", (x) => expect([isMaybeYes(x), isYes(x)]).toEqual([true, false]));
  it.each(list("no way|no don't|dont post that|don’t post that|No dont post it|not that one|never mind|nevermind|nvm|forget it|delete it|leave it|nope"))("no: %s", (x) => expect(isNo(x) && !isSkip(x)).toBe(true));
  it.each(list("skip it please|please skip|lets skip this one|no, skip it|skip that"))("skip: %s", (x) => expect(isSkip(x)).toBe(true));
  it.each(list("No problem Sam, any time|Not that one of our guys would do that, Sam|Never mind the mess, Ann|Skip the line next time Ann"))("not a no: %s", (x) => expect(isNo(x) || isSkip(x)).toBe(false));

  it.each(list("cancel please|Please cancel|cancel my subscription|I want to cancel|cancel my free trial now please|I'd like to cancel my account please|can you cancel my plan|yes cancel|Cancel profile pilot|no more texts|take me off your list|remove me from this list|Leave me alone|don't text me again"))("asks to leave: %s", (x) => expect(isStopPhrase(x)).toBe(true));
  it.each(list("how do I cancel|cancel it|cancel that|don't cancel|I don't want to cancel|sorry you had to cancel|Sorry we had to cancel on you Ann, we'll make it up|You can cancel any time with us|they cancelled my trial run of the pump|Don't text me, call the office and we'll sort it out"))("doesn't: %s", (x) => expect(isStopPhrase(x)).toBe(false));
  it("knows a phone that isn't theirs", () => {
    for (const x of list("wrong number|Sorry wrong number|you have the wrong person|I didn't sign up for this|not me")) expect(isWrongNumber(x), x).toBe(true);
    for (const x of list("the wrong number is on my profile|yes|not now")) expect(isWrongNumber(x), x).toBe(false);
  });

  it.each([
    ["yes and say thanks to Mike", "say thanks to Mike"],
    ["Yes, mention the crew", "mention the crew"],
    ["no make it shorter", "make it shorter"],
    ["yeah um tell her thank you so much", "tell her thank you so much"],
    ["yes but say thanks to Mike", "say thanks to Mike"],
    ["yes and thank them for the cookies", "thank them for the cookies"],
  ])("a change, not words to post: %s", (x, change) => expect(changeRequest(x)).toBe(change));
  it("a change they haven't spelled out", () => {
    for (const x of list("edit|change it|I want to change it|I don't like it|something else")) expect(isBareChange(x), x).toBe(true);
    for (const x of list("change the name|Fix it right the first time, that's us")) expect(isBareChange(x), x).toBe(false);
  });

  it.each([
    ["who", "who is this|Whos this?|what is this|are you a bot|is this a real person"],
    ["person", "can I talk to a person|call me|is anyone there?|what's your number"],
    ["how", "I need help|how does this work|what do I do now"],
    ["thanks", "thanks|Thank you!|ok ty|thanks so much"],
    ["later", "not now|busy|not now im driving|I'll do it later|wait|hold on|give me a minute|hold up im on a roof|remind me tomorrow|busy call you later"],
    ["again", "what did they say|send it again|which one|who wrote this|show me the review"],
    ["fake", "this is fake|not my customer|never worked for this guy|how do I report this|I don't know this person|Spam"],
    ["undo", "undo|oops wrong picture|take that down|wait take it down|delete my reply|that caption is wrong|I didn't mean to post that"],
    ["confused", "huh?|??|what|yes no|I don't understand"],
    ["account", "billing|how much is this|update my card|I need an invoice|change my plan"],
    ["numbers", "stats|how am I doing"],
    ["hello", "good morning|hey|lol"],
    ["posted", "did it post|is it up yet?|did you post that"],
    ["cancel_how", "how do I cancel|can I cancel this"],
    ["cancel_which", "cancel it|no cancel that"],
  ] as const)("meant for us (%s): %s", (kind, xs) => {
    for (const x of list(xs)) expect([x, asideOf(x)]).toEqual([x, kind]);
  });

  const OWN_REPLIES = list(
    "Thanks for the great review!|Thank you Sam, see you next time|Great working with you Sam, thank you|Glad we could help|Good to hear, thanks Ann|Yes, it was a pleasure Sam!|Appreciate it Sam|No problem Sam, glad it's fixed|Sorry about that, please call the office|Thank you for the kind words. Tell your friends!|Wait times are long this week, sorry Ann|We're not the company you used, but thank you for reaching out|What a nice review, thank you|Sorry you feel that way. We never worked at your address, call us so we can look into it|Not what we like to hear. Call me and we'll talk it through, Bob|Thanks! Put in a good word for us|How about that! Thanks Ann|Undoing 30 years of bad wiring is what we do, thank you|Later this week works for a follow up, thank you|I don't know what happened but I'm sorry Ann|Busy week but it was worth it, thanks Ann|Thanks for that|Say hi to the dog, thanks!",
  );
  it.each(OWN_REPLIES)("words for a customer stay words for a customer: %s", (x) => {
    const taken = x === "Thanks for that" ? "thanks" : null; // short enough to be said to us; POST: gets it posted
    expect(asideOf(x)).toBe(taken);
    expect([isYes(x), isMaybeYes(x), isNo(x), isSkip(x), isStopPhrase(x), isAutoReply(x), changeRequest(x), isBareChange(x), takesPhotoBack(x)]).toEqual([false, false, false, false, false, false, null, false, false]);
    expect(soundsLikeAReply(x, "")).toBe(true);
  });
  it.each(list("on my way|she never paid me|this guy is lying we were there|can you post this on facebook too|that was my wife|closed christmas and the day after|be there in 20|did you get my photo"))("hardly a reply to a customer: %s", (x) => expect(soundsLikeAReply(x, "Ann")).toBe(false));
  it("takes a name, or another alphabet, as a reply", () => {
    expect(soundsLikeAReply("Any time Ann", "Ann")).toBe(true);
    expect(soundsLikeAReply("Спасибо за отзыв", "Ann")).toBe(true);
    expect(looksLikeLateReply("Any time Ann!", "Ann")).toBe(true);
    for (const x of ["thanks", "running late today", "can you thank Ann for me?"]) expect(looksLikeLateReply(x, "Ann"), x).toBe(false);
  });

  it.each([
    "I'm driving with Do Not Disturb While Driving turned on. I'll see your message when I get where I'm going.",
    "(I'm not receiving notifications. If this is urgent, reply \"urgent\" to send a notification through with your original message.)",
    "I’m driving right now, I’ll text you later",
    "Auto-reply: I'm on a job and will get back to you.",
    "This is an automated message. We are closed.",
    "I am out of the office and will respond when I return",
  ])("a phone answering by itself: %s", (x) => expect(isAutoReply(x)).toBe(true));
  it.each(list("I'm driving|Sorry, we were driving to another job. Call me Ann|Auto shop job, new lights in. Thanks Sam!|yes"))("a person: %s", (x) => expect(isAutoReply(x)).toBe(false));

  it("photos they don't want up", () => {
    for (const x of list("do not post this|dont post this one yet its not done|just for you|not for google|Don't post")) expect(holdsPhoto(x), x).toBe("no");
    for (const x of list("post this tomorrow|post it on Friday|Post this one later please")) expect(holdsPhoto(x), x).toBe("later");
    for (const x of list("new sink|don't post the address|water heater we put in tomorrow's rental|posted a new sign out front|finished Friday")) expect(holdsPhoto(x), x).toBeNull();
    for (const x of list("wrong photo|oops|don't post that|no wrong pic|cancel that photo|delete the photo")) expect(takesPhotoBack(x), x).toBe(true);
  });

  it("reads the day after and the day before", () => {
    const today = { year: 2026, month: 12, day: 2, weekday: 3 };
    const days = (x: string) => {
      const p = parseHours(x, today);
      return p?.ok ? p.change.dates.map((d) => `${d.month}/${d.day}`) : p;
    };
    expect(days("closed christmas and the day after")).toEqual(["12/25", "12/26"]);
    expect(days("closed the day after christmas")).toEqual(["12/26"]);
    expect(days("closed the day after")).toBeNull();
  });
});

describe("what goes in a text or on Google", () => {
  it("a letter with a stroke doesn't double a text", () => {
    const x = "Draft reply in Vietnamese: \"Cảm ơn quý khách rất nhiều! Rất vui được phục vụ.\" Reply YES to post it, SKIP to skip, or text your own reply.";
    expect([smsSegments(x), smsSegments(toSmsText(x))]).toEqual([3, 1]);
    expect(toSmsText("Łukasz")).toBe("Lukasz");
  });

  const check = (reply: string, reviewText: string, starRating = 5) => draftProblems({ reply, reviewText, starRating, maxChars: 320, businessName: "Pipes 24" });
  it("drafts give no numbers the review didn't, and ask nobody to change a review", () => {
    expect(check("Glad we got there in 45 minutes, Sam!", "Quick service")).toEqual(["invented"]);
    expect(check("Thanks from all of us, 20 years and counting.", "Quick service")).toEqual(["invented"]);
    expect(check("Glad we got there in 45 minutes, Sam! Thanks for the 5 stars. Pipes 24", "Here in 45 minutes")).toEqual([]);
    expect(check("Sorry to hear that. Please call us and consider updating your review.", "Bad", 1)).toEqual(["asks_to_change"]);
    expect(check("I'm sorry to hear that. It won't happen again.", "Bad", 1)).toEqual(["admits_fault"]);
    expect(check("Hope your trip out of town went well!", "Good", 5)).toEqual(["private_detail"]);
  });

  it("captions leave out swearing and customers' names", () => {
    expect(publicCaption("New heater in for Mrs. Jones. All tested and running.")).toBe("All tested and running.");
    expect(publicCaption("a deck for mr ortiz")).toBe("");
    expect(publicCaption("That damn valve is gone. New one in.")).toBe("New one in.");
    expect(publicCaption("New Mr. Cool mini split on the wall.")).toBe("New Mr. Cool mini split on the wall.");
    expect(publicCaption("Another one from Mr. Fix. Done.", "Mr. Fix Plumbing")).toBe("Another one from Mr. Fix. Done.");
  });
});
