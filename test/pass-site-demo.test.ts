import { beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/web/server.js";
import { createTestEnv } from "./helpers.js";
import { run } from "./pass-site-dom.js";

/** The site's script, run against the real pages. */
describe("the phone on the home page, used from start to finish", () => {
  let home = "";
  let calls = "";
  beforeAll(async () => {
    const app = await buildServer((await createTestEnv({ CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" })).ctx);
    home = (await app.inject({ url: "/" })).body;
    calls = (await app.inject({ url: "/missed-calls" })).body;
    await app.close();
  });

  const toMonday = (p: ReturnType<typeof run>) => {
    p.press("Text a job photo");
    expect(p.last()).toContain("Posted your photo to Google");
    p.press("Skip to Monday");
    return p.last();
  };

  it("counts in the Monday report only the replies this visitor posted", () => {
    const skipped = run(home);
    skipped.press("SKIP");
    skipped.press("Next review");
    skipped.press("SKIP");
    expect(toMonday(skipped)).toContain("2 new reviews, 0 replies and 1 photo posted");

    const one = run(home);
    one.press("YES");
    one.press("Next review");
    one.press("SKIP");
    expect(toMonday(one)).toContain("2 new reviews, 1 reply and 1 photo posted");

    const both = run(home);
    both.press("YES");
    both.press("Next review");
    both.press("YES");
    expect(toMonday(both)).toContain("2 new reviews, 2 replies and 1 photo posted");
    both.press("Miss a call");
    expect(both.last()).toContain("URGENT. Missed call from Luis Ortega");
  });

  it("takes typed answers: own wording is read back, and only a YES puts it on the profile", () => {
    const p = run(home);
    p.say("Thanks Sam, that was a long Sunday!");
    expect(p.last()).toContain('I\'ll post this as your reply to Sam C.: "Thanks Sam, that was a long Sunday!"');
    expect(p.$("l-items").textContent).not.toContain("long Sunday");
    p.say("yes");
    expect(p.last()).toContain("Posted your reply to Sam C.'s review");
    expect(p.$("rev-now").textContent).toContain("long Sunday");
    expect(p.$("rev-now").textContent).not.toContain("No reply yet");
  });

  it("keeps the keyboard on the buttons, stops on STOP and comes back on START", () => {
    const p = run(home);
    p.press("SKIP");
    expect(p.doc.activeElement.textContent).toBe("Next review");
    p.press("Next review");
    p.say("closed Dec 25");
    expect(p.last()).toContain("Closed Friday, Dec 25. Post this to Google?");
    p.press("NO");
    expect(p.last()).toContain("The reply to Dana L.'s review is still waiting");
    p.say("cancel");
    expect(p.last()).toContain("will be cancelled and our access to your Google profile removed on Dec 12");
    expect(p.buttons()).toEqual(["START", "Start over"]);
    p.press("START");
    expect(p.last()).toContain("New 3-star review from Dana L.");
  });

  it("starts again with another trade", () => {
    const p = run(home);
    p.$("trade-plumbing").attrs.delete("checked");
    p.$("trade-roofing").attrs.set("checked", "");
    p.$("trade-roofing").fire("change");
    p.settle();
    p.press("YES");
    expect(p.last()).toContain("Bill A.");
    expect(p.$("l-name").textContent).toBe("Summit Roofing Co.");
  });

  it("closes the menu on Escape and hands the focus back, opens a linked question, and shows one phone company", () => {
    const p = run(home, { hash: "#q-cancel" });
    expect(p.$("q-cancel").open).toBe(true);
    const menu = p.doc.querySelector(".menu")!;
    menu.open = true;
    menu.fire("keydown", { key: "Escape" });
    expect(menu.open).toBe(false);
    expect(p.doc.activeElement).toBe(menu.querySelector("summary"));

    const c = run(calls);
    const shown = () => c.doc.querySelectorAll(".carrier-card").filter((x) => x.classList.contains("show")).map((x) => x.querySelector("h3")!.textContent);
    expect(shown()).toEqual(["AT&T"]);
    c.$("carrier-sel").value = "c2";
    c.$("carrier-sel").fire("change");
    expect(shown()).toEqual(["Verizon"]);
  });
});
