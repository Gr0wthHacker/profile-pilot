import { type AppContext, inTx } from "../context.js";
import { DAY, localParts, localTime, nextSendableTime, shortDate } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, businessName, onBillingHold, firstName, getAccount, isServiceable, requireAccount } from "../services/accounts.js";
import { sendToOwner } from "../services/messaging.js";
import type { Db } from "../db/db.js";
import { carrierGroup, forwardingFix, forwardingOff } from "./forwarding.js";
import { CallEndedError, type CallState, type VoiceEvent, type VoicemailInput, type VoicemailStep, type VoicemailSummary } from "./types.js";
import { maskSensitive, plainSummary, spokenNumber, urgencyOf } from "./words.js";

/**
 * Missed-call catching (Calls tier, $39). The owner forwards unanswered calls to their own
 * Profile Pilot number. We answer with a short greeting and three recorded prompts (name,
 * job and address, how urgent), then transcribe, summarise and text plus email the owner.
 *
 * We never text or call the caller back: every text stays owner-only, so the single
 * texting campaign in Profile Pilot's name still covers it (see the spec's telephony section).
 */

const PROMPTS: Record<Exclude<VoicemailStep, "end">, (biz: string) => string> = {
  // The first sentence says the call is recorded, before anything is, for the states that need every party's consent;
  // the second that a machine writes it down. The 911 line is for the few callers in real danger: nobody is listening live.
  name: (biz) =>
    `You've reached ${biz}, and this call is being recorded. We can't pick up right now, so an automated system will write down your message and send it to us. If anyone is in danger, hang up and call 911. After the tone, please say your name.`,
  job: () => "Thanks. After the tone, tell us what you need done and the address.",
  urgency: () => "Last question. After the tone, tell us how urgent this is.",
};
const NEXT: Record<VoicemailStep, VoicemailStep> = { name: "job", job: "urgency", urgency: "end", end: "end" };
/**
 * How long each answer may run. Telnyx only counts silence once the caller has spoken, so someone who says nothing
 * (a pocket dial, a robodialer) hears dead air for the whole of maxSeconds: the short answers get less of it. The job
 * gets the most time, and a longer pause, for people who stop to look up an address.
 */
const RECORD: Record<Exclude<VoicemailStep, "end">, { maxSeconds: number; silenceSeconds: number }> = {
  name: { maxSeconds: 25, silenceSeconds: 3 },
  job: { maxSeconds: 75, silenceSeconds: 5 },
  urgency: { maxSeconds: 25, silenceSeconds: 3 },
};
const TEST_WINDOW_MS = 3 * 60_000;
/**
 * A call still "in progress" this long after it came in lost its hangup webhook: end it and alert anyway. The longest
 * guided call is about 3 minutes, and this is also the longest anyone can hold a line open.
 */
const SWEEP_AFTER_MS = 5 * 60_000;
/** An event taken in but not finished after this long was cut off (we restarted, or crashed): Telnyx's retry does it again. */
const EVENT_ABANDONED_MS = 10_000;
/** Give up on an AI summary after this long and send the caller's own words: the alert is promised within a minute. */
const SUMMARY_TIMEOUT_MS = 15_000;
/** When to try again for words we couldn't get in time (Telnyx, storage or transcription down), after the alert has gone. */
const FOLLOWUP_DELAYS_MS = [2, 10, 30, 120, 360].map((m) => m * 60_000);
/** More calls at once than this on one line is an attack, not a busy day: the extra ones hear a notice, and still show as missed. */
const MAX_LIVE_CALLS = 10;
/** One number calling more often than this in an hour isn't answered any more. */
const MAX_CALLS_PER_CALLER_PER_HOUR = 12;
/** Hang-ups from the same number within this long of their last alert fold into that alert. */
const REPEAT_WINDOW_MS = 15 * 60_000;
/** Most hang-up alerts in an hour for one owner; past it they're counted but not texted. */
const HANGUP_ALERTS_PER_HOUR = 15;
/** How long we keep a number after the owner stops using it, because their phone may still forward to it. */
export const HOLD_AFTER_PLAN_CHANGE_DAYS = 30;
export const HOLD_AFTER_CLOSE_DAYS = 60;
/** The alert is promised within a minute: after-call jobs run ahead of routine work (summaries, photos) in the queue. */
const CALL_JOB_PRIORITY = 10;
const NOTICE = "Sorry, this line can't take a message right now. Please call back later. Goodbye.";

export function callsEnabled(ctx: AppContext): boolean {
  return ctx.config.CALLS_TIER_ENABLED;
}

/**
 * Whether we take calls for this account. Deliberately looser than isServiceable: the owner's
 * phone forwards to us, so hanging up because Google disconnected or they texted STOP would
 * leave callers with nothing, not even the carrier's voicemail. The alert still goes by email.
 */
export function callsServiceable(a: Account): boolean {
  // A card dispute or paused collection holds the line too: callers hear a short notice instead of leaving a message.
  return a.status === "active" && a.plan === "calls" && a.voice_number !== null && ["trialing", "active", "past_due"].includes(a.billing_status) && !onBillingHold(a);
}

/** A number we can show and call back ("(512) 555-0199", or "+525512345678" from abroad), or null for a withheld or odd caller id. */
export function callbackNumber(raw: string | null | undefined): string | null {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(raw ?? "");
  if (m) return `(${m[1]}) ${m[2]}-${m[3]}`;
  return /^\+[2-9]\d{7,14}$/.test(raw ?? "") ? raw! : null;
}

export function displayPhone(e164: string): string {
  return callbackNumber(e164) ?? "a private number";
}

/** Caller-controlled words (via transcription and the LLM) go into a text from us: no links or numbers. */
function plainCallerText(s: string | null | undefined, max = 300): string | null {
  if (!s) return null;
  const out = s
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "[link removed]")
    .replace(/\b[a-z0-9-]+\.(?:com|net|org|io|co|info|biz|xyz|ly|me|app)(?:\/\S*)?/gi, "[link removed]")
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[number removed]")
    .replace(/\b(fuck|shit|bitch|cunt|asshole)/gi, (w) => `${w[0]}***`) // carriers filter texts with swearing in them
    .replace(/\s+/g, " ")
    .trim();
  return out ? out.slice(0, max) : null;
}

// ---------- Provisioning ----------

/** Buy the owner's voice number (owner's area code first) and text them the setup link. */
export async function provisionNumber(ctx: AppContext, accountId: string): Promise<void> {
  if (!callsEnabled(ctx)) return;
  const a = await requireAccount(ctx, accountId);
  if (a.status !== "active" || a.plan !== "calls" || a.voice_number) return;
  const now = ctx.clock.now();

  // Back on Calls while their old number is still held: their phone may still forward to it, so reattach it.
  const held = await ctx.db.query<{ phone_number: string }>(
    `UPDATE voice_numbers SET status = 'active', hold_until = NULL, updated_at = $2
     WHERE phone_number = (SELECT phone_number FROM voice_numbers WHERE account_id = $1 AND status = 'held' ORDER BY updated_at DESC LIMIT 1) AND status = 'held'
     RETURNING phone_number`,
    [a.id, now],
  );
  const reattached = held.rows[0]?.phone_number;
  if (reattached) {
    const r = await ctx.db.query(`UPDATE accounts SET voice_number = $2 WHERE id = $1 AND voice_number IS NULL AND status = 'active' AND plan = 'calls'`, [a.id, reattached]);
    if (r.rowCount === 0) {
      await ctx.db.query(`UPDATE voice_numbers SET status = 'held', hold_until = $2, updated_at = $3 WHERE phone_number = $1`, [reattached, new Date(now.getTime() + HOLD_AFTER_PLAN_CHANGE_DAYS * DAY), now]);
      return;
    }
    if (isServiceable(a)) {
      await sendToOwner(ctx, a, {
        kind: "calls_setup",
        body: `Your Profile Pilot call line ${displayPhone(reattached)} is back on. If you turned call forwarding off, open ${ctx.config.PUBLIC_BASE_URL}/calls/setup to turn it on again.`,
      });
    }
    return;
  }

  const { phoneNumber, pendingOrderId, orderedAt } = await orderedOrNewNumber(ctx, a);
  if (pendingOrderId && !(await orderFinished(ctx, a, phoneNumber, pendingOrderId, orderedAt))) return;
  const carrier = await ctx.adapters.voice.lookupCarrier(a.mobile);
  const saved = await ctx.db.tx(async (t) => {
    // A carrier the owner picked on the setup page (an earlier Calls stint) beats the lookup.
    const r = await t.query(
      `UPDATE accounts SET voice_number = $2, carrier = CASE WHEN carrier_chosen_at IS NULL THEN $3 ELSE carrier END WHERE id = $1 AND voice_number IS NULL AND status = 'active' AND plan = 'calls'`,
      [a.id, phoneNumber, carrier],
    );
    if (r.rowCount) await t.query(`UPDATE voice_numbers SET status = 'active', updated_at = $2 WHERE phone_number = $1`, [phoneNumber, now]);
    return r.rowCount > 0;
  });
  if (!saved) {
    // Another run got there first, or the account closed or moved back to Pilot meanwhile. Nobody forwards
    // to this number yet, so give it straight back rather than pay for it.
    await releaseToCarrier(ctx, phoneNumber);
    return;
  }
  if (isServiceable(a)) {
    const elsewhere = phoneNumber.slice(0, 5) !== a.mobile.slice(0, 5) ? " Your area code had none left, but only your phone uses this number." : "";
    await sendToOwner(ctx, a, {
      kind: "calls_setup",
      body: `Your Profile Pilot call line is ready: ${displayPhone(phoneNumber)}.${elsewhere} To catch missed calls, open ${ctx.config.PUBLIC_BASE_URL}/calls/setup and dial the forwarding code for your phone.`,
    });
  }
}

