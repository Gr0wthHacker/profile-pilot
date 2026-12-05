import { describe, expect, it, vi } from "vitest";
import { DAY } from "../src/lib/time.js";
import { createAccount, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent, startCheckout } from "../src/services/billing.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { createActiveAccount, createTestEnv, drain, OWNER_MOBILE } from "./helpers.js";

describe("audit: billing", () => {
  it("a checkout finished after the account was closed must not leave a live, billing subscription", async () => {
    const t = await createTestEnv();
    // Owner opens Stripe Checkout in one tab, then cancels the account in another (or texts STOP) before paying.
    const a = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    await requestCancellation(t.ctx, a.id, "cancelled on the web");
    await drain(t.ctx);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");

    // The still-open Checkout session (valid 24h) is completed afterwards.
    await handleBillingEvent(t.ctx, { type: "checkout_completed", accountId: a.id, customerId: "cus_late", subscriptionId: "sub_late", eventId: "evt_1" });
    await handleBillingEvent(t.ctx, {
      type: "subscription_updated",
      accountId: a.id,
      customerId: "cus_late",
      subscriptionId: "sub_late",
      status: "trialing",
      trialEnd: new Date(t.clock.now().getTime() + 14 * DAY),
      eventId: "evt_2",
    });
    await drain(t.ctx);

    // The late subscription is cancelled, so the closed account is never charged.
    expect(t.mocks.billing.cancelled).toContain("sub_late");
  });

  it("closing and re-signing up must not grant a second free trial to the same mobile / Google account / profile", async () => {
    const t = await createTestEnv();
    const first = await createActiveAccount(t);
    await requestCancellation(t.ctx, first.id, "cancelled on the web");
    await drain(t.ctx);

    // Same mobile, same business: accepted as a brand new customer.
    const again = await createAccount(t.ctx, { ownerName: "Maria Rivera", mobile: OWNER_MOBILE, email: "maria@example.com" });
    const spy = vi.spyOn(t.mocks.billing, "createCheckout");
    await startCheckout(t.ctx, again);
    expect((spy.mock.calls[0]![0] as { trialDays?: number }).trialDays).toBe(0); // no second free trial
  });
});
