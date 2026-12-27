import { appendFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DAY, HOUR, localParts, longDate, shortDate } from "../src/lib/time.js";
import { schedulerTick } from "../src/queue/worker.js";
import { type Account, createAccount, getAccount, isServiceable, needsCheckout } from "../src/services/accounts.js";
import { applyCheckoutReturn, handleBillingEvent, startCheckout } from "../src/services/billing.js";
import { handleInboundSms } from "../src/services/inbound.js";
import { requestCancellation } from "../src/services/offboarding.js";
import { connectGoogle, giveConsent } from "../src/services/onboarding.js";
import { runAction } from "../src/services/operator.js";
import { createTestEnv, drain, OWNER_MOBILE } from "./helpers.js";
import { type Charge, FakeStripe, type Sub } from "./review3-stripe.js";

/**
 * Made-up billing lives: sign-up, setup finished or not, trials extended, STOP, START, cancelling here and at Stripe,
 * cards that fail, disputes, restarts, an operator's buttons, with Stripe's events late, doubled and out of order and
 * our worker, Stripe or the email service away for hours. Whatever happens:
 * nobody is charged who was told they wouldn't be, every charge was announced with its date and amount, no email
 * contradicts what happens next, and nobody pays without a running account or keeps one with nothing behind it.
 * More of them: LIVES=300 FIRST=1000 npx vitest run test/review3-lives.test.ts (STORY=/tmp/story writes each one down)
 */
const MIN = 60_000;
const COUNT = Number(process.env.LIVES ?? 10);
const FIRST = Number(process.env.FIRST ?? 1);