/**
 * Whether a number bought on an unfinished order is live. While it isn't, look again shortly: an owner told to forward
 * calls to a number that never went live would lose every caller. A failed order is dropped, and the job's retry buys another.
 */
async function orderFinished(ctx: AppContext, a: Account, phoneNumber: string, orderId: string, orderedAt: Date): Promise<boolean> {
  const now = ctx.clock.now();
  const status = await ctx.adapters.voice.numberOrderStatus(orderId);
  if (status === "success") {
    await ctx.db.query(`UPDATE voice_numbers SET pending_order_id = NULL WHERE phone_number = $1`, [phoneNumber]);
    return true;
  }
  if (status === "failure") {
    await ctx.db.query(`UPDATE voice_numbers SET status = 'failed', updated_at = $2 WHERE phone_number = $1`, [phoneNumber, now]);
    throw new Error("The voice number order failed at the carrier; buying another");
  }
  const waited = now.getTime() - orderedAt.getTime();
  if (waited > DAY) await ctx.adapters.alerts.send({ title: "voice number order still pending after a day", detail: { accountId: a.id, orderId } });
  const delay = waited < 3600_000 ? 2 * 60_000 : waited < DAY ? 30 * 60_000 : DAY;
  await enqueue(ctx, "calls.provision", { accountId: a.id }, { dedupeKey: `provision_wait:${orderId}:${now.getTime() + delay}`, runAt: new Date(now.getTime() + delay) });
  return false;
}

/**
 * The number to set up: one an earlier run bought but never saved (a crash or a failed step after the
 * order), or a fresh one. Each bought number is written down before anything else can fail, and a number
 * we have had before is never given out again: someone's phone may still forward to it.
 */
async function orderedOrNewNumber(ctx: AppContext, a: Account): Promise<{ phoneNumber: string; pendingOrderId: string | null; orderedAt: Date }> {
  const prior = await ctx.db.query<{ phone_number: string; pending_order_id: string | null; created_at: Date }>(
    `SELECT phone_number, pending_order_id, created_at FROM voice_numbers WHERE account_id = $1 AND status = 'ordered' ORDER BY created_at LIMIT 1`,
    [a.id],
  );
  const p = prior.rows[0];
  if (p) return { phoneNumber: p.phone_number, pendingOrderId: p.pending_order_id, orderedAt: new Date(p.created_at) };
  const areaCode = /^\+1(\d{3})/.exec(a.mobile)?.[1] ?? null;
  const avoid: string[] = [];
  for (let i = 0; i < 3; i++) {
    const { phoneNumber, pendingOrderId } = await ctx.adapters.voice.orderNumber(areaCode, avoid);
    const now = ctx.clock.now();
    const ins = await ctx.db.query(
      `INSERT INTO voice_numbers (phone_number, account_id, status, created_at, updated_at, pending_order_id) VALUES ($1, $2, 'ordered', $3, $3, $4)
       ON CONFLICT (phone_number) DO UPDATE SET account_id = $2, status = 'ordered', created_at = $3, updated_at = $3, pending_order_id = $4 WHERE voice_numbers.status = 'failed'`, // failed: never live, so nobody forwards to it
      [phoneNumber, a.id, now, pendingOrderId ?? null],
    );
    if (ins.rowCount) return { phoneNumber, pendingOrderId: pendingOrderId ?? null, orderedAt: now };
    const old = (await ctx.db.query<{ status: string }>(`SELECT status FROM voice_numbers WHERE phone_number = $1`, [phoneNumber])).rows[0];
    ctx.log.warn("carrier offered a number we have used before; not reusing it", { accountId: a.id, previous: old?.status });
    // We released it and the carrier sold it back to us: release it again. A number still held or in use stays as it is.
    if (old?.status === "released") await ctx.adapters.voice.releaseNumber(phoneNumber);
    avoid.push(phoneNumber);
  }
  throw new Error("Could not get a fresh voice number");
}

async function releaseToCarrier(ctx: AppContext, phoneNumber: string): Promise<void> {
  await ctx.db.query(`UPDATE voice_numbers SET status = 'releasing', updated_at = $2 WHERE phone_number = $1`, [phoneNumber, ctx.clock.now()]);
  await ctx.adapters.voice.releaseNumber(phoneNumber);
  await ctx.db.query(`UPDATE voice_numbers SET status = 'released', released_at = $2, updated_at = $2 WHERE phone_number = $1`, [phoneNumber, ctx.clock.now()]);
}

/** Keep a number for `days` after the owner stops using it. Calls to it hear a short notice meanwhile. */
export async function holdNumber(ctx: AppContext, accountId: string, phoneNumber: string, days: number, db: Db = ctx.db): Promise<void> {
  const now = ctx.clock.now();
  await db.query(
    `INSERT INTO voice_numbers (phone_number, account_id, status, hold_until, created_at, updated_at) VALUES ($1, $2, 'held', $3, $4, $4)
     ON CONFLICT (phone_number) DO UPDATE SET status = 'held', hold_until = $3, updated_at = $4`,
    [phoneNumber, accountId, new Date(now.getTime() + days * DAY), now],
  );
}

/**
 * After a move to Pilot: take the number off the account and hold it, so callers whose calls still
 * forward there hear a notice instead of reaching whoever the carrier gives the number to next.
 * The owner is told how to turn forwarding off. The daily purge gives held numbers back once the hold ends.
 */
export async function releaseNumber(ctx: AppContext, accountId: string): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  if (!a.voice_number) return;
  const number = a.voice_number;
  const done = await ctx.db.tx(async (t) => {
    // Checked as part of the update: a switch back to Calls at the same moment keeps the number.
    const r = await t.query(
      `UPDATE accounts SET voice_number = NULL, forwarding_verified_at = NULL WHERE id = $1 AND voice_number = $2 AND NOT (plan = 'calls' AND status = 'active')`,
      [a.id, number],
    );
    if (r.rowCount === 0) return false;
    await holdNumber(ctx, a.id, number, HOLD_AFTER_PLAN_CHANGE_DAYS, t);
    return true;
  });
  if (!done) return;
  if (a.status === "active") {
    await sendToOwner(ctx, a, {
      kind: "calls_released",
      body: `Your Profile Pilot call line ${displayPhone(number)} is now off. So missed calls go back to your own voicemail, ${forwardingOff(carrierGroup(a.carrier))} on your phone.`,
    });
  }
}

/** Daily: give back numbers whose hold has ended (and retry any release that stopped half way). */
export async function releaseExpiredHolds(ctx: AppContext): Promise<number> {
  const now = ctx.clock.now();
  const due = await ctx.db.query<{ phone_number: string }>(
    `UPDATE voice_numbers SET status = 'releasing', updated_at = $1
     WHERE (status = 'held' AND hold_until <= $1) OR (status = 'releasing' AND updated_at < $2)
        -- Bought for an account that closed or left Calls before it was set up: nobody was ever told the number.
        OR (status = 'ordered' AND created_at < $3 AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = voice_numbers.account_id AND a.status = 'active' AND a.plan = 'calls' AND a.voice_number IS NULL))
     RETURNING phone_number`,
    [now, new Date(now.getTime() - 3600_000), new Date(now.getTime() - DAY)],
  );
  let n = 0;
  for (const { phone_number } of due.rows) {
    try {
      await ctx.adapters.voice.releaseNumber(phone_number);
      await ctx.db.query(`UPDATE voice_numbers SET status = 'released', released_at = $2, updated_at = $2 WHERE phone_number = $1`, [phone_number, ctx.clock.now()]);
      n++;
    } catch (e) {
      ctx.log.warn("could not release held number", { error: (e as Error).message });
      await ctx.adapters.alerts.send({ title: "voice number release failed", detail: { error: (e as Error).message } }).catch(() => undefined);
    }
  }
  return n;
}

