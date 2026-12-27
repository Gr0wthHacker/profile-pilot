import { describe, expect, it } from "vitest";
import { requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { createActiveAccount, createTestEnv, drain } from "./helpers.js";
import { plain, signIn } from "./review1-web.js";

describe("while an account is being closed", () => {
  it("nobody is sold a new subscription that would end with it", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const b = await signIn(t);
    t.mocks.google.revoke = async () => {
      throw new Error("Google is down");
    };
    await handleBillingEvent(t.ctx, { type: "subscription_deleted", customerId: "cus_1", subscriptionId: "sub_1", reason: "cancellation_requested" });
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("cancelled");
    for (const path of ["/history", "/onboarding", "/onboarding/billing", "/onboarding?checkout=done", "/account", "/onboarding/location", "/card"]) {
      const res = await b.follow(path);
      expect(res.statusCode, path).toBeLessThan(500);
      expect(plain(res.body), path).not.toContain("Restart your subscription");
      if (!["/card", "/account"].includes(path)) expect(plain(res.body), path).toContain("Your account is closing");
    }
    expect(t.mocks.billing.checkouts).toEqual([]);
  });
});