function random(seed: number) {
  let n = seed * 7919;
  return () => (n = (n * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}
type Said = { at: Date; how: "email" | "text"; words: string };
type Told = "nothing" | "staying" | "leaving" | "closed";

it.each(Array.from({ length: COUNT }, (_, i) => FIRST + i))("billing life %i", { timeout: 60_000 }, async (seed) => {
  const next = random(seed);
  next();
  const pick = <T>(a: readonly T[]): T => a[Math.floor(next() * a.length)]!;
  const chance = (p: number) => next() < p;
  const t = await createTestEnv();
  const start = t.clock.now();
  const yearly = chance(0.12);
  const days = yearly ? 420 : pick([25, 45, 70]);
  const end = new Date(start.getTime() + days * DAY);

  // Outages: [what, from, to], some of them right where money moves.
  type Outage = { what: "worker" | "stripe" | "email" | "google"; from: number; to: number };
  const outages: Outage[] = [];
  const rough = chance(0.5);
  const addOutage = (from: number) => outages.push({ what: pick(["worker", "stripe", "email", "google"] as const), from, to: from + pick([HOUR, 3 * HOUR, 8 * HOUR, 20 * HOUR]) });
  if (rough) for (let i = 0; i < 3; i++) addOutage(start.getTime() + next() * days * DAY);
  if (rough && chance(0.5)) addOutage(start.getTime() + 14 * DAY - next() * 10 * HOUR);
  const down = (what: Outage["what"], from = t.clock.now().getTime(), to = from) => outages.some((o) => o.what === what && o.from <= to && o.to >= from);

  const lateEvents = chance(0.4);
  const stripe = new FakeStripe(
    () => t.clock.now(),
    () => {
      const one = lateEvents && chance(0.25) ? next() * pick([10 * MIN, 5 * HOUR]) : next() * 5000;
      return chance(0.15) ? [one, one + next() * HOUR] : [one];
    },
  );
  stripe.down = () => down("stripe");
  t.ctx.adapters.billing = stripe;
  const revoke = t.mocks.google.revoke.bind(t.mocks.google);
  t.mocks.google.revoke = async (token) => {
    if (down("google")) throw new Error("Google is down");
    return revoke(token);
  };

  const story: string[] = [];
  const tell = (s: string) => story.push(`${t.clock.now().toISOString().slice(5, 16)} ${s}`);
  const said: Said[] = [];
  let told: Told = "nothing";
  let toldAt = start;
  const now = () => t.clock.now();
  const setTold = (x: Told) => {
    told = x;
    toldAt = now();
  };
  const email = t.mocks.email.send.bind(t.mocks.email);
  t.mocks.email.send = async (m) => {
    if (down("email")) throw new Error("email is down");
    said.push({ at: now(), how: "email", words: `${m.subject}\n${m.text}` });
    tell(`  EMAIL ${m.subject}`);
    if (/account is closed|is cancelled$/.test(m.subject)) {
      const mine = accountCharges(a.id);
      if (m.text.includes("You haven't been charged.")) check(mine.length === 0, "the closing email says they were never charged");
      if (/before we got to it/.test(m.text)) check(mine.length > 0, "the closing email promises a refund of nothing");
      if (/Setup wasn't finished/.test(m.text)) {
        check(!opted, "told they never finished a setup they finished");
        const late = mine.filter((c) => c.kind !== "checkout");
        if (late.length) check(m.text.includes(`charged $${(late.at(-1)!.cents / 100).toFixed(2)}`), "charged for an unfinished setup and not told of the refund");
      }
      setTold("closed");
    }
    return email(m);
  };
  const sms = t.mocks.sms.send.bind(t.mocks.sms);
  t.mocks.sms.send = async (m) => {
    said.push({ at: now(), how: "text", words: m.text });
    tell(`  TEXT ${m.text.replace(/\s+/g, " ").slice(0, 110)}`);
    if (/you're unsubscribed/.test(m.text)) setTold("leaving");
    else if (/you're back on|you're all set|account stays open|texts to this phone are on/.test(m.text)) setTold("staying");
    return sms(m);
  };
  const check = (ok: boolean, what: string) => {
    if (!ok) expect.fail(`${what}\n${outages.map((o) => `${o.what} away ${new Date(o.from).toISOString().slice(5, 16)} to ${new Date(o.to).toISOString().slice(5, 16)}`).join("\n")}\n${story.slice(-45).join("\n")}`);
  };

  let a: Account;
  let opted = false; // this account's owner answered YES
  let session = "";
  let seq = 0;
  let soon: number | null = null; // when they act next, if not at random
  const neverFinishes = chance(0.35);
  const accountCharges = (id: string) => stripe.charges.filter((c) => c.sub.accountId === id);
  // Someone who never put a card in is deleted after a week: they keep the row they last saw.
  const reload = async () => (a = (await getAccount(t.ctx, a.id)) ?? { ...a, status: "deleted" });
  const live = () => [...stripe.subs.values()].find((s) => s.accountId === a.id && s.status !== "canceled");

  async function signUp() {
    a = await createAccount(t.ctx, { ownerName: "Maria Rivera", businessName: "Rivera Plumbing", mobile: OWNER_MOBILE, email: "maria@example.com", timezone: pick(["America/New_York", "America/Los_Angeles", "Pacific/Honolulu"]) });
    opted = false;
    session = "";
    setTold("nothing");
    tell(`signs up (${a.timezone})`);
  }
  async function checkout() {
    if (!needsCheckout(a) || a.status === "cancelled" || a.disputed_at || live()) return;
    let url: string;
    try {
      url = await startCheckout(t.ctx, a, "pilot", yearly || chance(0.1) ? "year" : "month");
    } catch {
      return;
    }
    session = url.split("/").at(-1)!;
    const s = stripe.finishCheckout(session);
    setTold("staying");
    tell(`pays at Stripe: ${s.id} ${s.status} ${s.interval}ly, next ${s.periodEnd.toISOString().slice(0, 16)}`);
    if (chance(0.6)) await applyCheckoutReturn(t.ctx, a, session).catch(() => undefined);
  }
  async function text(words: string) {
    tell(`OWNER TEXTS ${words}`);
    await handleInboundSms(t.ctx, { providerId: `in-${++seq}`, from: OWNER_MOBILE, to: "+15555550100", text: words, media: [] });
  }
  async function finishSetup() {
    if (a.status !== "pending" || a.sms_opted_out_at) return;
    if (!a.google_refresh_token_enc) {
      if (needsCheckout(a)) return;
      await connectGoogle(t.ctx, a.id, { accessToken: "x", refreshToken: "r", expiresAt: new Date(now().getTime() + HOUR), idToken: { sub: `g-${a.id}`, email: "maria@example.com" }, scope: "https://www.googleapis.com/auth/business.manage" });
      await giveConsent(t.ctx, a.id, "test").catch(() => undefined);
      await reload();
      if (!a.consent_at) return;
      tell("connects Google and agrees");
    }
    const deadline = promisedDay();
    await text("YES");
    await reload();
    const status: string = a.status;
    if (deadline && dayOf(now()) <= deadline) check(status === "active", `finished in time (${deadline}) and still not active`);
    if (status === "active") opted = true;
  }
  const dayOf = (d: Date) => {
    const p = localParts(d, a.timezone);
    return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  };
  /** The last day the latest email gave them to finish. */
  function promisedDay(): string | null {
    const m = [...said].reverse().find((x) => x.how === "email" && /Finish by /.test(x.words));
    const d = m && /Finish by (?:\d[^.]*? on )?([A-Z][a-z]+ \d+, \d{4})/.exec(m.words)?.[1];
    return d && !/Finish by \d/.test(m.words) ? new Date(`${d} 12:00 UTC`).toISOString().slice(0, 10) : null;
  }

  async function act() {
    await reload();
    if (a.status === "deleted") {
      if (chance(0.4)) {
        await signUp();
        await checkout();
      }
      return;
    }
    const s = live();
    const r = next();
    if (a.status === "pending" && needsCheckout(a) && !s) return checkout();
    if (r < 0.3 && a.status === "pending" && !neverFinishes) return finishSetup();
    if (r < 0.34 && !a.sms_opted_out_at) {
      await text("STOP");
      await reload();
      // The hours around the closing are where things go wrong, and where people change their mind.
      if (rough && a.offboard_at && chance(0.5)) {
        addOutage(a.offboard_at.getTime() - next() * HOUR);
        soon = a.offboard_at.getTime() + (next() * 3 - 1) * HOUR;
      }
      return;
    }
    if (r < 0.65 && a.sms_opted_out_at) {
      await text("START");
      await reload();
      if (a.status === "active") opted = true;
      return;
    }
    if (r < 0.54 && s) {
      tell("card stops working");
      stripe.cardWorks.set(s.customerId, false);
    } else if (r < 0.62 && s && !stripe.cardWorks.get(s.customerId)) {
      tell("gives Stripe a new card");
      stripe.portalNewCard(s);
    } else if (r < 0.66 && s && !s.cancelAt && s.status !== "past_due") {
      tell("cancels in Stripe's portal, at the period's end");
      stripe.portalCancel(s);
    } else if (r < 0.71 && s?.cancelAt) {
      tell("changes their mind in the portal");
      stripe.portalKeep(s);
    } else if (r < 0.74 && s && s.status !== "past_due") {
      tell(s.paused ? "collection resumed" : "collection paused");
      stripe.pause(s, !s.paused);
    } else if (r < 0.79 && accountCharges(a.id).length) {
      const open = await t.ctx.db.query<{ id: string }>(`SELECT id FROM billing_disputes WHERE closed_at IS NULL AND account_id = $1`, [a.id]);
      const last = accountCharges(a.id).at(-1)!.sub;
      const closes = open.rows[0] && chance(0.8) ? pick(["won", "won", "lost"] as const) : undefined;
      tell(closes ? `dispute ${closes}` : "dispute opened");
      stripe.dispute(last, closes ? open.rows[0]!.id : `dp_${++seq}`, closes);
    } else if (r < 0.85) {
      const action = pick(["extend-trial", "extend-trial", "hold", "unhold", "clear-dispute", "resend-setup", "close"] as const);
      if (action === "close" && chance(0.6)) return;
      const o = await runAction(t.ctx, a.id, action, { operator: "op@example.com", reason: "a test of it", days: pick([1, 3, 10, 30]), from: a.trial_ends_at?.toISOString() }).catch(() => ({ ok: false, message: "failed" }));
      if (o.ok) tell(`OPERATOR ${action}: ${o.message}`);
      if (o.ok && action === "close") setTold("leaving");
    } else if (r < 0.89 && a.status !== "cancelled") {
      tell("cancels on our website");
      await requestCancellation(t.ctx, a.id, "cancelled on the web");
      setTold("leaving");
    } else if (a.status === "active" && needsCheckout(a)) {
      if (chance(0.7)) await checkout();
    } else if (s && chance(0.2)) stripe.loseNextAnswer = true;
    else if (chance(0.1)) await text("refund please");
  }

  async function onCharge(c: Charge) {
    const owner = (await getAccount(t.ctx, c.sub.accountId))!;
    tell(`CHARGED $${c.cents / 100} (${c.kind}, due ${c.due.toISOString().slice(0, 16)}), account ${owner.status}`);
    // Late is forgiven only while something was really away between the moment we should have cancelled and the charge.
    const from = Math.max(told === "leaving" ? toldAt.getTime() : 0, c.due.getTime() - 6 * HOUR);
    const excused = down("worker", from, c.at.getTime()) || down("stripe", from, c.at.getTime());
    if (c.sub.accountId === a.id) check(excused || told === "staying" || told === "nothing", `charged after we said the account was ${told}`);
    if (owner.status === "pending") check(excused, "charged with setup unfinished");
    if (owner.status === "deleted") check(false, "charged on a closed account");
    const zone = owner.timezone;
    const day = localParts(c.due, zone);
    const before = said.filter((x) => x.at < c.at && x.at >= c.sub.startedAt);
    const amount = `$${c.cents / 100}`;
    if (c.kind === "first") {
      const dated = before.filter((x) => /trial ends on|First charge:/.test(x.words) && x.words.includes("$"));
      check(dated.length > 0 && dated.some((x) => x.words.includes(amount) && (x.words.includes(longDate(day)) || x.words.includes(shortDate(day)))), `the first charge on ${longDate(day)} was never announced`);
      const last = dated.at(-1)!;
      check(last.words.includes(longDate(day)) || last.words.includes(shortDate(day)), `the last notice before the charge had another date than ${longDate(day)}: ${last.words}`);
    } else if (c.sub.interval === "month") check(before.some((x) => /every month|\$24, then every month/.test(x.words)) || down("email", c.sub.startedAt.getTime(), c.at.getTime()), "nobody ever said it renews every month");
    else check(before.some((x) => x.words.includes("renews on") && x.words.includes(longDate(day)) && x.words.includes(amount)), `the yearly renewal on ${longDate(day)} was never announced`);
  }

  async function work() {
    if (down("worker")) return;
    await schedulerTick(t.ctx);
    t.clock.advance(1000);
    await drain(t.ctx);
  }
  /** When a real worker, looking every five minutes, would do something about a subscription's dates. */
  function workTimes(): number[] {
    return [...stripe.subs.values()].flatMap((s) => {
      if (s.status === "canceled") return [];
      const c = s.periodEnd.getTime();
      return [-35 * DAY, -10 * DAY, -7 * DAY - HOUR, -2 * DAY - HOUR, -6 * HOUR, -6 * HOUR + 5 * MIN, -4 * HOUR, -3 * HOUR, -2 * HOUR, -HOUR, 0, HOUR - 5 * MIN].map((x) => c + x + 4 * MIN);
    });
  }

  await signUp();
  await checkout();
  let nextAct = now().getTime() + next() * 2 * DAY;
  let nextBase = now().getTime();
  let steps = 0;
  const step = async (until: number) => {
    if (++steps > 5000) check(false, "stuck");
    const queued = await t.ctx.db.query<{ at: Date | null }>(`SELECT min(run_at) AS at FROM jobs WHERE status = 'queued'`);
    const clock = now().getTime();
    const times = [until, nextBase, ...workTimes().filter((x) => x > clock), ...outages.map((o) => o.to + 1000).filter((x) => x > clock), ...stripe.deliveries.map((d) => d.at.getTime())];
    const st = stripe.next();
    if (st) times.push(st.getTime());
    if (queued.rows[0]?.at && !down("worker")) times.push(queued.rows[0].at.getTime());
    t.clock.set(new Date(Math.max(clock + 1000, Math.min(...times))));
    if (now().getTime() >= nextBase) nextBase = now().getTime() + (yearly ? DAY : 12 * HOUR);
    for (const c of stripe.run()) await onCharge(c);
    const due = stripe.deliveries.filter((d) => d.at <= now());
    stripe.deliveries = stripe.deliveries.filter((d) => d.at > now());
    for (const d of due) {
      try {
        await handleBillingEvent(t.ctx, d.ev);
      } catch {
        stripe.deliveries.push({ ...d, at: new Date(now().getTime() + HOUR) }); // Stripe tries again
      }
    }
    await work();
  };

  while (now() < end) {
    if (now().getTime() >= nextAct) {
      soon = null;
      await act();
      nextAct = soon ?? now().getTime() + (chance(0.25) ? next() * 3 * HOUR : next() * (yearly ? 60 : 6) * DAY);
    }
    await step(nextAct);
  }

  if (process.env.STORY) appendFileSync(process.env.STORY, `== ${seed}\n${story.join("\n")}\n`);
  // Everything works again and nobody does anything for some days: what is left has to add up.
  outages.length = 0;
  const settled = now().getTime() + 5 * DAY;
  while (now().getTime() < settled || stripe.deliveries.length) await step(Math.max(settled, now().getTime() + HOUR));
  await reload();
  const all = await t.ctx.db.query<Account>(`SELECT * FROM accounts`);
  for (const x of all.rows) {
    const running = [...stripe.subs.values()].filter((s) => s.accountId === x.id && s.status !== "canceled");
    const what = `account ${x.status}, billing ${x.billing_status}, closing ${x.offboard_at?.toISOString() ?? "no"}, Stripe has ${running.map((s: Sub) => `${s.id} ${s.status}`).join(", ") || "nothing"}`;
    check(running.length <= 1, `pays twice: ${what}`);
    if (x.status === "deleted") check(running.length === 0, `closed and still paying: ${what}`);
    else if (running.length) {
      check(x.stripe_subscription_id === running[0]!.id && x.billing_status === running[0]!.status, `we don't know what they pay for: ${what}`);
      if (x.status === "active" && !x.sms_opted_out_at && !running[0]!.paused && !x.disputed_at && !x.operator_hold_at) check(isServiceable(x), `pays and gets nothing: ${what}`);
    } else if (x.stripe_subscription_id) check(x.offboard_at !== null, `kept open with nothing behind it: ${what}`);
  }
});