// ---------- Live call handling ----------

/**
 * Handle one Call Control webhook event. Each event id is processed once: an event we took in but never finished
 * (a deploy or a crash in the middle of a call) is done again when Telnyx retries it, so the caller isn't left in silence.
 */
export async function handleVoiceEvent(ctx: AppContext, ev: VoiceEvent): Promise<void> {
  const now = ctx.clock.now();
  const mine = await ctx.db.query(
    `INSERT INTO voice_events (event_id, received_at) VALUES ($1, $2)
     ON CONFLICT (event_id) DO UPDATE SET received_at = EXCLUDED.received_at WHERE voice_events.done_at IS NULL AND voice_events.received_at <= $3 RETURNING event_id`,
    [ev.eventId, now, new Date(now.getTime() - EVENT_ABANDONED_MS)],
  );
  if (mine.rowCount === 0) {
    const done = await ctx.db.query(`SELECT 1 FROM voice_events WHERE event_id = $1 AND done_at IS NOT NULL`, [ev.eventId]);
    if (done.rowCount) return;
    // Being handled right now, or cut off seconds ago: answer with an error so Telnyx tries again, and we find out which.
    throw new Error("voice event is still being handled");
  }
  try {
    await handleFreshVoiceEvent(ctx, ev);
  } catch (e) {
    if (!(e instanceof CallEndedError)) {
      // Let Telnyx's retry through: otherwise one failed step leaves the caller in silence.
      await ctx.db.query(`DELETE FROM voice_events WHERE event_id = $1`, [ev.eventId]);
      throw e;
    }
    // The caller hung up before our command got there. Its hangup event does the rest.
  }
  await ctx.db.query(`UPDATE voice_events SET done_at = $2 WHERE event_id = $1`, [ev.eventId, ctx.clock.now()]);
}

async function handleFreshVoiceEvent(ctx: AppContext, ev: VoiceEvent): Promise<void> {
  const st = ev.clientState;
  if (st?.kind === "test") return handleTestLeg(ctx, ev, st.testId);
  if (st?.kind === "notice") {
    if (ev.type === "answered") {
      try {
        await ctx.adapters.voice.speak(ev.callControlId, NOTICE, st);
      } catch (e) {
        await ctx.adapters.voice.hangup(ev.callControlId).catch(() => undefined); // never leave a silent line open: we pay by the minute
        throw e;
      }
    }
    if (ev.type === "speak_ended" && ev.status !== "call_hangup") await ctx.adapters.voice.hangup(ev.callControlId);
    if (ev.type === "hangup") await onHangup(ctx, ev);
    return;
  }

  switch (ev.type) {
    case "initiated":
      if (ev.direction === "incoming") await onIncoming(ctx, ev);
      return;
    case "answered":
      if (st?.kind === "voicemail") await ctx.adapters.voice.speak(ev.callControlId, await promptText(ctx, st.callId, st.step), st);
      return;
    case "speak_ended":
      if (st?.kind === "voicemail") await onPromptEnded(ctx, ev, st.callId, st.step);
      return;
    case "recording_saved":
    case "recording_error":
      if (st?.kind === "voicemail") await onRecording(ctx, ev, st.callId, st.step);
      return;
    case "hangup":
      if (st?.kind === "voicemail" || ev.direction === "incoming") await onHangup(ctx, ev);
      return;
    default:
      return;
  }
}

async function onIncoming(ctx: AppContext, ev: VoiceEvent): Promise<void> {
  const r = await ctx.db.query<Account>(`SELECT * FROM accounts WHERE voice_number = $1 AND status <> 'deleted'`, [ev.to]);
  const a = r.rows[0];

  // The forwarding test call: we rang the owner from our test line, they didn't answer, and it forwarded here.
  // Forwarded calls normally keep the original caller id (our test line), but some carriers show the forwarding
  // phone's own number instead, so that counts too while a test is ringing.
  const fromTestLine = ev.from === ctx.config.CALLS_TEST_FROM_NUMBER;
  if (a && (fromTestLine || (ev.from === a.mobile && (await ringingTest(ctx, a.id))))) {
    const t = await ctx.db.query<{ id: string; call_control_id: string | null }>(
      `UPDATE forwarding_tests SET status = 'verified', finished_at = $2
       WHERE id = (SELECT id FROM forwarding_tests WHERE account_id = $1 AND status = 'calling' AND started_at > $3 ORDER BY started_at DESC LIMIT 1)
       RETURNING id, call_control_id`,
      [a.id, ctx.clock.now(), new Date(ctx.clock.now().getTime() - TEST_WINDOW_MS)],
    );
    if (t.rowCount || fromTestLine) await ctx.adapters.voice.hangup(ev.callControlId);
    if (t.rowCount) {
      // Our own outbound leg may still be up (the owner's carrier can send it on to its voicemail): end it.
      const outbound = t.rows[0]!.call_control_id;
      if (outbound) await ctx.adapters.voice.hangup(outbound).catch(() => undefined);
      await ctx.db.query(`UPDATE accounts SET forwarding_verified_at = $2 WHERE id = $1`, [a.id, ctx.clock.now()]);
      await sendToOwner(ctx, a, { kind: "calls_verified", body: "Call forwarding works. From now on, a missed call reaches you here as a text within a minute." });
    }
    if (fromTestLine || t.rowCount) return;
  }

  if (!callsEnabled(ctx)) return ctx.adapters.voice.hangup(ev.callControlId);
  if (!a || !callsServiceable(a)) {
    // A number we still hold (the owner moved to Pilot, closed, or stopped paying): the caller hears a short
    // notice rather than silence. Nothing is recorded. Numbers we never had are hung up on.
    const held = a ? null : (await ctx.db.query<{ account_id: string }>(`SELECT account_id FROM voice_numbers WHERE phone_number = $1 AND status = 'held'`, [ev.to])).rows[0];
    if (!a && !held) return ctx.adapters.voice.hangup(ev.callControlId);
    await ctx.adapters.voice.answer(ev.callControlId, { kind: "notice" });
    if (held && ev.from !== ctx.config.CALLS_TEST_FROM_NUMBER) await remindForwardingStillOn(ctx, held.account_id, ev.to);
    return;
  }

  const limited = await overLimit(ctx, a, ev);
  if (limited === "repeat") return ctx.adapters.voice.hangup(ev.callControlId);
  const now = ctx.clock.now();
  const callId = await ctx.db.tx(async (t) => {
    const ins = await t.query<{ id: string }>(
      `INSERT INTO calls (account_id, call_control_id, caller, status, step, started_at, carrier_spam, limited) VALUES ($1, $2, $3, 'in_progress', 'name', $4, $5, $6)
       ON CONFLICT (call_control_id) DO NOTHING RETURNING id`,
      [a.id, ev.callControlId, ev.from, now, ev.spamLikely ?? false, limited],
    );
    const id = ins.rows[0]?.id;
    // Set before we answer: if our answer or the hangup webhook never gets through, this still ends the call and tells the owner.
    if (id) await enqueue(ctx, "call.sweep", { callId: id }, { db: t, dedupeKey: `call:${id}:sweep`, runAt: new Date(now.getTime() + SWEEP_AFTER_MS), priority: CALL_JOB_PRIORITY });
    if (id) return id;
    // Telnyx retried "initiated" because our answer failed last time: answer now. A call that already
    // ended (its hangup came first) or was answered is left alone.
    const prior = await t.query<{ id: string }>(`SELECT id FROM calls WHERE call_control_id = $1 AND status = 'in_progress' AND answered_at IS NULL`, [ev.callControlId]);
    return prior.rows[0]?.id ?? null;
  });
  if (!callId) return;
  // The carrier says which phone forwarded this call: forwarding is on, whether or not the owner ran the test.
  if (ev.forwardedFrom && !a.forwarding_verified_at) await ctx.db.query(`UPDATE accounts SET forwarding_verified_at = $2 WHERE id = $1 AND forwarding_verified_at IS NULL`, [a.id, now]);
  await ctx.adapters.voice.answer(ev.callControlId, limited ? { kind: "notice" } : { kind: "voicemail", callId, step: "name" });
  await ctx.db.query(`UPDATE calls SET answered_at = $2 WHERE id = $1`, [callId, ctx.clock.now()]);
}

/**
 * Whether to take a message from this call. Every answered minute costs us money, so one line has limits far above
 * what a trade business sees. "busy" and "usage" callers hear the notice and the owner is still told who rang;
 * "repeat" is one number calling over and over, which isn't answered at all.
 */
