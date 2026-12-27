import type { AppContext } from "../context.js";
import { DAY, localParts, localTime, nextSendableTime, shortDate } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, businessName, onBillingHold, firstName, getAccount, isServiceable, requireAccount } from "../services/accounts.js";
import { sendToOwner } from "../services/messaging.js";
import type { Db } from "../db/db.js";
import { carrierGroup, forwardingFix, forwardingOff } from "./forwarding.js";
import type { CallState, VoiceEvent, VoicemailStep } from "./types.js";

/**
 * Missed-call catching (Calls tier, $39). The owner forwards unanswered calls to their own
 * Profile Pilot number. We answer with a short greeting and three recorded prompts (name,
 * job and address, how urgent), then transcribe, summarise and text plus email the owner.
 *
 * We never text or call the caller back: every text stays owner-only, so the single
 * texting campaign in Profile Pilot's name still covers it (see the spec's telephony section).
 */

const PROMPTS: Record<Exclude<VoicemailStep, "end">, (biz: string) => string> = {
  // Saying the call is recorded covers the states that need every party's consent to record.
  name: (biz) => `Thanks for calling ${biz}. Sorry we couldn't pick up. This call is recorded so we can pass your message on. After the tone, please say your name.`,
  job: () => "Thanks. After the tone, tell us what you need done and the address.",
  urgency: () => "Last question. After the tone, tell us how urgent this is.",
};
const NEXT: Record<VoicemailStep, VoicemailStep> = { name: "job", job: "urgency", urgency: "end", end: "end" };
const RECORD = { maxSeconds: 45, silenceSeconds: 4 };
const TEST_WINDOW_MS = 3 * 60_000;
/** A call still "in progress" this long after we answered lost its hangup webhook: end it and alert anyway. */
const SWEEP_AFTER_MS = 10 * 60_000;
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

/** A US number we can show and call back, or null for a withheld or odd caller id. */
export function callbackNumber(raw: string | null | undefined): string | null {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(raw ?? "");
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : null;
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

  const phoneNumber = await orderedOrNewNumber(ctx, a);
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
    await sendToOwner(ctx, a, {
      kind: "calls_setup",
      body: `Your Profile Pilot call line is ready: ${displayPhone(phoneNumber)}. To catch missed calls, open ${ctx.config.PUBLIC_BASE_URL}/calls/setup and dial the forwarding code for your phone.`,
    });
  }
}

/**
 * The number to set up: one an earlier run bought but never saved (a crash or a failed step after the
 * order), or a fresh one. Each bought number is written down before anything else can fail, and a number
 * we have had before is never given out again: someone's phone may still forward to it.
 */
