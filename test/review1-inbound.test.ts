import { describe, expect, it } from "vitest";
import { SendRejectedError } from "../src/adapters/types.js";
import { HOUR } from "../src/lib/time.js";
import { enqueue } from "../src/queue/queue.js";
import { runOnce } from "../src/queue/worker.js";
import { requireAccount } from "../src/services/accounts.js";
import { recordReceipt } from "../src/services/delivery.js";
import { requestMobileChange } from "../src/services/details.js";
import { createActiveAccount, createTestEnv, drain, lastText, ownerTexts, type TestEnv, textsTo } from "./helpers.js";

async function newReview(t: TestEnv, accountId: string) {
  const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work." });
  await enqueue(t.ctx, "review.notification", { accountId, reviewName: r.name, notificationType: "NEW_REVIEW" });
  await drain(t.ctx);
}

describe("START from someone who is already on", () => {
  it("turns a blocked phone back on and asks again, instead of reading START as a review reply", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const send = t.mocks.sms.send.bind(t.mocks.sms);
    t.mocks.sms.send = async () => {
      throw new SendRejectedError("Telnyx refused the text: 40300", "blocked", "40300");
    };
    await newReview(t, a.id);
    expect(t.mocks.email.sent.some((m) => m.text.includes("text the word START to"))).toBe(true);
    t.mocks.sms.send = send;
    t.clock.advance(HOUR);
    expect(await ownerTexts(t, "START")).toBe("start");
    expect(textsTo(t)[0]).toBe("Profile Pilot: texts to this phone are on. Reply HELP for help, STOP to cancel.");
    expect(lastText(t)).toContain("New 5-star review from Sam C.");
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(JSON.stringify(t.mocks.google.replies)).not.toContain("START");
  });

  it("leaves a draft they have already seen alone", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await newReview(t, a.id);
    t.clock.advance(HOUR);
    await ownerTexts(t, "Start");
    expect(textsTo(t)).toHaveLength(2);
    await ownerTexts(t, "YES");
    expect(t.mocks.google.replies).toHaveLength(1);
  });
});

const NEW = "+12145550177";

describe("moving to a new number", () => {
  it("a new number that can't get texts says nothing about the phone the owner has", async () => {
    for (const refusedAtOnce of [true, false]) {
      const t = await createTestEnv();
      const a = await createActiveAccount(t);
      const send = t.mocks.sms.send.bind(t.mocks.sms);
      if (refusedAtOnce)
        t.mocks.sms.send = async (m) => {
          if (m.to === NEW) throw new SendRejectedError("Telnyx refused the text: 40001", "bad_number", "40001");
          return send(m);
        };
      await requestMobileChange(t.ctx, a, NEW);
      await drain(t.ctx);
      if (!refusedAtOnce) await recordReceipt(t.ctx, { providerId: t.mocks.sms.sent.find((m) => m.to === NEW)!.providerId, status: "failed", code: "40001", detail: "Not routable", reason: "bad_number" });
      await drain(t.ctx);
      expect(t.mocks.email.sent.filter((m) => m.subject.includes("aren't reaching you"))).toEqual([]);
      expect((await requireAccount(t.ctx, a.id)).mobile).toBe(a.mobile);
    }
  });

  it("a number that said stop isn't texted again when the owner asks again, but its own START still works", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    expect(await requestMobileChange(t.ctx, a, NEW)).toBe("texted");
    await drain(t.ctx);
    await ownerTexts(t, "Stop texting me", { from: NEW });
    expect(lastText(t, NEW)).toBe("Profile Pilot: OK, you won't get any texts from us at this number.");
    expect(await requestMobileChange(t.ctx, await requireAccount(t.ctx, a.id), NEW)).toBe("start");
    await drain(t.ctx);
    expect(textsTo(t, NEW)).toHaveLength(2);
    await ownerTexts(t, "START", { from: NEW });
    expect((await requireAccount(t.ctx, a.id)).mobile).toBe(NEW);
  });

  it("STOP covers an account of its own that phone has set up meanwhile", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await requestMobileChange(t.ctx, a, NEW);
    const own = await createActiveAccount(t, { mobile: NEW, locationId: "777" });
    await ownerTexts(t, "STOP", { from: NEW });
    expect(await requireAccount(t.ctx, own.id)).toMatchObject({ sms_opted_out_at: expect.any(Date), offboard_at: expect.any(Date) });
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ pending_mobile: null, sms_opted_out_at: null });
  });

  it("a draft held for the morning is asked once, on the new number", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.clock.set(new Date("2026-12-03T01:59:00Z")); // 8:59 in the evening in New York
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work." });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    while (!(await t.ctx.db.query(`SELECT 1 FROM messages WHERE kind = 'review_prompt'`)).rowCount) await runOnce(t.ctx);
    t.clock.advance(2 * 60_000); // past nine before the text goes: it waits
    await drain(t.ctx);
    await requestMobileChange(t.ctx, a, NEW);
    await drain(t.ctx);
    await ownerTexts(t, "YES", { from: NEW });
    t.clock.set(new Date("2026-12-03T13:05:00Z"));
    await drain(t.ctx);
    expect(textsTo(t, NEW).filter((x) => x.includes("5-star review from Sam C."))).toHaveLength(1);
    expect(textsTo(t).filter((x) => x.includes("Sam C."))).toEqual([]);
  });
});