async function overLimit(ctx: AppContext, a: Account, ev: VoiceEvent): Promise<"busy" | "usage" | "repeat" | null> {
  const now = ctx.clock.now();
  const month = now.toISOString().slice(0, 7);
  const r = await ctx.db.query<{ live: number; same: number; minutes: number }>(
    `SELECT count(*) FILTER (WHERE status = 'in_progress' AND started_at > $3)::int AS live,
            count(*) FILTER (WHERE caller = $2 AND started_at > $4)::int AS same,
            COALESCE(ceil(sum(EXTRACT(EPOCH FROM ended_at - answered_at)) FILTER (WHERE started_at >= $5) / 60), 0)::int AS minutes
     FROM calls WHERE account_id = $1 AND started_at > $6 AND call_control_id <> $7`,
    [a.id, ev.from, new Date(now.getTime() - SWEEP_AFTER_MS), new Date(now.getTime() - 3600_000), new Date(`${month}-01T00:00:00Z`), new Date(now.getTime() - 32 * DAY), ev.callControlId],
  );
  const { live, same, minutes } = r.rows[0]!;
  // A withheld number, or a carrier that shows the owner's own number for everyone, is many different callers.
  if (callbackNumber(ev.from) && ev.from !== a.mobile && Number(same) >= MAX_CALLS_PER_CALLER_PER_HOUR) {
    ctx.log.warn("call not answered: same number over and over", { accountId: a.id });
    return "repeat";
  }
  const over = Number(minutes) >= ctx.config.CALLS_MINUTES_MAX;
  if (over || Number(minutes) >= ctx.config.CALLS_MINUTES_ALERT) {
    const mark = `${month}:${over ? "max" : "alert"}`;
    const first = await ctx.db.query(`UPDATE accounts SET calls_usage_alert = $2 WHERE id = $1 AND calls_usage_alert IS DISTINCT FROM $2`, [a.id, mark]);
    if (first.rowCount) {
      await ctx.adapters.alerts
        .send({ title: over ? "call line over its monthly limit: no longer taking messages" : "call line using far more minutes than usual", detail: { accountId: a.id, minutes: Number(minutes), month } })
        .catch(() => undefined);
    }
  }
  if (over) return "usage";
  if (Number(live) >= MAX_LIVE_CALLS) {
    ctx.log.warn("call given the notice: too many at once", { accountId: a.id });
    return "busy";
  }
  return null;
}

async function ringingTest(ctx: AppContext, accountId: string): Promise<boolean> {
  const r = await ctx.db.query(`SELECT 1 FROM forwarding_tests WHERE account_id = $1 AND status = 'calling' AND started_at > $2 LIMIT 1`, [
    accountId,
    new Date(ctx.clock.now().getTime() - TEST_WINDOW_MS),
  ]);
  return (r.rowCount ?? 0) > 0;
}

/** Someone rang the number we're holding: the owner's phone still forwards there. Tell them, at most weekly. */
async function remindForwardingStillOn(ctx: AppContext, accountId: string, number: string): Promise<void> {
  const a = await getAccount(ctx, accountId);
  if (!a || a.status !== "active" || !isServiceable(a)) return;
  const recent = await ctx.db.query(`SELECT 1 FROM messages WHERE account_id = $1 AND kind = 'calls_still_forwarding' AND created_at > $2 LIMIT 1`, [a.id, new Date(ctx.clock.now().getTime() - 7 * DAY)]);
  if (recent.rowCount) return;
  await sendToOwner(ctx, a, {
    kind: "calls_still_forwarding",
    body: `A missed call just went to your old Profile Pilot line ${displayPhone(number)}, so call forwarding is still on and that caller couldn't leave a message. To send missed calls to your own voicemail, ${forwardingOff(carrierGroup(a.carrier))} on your phone.`,
  });
}

async function promptText(ctx: AppContext, callId: string, step: VoicemailStep): Promise<string> {
  const r = await ctx.db.query<Account>(`SELECT a.* FROM calls c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`, [callId]);
  const a = r.rows[0];
  const biz = a ? businessName(a) : "us";
  if (step === "end") return `Thanks. ${a ? firstName(a.owner_name) : "We"} will get back to you soon. Goodbye.`;
  return PROMPTS[step](biz);
}

/** A prompt finished: start recording the answer, unless the caller has gone. */
async function onPromptEnded(ctx: AppContext, ev: VoiceEvent, callId: string, step: VoicemailStep): Promise<void> {
  if (step === "end") return ctx.adapters.voice.hangup(ev.callControlId);
  // The caller hung up during the prompt: Telnyx says so on speak.ended, or the hangup got here first.
  if (ev.status === "call_hangup") return;
  const c = await ctx.db.query<{ status: string }>(`SELECT status FROM calls WHERE id = $1`, [callId]);
  if (c.rows[0]?.status !== "in_progress") return;
  try {
    await ctx.adapters.voice.record(ev.callControlId, RECORD[step], { kind: "voicemail", callId, step });
  } catch (e) {
    const now = await ctx.db.query<{ status: string }>(`SELECT status FROM calls WHERE id = $1`, [callId]);
    if (now.rows[0]?.status !== "in_progress") return; // hung up meanwhile: nothing to record
    throw e;
  }
  // Counted only once recording started, and once per question, so a retried event can't count it twice.
  await ctx.db.query(`UPDATE calls SET recordings_started = recordings_started + 1, step = $2 WHERE id = $1 AND (step <> $2 OR recordings_started = 0)`, [callId, step]);
}

async function onRecording(ctx: AppContext, ev: VoiceEvent, callId: string, step: VoicemailStep): Promise<void> {
  if (step === "end") return;
  if (ev.type === "recording_saved" && ev.recordingUrl) {
    await ctx.db.query(
      `INSERT INTO call_recordings (call_id, prompt, provider_url, provider_recording_id, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (call_id, prompt) DO NOTHING`,
      [callId, step, ev.recordingUrl, ev.recordingId ?? null, ctx.clock.now()],
    );
  } else {
    // A failed recording, or nothing to keep. The caller is still on the line: count it as heard and ask the next question.
    ctx.log.warn(ev.type === "recording_error" ? "recording failed" : "recording_saved without a url", { callId, step });
    await ctx.db.query(`UPDATE calls SET recordings_started = GREATEST(recordings_started - 1, 0) WHERE id = $1`, [callId]);
  }
  const c = await ctx.db.query<{ status: string }>(`SELECT status FROM calls WHERE id = $1`, [callId]);
  // Saved so late that the owner has already been told about the call, perhaps as a hang-up: send them the words.
  if (c.rows[0]?.status === "processed") await enqueue(ctx, "call.followup", { callId, attempt: 0 }, { dedupeKey: `call:${callId}:late:${step}`, priority: CALL_JOB_PRIORITY });
  if (c.rows[0]?.status !== "in_progress") return; // caller already hung up; processing picks this recording up
  const next = NEXT[step];
  const state: CallState = { kind: "voicemail", callId, step: next };
  await ctx.adapters.voice.speak(ev.callControlId, await promptText(ctx, callId, next), state);
}

async function onHangup(ctx: AppContext, ev: VoiceEvent): Promise<void> {
  const r = await ctx.db.query<{ id: string }>(
    `UPDATE calls SET status = 'ended', ended_at = $2 WHERE call_control_id = $1 AND status = 'in_progress' RETURNING id`,
    [ev.callControlId, ctx.clock.now()],
  );
  let id = r.rows[0]?.id;
  if (!id && ev.direction === "incoming" && ev.to) {
    // The hangup beat "initiated" here (webhooks can arrive out of order). Record the call as ended so a
    // late "initiated" doesn't answer a call that's gone, and still tell the owner someone rang.
    const acct = await ctx.db.query<Account>(`SELECT * FROM accounts WHERE voice_number = $1 AND status <> 'deleted'`, [ev.to]);
    const a = acct.rows[0];
    if (a && callsEnabled(ctx) && callsServiceable(a) && ev.from !== ctx.config.CALLS_TEST_FROM_NUMBER) {
      const ins = await ctx.db.query<{ id: string }>(
        `INSERT INTO calls (account_id, call_control_id, caller, status, step, started_at, ended_at) VALUES ($1, $2, $3, 'ended', 'name', $4, $4)
         ON CONFLICT (call_control_id) DO NOTHING RETURNING id`,
        [a.id, ev.callControlId, ev.from, ctx.clock.now()],
      );
      id = ins.rows[0]?.id;
    }
  }
  if (!id) return;
  // The last recording is often saved a moment after hangup; give it a few seconds.
  await enqueue(ctx, "call.process", { callId: id, wait: 0 }, { dedupeKey: `call:${id}:process`, runAt: new Date(ctx.clock.now().getTime() + 5_000), priority: CALL_JOB_PRIORITY });
}

