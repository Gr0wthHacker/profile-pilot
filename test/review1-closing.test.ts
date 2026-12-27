import { describe, expect, it } from "vitest";
import { createAccount, releaseMobile, requireAccount } from "../src/services/accounts.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { DAY } from "../src/lib/time.js";
import { completeMobileChange, requestMobileChange } from "../src/services/details.js";
import { sendToOwner } from "../src/services/messaging.js";
import { purgeExpired, requestCancellation, undoScheduledCancellation } from "../src/services/offboarding.js";
import { createActiveAccount, createTestEnv, drain, ownerTexts, realPg } from "./helpers.js";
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

describe("what closing leaves behind", () => {
  it("no address but the one kept with the consent records, and none at all once those are too old", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET pending_email = 'other@example.com', email_failed_address = email WHERE id = $1`, [a.id]);
    await requestCancellation(t.ctx, a.id, "test");
    await drain(t.ctx);
    const row = async () => JSON.stringify((await t.ctx.db.query(`SELECT * FROM accounts WHERE id = $1`, [a.id])).rows[0]);
    expect((await requireAccount(t.ctx, a.id)).status).toBe("deleted");
    expect(await row()).not.toContain("other@example.com");
    // An account closed by an earlier build still has it.
    await t.ctx.db.query(`UPDATE accounts SET email_failed_address = email WHERE id = $1`, [a.id]);
    t.clock.advance(6 * 366 * DAY);
    await purgeExpired(t.ctx);
    expect(await row()).not.toContain("example.com");
    expect(await row()).not.toContain("5550142");
  });

  it("no job that fails for days and pages someone, when a stopped sign-up is removed", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const number = "+12145550177";
    await createAccount(t.ctx, { ownerName: "Al Smith", mobile: number, email: "al@example.com" });
    await ownerTexts(t, "STOP", { from: number });
    expect(await releaseMobile(t.ctx, number, a.id)).toBe(true);
    for (let i = 0; i < 14; i++) {
      t.clock.advance(DAY);
      await drain(t.ctx);
    }
    expect(t.mocks.alerts.sent).toEqual([]);
  });
});

describe("a move to a new number while an hours answer is being saved", () => {
  it.skipIf(!realPg)("doesn't deadlock: a queued text never waits for the account's lock", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`INSERT INTO hours_requests (account_id, source, change, status, created_at, asked_at) VALUES ($1, 'owner', '{}', 'awaiting', $2, $2)`, [a.id, t.clock.now()]);
    await requestMobileChange(t.ctx, a, "+12145550177");
    let move: Promise<void> | undefined;
    await t.ctx.db.tx(async (hours) => {
      await hours.query(`UPDATE hours_requests SET status = 'declined' WHERE account_id = $1`, [a.id]);
      move = completeMobileChange(t.ctx, a, "+12145550177", null);
      move.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      await sendToOwner(t.ctx, a, { kind: "info", body: "OK, your hours stay as they are.", db: hours });
    });
    await move;
    expect((await requireAccount(t.ctx, a.id)).mobile).toBe("+12145550177");
  });
});

describe("START and a Stripe event at the same moment", () => {
  it.skipIf(!realPg)("don't deadlock over the account and its closing job", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await ownerTexts(t, "STOP");
    let start: Promise<boolean> | undefined;
    await t.ctx.db.tx(async (event) => {
      await event.query(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [a.id]); // as subscription_updated does
      start = undoScheduledCancellation(t.ctx, a.id);
      start.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 200));
      await event.query(`DELETE FROM jobs WHERE dedupe_key = $1 AND status = 'queued'`, [`offboard:${a.id}`]);
    });
    expect(await start).toBe(true); // the event took the closing off the schedule: the account stays open either way
  });
});
