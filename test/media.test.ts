import { describe, expect, it } from "vitest";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, lastText, ownerTexts } from "./helpers.js";

describe("gallery photos are never doubled", () => {
  it("adopts the gallery photo Google added when the first attempt lost its response", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    // Other photos already in the gallery, so the search has to page past them.
    for (let i = 0; i < 5; i++) t.mocks.google.media.push({ locationId: "2002", sourceUrl: `https://elsewhere.example/old-${i}.jpg`, createTime: new Date(t.clock.now().getTime() - 86400_000) });
    const url = "https://media.telnyx.example/gallery.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    t.mocks.google.loseNextMediaResponse = true;

    await ownerTexts(t, "new sump pump", { media: [{ url, contentType: "image/jpeg" }] });
    expect(t.mocks.google.media).toHaveLength(6); // reached Google, but we never heard back
    t.clock.advance(60_000);
    await drain(t.ctx);

    expect(t.mocks.google.media).toHaveLength(6);
    expect(t.mocks.google.listMediaCalls).toBeGreaterThan(1);
    expect(t.mocks.google.posts).toHaveLength(1);
    const row = await t.ctx.db.query<{ media_name: string; status: string }>(`SELECT media_name, status FROM photos`);
    expect(row.rows[0]).toEqual({ media_name: "media/6", status: "posted" });
    expect(lastText(t)).toContain("Posted your photo to Google");
  });

  it("adds the photo on retry when the first attempt never reached Google", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/retry-media.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    const real = t.mocks.google.createMedia.bind(t.mocks.google);
    let fails = 1;
    t.mocks.google.createMedia = async (...args) => {
      if (fails-- > 0) throw new Error("Google 500");
      return real(...args);
    };
    await ownerTexts(t, "water softener", { media: [{ url, contentType: "image/jpeg" }] });
    t.clock.advance(60_000);
    await drain(t.ctx);
    expect(t.mocks.google.media).toHaveLength(1);
    expect(t.mocks.google.posts).toHaveLength(1);
  });

  it("doesn't look in the gallery on a first attempt", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/first.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    await ownerTexts(t, "boiler service", { media: [{ url, contentType: "image/jpeg" }] });
    expect(t.mocks.google.listMediaCalls).toBe(0);
    expect(t.mocks.google.media).toHaveLength(1);
  });
});