/** The watchdog: a call still in progress long after we answered lost its hangup webhook. End it and alert. */
export async function sweepCall(ctx: AppContext, callId: string): Promise<void> {
  const r = await ctx.db.query<{ call_control_id: string }>(
    `UPDATE calls SET status = 'ended', ended_at = $2 WHERE id = $1 AND status = 'in_progress' RETURNING call_control_id`,
    [callId, ctx.clock.now()],
  );
  const cc = r.rows[0]?.call_control_id;
  if (!cc) return;
  ctx.log.warn("call swept: no hangup webhook arrived", { callId });
  try {
    await ctx.adapters.voice.hangup(cc);
  } catch {
    /* usually already gone */
  }
  await enqueue(ctx, "call.process", { callId, wait: 0 }, { dedupeKey: `call:${callId}:process`, priority: CALL_JOB_PRIORITY });
}

// ---------- After the call ----------

type CallRow = { id: string; account_id: string; caller: string; status: string; recordings_started: number; started_at: Date; carrier_spam: boolean; limited: string | null; answers_told: number };
type RecordingRow = { id: string; prompt: string; provider_url: string | null; provider_recording_id: string | null; storage_key: string | null; transcript: string | null };
type Answers = VoicemailInput["answers"];

async function loadCall(ctx: AppContext, callId: string): Promise<{ call: CallRow; recs: RecordingRow[] } | null> {
  const call = (await ctx.db.query<CallRow>(`SELECT id, account_id, caller, status, recordings_started, started_at, carrier_spam, limited, answers_told FROM calls WHERE id = $1`, [callId])).rows[0];
  if (!call) return null;
  const recs = await ctx.db.query<RecordingRow>(
    `SELECT id, prompt, provider_url, provider_recording_id, storage_key, transcript FROM call_recordings WHERE call_id = $1 AND deleted_at IS NULL ORDER BY created_at`,
    [callId],
  );
  return { call, recs: recs.rows };
}

/** Transcribe, summarise and alert the owner. Runs a few seconds after hangup. */
export async function processCall(ctx: AppContext, callId: string, wait: number): Promise<void> {
  const loaded = await loadCall(ctx, callId);
  if (!loaded || loaded.call.status === "processed") return;
  const { call: c, recs } = loaded;

  // A recording we started may not be saved yet. Wait up to ~30 seconds for it, then go with what we have.
  const missing = recs.length < c.recordings_started;
  if (missing && wait < 5) {
    await enqueue(ctx, "call.process", { callId, wait: wait + 1 }, { dedupeKey: `call:${callId}:wait:${wait + 1}`, runAt: new Date(ctx.clock.now().getTime() + 6_000), priority: CALL_JOB_PRIORITY });
    return;
  }

  const a = await getAccount(ctx, c.account_id);
  // During a STOP's grace period (offboard_at set, still active) the alert still goes, by email.
  if (!a || a.status === "deleted") {
    await ctx.db.query(`UPDATE calls SET status = 'processed', processed_at = $2 WHERE id = $1`, [c.id, ctx.clock.now()]);
    return;
  }

  const unheard = await hearRecordings(ctx, a.id, c.id, recs);
  const answers = answersFrom(recs);
  const told = Object.keys(answers).length;
  const hungUp = told === 0 && unheard === 0;
  const who = callerOf(a, c);
  // Words we couldn't get in time follow in a second text once Telnyx, storage or transcription is back.
  const followUp = (t: Db) =>
    unheard > 0 || missing
      ? enqueue(ctx, "call.followup", { callId: c.id, attempt: 0 }, { db: t, dedupeKey: `call:${c.id}:followup:0`, runAt: new Date(ctx.clock.now().getTime() + FOLLOWUP_DELAYS_MS[0]!), priority: CALL_JOB_PRIORITY })
      : null;

  // Hang-ups are where robodialers and repeat callers flood an owner. A hang-up from a number we alerted
  // about in the last 15 minutes folds into that alert, and past an hourly cap hang-ups are counted
  // (they still show in the Monday summary) but not texted. A caller who leaves a message always gets through.
  let repeats = 0;
  if (hungUp) {
    const now = ctx.clock.now();
    const quietly = (why: string) => {
      ctx.log.info("hang-up not texted", { accountId: c.account_id, callId: c.id, why });
      return ctx.db.tx(async (t) => {
        await t.query(`UPDATE calls SET status = 'processed', processed_at = $2 WHERE id = $1 AND status <> 'processed'`, [c.id, now]);
        await followUp(t);
      });
    };
    // The carrier marked the number as spam and nobody spoke. The owner's own phone rang first and shows it as missed.
    if (c.carrier_spam) return quietly("likely spam");
    if (who.number) {
      const base = await ctx.db.query<{ id: string }>(
        `SELECT id FROM calls WHERE account_id = $1 AND caller = $2 AND id <> $3 AND alerted_at > $4 ORDER BY alerted_at DESC LIMIT 1`,
        [c.account_id, c.caller, c.id, new Date(now.getTime() - REPEAT_WINDOW_MS)],
      );
      if (base.rows[0]) {
        await ctx.db.tx(async (t) => {
          const done = await t.query(`UPDATE calls SET status = 'processed', processed_at = $2, merged_into = $3 WHERE id = $1 AND status <> 'processed'`, [c.id, now, base.rows[0]!.id]);
          if (done.rowCount) await t.query(`UPDATE calls SET repeat_count = repeat_count + 1 WHERE id = $1`, [base.rows[0]!.id]);
          await followUp(t);
        });
        return;
      }
      const earlier = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM calls WHERE account_id = $1 AND caller = $2 AND id <> $3 AND started_at > $4`, [
        c.account_id,
        c.caller,
        c.id,
        new Date(now.getTime() - DAY),
      ]);
      repeats = Number(earlier.rows[0]?.n ?? 0);
    }
    const lastHour = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM calls WHERE account_id = $1 AND alerted_at > $2`, [c.account_id, new Date(now.getTime() - 3600_000)]);
    if (Number(lastHour.rows[0]?.n ?? 0) >= HANGUP_ALERTS_PER_HOUR) return quietly("hourly cap");
  }

  let body: string;
  let emailText: string;
  let s: VoicemailSummary | null = null;
  if (told > 0) {
    s = await summarize(ctx, a, answers, c.id);
    ({ body, emailText } = messageAlert(a, c, answers, s, `Missed call from ${s.callerName ? `${s.callerName}, ` : ""}${who.label}`));
    if (unheard > 0) {
      body += "\n\nPart of the message isn't written out yet. We'll send it if we can.";
      emailText += "\n\nPart of the message isn't written out yet. We'll send it if we can.";
    }
  } else {
    const why =
      unheard > 0
        ? "They left a message, but we couldn't turn it into text yet. We'll send it if we can."
        : c.limited
          ? "The line couldn't take a message this time."
          : recs.length >= 2
            ? "They stayed on the line but we couldn't make out any words."
            : "They hung up without leaving a message.";
    body = `Missed call from ${who.label}${hungUp && repeats > 0 ? ` again: ${repeats + 1} calls from this number in the last day` : ""}. ${why}${contactLines(a, c, answers)}`;
    emailText = body;
  }

  // Both the carrier and the message itself say spam: it stays in the Monday list, and isn't texted.
  const spam = c.carrier_spam && s?.spam === true && s.urgency !== "urgent";
  const alert = callsServiceable(a) && !spam;
  await ctx.db.tx(async (t) => {
    const done = await t.query(
      `UPDATE calls SET status = 'processed', processed_at = $2, caller_name = $3, job = $4, urgency = $5, summary = $6, alerted_at = $7, sales_call = $8, answers_told = $9 WHERE id = $1 AND status <> 'processed'`,
      [c.id, ctx.clock.now(), s?.callerName ?? null, s?.job ?? null, s?.urgency ?? "unknown", s?.summary ?? null, alert ? ctx.clock.now() : null, s?.spam ?? false, told],
    );
    if (done.rowCount === 0) return;
    if (alert) await sendToOwner(ctx, a, { kind: "missed_call", body, emailText, db: t });
    await followUp(t);
  });
}

/**
 * After the alert has gone: try again for words we couldn't get in time, or a recording the carrier saved late, and
 * text them. Without this a transcription outage or a slow recording turned a real message into "they hung up".
 */
