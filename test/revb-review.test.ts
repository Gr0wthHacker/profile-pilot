import { describe, expect, it } from "vitest";
import { enqueue } from "../src/queue/queue.js";
import type { BillingEvent } from "../src/adapters/types.js";
import { EmailAlerts } from "../src/adapters/alerts.js";
import { DAY } from "../src/lib/time.js";
import { payTodayWords } from "../src/services/repeat-trial.js";
import { handleBillingEvent } from "../src/services/billing.js";
import { requestCancellation, sweepOffboarding } from "../src/services/offboarding.js";
import { page, html } from "../src/web/views.js";
import { privacyPage } from "../src/web/legal.js";
import { siteFacts } from "../src/web/site/routes.js";
import { check, SITE } from "./preflight-world.js";
import { createActiveAccount, createTestEnv, drain, lastText, type TestEnv, textsTo } from "./helpers.js";
import { browser, field, plain, toTexting } from "./review1-web.js";

/** Where the last pass's branches meet: found by reading them together. */

const throwing = (message: string) => async (): Promise<never> => {
  throw new Error(message);
};
const linkIn = (t: TestEnv, i: number) => decodeURIComponent(/resume\?t=(\S+)/.exec(t.mocks.email.sent[i]!.text)![1]!);

describe("the sign-up form sent twice", () => {
  async function twice(second: string) {
    const t = await createTestEnv();
    const b = await browser(t);
    const form_token = field((await b.go("GET", "/start")).body, "form_token");
    for (const email of ["maria@example.com", second]) {
      await b.go("POST", "/signup", { form_token, owner_name: "Maria Rivera", mobile: "(512) 555-0142", email });
      await drain(t.ctx);
    }
    expect(t.mocks.email.sent).toHaveLength(2);
    const first = await b.go("GET", `/resume?t=${encodeURIComponent(linkIn(t, 0))}`);
    const last = await b.go("GET", `/resume?t=${encodeURIComponent(linkIn(t, 1))}`);
    await b.close();
    return { first: first.statusCode, last: last.statusCode };
  }

  it("leaves the link in the first email working, when the address is the same", async () => {
    expect(await twice(" Maria@example.com")).toEqual({ first: 200, last: 200 });
  });

  it("ends the link that went to a mistyped address", async () => {
    expect(await twice("maria.rivera@example.com")).toEqual({ first: 400, last: 200 });
  });
});

describe("with nowhere to send an alert (Postmark down, no webhook)", () => {
  it("a review still reaches the owner when the AI is down too", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    t.mocks.llm.draftReviewReply = throwing("overloaded");
    t.mocks.alerts.send = throwing("Postmark is down");
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Fast and fair.", createTime: t.clock.now() });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    expect(lastText(t)).toContain("Sam C.");
    expect(textsTo(t)).toHaveLength(1);
  });

  it("every overdue closing is still queued again, not only the first", async () => {
    const t = await createTestEnv();
    const ids: string[] = [];
    for (const [i, mobile] of ["+15125550142", "+15125550143"].entries()) {
      const a = await createActiveAccount(t, { mobile, locationId: `locations/${i + 7}` });
      ids.push(a.id);
      await requestCancellation(t.ctx, a.id, "test");
    }
    await t.ctx.db.query(`DELETE FROM jobs WHERE type = 'account.offboard'`);
    t.clock.advance(8 * DAY);
    t.mocks.alerts.send = throwing("Postmark is down");
    expect(await sweepOffboarding(t.ctx)).toEqual({ requeued: 2, overdue: 2 });
  });
});

describe("a second subscription we cancelled", () => {
  it("is told to a person even when the first alert can't go: it may have been charged", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const again: BillingEvent = { type: "checkout_completed", eventId: "evt_twice", accountId: a.id, customerId: "cus_1", subscriptionId: "sub_2" };
    const send = t.mocks.alerts.send.bind(t.mocks.alerts);
    t.mocks.alerts.send = throwing("Postmark is down");
    await expect(handleBillingEvent(t.ctx, again)).rejects.toThrow("Postmark is down"); // Stripe sends it again
    t.mocks.alerts.send = send;
    await handleBillingEvent(t.ctx, again);
    await handleBillingEvent(t.ctx, again);
    expect(t.mocks.alerts.sent.map((x) => x.title)).toEqual(["duplicate subscription cancelled"]);
  });
});

describe("what an alert and the pay today button say", () => {
  it("leaves out a detail there is nothing to say about", async () => {
    const sent: string[] = [];
    await new EmailAlerts({ send: async (m) => (sent.push(m.text), {}) }, ["founder@pilot-shop.net"]).send({ title: "x", detail: { subscriptionId: "sub_1", error: undefined, accountId: null } });
    expect(sent[0]).toContain("subscriptionId: sub_1");
    expect(sent[0]).not.toMatch(/undefined|null/);
  });

  it("names the price on their own subscription, not today's list price", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    expect(payTodayWords(t.ctx, { ...a, price_cents: 2900 })).toContain("charge my card $29 today");
  });
});

describe("pages", () => {
  it("keep a button marked hidden out of sight, though a .btn sets its own display", () => {
    expect(page("x", html`<button class="btn" hidden>Copy</button>`)).toContain("[hidden]{display:none!important}");
  });

  it("name the same things kept after closing: the cancel page, the closing email and the privacy page", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    const cancel = await b.follow("/account/cancel");
    await b.go("POST", "/account/cancel", { csrf: field(cancel.body, "csrf") });
    await drain(t.ctx);
    const kept = "your name, business name, mobile number, email, customer number with Stripe and the record of what you agreed to";
    expect(plain(cancel.body)).toContain(kept);
    expect(t.mocks.email.sent.at(-1)!.text).toContain(kept);
    expect(plain(privacyPage(siteFacts(t.ctx)).value)).toContain(kept);
    await b.close();
  });

  it("promise a copy of their data, not everything: the pictures aren't in it", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    await t.ctx.db.query(`UPDATE accounts SET status = 'active', sms_opt_in_at = now()`);
    const account = plain((await b.follow("/account")).body);
    expect(account).toContain("A copy of your data in one file");
    expect(account).not.toContain("Everything we have");
    await b.close();
  });

  it("sends no setup text to someone whose account is closing", async () => {
    const t = await createTestEnv();
    const b = await toTexting(t, true);
    const setup = await b.follow("/onboarding");
    const before = textsTo(t).length;
    // Cancelled on Stripe's page in another tab, while this one stayed open.
    await t.ctx.db.query(`UPDATE accounts SET status = 'cancelled'`);
    t.clock.advance(3 * 60_000);
    const csrf = field(setup.body, "csrf");
    expect((await b.go("POST", "/onboarding/resend", { csrf })).headers.location).toBe("/onboarding");
    expect((await b.go("POST", "/onboarding/mobile", { csrf, mobile: "(512) 555-0177", sms_consent: "yes" })).headers.location).toBe("/onboarding");
    await drain(t.ctx);
    expect(textsTo(t)).toHaveLength(before);
    expect(textsTo(t, "+15125550177")).toEqual([]);
    await b.close();
  });
});

describe("the setup check", () => {
  it("says about failed payments what the README says: cancel, not unpaid", async () => {
    const f = (await check()).find("Failed payments and disputes")!;
    expect(f.act).toContain("must be cancelled");
    expect(f.act).not.toMatch(/cancelled or marked unpaid/);
  });

  it("doesn't complain about a slash the app takes off by itself", async () => {
    expect((await check((w) => (w.env.PUBLIC_BASE_URL = `${SITE}/`))).fix).toEqual([]);
  });
});
