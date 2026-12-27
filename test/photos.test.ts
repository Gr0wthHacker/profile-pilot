import { describe, expect, it } from "vitest";
import { createActiveAccount, createTestEnv, drain, fakeJpeg, lastText, ownerTexts } from "./helpers.js";

describe("texted job photo becomes a gallery photo and a local post", () => {
  it("stores, captions, adds to the gallery, posts with a CALL button and texts the link back", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/abc.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });

    expect(await ownerTexts(t, "new water heater install in the garage", { media: [{ url, contentType: "image/jpeg" }] })).toBe("photo");

    expect(t.mocks.storage.objects.size).toBe(1);
    expect(t.mocks.llm.captions[0]).toEqual({ businessName: "Rivera Plumbing", ownerText: "new water heater install in the garage" });
    expect(t.mocks.google.media).toHaveLength(1);
    expect(t.mocks.google.media[0]?.sourceUrl).toMatch(/^https:\/\/storage\.example\.test\//);
    expect(t.mocks.google.posts).toHaveLength(1);
    expect(t.mocks.google.posts[0]?.summary).toBe("Another job done by Rivera Plumbing: new water heater install in the garage.");
    expect(lastText(t)).toBe(
      'Posted your photo to Google with this caption: "Another job done by Rivera Plumbing: new water heater install in the garage."\n\nSee it: https://local.google.com/place?post=1',
    );
    const row = await t.ctx.db.query<{ status: string; width: number; height: number }>(`SELECT status, width, height FROM photos`);
    expect(row.rows[0]).toEqual({ status: "posted", width: 1200, height: 900 });
  });

  it("refuses a photo Google won't take and says why", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/tiny.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(120, 90, 20_000) });
    await ownerTexts(t, "", { media: [{ url, contentType: "image/jpeg" }] });
    t.clock.advance(61_000); // an uncaptioned photo waits a minute for words sent separately
    await drain(t.ctx);
    expect(t.mocks.google.posts).toHaveLength(0);
    expect(lastText(t)).toBe("That photo is too small for Google (it needs at least 250 pixels a side). Nothing was posted.");
  });

  it("treats a photo as a photo even while a review draft is waiting", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great" });
    const { enqueue } = await import("../src/queue/queue.js");
    const { drain } = await import("../src/queue/worker.js");
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    const url = "https://media.telnyx.example/job.png";
    const png = Buffer.alloc(30_000);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(800, 16);
    png.writeUInt32BE(600, 20);
    // Real chunks: a header, then the picture up to the end of the file.
    png.writeUInt32BE(13, 8);
    png.write("IHDR", 12, "latin1");
    png.writeUInt32BE(png.length - 45, 33);
    png.write("IDAT", 37, "latin1");
    t.mocks.sms.media.set(url, { data: png });
    await ownerTexts(t, "yes", { media: [{ url, contentType: "image/png" }] });
    expect(t.mocks.google.posts).toHaveLength(1);
    expect(t.mocks.google.replies).toHaveLength(0); // the "yes" was the caption hint, not an approval
  });
});