export async function followUpCall(ctx: AppContext, callId: string, attempt: number): Promise<void> {
  const loaded = await loadCall(ctx, callId);
  if (!loaded || loaded.call.status !== "processed") return;
  const { call: c, recs } = loaded;
  const a = await getAccount(ctx, c.account_id);
  if (!a || a.status === "deleted") return;
  const unheard = await hearRecordings(ctx, a.id, c.id, recs);
  const answers = answersFrom(recs);
  const words = Object.keys(answers).length;
  if (words > Number(c.answers_told)) {
    const s = await summarize(ctx, a, answers, c.id);
    const at = localTime(new Date(c.started_at), a.timezone);
    const { body, emailText } = messageAlert(a, c, answers, s, `Message from your missed call at ${at}. ${s.callerName ? `${s.callerName}, ` : ""}${callerOf(a, c).label}`);
    const alert = callsServiceable(a) && !(c.carrier_spam && s.spam === true && s.urgency !== "urgent");
    await ctx.db.tx(async (t) => {
      const upd = await t.query(
        `UPDATE calls SET caller_name = $2, job = $3, urgency = $4, summary = $5, sales_call = $6, answers_told = $7, alerted_at = CASE WHEN $8::boolean THEN $9 ELSE alerted_at END WHERE id = $1 AND answers_told < $7`,
        [c.id, s.callerName, s.job, s.urgency, s.summary, s.spam ?? false, words, alert, ctx.clock.now()],
      );
      if (upd.rowCount && alert) await sendToOwner(ctx, a, { kind: "missed_call", body, emailText, db: t });
    });
  }
  const next = FOLLOWUP_DELAYS_MS[attempt + 1];
  if (unheard > 0 && next) {
    await enqueue(ctx, "call.followup", { callId, attempt: attempt + 1 }, { dedupeKey: `call:${callId}:followup:${attempt + 1}`, runAt: new Date(ctx.clock.now().getTime() + next), priority: CALL_JOB_PRIORITY });
  }
}

/**
 * Keep a copy of each recording (Telnyx links expire), then transcribe it. Each step is saved, so a retry picks up
 * where this stopped. All at once: three answers one after the other took three times as long out of the promised
 * minute. Fills in `transcript` and returns how many answers we couldn't hear; an outage costs the words, never the alert.
 */
async function hearRecordings(ctx: AppContext, accountId: string, callId: string, recs: RecordingRow[]): Promise<number> {
  const heard = await Promise.all(
    recs.map(async (r) => {
      if (r.transcript !== null) return true;
      try {
        const audio = await recordingAudio(ctx, `calls/${accountId}/${callId}/${r.prompt}.mp3`, r);
        const transcript = maskSensitive(await ctx.adapters.transcriber.transcribe(audio.data, audio.contentType));
        const saved = await ctx.db.query(`UPDATE call_recordings SET transcript = $2 WHERE id = $1 AND deleted_at IS NULL`, [r.id, transcript]);
        if (saved.rowCount) r.transcript = transcript;
        return true;
      } catch (e) {
        ctx.log.warn("call recording failed", { callId, prompt: r.prompt, error: (e as Error).message });
        return false;
      }
    }),
  );
  return heard.filter((ok) => !ok).length;
}

/** The recording's sound: our copy if we have one, else the carrier's, which we then copy. */
async function recordingAudio(ctx: AppContext, key: string, r: RecordingRow): Promise<{ data: Buffer; contentType: string }> {
  if (r.storage_key) return { data: await ctx.adapters.storage.get(r.storage_key), contentType: "audio/mpeg" };
  const audio = await downloadFromCarrier(ctx, r);
  try {
    await ctx.adapters.storage.put(key, audio.data, audio.contentType);
  } catch (e) {
    // Storage is down but we have the sound in hand: the owner still gets the words. The carrier's copy stays until the purge.
    ctx.log.warn("could not store a call recording", { error: (e as Error).message });
    return audio;
  }
  const saved = await ctx.db.query(`UPDATE call_recordings SET storage_key = $2, provider_url = NULL WHERE id = $1 AND deleted_at IS NULL`, [r.id, key]);
  if (saved.rowCount === 0) {
    await ctx.adapters.storage.delete(key); // purged while we worked
    throw new Error("recording was deleted meanwhile");
  }
  r.storage_key = key;
  await deleteCarrierCopy(ctx, r.id, r.provider_recording_id);
  return audio;
}

/** The link in Telnyx's event lasts 10 minutes. After that, or if it fails, ask for a fresh one. */
async function downloadFromCarrier(ctx: AppContext, r: RecordingRow): Promise<{ data: Buffer; contentType: string }> {
  try {
    if (!r.provider_url) throw new Error("no recording link");
    return await ctx.adapters.voice.downloadRecording(r.provider_url);
  } catch (e) {
    const fresh = r.provider_recording_id ? await ctx.adapters.voice.recordingUrl(r.provider_recording_id) : null;
    if (!fresh) throw e;
    return ctx.adapters.voice.downloadRecording(fresh);
  }
}

function answersFrom(recs: RecordingRow[]): Answers {
  const answers: Answers = {};
  for (const r of recs) if (r.transcript) answers[r.prompt as keyof Answers] = r.transcript;
  return answers;
}

/** The AI's summary, cleaned for a text from us, or the caller's own words when the AI is down or slow. */
async function summarize(ctx: AppContext, a: Account, answers: Answers, callId: string): Promise<VoicemailSummary> {
  let s: VoicemailSummary;
  let timer: NodeJS.Timeout | undefined;
  try {
    const slow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("summary took too long")), SUMMARY_TIMEOUT_MS);
    });
    s = await Promise.race([ctx.adapters.llm.summarizeVoicemail({ businessName: businessName(a), answers }), slow]);
  } catch (e) {
    ctx.log.warn("voicemail summary failed", { callId, error: (e as Error).message });
    s = plainSummary(answers);
  } finally {
    clearTimeout(timer);
  }
  const summary = plainCallerText(s.summary) ?? "they left a message.";
  return {
    callerName: plainCallerText(s.callerName, 60),
    job: plainCallerText(s.job),
    urgency: urgencyOf(answers, s.urgency),
    summary: s.language ? `${summary} (Spoke ${plainCallerText(s.language, 30)}.)` : summary,
    spam: s.spam,
  };
}

/** Who rang, for the start of an alert. Some carriers show the forwarding phone's own number in place of every caller's. */
function callerOf(a: Account, c: Pick<CallRow, "caller">): { number: string | null; label: string } {
  if (c.caller === a.mobile) return { number: null, label: "your own number" };
  const number = callbackNumber(c.caller);
  return { number, label: number ?? "a private number" };
}

/** The lines the owner taps to call back: the caller's number, and another one if they said it. */
function contactLines(a: Account, c: Pick<CallRow, "caller">, answers: Answers): string {
  const { number } = callerOf(a, c);
  const said = callbackNumber(spokenNumber(answers, [c.caller, a.mobile, a.voice_number]));
  const lines = [number ? `Call back: ${number}` : null, said ? `Number they gave: ${said}` : null].filter(Boolean);
  if (c.caller === a.mobile) lines.push("If this wasn't you trying the line, look in your phone's recent calls for the caller's number.");
  return lines.length ? `\n\n${lines.join("\n")}` : "";
}

/** An alert for a call with a message: urgent first, then who, what, and the number to tap. */
function messageAlert(a: Account, c: CallRow, answers: Answers, s: VoicemailSummary, opening: string): { body: string; emailText: string } {
  const flag = s.urgency === "urgent" ? "URGENT. " : s.spam || c.carrier_spam ? "Likely spam. " : "";
  const body = `${flag}${opening}: ${s.summary}${contactLines(a, c, answers)}`;
  const emailText = [
    body,
    "",
    "What they said:",
    answers.name ? `Name: ${answers.name}` : null,
    answers.job ? `Job and address: ${answers.job}` : null,
    answers.urgency ? `How urgent: ${answers.urgency}` : null,
    "",
    "Transcripts are automatic and can contain mistakes. Recordings are deleted after 30 days.",
  ]
    .filter((l) => l !== null)
    .join("\n");
  return { body, emailText };
}

/** Delete the carrier's copy once ours is saved. Best effort: the daily purge tries again. */
async function deleteCarrierCopy(ctx: AppContext, recordingRowId: string, providerRecordingId: string | null): Promise<void> {
  if (!providerRecordingId) return;
  try {
    await ctx.adapters.voice.deleteRecording(providerRecordingId);
    await ctx.db.query(`UPDATE call_recordings SET provider_recording_id = NULL WHERE id = $1`, [recordingRowId]);
  } catch (e) {
    ctx.log.warn("could not delete the carrier's recording", { error: (e as Error).message });
  }
}

// ---------- Forwarding test ----------

