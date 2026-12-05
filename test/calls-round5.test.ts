import { describe, expect, it } from "vitest";
import { handleVoiceEvent, provisionNumber, releaseNumber } from "../src/calls/service.js";
import type { VoiceEvent } from "../src/calls/types.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { requireAccount } from "../src/services/accounts.js";
import { createActiveAccount, createTestEnv, drain, type TestEnv, textsTo } from "./helpers.js";

const env = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };
let seq = 0;
function ev(e: Partial<VoiceEvent> & Pick<VoiceEvent, "type" | "callControlId">): VoiceEvent {
  return { eventId: `r5-${++seq}`, direction: "incoming", from: "+15125550199", to: "", ...e };
}
async function callsAccount(t: TestEnv) {
  const a = await createActiveAccount(t);
  await t.ctx.db.query(`UPDATE accounts SET plan = 'calls' WHERE id = $1`, [a.id]);
  await provisionNumber(t.ctx, a.id);
  await drain(t.ctx);
  return requireAccount(t.ctx, a.id);
}
async function settle(t: TestEnv) {
  for (let i = 0; i < 8; i++) {
    t.clock.advance(6_000);
    await drain(t.ctx);
  }
}

describe("Calls round 5", () => {
  it("deletes the carrier's copy of a recording once ours is saved", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    const to = a.voice_number!;
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "d1", to }));
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: "d1", to, clientState: v.last("d1")?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: "d1", to, clientState: v.last("d1")?.state }));
    v.recordings.set("https://rec.example/d1.mp3", Buffer.from("Dana"));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: "d1", to, clientState: v.last("d1")?.state, recordingUrl: "https://rec.example/d1.mp3", recordingId: "rec-d1" }));
    await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: "d1", to }));
    await settle(t);
    expect(v.deletedRecordings).toEqual(["rec-d1"]);
  });

  it("a failed recording moves the caller on to the next question", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    const to = a.voice_number!;
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "e1", to }));
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: "e1", to, clientState: v.last("e1")?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: "e1", to, clientState: v.last("e1")?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_error", callControlId: "e1", to, clientState: v.last("e1")?.state }));
    expect(v.last("e1")).toMatchObject({ action: "speak", state: { step: "job" } });
  });

  it("a call to a held number hears a notice, and the owner is told once a week that forwarding is still on", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET plan = 'pilot' WHERE id = $1`, [a.id]);
    await releaseNumber(t.ctx, a.id);
    await drain(t.ctx);
    const v = t.mocks.voice;
    const before = textsTo(t).length;
    for (const id of ["h1", "h2"]) {
      await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to: a.voice_number! }));
      await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: id, to: a.voice_number!, clientState: v.last(id)?.state }));
      await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: id, to: a.voice_number!, clientState: v.last(id)?.state }));
      expect(v.commands.filter((c) => c.callControlId === id).map((c) => c.action)).toEqual(["answer", "speak", "hangup"]);
    }
    await drain(t.ctx);
    const reminders = textsTo(t).slice(before).filter((s) => s.includes("call forwarding is still on"));
    expect(reminders).toHaveLength(1);
    expect(v.commands.some((c) => c.action === "record")).toBe(false);
  });

  it("a caller who leaves a message always gets through, even after a flood of hang-ups", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const v = t.mocks.voice;
    const to = a.voice_number!;
    for (let i = 0; i < 20; i++) {
      await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: `f${i}`, to, from: `+1202555${String(1000 + i)}` }));
      await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: `f${i}`, to, from: `+1202555${String(1000 + i)}` }));
      t.clock.advance(60_000);
      await drain(t.ctx);
    }
    expect(textsTo(t).filter((s) => s.includes("Missed call"))).toHaveLength(15); // hourly cap on hang-ups
    await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: "real", to }));
    await handleVoiceEvent(t.ctx, ev({ type: "answered", callControlId: "real", to, clientState: v.last("real")?.state }));
    await handleVoiceEvent(t.ctx, ev({ type: "speak_ended", callControlId: "real", to, clientState: v.last("real")?.state }));
    v.recordings.set("https://rec.example/real.mp3", Buffer.from("This is Dana Lee."));
    await handleVoiceEvent(t.ctx, ev({ type: "recording_saved", callControlId: "real", to, clientState: v.last("real")?.state, recordingUrl: "https://rec.example/real.mp3" }));
    await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: "real", to }));
    await settle(t);
    expect(textsTo(t).at(-1)).toContain("Missed call from Dana Lee");
  });

  it("a second hang-up from the same number later in the day says how many times they called", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    const to = a.voice_number!;
    for (const [id, gap] of [["s1", 0], ["s2", 2 * 60_000], ["s3", 40 * 60_000]] as const) {
      t.clock.advance(gap);
      await handleVoiceEvent(t.ctx, ev({ type: "initiated", callControlId: id, to }));
      await handleVoiceEvent(t.ctx, ev({ type: "hangup", callControlId: id, to }));
      await settle(t);
    }
    const missed = textsTo(t).filter((s) => s.includes("Missed call"));
    expect(missed).toHaveLength(2); // s2 folded into s1's alert
    expect(missed[1]).toContain("again: 3 calls from this number in the last day");
  });

  it("the kill switch keeps a paying Calls customer on Calls", async () => {
    const t = await createTestEnv(env);
    const a = await callsAccount(t);
    (t.ctx.config as { CALLS_TIER_ENABLED: boolean }).CALLS_TIER_ENABLED = false;
    await handleBillingEvent(t.ctx, { type: "subscription_updated", customerId: "cus_1", subscriptionId: "sub_1", status: "active", trialEnd: null, plan: "calls", eventId: "evt_k", created: t.clock.now() });
    await drain(t.ctx);
    const after = await requireAccount(t.ctx, a.id);
    expect(after.plan).toBe("calls");
    expect(after.voice_number).toBe(a.voice_number);
  });
});
