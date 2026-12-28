import { appendFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import type { BillingInterval, Plan } from "../src/adapters/types.js";
import { DAY, HOUR, localParts, longDate, shortDate } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { type Account, createAccount, getAccount, isServiceable, markGoogleDisconnected, needsCheckout } from "../src/services/accounts.js";
import { dollars, handleBillingEvent, ownPrice, PLAN_PRICE, PLAN_YEARLY_PRICE, startCheckout } from "../src/services/billing.js";
import { completeMobileChange, requestEmailChange, requestMobileChange } from "../src/services/details.js";
import { handleInboundSms } from "../src/services/inbound.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { connectGoogle, giveConsent } from "../src/services/onboarding.js";
import { createTestEnv, drain, OWNER_MOBILE } from "./helpers.js";
import { CENTS, type Charge, FakeStripe, type Sub } from "./review3-stripe.js";

/**
 * More made-up billing lives, with what test/review3-lives.test.ts leaves out: plans switched in Stripe's portal (between plans, monthly to
 * yearly and back, in the trial and after it), discounts put on by hand, a price rise that leaves existing customers where they were,
 * Google away for weeks, a new number or email, subscriptions ended in Stripe's dashboard, and webhooks that never arrive at all.
 *
 * Whatever happens: every charge was announced with its amount before it was made, nobody who left is charged, and a day after things
 * calm down our row, our words and Stripe agree. More of them: LIVES=300 FIRST=1000 npx vitest run test/billing-lives.test.ts (STORY=/tmp/story)
 */
const COUNT = Number(process.env.LIVES ?? 12);
const FIRST = Number(process.env.FIRST ?? 1);
const NEW_MOBILE = "+15125550177";

function random(seed: number) {
  let n = seed * 104729;
  return () => (n = (n * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

afterEach(() => {
  Object.assign(PLAN_PRICE, { pilot: CENTS.pilot.month / 100, calls: CENTS.calls.month / 100 });
  Object.assign(PLAN_YEARLY_PRICE, { pilot: CENTS.pilot.year / 100, calls: CENTS.calls.year / 100 });
});

it.each(Array.from({ length: COUNT }, (_, i) => FIRST + i))("billing life with switches, discounts and lost webhooks %i", { timeout: 90_000 }, async (seed) => {
  const next = random(seed);
  next();
  const pick = <T>(a: readonly T[]): T => a[Math.floor(next() * a.length)]!;
  const chance = (p: number) => next() < p;
  const t = await createTestEnv(chance(0.6) ? { CALLS_TIER_ENABLED: "true" } : {});
  const calls = t.ctx.config.CALLS_TIER_ENABLED;
  const start = t.clock.now();
  const long = chance(0.25);
  const days = long ? 430 : pick([40, 75, 100]);
  const end = start.getTime() + days * DAY;
  const now = () => t.clock.now();

  // The endpoint off for one to eight days, once or twice in a life.
  const off = Array.from({ length: chance(0.5) ? 2 : 0 }, () => {
    const from = start.getTime() + DAY + next() * days * DAY;
    return { from, to: from + (1 + next() * 7) * DAY };
  });
  const webhooksLost = (from: number, to = from) => off.some((o) => o.from <= to && o.to >= from);
  const stripe = new FakeStripe(now, () => (chance(0.1) ? [next() * HOUR, next() * 5 * HOUR] : [next() * 5000]));
  stripe.webhookOff = () => webhooksLost(now().getTime());
  t.ctx.adapters.billing = stripe;

  const story: string[] = [];
  const tell = (s: string) => story.push(`${now().toISOString().slice(0, 16)} ${s}`);
  const check = (ok: boolean, what: string) => {
    if (!ok) expect.fail(`${what}\nwebhooks off: ${off.map((o) => `${new Date(o.from).toISOString()} to ${new Date(o.to).toISOString()}`).join(", ") || "never"}\n${story.slice(-45).join("\n")}`);
  };
  const said: Array<{ at: number; words: string }> = [];
  let leaving: number | null = null;
  const email = t.mocks.email.send.bind(t.mocks.email);
  t.mocks.email.send = async (m) => {
    said.push({ at: now().getTime(), words: `${m.subject}\n${m.text}` });
    tell(`  EMAIL ${m.subject}`);
    return email(m);
  };
  const sms = t.mocks.sms.send.bind(t.mocks.sms);
  t.mocks.sms.send = async (m) => {
    said.push({ at: now().getTime(), words: m.text });
    tell(`  TEXT ${m.text.replace(/\s+/g, " ").slice(0, 130)}`);
    return sms(m);
  };

  let a: Account;
  let seq = 0;
  let mobile = OWNER_MOBILE;
  let lost: number | null = null; // Google away since
  const priceSet = new Map<string, number>(); // when a subscription last changed what it costs
  const reload = async () => (a = (await getAccount(t.ctx, a.id)) ?? { ...a, status: "deleted" });
  const live = (): Sub | undefined => [...stripe.subs.values()].find((s) => s.accountId === a.id && s.status !== "canceled");
  const text = async (words: string, from = mobile) => {
    tell(`OWNER TEXTS ${words}`);
    await handleInboundSms(t.ctx, { providerId: `in-${++seq}`, from, to: "+15555550100", text: words, media: [] });
    await drain(t.ctx);
  };
  const google = () => ({ accessToken: "x", refreshToken: "r", expiresAt: new Date(now().getTime() + HOUR), idToken: { sub: `g-${a.id}`, email: "maria@example.com" }, scope: "https://www.googleapis.com/auth/business.manage" });

  async function signUp() {
    a = await createAccount(t.ctx, { ownerName: "Maria Rivera", businessName: "Rivera Plumbing", mobile, email: "maria@example.com", timezone: pick(["America/New_York", "America/Los_Angeles"]) });
    leaving = null;
    lost = null;
    tell("signs up");
  }
  async function pay() {
    if (!needsCheckout(a) || a.disputed_at || live()) return;
    const url = await startCheckout(t.ctx, a, calls && chance(0.4) ? "calls" : "pilot", long && chance(0.5) ? "year" : "month");
    const s = stripe.finishCheckout(url.split("/").at(-1)!);
    leaving = null;
    priceSet.set(s.id, now().getTime());
    tell(`pays at Stripe: ${s.id} ${s.status} ${s.plan} ${s.interval} ${dollars(s.cents)}, next ${s.periodEnd.toISOString().slice(0, 16)}`);
  }
  async function finishSetup() {
    if (a.status !== "pending" || needsCheckout(a) || a.sms_opted_out_at) return;
    await connectGoogle(t.ctx, a.id, google());
    await giveConsent(t.ctx, a.id, "test").catch(() => undefined);
    await text("YES");
    await reload();
    tell(`finishes setup: ${a.status}`);
  }

  async function act() {
    await reload();
    if (a.status === "deleted") {
      if (chance(0.5)) {
        await signUp();
        await pay();
      }
      return;
    }
    const s = live();
    if (needsCheckout(a) && a.status !== "cancelled") return void (await pay());
    if (a.status === "pending") return void (await finishSetup());
    if (a.status !== "active") return;
    if (a.sms_opted_out_at) {
      if (chance(0.6)) {
        await text("START");
        await reload();
        if (!a.offboard_at) leaving = null;
      }
      return;
    }
    if (lost !== null && chance(0.4)) {
      tell("reconnects Google");
      lost = null;
      return void (await connectGoogle(t.ctx, a.id, google()));
    }
    const r = next();
    const settled = s && ["trialing", "active"].includes(s.status) && !s.cancelAt && !s.invoice;
    if (r < 0.3 && settled) {
      const plan: Plan = calls ? pick(["pilot", "calls"]) : "pilot";
      const interval: BillingInterval = pick(["month", "month", "year"]);
      if (stripe.prices[plan][interval] === s.cents) return;
      stripe.portalSwitch(s, plan, interval);
      priceSet.set(s.id, now().getTime());
      const at = stripe.charges.at(-1);
      tell(`switches in the portal to ${plan} ${interval} ${dollars(s.cents)}, next ${s.periodEnd.toISOString().slice(0, 16)}${at?.sub === s && at.at === now() ? `, charged ${dollars(at.cents)}` : ""}`);
    } else if (r < 0.36 && s && !s.off) {
      s.off = pick([0.5, 0.25, 1]);
      tell(`we give ${s.off * 100}% off`);
    } else if (r < 0.4 && stripe.prices.pilot.month === CENTS.pilot.month) {
      tell("our prices go up for new customers");
      stripe.prices = { pilot: { month: 4900, year: 49000 }, calls: { month: 6900, year: 69000 } };
      Object.assign(PLAN_PRICE, { pilot: 49, calls: 69 });
      Object.assign(PLAN_YEARLY_PRICE, { pilot: 490, calls: 690 });
    } else if (r < 0.52 && lost === null) {
      tell("Google access is lost");
      lost = now().getTime();
      await markGoogleDisconnected(t.ctx, a);
    } else if (r < 0.57 && s) {
      tell("card stops working");
      stripe.cardWorks.set(s.customerId, false);
    } else if (r < 0.68 && s && !stripe.cardWorks.get(s.customerId)) {
      tell("gives Stripe a new card");
      stripe.portalNewCard(s);
    } else if (r < 0.71 && settled) {
      tell("cancels in the portal, at the period's end");
      stripe.portalCancel(s);
    } else if (r < 0.77 && s?.cancelAt) {
      tell("keeps it after all");
      stripe.portalKeep(s);
    } else if (r < 0.785 && s) {
      tell("we end it in Stripe's dashboard");
      stripe.cancelNow(s);
      leaving = now().getTime();
    } else if (r < 0.84) {
      await requestEmailChange(t.ctx, a, `maria${++seq}@example.com`).catch(() => undefined);
    } else if (r < 0.88) {
      const to = mobile === OWNER_MOBILE ? NEW_MOBILE : OWNER_MOBILE;
      try {
        await requestMobileChange(t.ctx, a, to);
      } catch {
        return;
      }
      await completeMobileChange(t.ctx, (await reload())!, to, null);
      mobile = to;
      tell("moves to a new number");
    } else if (r < 0.905) {
      await text("STOP");
      leaving = now().getTime();
    } else if (r < 0.915) {
      tell("cancels on our website");
      await requestCancellation(t.ctx, a.id, "cancelled on the web");
      leaving = now().getTime();
    }
  }

  async function onCharge(c: Charge) {
    if (c.sub.accountId !== a.id) return check(false, "charged on an account that closed");
    await reload();
    tell(`CHARGED ${dollars(c.cents)} (${c.kind}, due ${c.due.toISOString().slice(0, 16)}), account ${a.status}`);
    check(leaving === null, "charged after leaving");
    check(a.status === "active", `charged while ${a.status}`);
    // What we said since the plan last changed. A discount given since only makes it less.
    const since = priceSet.get(c.sub.id)!;
    // News of a change that never reached us is caught up with once a day, and the email goes minutes later.
    if (webhooksLost(since) && c.at.getTime() - since < DAY + HOUR) return;
    const heard = said.filter((x) => x.at >= since && x.at < c.at.getTime()).map((x) => x.words);
    const amount = dollars(c.cents);
    const price = dollars(c.sub.cents);
    const day = localParts(c.due, a.timezone);
    const dated = (w: string) => w.includes(longDate(day)) || w.includes(shortDate(day));
    const has = (w: string, sum: string) => new RegExp(`\\${sum}(?![\\d.]*\\d)`).test(w);
    const cheaper = c.cents < c.sub.cents;
    check(heard.some((w) => has(w, amount) || (cheaper && has(w, price))), `charged ${amount}, and we never said that sum since the plan changed`);
    if (c.kind === "first" || c.sub.interval === "year") check(heard.some((w) => dated(w) && (has(w, amount) || (cheaper && has(w, price)))), `the charge of ${amount} on ${longDate(day)} was never announced`);
    // No later word may have promised less.
    const last = [...heard].reverse().find((w) => dated(w) && /charge/.test(w));
    if (last) check(has(last, amount) || (cheaper && has(last, price)), `the last word before the charge of ${amount} had another sum:\n${last}`);
    if (lost !== null && c.at.getTime() - lost > 11 * DAY) check(said.some((x) => x.at > lost! && /can't reach your Google/.test(x.words)), "charged for weeks without Google and told only once");
  }

  await signUp();
  await pay();
  let nextAct = now().getTime() + next() * DAY;
  let nextBase = now().getTime();
  let steps = 0;
  async function step(until: number) {
    if (++steps > 6000) check(false, "stuck");
    const clock = now().getTime();
    const queued = await t.ctx.db.query<{ at: Date | null }>(`SELECT min(run_at) AS at FROM jobs WHERE status = 'queued'`);
    const times = [until, nextBase, ...stripe.deliveries.map((d) => d.at.getTime())];
    for (const s of stripe.subs.values()) if (s.status !== "canceled") for (const x of [-10 * DAY, -7 * DAY - HOUR, -3 * DAY, -2 * DAY, -6 * HOUR, -5 * HOUR, -HOUR, 0]) if (s.periodEnd.getTime() + x + 60_000 > clock) times.push(s.periodEnd.getTime() + x + 60_000);
    const st = stripe.next();
    if (st) times.push(st.getTime());
    if (queued.rows[0]?.at) times.push(queued.rows[0].at.getTime());
    t.clock.set(new Date(Math.max(clock + 1000, Math.min(...times))));
    if (now().getTime() >= nextBase) nextBase = now().getTime() + (long ? DAY : 12 * HOUR);
    for (const c of stripe.run()) await onCharge(c);
    const due = stripe.deliveries.filter((d) => d.at <= now());
    stripe.deliveries = stripe.deliveries.filter((d) => d.at > now());
    for (const d of due) await handleBillingEvent(t.ctx, d.ev);
    await schedulerTick(t.ctx);
    t.clock.advance(1000);
    await drain(t.ctx);
  }
  while (now().getTime() < end) {
    if (now().getTime() >= nextAct) {
      await act();
      nextAct = now().getTime() + (chance(0.2) ? next() * 3 * HOUR : next() * (long ? 45 : 7) * DAY);
    }
    await step(nextAct);
  }
  if (process.env.STORY) appendFileSync(process.env.STORY, `== ${seed}\n${story.join("\n")}\n`);

  // Calm again: within a day or two everything has to agree.
  off.length = 0;
  const calm = now().getTime() + 2 * DAY;
  while (now().getTime() < calm || stripe.deliveries.length) await step(Math.max(calm, now().getTime() + HOUR));
  for (const x of (await t.ctx.db.query<Account>(`SELECT * FROM accounts`)).rows) {
    const running = [...stripe.subs.values()].filter((s) => s.accountId === x.id && s.status !== "canceled");
    const s = running[0];
    const ours = `${x.status}, ${x.billing_status}, ${x.plan} ${ownPrice(x)}, until ${x.current_period_ends_at?.toISOString()}, ends ${x.subscription_ends_at?.toISOString() ?? "never"}, closing ${x.offboard_at?.toISOString() ?? "no"}`;
    const theirs = s ? `${s.id} ${s.status} ${s.plan} ${dollars(s.cents)} ${s.interval}, until ${s.periodEnd.toISOString()}, ends ${s.cancelAt?.toISOString() ?? "never"}` : "nothing";
    const what = `we have ${ours}\nStripe has ${theirs}`;
    check(running.length <= 1, `pays twice: ${what}`);
    if (x.status === "deleted" || x.status === "cancelled") check(!s, `closed and still paying: ${what}`);
    else if (s) {
      const agree = x.stripe_subscription_id === s.id && x.billing_status === s.status && x.plan === s.plan && ownPrice(x) === `${dollars(s.cents)} a ${s.interval}` && x.current_period_ends_at?.getTime() === s.periodEnd.getTime() && (x.subscription_ends_at?.getTime() ?? 0) === (s.cancelAt?.getTime() ?? 0);
      check(agree, `we don't know what they pay: ${what}`);
      if (x.status === "active" && !x.sms_opted_out_at && lost === null) check(isServiceable(x), `pays and gets nothing: ${what}`);
    } else if (x.stripe_subscription_id) check(x.offboard_at !== null, `kept open with nothing behind it: ${what}`);
  }
});