/** Ring the owner from our test line. If forwarding works, the unanswered call lands on their voice number. */
export async function startForwardingTest(ctx: AppContext, a: Account): Promise<string> {
  if (!a.voice_number) throw new Error("No voice number yet");
  const from = ctx.config.CALLS_TEST_FROM_NUMBER;
  if (!from) throw new Error("CALLS_TEST_FROM_NUMBER is not set");
  const recent = await ctx.db.query<{ id: string }>(`SELECT id FROM forwarding_tests WHERE account_id = $1 AND status = 'calling' AND started_at > $2`, [
    a.id,
    new Date(ctx.clock.now().getTime() - TEST_WINDOW_MS),
  ]);
  if (recent.rows[0]) return recent.rows[0].id;
  const ins = await ctx.db.query<{ id: string }>(`INSERT INTO forwarding_tests (account_id, status, started_at) VALUES ($1, 'calling', $2) RETURNING id`, [a.id, ctx.clock.now()]);
  const testId = ins.rows[0]!.id;
  let callControlId: string;
  try {
    ({ callControlId } = await ctx.adapters.voice.placeCall({ from, to: a.mobile, state: { kind: "test", testId }, timeoutSeconds: 40 }));
  } catch (e) {
    // Don't leave the page saying "Calling you now" forever.
    await ctx.db.query(`UPDATE forwarding_tests SET status = 'error', finished_at = $2 WHERE id = $1`, [testId, ctx.clock.now()]);
    throw e;
  }
  await ctx.db.query(`UPDATE forwarding_tests SET call_control_id = $2 WHERE id = $1`, [testId, callControlId]);
  await enqueue(ctx, "call.test_timeout", { testId }, { runAt: new Date(ctx.clock.now().getTime() + 90_000) });
  return testId;
}

async function handleTestLeg(ctx: AppContext, ev: VoiceEvent, testId: string): Promise<void> {
  // Someone or something picked up our test call. Usually that's the carrier's voicemail or iPhone Live
  // Voicemail, which means forwarding isn't on; sometimes the owner answered. Either way, say what to do.
  if (ev.type === "answered") {
    const r = await ctx.db.query<{ account_id: string }>(
      `UPDATE forwarding_tests SET status = 'answered', finished_at = $2 WHERE id = $1 AND status = 'calling' RETURNING account_id`,
      [testId, ctx.clock.now()],
    );
    await ctx.adapters.voice.hangup(ev.callControlId);
    const accountId = r.rows[0]?.account_id;
    if (!accountId) return;
    const a = await requireAccount(ctx, accountId);
    if (!isServiceable(a)) return;
    await sendToOwner(ctx, a, {
      kind: "calls_test_failed",
      body: `Our test call was picked up by your phone or your voicemail. If you didn't answer it, forwarding isn't on yet. ${forwardingFix(carrierGroup(a.carrier))} On an iPhone, also turn off Live Voicemail and call screening. Then try the test again at ${ctx.config.PUBLIC_BASE_URL}/calls/setup.`,
    });
  }
}

export async function forwardingTestTimeout(ctx: AppContext, testId: string): Promise<void> {
  const r = await ctx.db.query<{ account_id: string }>(
    `UPDATE forwarding_tests SET status = 'failed', finished_at = $2 WHERE id = $1 AND status = 'calling' RETURNING account_id`,
    [testId, ctx.clock.now()],
  );
  const accountId = r.rows[0]?.account_id;
  if (!accountId) return;
  const a = await requireAccount(ctx, accountId);
  if (!isServiceable(a)) return;
  await sendToOwner(ctx, a, {
    kind: "calls_test_failed",
    body: `Our test call didn't reach your Profile Pilot line, so forwarding isn't on yet. ${forwardingFix(carrierGroup(a.carrier))} Then try the test again at ${ctx.config.PUBLIC_BASE_URL}/calls/setup.`,
  });
}

export async function latestForwardingTest(ctx: AppContext, accountId: string): Promise<{ status: string; started_at: Date } | null> {
  const r = await ctx.db.query<{ status: string; started_at: Date }>(`SELECT status, started_at FROM forwarding_tests WHERE account_id = $1 ORDER BY started_at DESC LIMIT 1`, [accountId]);
  return r.rows[0] ?? null;
}

/**
 * The owner's mobile number changed. Forwarding is set on the phone, not with us, so whatever we knew about it is void:
 * look the new carrier up, ask for the code to be dialed again, and say how to stop the old phone forwarding.
 * Call it once the new number is saved and committed (it calls Telnyx and texts the new number). Safe on any account.
 */
export async function onOwnerMobileChanged(ctx: AppContext, account: Account): Promise<void> {
  const a = await getAccount(ctx, account.id);
  if (!a || a.status === "deleted") return;
  const now = ctx.clock.now();
  const oldOff = forwardingOff(carrierGroup(a.carrier));
  const carrier = a.plan === "calls" && callsEnabled(ctx) ? await ctx.adapters.voice.lookupCarrier(a.mobile).catch(() => null) : null;
  await inTx(ctx, async (tc) => {
    await tc.db.query(`UPDATE accounts SET forwarding_verified_at = NULL, carrier = $2, carrier_chosen_at = NULL WHERE id = $1`, [a.id, carrier]);
    // A test still ringing the old phone proves nothing about the new one.
    await tc.db.query(`UPDATE forwarding_tests SET status = 'failed', finished_at = $2 WHERE account_id = $1 AND status = 'calling'`, [a.id, now]);
    if (!a.voice_number) return;
    // The "finish setup" reminders count from when the line was ready for this phone.
    await tc.db.query(`UPDATE voice_numbers SET updated_at = $2 WHERE phone_number = $1`, [a.voice_number, now]);
    if (!callsServiceable(a) || !isServiceable(a)) return;
    await sendToOwner(tc, a, {
      kind: "calls_setup",
      body: `Your number changed, so missed-call catching needs setting up on this phone: open ${ctx.config.PUBLIC_BASE_URL}/calls/setup and dial the code. If your old number still works, ${oldOff} on it to stop its forwarding.`,
    });
  });
}

// ---------- Weekly check that calls arrive ----------

/** A line that worked but went this long without a call gets at most one "check forwarding" text in this many days. */
const QUIET_NUDGE_EVERY_DAYS = 30;
/** A line never tested: first nudge this long after it was ready, then weekly, at most this many times. */
const SETUP_NUDGE_AFTER_DAYS = 2;
const MAX_SETUP_NUDGES = 2;

/**
 * Daily, from the scheduler: queue one forwarding check per Calls line per week, in the owner's waking hours.
 * The spec's guard against "forwarding setup fails": a line nobody forwards to catches nothing, and the owner
 * won't notice, because a missed call that never reaches us looks exactly like no missed call at all.
 */
export async function queueForwardingChecks(ctx: AppContext): Promise<void> {
  if (!callsEnabled(ctx)) return;
  const now = ctx.clock.now();
  const week = Math.floor(now.getTime() / (7 * DAY));
  const r = await ctx.db.query<Account>(`SELECT * FROM accounts WHERE status = 'active' AND plan = 'calls' AND voice_number IS NOT NULL AND sms_opted_out_at IS NULL`);
  // Paying for Calls with no number: buying one gave up (no numbers free, Telnyx down for an hour). Try again every day.
  const day = now.toISOString().slice(0, 10);
  const lineless = await ctx.db.query<{ id: string }>(
    `SELECT id FROM accounts a WHERE status = 'active' AND plan = 'calls' AND voice_number IS NULL AND sms_opted_out_at IS NULL AND billing_status IN ('trialing', 'active', 'past_due')
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'calls.provision' AND j.status IN ('queued', 'running') AND j.payload->>'accountId' = a.id::text)`,
  );
  for (const { id } of lineless.rows) await enqueue(ctx, "calls.provision", { accountId: id }, { dedupeKey: `provision_retry:${id}:${day}`, reviveFailed: false });
  for (const a of r.rows) {
    if (!callsServiceable(a) || !isServiceable(a)) continue;
    await enqueue(ctx, "calls.check", { accountId: a.id }, { dedupeKey: `calls_check:${a.id}:${week}`, reviveFailed: false, maxAttempts: 3, runAt: nextSendableTime(now, a.timezone) });
  }
}

/**
 * The weekly check itself. It never places a call on its own (a surprise call to the owner's phone mid-job is worse
 * than a text); it texts the owner the setup link, where one tap re-runs the test call:
 *  - a line that was never tested, from 2 days after it was ready, at most twice;
 *  - a tested line that has had no call (and no passing test) for CALLS_QUIET_DAYS, at most once a month.
 */
