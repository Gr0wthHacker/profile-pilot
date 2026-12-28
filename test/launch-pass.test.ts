import { describe, expect, it } from "vitest";
import { DAY } from "../src/lib/time.js";
import { overview } from "../src/services/operator.js";
import { createActiveAccount, createTestEnv, drain, ownerTexts, textsTo } from "./helpers.js";
import { signIn } from "./review1-web.js";

async function paying(days: number, interval = "year", cents: number | null = null) {
  const t = await createTestEnv();
  const a = await createActiveAccount(t);
  await t.ctx.db.query(`UPDATE accounts SET billing_status = 'active', billing_interval = $2, price_cents = $3, first_paid_at = $4, current_period_ends_at = $5 WHERE id = $1`, [
    a.id, interval, cents, t.ctx.clock.now(), new Date(t.ctx.clock.now().getTime() + days * DAY),
  ]);
  return { t, a };
}

describe("time already paid for", () => {
  it("STOP and the cancel page say what is lost and how to keep it", async () => {
    const { t, a } = await paying(200);
    const b = await signIn(t, a.email);
    const page = (await b.go("GET", "/account/cancel")).body;
    expect(page).toContain("You've paid until");
    expect(page).toContain("that time is lost");
    await ownerTexts(t, "STOP");
    await drain(t.ctx);
    expect(textsTo(t).at(-1)).toMatch(/You've paid until \w+ \d+, \d{4}: to keep that time, reply START, then cancel at/);
  });

  it("says nothing of it with a few days left", async () => {
    const { t } = await paying(5, "month");
    await ownerTexts(t, "STOP");
    await drain(t.ctx);
    expect(textsTo(t).at(-1)).not.toContain("paid until");
  });
});

it("tells an owner who asks a question that a person will answer", async () => {
  const { t } = await paying(20, "month");
  await ownerTexts(t, "can you change my number on Google?");
  await drain(t.ctx);
  expect(textsTo(t).at(-1)).toContain("A person will read it and email you");
});

it("adds up what each customer really pays", async () => {
  const { t } = await paying(20, "month", 2900);
  expect((await overview(t.ctx)).mrr).toBeCloseTo(29);
});