async function orderedOrNewNumber(ctx: AppContext, a: Account): Promise<string> {
  const prior = await ctx.db.query<{ phone_number: string }>(`SELECT phone_number FROM voice_numbers WHERE account_id = $1 AND status = 'ordered' ORDER BY created_at LIMIT 1`, [a.id]);
  if (prior.rows[0]) return prior.rows[0].phone_number;
  const areaCode = /^\+1(\d{3})/.exec(a.mobile)?.[1] ?? null;
  const avoid: string[] = [];
  for (let i = 0; i < 3; i++) {
    const { phoneNumber } = await ctx.adapters.voice.orderNumber(areaCode, avoid);
    const now = ctx.clock.now();
    const ins = await ctx.db.query(
      `INSERT INTO voice_numbers (phone_number, account_id, status, created_at, updated_at) VALUES ($1, $2, 'ordered', $3, $3) ON CONFLICT (phone_number) DO NOTHING`,
      [phoneNumber, a.id, now],
    );
    if (ins.rowCount) return phoneNumber;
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
     RETURNING phone_number`,
    [now, new Date(now.getTime() - 3600_000)],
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

/** Handle one Call Control webhook event. Each event id is processed once. */
export async function handleVoiceEvent(ctx: AppContext, ev: VoiceEvent): Promise<void> {
  const fresh = await ctx.db.query(`INSERT INTO voice_events (event_id, received_at) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING event_id`, [ev.eventId, ctx.clock.now()]);
  if (fresh.rowCount === 0) return;
  try {
    await handleFreshVoiceEvent(ctx, ev);
  } catch (e) {
    // Let Telnyx's retry through: otherwise one failed step leaves the caller in silence.
    await ctx.db.query(`DELETE FROM voice_events WHERE event_id = $1`, [ev.eventId]);
    throw e;
  }
}

async function handleFreshVoiceEvent(ctx: AppContext, ev: VoiceEvent): Promise<void> {
  const st = ev.clientState;
  if (st?.kind === "test") return handleTestLeg(ctx, ev, st.testId);
  if (st?.kind === "notice") {
    if (ev.type === "answered") await ctx.adapters.voice.speak(ev.callControlId, NOTICE, st);
    if (ev.type === "speak_ended" && ev.status !== "call_hangup") await ctx.adapters.voice.hangup(ev.callControlId);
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

  const ins = await ctx.db.query<{ id: string }>(
    `INSERT INTO calls (account_id, call_control_id, caller, status, step, started_at) VALUES ($1, $2, $3, 'in_progress', 'name', $4)
     ON CONFLICT (call_control_id) DO NOTHING RETURNING id`,
    [a.id, ev.callControlId, ev.from, ctx.clock.now()],
  );
  let callId = ins.rows[0]?.id;
  if (!callId) {
    // Telnyx retried "initiated" because our answer failed last time: answer now. A call that already
    // ended (its hangup came first) or was answered is left alone.
    const prior = await ctx.db.query<{ id: string }>(`SELECT id FROM calls WHERE call_control_id = $1 AND status = 'in_progress' AND answered_at IS NULL`, [ev.callControlId]);
    callId = prior.rows[0]?.id;
    if (!callId) return;
  }
  await ctx.adapters.voice.answer(ev.callControlId, { kind: "voicemail", callId, step: "name" });
  await ctx.db.query(`UPDATE calls SET answered_at = $2 WHERE id = $1`, [callId, ctx.clock.now()]);
  // If the hangup webhook never reaches us, this still ends the call and tells the owner.
  await enqueue(ctx, "call.sweep", { callId }, { dedupeKey: `call:${callId}:sweep`, runAt: new Date(ctx.clock.now().getTime() + SWEEP_AFTER_MS), priority: CALL_JOB_PRIORITY });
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
    await ctx.adapters.voice.record(ev.callControlId, RECORD, { kind: "voicemail", callId, step });
  } catch (e) {
    const now = await ctx.db.query<{ status: string }>(`SELECT status FROM calls WHERE id = $1`, [callId]);
    if (now.rows[0]?.status !== "in_progress") return; // hung up meanwhile: nothing to record
    throw e;
  }
  // Counted only once recording started, so a retried event can't count it twice.
  await ctx.db.query(`UPDATE calls SET recordings_started = recordings_started + 1, step = $2 WHERE id = $1`, [callId, step]);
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

/** Transcribe, summarise and alert the owner. Runs a few seconds after hangup. */
export async function processCall(ctx: AppContext, callId: string, wait: number): Promise<void> {
  const c = (
    await ctx.db.query<{ id: string; account_id: string; caller: string; status: string; recordings_started: number; ended_at: Date }>(
      `SELECT id, account_id, caller, status, recordings_started, ended_at FROM calls WHERE id = $1`,
      [callId],
    )
  ).rows[0];
  if (!c || c.status === "processed") return;
  const recs = (
    await ctx.db.query<{ id: string; prompt: string; provider_url: string | null; provider_recording_id: string | null; storage_key: string | null; transcript: string | null }>(
      `SELECT id, prompt, provider_url, provider_recording_id, storage_key, transcript FROM call_recordings WHERE call_id = $1 ORDER BY created_at`,
      [callId],
    )
  ).rows;

  // A recording we started may not be saved yet. Wait up to ~30 seconds for it, then go with what we have.
  if (recs.length < c.recordings_started && wait < 5) {
    await enqueue(ctx, "call.process", { callId, wait: wait + 1 }, { dedupeKey: `call:${callId}:wait:${wait + 1}`, runAt: new Date(ctx.clock.now().getTime() + 6_000), priority: CALL_JOB_PRIORITY });
    return;
  }

  const a = await getAccount(ctx, c.account_id);
  // During a STOP's grace period (offboard_at set, still active) the alert still goes, by email.
  if (!a || a.status === "deleted") {
    await ctx.db.query(`UPDATE calls SET status = 'processed', processed_at = $2 WHERE id = $1`, [c.id, ctx.clock.now()]);
    return;
  }

  // Keep a copy (Telnyx links expire), then transcribe. Each step is saved so a retry skips it.
  // A Telnyx, storage or transcription outage costs us the words, never the alert.
  let unheard = 0;
  for (const r of recs) {
    if (!r.storage_key && r.provider_url) {
      try {
        const audio = await ctx.adapters.voice.downloadRecording(r.provider_url);
        const key = `calls/${a.id}/${c.id}/${r.prompt}.mp3`;
        await ctx.adapters.storage.put(key, audio.data, audio.contentType);
        const transcript = await ctx.adapters.transcriber.transcribe(audio.data, audio.contentType);
        const saved = await ctx.db.query(`UPDATE call_recordings SET storage_key = $2, transcript = $3, provider_url = NULL WHERE id = $1 AND deleted_at IS NULL`, [r.id, key, transcript]);
        if (saved.rowCount === 0) {
          await ctx.adapters.storage.delete(key); // purged while we worked
          continue;
        }
        r.storage_key = key;
        r.transcript = transcript;
        await deleteCarrierCopy(ctx, r.id, r.provider_recording_id);
      } catch (e) {
        unheard++;
        ctx.log.warn("call recording failed", { callId: c.id, prompt: r.prompt, error: (e as Error).message });
      }
    }
  }

  const answers: Record<string, string> = {};
  for (const r of recs) if (r.transcript) answers[r.prompt] = r.transcript;
  const number = callbackNumber(c.caller);
  const hungUp = Object.keys(answers).length === 0 && unheard === 0;

  // Hang-ups are where robodialers and repeat callers flood an owner. A hang-up from a number we alerted
  // about in the last 15 minutes folds into that alert, and past an hourly cap hang-ups are counted
  // (they still show in the Monday summary) but not texted. A caller who leaves a message always gets through.
  let repeats = 0;
  if (hungUp) {
    const now = ctx.clock.now();
    if (number) {
      const base = await ctx.db.query<{ id: string }>(
        `SELECT id FROM calls WHERE account_id = $1 AND caller = $2 AND id <> $3 AND alerted_at > $4 ORDER BY alerted_at DESC LIMIT 1`,
        [c.account_id, c.caller, c.id, new Date(now.getTime() - REPEAT_WINDOW_MS)],
      );
      if (base.rows[0]) {
        await ctx.db.tx(async (t) => {
          const done = await t.query(`UPDATE calls SET status = 'processed', processed_at = $2, merged_into = $3 WHERE id = $1 AND status <> 'processed'`, [c.id, now, base.rows[0]!.id]);
          if (done.rowCount) await t.query(`UPDATE calls SET repeat_count = repeat_count + 1 WHERE id = $1`, [base.rows[0]!.id]);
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
    if (Number(lastHour.rows[0]?.n ?? 0) >= HANGUP_ALERTS_PER_HOUR) {
      ctx.log.warn("hang-up alert skipped: hourly cap", { accountId: c.account_id, callId: c.id });
      await ctx.db.query(`UPDATE calls SET status = 'processed', processed_at = $2 WHERE id = $1 AND status <> 'processed'`, [c.id, now]);
      return;
    }
  }
  const caller = number ?? "a private number";
  const callBack = number ? `\n\nCall back: ${number}` : "";

  let body: string;
  let emailText: string;
  let summaryFields: { callerName: string | null; job: string | null; urgency: string; summary: string | null } = { callerName: null, job: null, urgency: "unknown", summary: null };
  let s: Awaited<ReturnType<typeof ctx.adapters.llm.summarizeVoicemail>> | null = null;
  if (Object.keys(answers).length > 0) {
    try {
      s = await ctx.adapters.llm.summarizeVoicemail({ businessName: businessName(a), answers });
    } catch (e) {
      ctx.log.warn("voicemail summary failed", { callId: c.id, error: (e as Error).message });
    }
  }
  if (hungUp && repeats > 0) {
    body = `Missed call from ${caller} again: ${repeats + 1} calls from this number in the last day. They hung up without leaving a message.${callBack}`;
    emailText = body;
  } else if (hungUp) {
    body = `Missed call from ${caller}. They hung up without leaving a message.${callBack}`;
    emailText = body;
  } else if (!s) {
    body = `Missed call from ${caller}. They left a message, but we couldn't turn it into text this time.${callBack}`;
    emailText = [body, "", ...Object.entries(answers).map(([k, v]) => `${k}: ${v}`)].join("\n");
  } else {
    const callerName = plainCallerText(s.callerName, 60);
    const summary = plainCallerText(s.summary) ?? "they left a message.";
    summaryFields = { callerName, job: plainCallerText(s.job), urgency: s.urgency, summary };
    const who = callerName ? `${callerName}, ${caller}` : caller;
    const urgent = s.urgency === "urgent" ? "URGENT. " : "";
    body = `${urgent}Missed call from ${who}: ${summary}${callBack}`;
    emailText = [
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
  }

  const alert = callsServiceable(a);
  await ctx.db.tx(async (t) => {
    const done = await t.query(
      `UPDATE calls SET status = 'processed', processed_at = $2, caller_name = $3, job = $4, urgency = $5, summary = $6, alerted_at = $7 WHERE id = $1 AND status <> 'processed'`,
      [c.id, ctx.clock.now(), summaryFields.callerName, summaryFields.job, summaryFields.urgency, summaryFields.summary, alert ? ctx.clock.now() : null],
    );
    if (done.rowCount === 0) return;
    if (alert) await sendToOwner(ctx, a, { kind: "missed_call", body, emailText, db: t });
  });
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
      body: `Our test call was picked up by your phone or your voicemail. If you didn't answer it, forwarding isn't on yet. ${forwardingFix(carrierGroup(a.carrier))} Then try the test again at ${ctx.config.PUBLIC_BASE_URL}/calls/setup.`,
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
  const r = await ctx.db.query<Account>(`SELECT * FROM accounts WHERE status = 'active' AND plan = 'calls' AND voice_number IS NOT NULL AND sms_opted_out_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'calls_check:' || accounts.id || ':' || $1)`, [String(week)]);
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
    const sent = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM messages WHERE account_id = $1 AND kind = 'calls_check'`, [a.id]);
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
  const r = await ctx.db.query<{ caller: string; started_at: Date; caller_name: string | null; summary: string | null; urgency: string | null; heard: number }>(
    `SELECT c.caller, c.started_at, c.caller_name, c.summary, c.urgency,
            (SELECT count(*)::int FROM call_recordings r WHERE r.call_id = c.id) AS heard
     FROM calls c WHERE c.account_id = $1 AND c.started_at >= $2 AND c.started_at < $3 ORDER BY c.started_at`,
    [a.id, from, to],
  );
  const withMessage = r.rows.filter((c) => Number(c.heard) > 0).length;
  const lines = r.rows.slice(0, 50).map((c) => {
    const when = `${shortDate(localParts(new Date(c.started_at), a.timezone))}, ${localTime(new Date(c.started_at), a.timezone)}`;
    const who = [c.caller_name, callbackNumber(c.caller) ?? "a private number"].filter(Boolean).join(", ");
    const what = Number(c.heard) > 0 ? (c.summary ?? "left a message") : "hung up without a message";
    return `- ${when}: ${who}: ${c.urgency === "urgent" ? "URGENT. " : ""}${what}`;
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
  for (const rec of r.rows) {
    if (rec.storage_key) await ctx.adapters.storage.delete(rec.storage_key);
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
  return r.rows.length;
}