export async function checkForwarding(ctx: AppContext, accountId: string): Promise<"setup_nudge" | "quiet_nudge" | null> {
  if (!callsEnabled(ctx)) return null;
  const a = await getAccount(ctx, accountId);
  if (!a || !callsServiceable(a) || !isServiceable(a) || !a.voice_number) return null;
  const now = ctx.clock.now();
  const setup = `${ctx.config.PUBLIC_BASE_URL}/calls/setup`;
  const lastCall = (await ctx.db.query<{ at: Date | null }>(`SELECT max(started_at) AS at FROM calls WHERE account_id = $1`, [a.id])).rows[0]?.at ?? null;

  if (!a.forwarding_verified_at) {
    const ready = (await ctx.db.query<{ updated_at: Date }>(`SELECT updated_at FROM voice_numbers WHERE phone_number = $1 AND account_id = $2`, [a.voice_number, a.id])).rows[0]?.updated_at;
    if (!ready || now.getTime() - new Date(ready).getTime() < SETUP_NUDGE_AFTER_DAYS * DAY) return null;
    // Calls are arriving, so forwarding is on even though the test was never run.
    if (lastCall && new Date(lastCall) >= new Date(ready)) return null;
    const sent = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM messages WHERE account_id = $1 AND kind = 'calls_check' AND created_at >= $2`, [a.id, ready]);
    if (Number(sent.rows[0]?.n ?? 0) >= MAX_SETUP_NUDGES) return null;
    await sendToOwner(ctx, a, {
      kind: "calls_check",
      body: `Missed-call catching isn't on yet: no call has reached your Profile Pilot line ${displayPhone(a.voice_number)}. Open ${setup}, dial the code for your phone, then tap "Place a test call". It takes 2 minutes.`,
    });
    return "setup_nudge";
  }

  const lastSeen = Math.max(new Date(a.forwarding_verified_at).getTime(), lastCall ? new Date(lastCall).getTime() : 0);
  const quietDays = ctx.config.CALLS_QUIET_DAYS;
  if (now.getTime() - lastSeen < quietDays * DAY) return null;
  const recent = await ctx.db.query(`SELECT 1 FROM messages WHERE account_id = $1 AND kind = 'calls_check' AND created_at > $2 LIMIT 1`, [
    a.id,
    new Date(now.getTime() - QUIET_NUDGE_EVERY_DAYS * DAY),
  ]);
  if (recent.rowCount) return null;
  await sendToOwner(ctx, a, {
    kind: "calls_check",
    body: `No missed calls have reached your Profile Pilot line in ${quietDays} days. If you answered them all, great. If you changed phones or carriers, forwarding may be off: test it at ${setup}`,
  });
  return "quiet_nudge";
}

// ---------- Monday summary, trial text and retention ----------

export async function missedCallsBetween(ctx: AppContext, accountId: string, from: Date, to: Date): Promise<number> {
  const r = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM calls WHERE account_id = $1 AND started_at >= $2 AND started_at < $3`, [accountId, from, to]);
  return Number(r.rows[0]?.n ?? 0);
}

export type MissedCallsWeek = {
  total: number;
  /** Calls where the caller answered at least one question. */
  withMessage: number;
  /** Forwarding has never been shown to work (no passing test, no call). */
  notSetUp: boolean;
  /** One line per call for the summary email, oldest first. */
  lines: string[];
};

/** The Calls part of the Monday summary: how many missed calls we caught, and a list of them for the email. */
export async function missedCallsWeek(ctx: AppContext, a: Account, from: Date, to: Date): Promise<MissedCallsWeek> {
  const r = await ctx.db.query<{ caller: string; started_at: Date; caller_name: string | null; summary: string | null; urgency: string | null; heard: number; spam: boolean }>(
    `SELECT c.caller, c.started_at, c.caller_name, c.summary, c.urgency,
            (SELECT count(*)::int FROM call_recordings r WHERE r.call_id = c.id AND r.transcript IS DISTINCT FROM '') AS heard, (c.carrier_spam OR c.sales_call) AS spam
     FROM calls c WHERE c.account_id = $1 AND c.started_at >= $2 AND c.started_at < $3 ORDER BY c.started_at`,
    [a.id, from, to],
  );
  const withMessage = r.rows.filter((c) => Number(c.heard) > 0).length;
  const lines = r.rows.slice(0, 50).map((c) => {
    const when = `${shortDate(localParts(new Date(c.started_at), a.timezone))}, ${localTime(new Date(c.started_at), a.timezone)}`;
    const who = [c.caller_name, callbackNumber(c.caller) ?? "a private number"].filter(Boolean).join(", ");
    const what = Number(c.heard) > 0 ? (c.summary ?? "left a message") : "hung up without a message";
    return `- ${when}: ${who}: ${c.urgency === "urgent" ? "URGENT. " : ""}${what}${c.spam ? " (likely spam)" : ""}`;
  });
  if (r.rows.length > 50) lines.push(`- and ${r.rows.length - 50} more`);
  const notSetUp = !a.forwarding_verified_at && r.rows.length === 0 && !(await ctx.db.query(`SELECT 1 FROM calls WHERE account_id = $1 LIMIT 1`, [a.id])).rowCount;
  return { total: r.rows.length, withMessage, notSetUp, lines };
}

/** For the day-12 trial text: missed calls we caught so far, or null when the account isn't on Calls. */
export async function callsCaughtSoFar(ctx: AppContext, a: Account): Promise<number | null> {
  if (!callsEnabled(ctx) || a.plan !== "calls") return null;
  const r = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM calls WHERE account_id = $1`, [a.id]);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Recordings and transcripts are deleted after 30 days (spec: Data rules), at the carrier too. So are the
 * words taken from them: the caller's name, job and summary on the call, and the alert text and email
 * that quoted them. What's kept is that a call came in, from which number, and when.
 */
export async function purgeRecordings(ctx: AppContext, all = false, accountId?: string): Promise<number> {
  const now = ctx.clock.now();
  const days = ctx.config.CALL_RECORDING_RETENTION_DAYS;
  const cutoff = new Date(now.getTime() - days * DAY);
  const r = await ctx.db.query<{ id: string; storage_key: string | null; provider_recording_id: string | null }>(
    `SELECT r.id, r.storage_key, r.provider_recording_id FROM call_recordings r JOIN calls c ON c.id = r.call_id
     WHERE r.deleted_at IS NULL AND ($1::boolean OR r.created_at < $2) AND ($3::uuid IS NULL OR c.account_id = $3)`,
    [all, cutoff, accountId ?? null],
  );
  let failed = 0;
  for (const rec of r.rows) {
    // One recording that won't delete must not keep the rest, or the words below, past their 30 days. It is tried again tomorrow.
    try {
      if (rec.storage_key) await ctx.adapters.storage.delete(rec.storage_key);
    } catch (e) {
      failed++;
      ctx.log.warn("call recording delete failed; retried on the next purge", { error: (e as Error).message });
      await ctx.db.query(`UPDATE call_recordings SET transcript = NULL WHERE id = $1`, [rec.id]);
      continue;
    }
    await deleteCarrierCopy(ctx, rec.id, rec.provider_recording_id);
    await ctx.db.query(`UPDATE call_recordings SET storage_key = NULL, provider_url = NULL, transcript = NULL, deleted_at = $2 WHERE id = $1`, [rec.id, now]);
  }
  // Carrier copies whose delete failed earlier.
  const left = await ctx.db.query<{ id: string; provider_recording_id: string }>(
    `SELECT r.id, r.provider_recording_id FROM call_recordings r JOIN calls c ON c.id = r.call_id
     WHERE r.provider_recording_id IS NOT NULL AND r.deleted_at IS NOT NULL AND ($1::uuid IS NULL OR c.account_id = $1)`,
    [accountId ?? null],
  );
  for (const rec of left.rows) await deleteCarrierCopy(ctx, rec.id, rec.provider_recording_id);

  await ctx.db.query(
    `UPDATE calls SET caller_name = NULL, job = NULL, summary = NULL
     WHERE ($1::boolean OR started_at < $2) AND ($3::uuid IS NULL OR account_id = $3) AND (caller_name IS NOT NULL OR job IS NOT NULL OR summary IS NOT NULL)`,
    [all, cutoff, accountId ?? null],
  );
  await ctx.db.query(
    `UPDATE messages SET body = $4, email_text = NULL, redacted_at = $5
     WHERE kind = 'missed_call' AND redacted_at IS NULL AND ($1::boolean OR created_at < $2) AND ($3::uuid IS NULL OR account_id = $3)`,
    [all, cutoff, accountId ?? null, `[removed after ${days} days: missed call details]`, now],
  );
  // Closing an account has to finish the job: let its retry try the stored files again.
  if (failed && all) throw new Error(`${failed} call recordings could not be deleted`);
  return r.rows.length - failed;
}
