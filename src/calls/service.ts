import type { AppContext } from "../context.js";
import { DAY } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { type Account, businessName, firstName, getAccount, isServiceable, requireAccount } from "../services/accounts.js";
import { sendToOwner } from "../services/messaging.js";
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
  name: (biz) => `Thanks for calling ${biz}. Sorry we couldn't pick up. After the tone, please say your name.`,
  job: () => "Thanks. After the tone, tell us what you need done and the address.",
  urgency: () => "Last question. After the tone, tell us how urgent this is.",
};
const NEXT: Record<VoicemailStep, VoicemailStep> = { name: "job", job: "urgency", urgency: "end", end: "end" };
const RECORD = { maxSeconds: 45, silenceSeconds: 4 };
const TEST_WINDOW_MS = 3 * 60_000;

export function callsEnabled(ctx: AppContext): boolean {
  return ctx.config.CALLS_TIER_ENABLED;
}

/**
 * Whether we take calls for this account. Deliberately looser than isServiceable: the owner's
 * phone forwards to us, so hanging up because Google disconnected or they texted STOP would
 * leave callers with nothing, not even the carrier's voicemail. The alert still goes by email.
 */
export function callsServiceable(a: Account): boolean {
  return a.status === "active" && a.plan === "calls" && a.voice_number !== null && ["trialing", "active", "past_due"].includes(a.billing_status);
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
  const areaCode = /^\+1(\d{3})/.exec(a.mobile)?.[1] ?? null;
  const { phoneNumber } = await ctx.adapters.voice.orderNumber(areaCode);
  const carrier = await ctx.adapters.voice.lookupCarrier(a.mobile);
  const r = await ctx.db.query(
    `UPDATE accounts SET voice_number = $2, carrier = $3 WHERE id = $1 AND voice_number IS NULL AND status = 'active' AND plan = 'calls'`,
    [a.id, phoneNumber, carrier],
  );
  if (r.rowCount === 0) {
    // Another run got there first, or the account closed or moved back to Pilot meanwhile: don't pay for it.
    await ctx.adapters.voice.releaseNumber(phoneNumber);
    return;
  }
  if (isServiceable(a)) {
    await sendToOwner(ctx, a, {
      kind: "calls_setup",
      body: `Your Profile Pilot call line is ready: ${displayPhone(phoneNumber)}. To catch missed calls, open ${ctx.config.PUBLIC_BASE_URL}/calls/setup and dial the forwarding code for your phone.`,
    });
  }
}

/** Give the voice number back after a move to Pilot. Offboarding releases its own. */
export async function releaseNumber(ctx: AppContext, accountId: string): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  if (!a.voice_number) return;
  // Moved back to Calls before this ran: keep the number their phone already forwards to.
  if (a.plan === "calls" && a.status === "active") return;
  const number = a.voice_number;
  await ctx.adapters.voice.releaseNumber(number);
  await ctx.db.query(`UPDATE accounts SET voice_number = NULL, forwarding_verified_at = NULL WHERE id = $1`, [a.id]);
  // Their phone still forwards missed calls to a number we no longer have. Tell them how to undo it.
  if (a.status === "active") {
    await sendToOwner(ctx, a, {
      kind: "calls_released",
      body: `Your Profile Pilot call line ${displayPhone(number)} is now off. So missed calls go back to your own voicemail, ${forwardingOff(carrierGroup(a.carrier))} on your phone.`,
    });
  }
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

  switch (ev.type) {
    case "initiated":
      if (ev.direction === "incoming") await onIncoming(ctx, ev);
      return;
    case "answered":
      if (st?.kind === "voicemail") await ctx.adapters.voice.speak(ev.callControlId, await promptText(ctx, st.callId, st.step), st);
      return;
    case "speak_ended":
      if (st?.kind !== "voicemail") return;
      if (st.step === "end") return ctx.adapters.voice.hangup(ev.callControlId);
      await ctx.db.query(`UPDATE calls SET recordings_started = recordings_started + 1, step = $2 WHERE id = $1`, [st.callId, st.step]);
      await ctx.adapters.voice.record(ev.callControlId, RECORD, st);
      return;
    case "recording_saved":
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
  if (a && ev.from === ctx.config.CALLS_TEST_FROM_NUMBER) {
    const t = await ctx.db.query<{ id: string }>(
      `UPDATE forwarding_tests SET status = 'verified', finished_at = $2
       WHERE id = (SELECT id FROM forwarding_tests WHERE account_id = $1 AND status = 'calling' AND started_at > $3 ORDER BY started_at DESC LIMIT 1)
       RETURNING id`,
      [a.id, ctx.clock.now(), new Date(ctx.clock.now().getTime() - TEST_WINDOW_MS)],
    );
    await ctx.adapters.voice.hangup(ev.callControlId);
    if (t.rowCount) {
      await ctx.db.query(`UPDATE accounts SET forwarding_verified_at = $2 WHERE id = $1`, [a.id, ctx.clock.now()]);
      await sendToOwner(ctx, a, { kind: "calls_verified", body: "Call forwarding works. From now on, a missed call reaches you here as a text within a minute." });
    }
    return;
  }

  if (!callsEnabled(ctx) || !a || !callsServiceable(a)) {
    await ctx.adapters.voice.hangup(ev.callControlId);
    return;
  }
  const ins = await ctx.db.query<{ id: string }>(
    `INSERT INTO calls (account_id, call_control_id, caller, status, step, started_at) VALUES ($1, $2, $3, 'in_progress', 'name', $4)
     ON CONFLICT (call_control_id) DO NOTHING RETURNING id`,
    [a.id, ev.callControlId, ev.from, ctx.clock.now()],
  );
  const callId = ins.rows[0]?.id;
  if (!callId) return;
  await ctx.adapters.voice.answer(ev.callControlId, { kind: "voicemail", callId, step: "name" });
}

