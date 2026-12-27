import { describe, expect, it } from "vitest";
import { LlmDeclinedError } from "../src/adapters/types.js";
import { smsSegments } from "../src/lib/text.js";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

const HOUR = 3600_000;

/** A JPEG with an Exif block naming a phone and a place, padded to a size Google takes. */
function withExif(): Buffer {
  const body = Buffer.from("Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0 iPhone GPS 30.2672N 97.7431W", "latin1");
  const seg = Buffer.concat([Buffer.from([0xff, 0xe1, 0, body.length + 2]), body]);
  const j = fakeJpeg(1200, 900);
  return Buffer.concat([j.subarray(0, 2), seg, j.subarray(2)]);
}

const photo = (t: TestEnv, name: string, data = fakeJpeg(1200, 900)) => {
  const url = `https://media.telnyx.example/${name}`;
  t.mocks.sms.media.set(url, { data, contentType: "image/jpeg" });
  return { url, contentType: "image/jpeg" };
};

describe("a customer's privacy in job photos", () => {
  it("the photo's GPS position is gone before it is stored, shown to the model or published", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    let seen: Buffer | undefined;
    const write = t.mocks.llm.writeCaption.bind(t.mocks.llm);
    t.mocks.llm.writeCaption = async (i) => {
      seen = i.image.data;
      return write(i);
    };
    await ownerTexts(t, "new heater", { media: [photo(t, "a.jpg", withExif())] });
    const stored = [...t.mocks.storage.objects.values()][0]!.data;
    for (const b of [stored, seen!]) {
      expect(b.includes("97.7431")).toBe(false);
      expect(b.includes("iPhone")).toBe(false);
    }
    expect(t.mocks.google.posts).toHaveLength(1);
  });

  it("a house address or phone number in the note never reaches the public caption", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.llm.writeCaption = async () => ({ caption: "New water heater in at 12 Oak St for a happy family. All tested and running. Call us on 512-555-0142." });
    await ownerTexts(t, "Mrs Jones, 12 Oak St", { media: [photo(t, "a.jpg")] });
    expect(t.mocks.google.posts[0]!.summary).toBe("All tested and running.");
    t.mocks.llm.writeCaption = async () => ({ caption: "At 12 Oak St." });
    await ownerTexts(t, "x y", { media: [photo(t, "b.jpg")] });
    expect(t.mocks.google.posts[1]!.summary).toBe("A recent job by Rivera Plumbing.");
  });

  it("an invoice texted by mistake is held back; POST ANYWAY puts it up", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.llm.holdBackNext = "an invoice with a customer's name on it.";
    await ownerTexts(t, "for the books", { media: [photo(t, "inv.jpg")] });
    expect(lastText(t)).toBe("I held that photo back because it looks like it shows an invoice with a customer's name on it. If it's fine for everyone to see, send it again with the words POST ANYWAY. Nothing was posted.");
    expect(t.mocks.google.media).toHaveLength(0);
    t.mocks.llm.holdBackNext = "an invoice";
    await ownerTexts(t, "my new price list, post anyway", { media: [photo(t, "inv.jpg")] });
    expect(t.mocks.google.posts).toHaveLength(1);
    expect(t.mocks.llm.captions.at(-1)!.ownerText).toBe("my new price list,");
  });

  it("a picture the model won't look at is refused once, not retried and not posted", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    let calls = 0;
    t.mocks.llm.writeCaption = async () => {
      calls++;
      throw new LlmDeclinedError(null);
    };
    await ownerTexts(t, "look", { media: [photo(t, "a.jpg")] });
    expect(calls).toBe(1);
    expect(lastText(t)).toBe("I can't use that photo. Try a different one. Nothing was posted.");
    expect(t.mocks.google.media).toHaveLength(0);
  });
});

describe("several photos in one text", () => {
  it("posts the first and adds the rest to the gallery, spaced out, with one text up front", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await ownerTexts(t, "before and after", { media: ["a", "b", "c"].map((n) => photo(t, `${n}.jpg`)) });
    expect(textsTo(t)[0]).toBe("Got 3 photos. I'll post the first one and add the other 2 to the photos on your profile.");
    expect(t.mocks.google.media).toHaveLength(1);
    t.clock.advance(30_000);
    await drain(t.ctx);
    expect(t.mocks.google.media).toHaveLength(3);
    expect(t.mocks.google.posts).toHaveLength(1);
    expect(textsTo(t)).toHaveLength(2);
    const r = await t.ctx.db.query(`SELECT 1 FROM photos WHERE status = 'posted'`);
    expect(r.rowCount).toBe(3);
  });

  it("takes 10 at most and says so, and says when one of the extras can't go up", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const media = Array.from({ length: 14 }, (_, i) => photo(t, `${i}.jpg`, i === 4 ? fakeJpeg(100, 100) : undefined));
    await ownerTexts(t, "big job", { media });
    expect(textsTo(t)[0]).toContain("Got 10 photos. I'll post the first one and add the other 9");
    expect(textsTo(t)[0]).toContain("I can take 10 at a time");
    for (let i = 0; i < 12; i++) {
      t.clock.advance(10_000);
      await drain(t.ctx);
    }
    expect(t.mocks.google.media).toHaveLength(9);
    expect(lastText(t)).toBe("One of the extra photos didn't go up. That photo is too small for Google (it needs at least 250 pixels a side).");
  });
});

describe("what the owner hears about a photo", () => {
  it("is told when Google turns the post down after we said it was posted", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.google.nextPostState = "PROCESSING";
    await ownerTexts(t, "new heater", { media: [photo(t, "a.jpg")] });
    t.clock.advance(HOUR);
    await drain(t.ctx);
    expect(lastText(t)).toContain("Posted your photo");
    t.mocks.google.nextPostState = "REJECTED";
    t.clock.advance(5 * HOUR);
    await drain(t.ctx);
    expect(lastText(t)).toContain("Google turned down the post I made with your photo");
    t.clock.advance(48 * HOUR);
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(2);
  });

  it("an iPhone HEIC photo gets a way out, and one over 8 MB isn't blamed on a passing error", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    await ownerTexts(t, "deck", { media: [photo(t, "a.heic", Buffer.concat([Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1", "latin1"), Buffer.alloc(40_000)]))] });
    expect(lastText(t)).toBe("That photo is in the iPhone HEIC format, and Google only takes JPG or PNG. Take a screenshot of it and text me that instead. Nothing was posted.");
    t.mocks.sms.downloadMedia = async () => {
      throw new Error("Response too large");
    };
    await ownerTexts(t, "deck", { media: [photo(t, "big.jpg")] });
    expect(lastText(t)).toBe("That photo is over Google's 5 MB limit. Try a smaller one. Nothing was posted.");
  });

  it("a long caption still fits in the text that confirms it", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    t.mocks.llm.writeCaption = async () => ({ caption: "We put in a new heater and it went well. ".repeat(60).trim() });
    await ownerTexts(t, "new heater", { media: [photo(t, "a.jpg")] });
    expect(t.mocks.google.posts[0]!.summary.length).toBeLessThanOrEqual(700);
    expect(t.mocks.google.posts[0]!.summary).toMatch(/went well\.$/);
    expect(smsSegments(lastText(t))).toBeLessThanOrEqual(10);
  });
});
