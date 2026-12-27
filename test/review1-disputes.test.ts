import { describe, expect, it } from "vitest";
import { requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { runAction } from "../src/services/operator.js";
import { createActiveAccount, createTestEnv, type TestEnv } from "./helpers.js";

const opened = (t: TestEnv, disputeId: string) => handleBillingEvent(t.ctx, { type: "dispute_opened", disputeId, customerId: "cus_1", status: "needs_response" });
const closed = (t: TestEnv, disputeId: string, status: string) => handleBillingEvent(t.ctx, { type: "dispute_closed", disputeId, customerId: "cus_1", status });
const held = async (t: TestEnv, id: string) => (await requireAccount(t.ctx, id)).disputed_at !== null;

describe("dispute events in an odd order", () => {
  it("one that closed in our favour before we heard it opened holds nothing", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await closed(t, "dp_1", "won");
    await opened(t, "dp_1");
    expect(await held(t, a.id)).toBe(false);
    await closed(t, "dp_2", "lost");
    await opened(t, "dp_2");
    expect(await held(t, a.id)).toBe(true);
  });

  it("one an operator cleared stays cleared when Stripe says it was lost, and the alert says so", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await opened(t, "dp_1");
    expect((await runAction(t.ctx, a.id, "clear-dispute", { operator: "op@pilot.test", reason: "settled by phone" })).ok).toBe(true);
    await closed(t, "dp_1", "lost");
    expect(await held(t, a.id)).toBe(false);
    expect(t.mocks.alerts.sent.at(-1)!.title).toBe("card dispute lost: the account isn't on hold for it");
    await opened(t, "dp_2"); // the next one is a new matter
    expect(await held(t, a.id)).toBe(true);
  });
});