async function promptText(ctx: AppContext, callId: string, step: VoicemailStep): Promise<string> {
  const r = await ctx.db.query<Account>(`SELECT a.* FROM calls c JOIN accounts a ON a.id = c.account_id WHERE c.id = $1`, [callId]);
  const a = r.rows[0];
  const biz = a ? businessName(a) : "us";
  if (step === "end") return `Thanks. ${a ? firstName(a.owner_name) : "We"} will get back to you soon. Goodbye.`;
  return PROMPTS[step](biz);
}

async function onRecording(ctx: AppContext, ev: VoiceEvent, callId: string, step: VoicemailStep): Promise<void> {
  if (step === "end") return;
  if (ev.recordingUrl) {
    await ctx.db.query(
      `INSERT INTO call_recordings (call_id, prompt, provider_url, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (call_id, prompt) DO NOTHING`,
      [callId, step, ev.recordingUrl, ctx.clock.now()],
    );
  } else {
    // Nothing to keep, but the caller is still on the line: count it as heard and ask the next question.
    ctx.log.warn("recording_saved without a url", { callId, step });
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
  await enqueue(ctx, "call.process", { callId: id, wait: 0 }, { dedupeKey: `call:${id}:process`, runAt: new Date(ctx.clock.now().getTime() + 5_000) });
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
    await ctx.db.query<{ id: string; prompt: string; provider_url: string | null; storage_key: string | null; transcript: string | null }>(
      `SELECT id, prompt, provider_url, storage_key, transcript FROM call_recordings WHERE call_id = $1 ORDER BY created_at`,
      [callId],
    )
  ).rows;

  // A recording we started may not be saved yet. Wait up to ~30 seconds for it, then go with what we have.
  if (recs.length < c.recordings_started && wait < 5) {
    await enqueue(ctx, "call.process", { callId, wait: wait + 1 }, { dedupeKey: `call:${callId}:wait:${wait + 1}`, runAt: new Date(ctx.clock.now().getTime() + 6_000) });
    return;
  }

  const a = await getAccount(ctx, c.account_id);
  if (!a || a.status === "deleted" || a.offboard_at) {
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
      } catch (e) {
        unheard++;
        ctx.log.warn("call recording failed", { callId: c.id, prompt: r.prompt, error: (e as Error).message });
      }
    }
  }

  const answers: Record<string, string> = {};
  for (const r of recs) if (r.transcript) answers[r.prompt] = r.transcript;
  const number = callbackNumber(c.caller);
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
  if (Object.keys(answers).length === 0 && unheard === 0) {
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

  await ctx.db.tx(async (t) => {
    const done = await t.query(
      `UPDATE calls SET status = 'processed', processed_at = $2, caller_name = $3, job = $4, urgency = $5, summary = $6 WHERE id = $1 AND status <> 'processed'`,
      [c.id, ctx.clock.now(), summaryFields.callerName, summaryFields.job, summaryFields.urgency, summaryFields.summary],
    );
    if (done.rowCount === 0) return;
    if (callsServiceable(a)) await sendToOwner(ctx, a, { kind: "missed_call", body, emailText, db: t });
  });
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

// ---------- Monday summary and retention ----------

export async function missedCallsBetween(ctx: AppContext, accountId: string, from: Date, to: Date): Promise<number> {
  const r = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM calls WHERE account_id = $1 AND started_at >= $2 AND started_at < $3`, [accountId, from, to]);
  return Number(r.rows[0]?.n ?? 0);
}

/** Recordings and transcripts are deleted after 30 days (spec: Data rules). The owner's alert text is kept. */
export async function purgeRecordings(ctx: AppContext, all = false, accountId?: string): Promise<number> {
  const cutoff = new Date(ctx.clock.now().getTime() - ctx.config.CALL_RECORDING_RETENTION_DAYS * DAY);
  const r = await ctx.db.query<{ id: string; storage_key: string | null }>(
    `SELECT r.id, r.storage_key FROM call_recordings r JOIN calls c ON c.id = r.call_id
     WHERE r.deleted_at IS NULL AND ($1::boolean OR r.created_at < $2) AND ($3::uuid IS NULL OR c.account_id = $3)`,
    [all, cutoff, accountId ?? null],
  );
  for (const rec of r.rows) {
    if (rec.storage_key) await ctx.adapters.storage.delete(rec.storage_key);
    await ctx.db.query(`UPDATE call_recordings SET storage_key = NULL, provider_url = NULL, transcript = NULL, deleted_at = $2 WHERE id = $1`, [rec.id, ctx.clock.now()]);
  }
  return r.rows.length;
}
