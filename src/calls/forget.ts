import type { AppContext } from "../context.js";
import { normalizeUsPhone } from "../lib/phone.js";
import { callbackNumber } from "./service.js";

export type ForgetCounts = {
  accounts: number;
  calls: number;
  recordings: number;
  /** Alerts and summaries that named the caller. */
  messages: number;
  /** Stored files or carrier copies that wouldn't delete: run it again until this is 0. */
  failed: number;
};

/**
 * Delete what we hold about one caller, on every owner's line: they aren't our customer, but they can ask.
 * Finds calls from the number, and calls where someone said it. What stays is that a call came in, and when.
 * With `dryRun` nothing changes and the counts say what would. Counts only: the result holds nothing personal.
 */
export async function forgetCaller(ctx: AppContext, phone: string, opts: { dryRun?: boolean } = {}): Promise<ForgetCounts> {
  const e164 = normalizeUsPhone(phone) ?? (/^\+[2-9]\d{7,14}$/.test(phone.trim()) ? phone.trim() : null);
  if (!e164) throw new Error("Give the caller's number with its area code, or in full international form");
  const ours = await ctx.db.query(`SELECT 1 FROM voice_numbers WHERE phone_number = $1`, [e164]);
  if (ours.rowCount || e164 === ctx.config.CALLS_TEST_FROM_NUMBER) throw new Error("That is one of our own lines, not a caller");
  const digits = e164.replace(/^\+1?/, "");
  const shown = callbackNumber(e164)!;

  const calls = await ctx.db.query<{ id: string; account_id: string }>(
    `SELECT c.id, c.account_id FROM calls c WHERE c.caller = $1
       OR EXISTS (SELECT 1 FROM call_recordings r WHERE r.call_id = c.id AND regexp_replace(COALESCE(r.transcript, ''), '[^0-9]', '', 'g') LIKE '%' || $2 || '%')`,
    [e164, digits],
  );
  const ids = calls.rows.map((c) => c.id);
  const recs = await ctx.db.query<{ id: string; storage_key: string | null; provider_recording_id: string | null }>(
    `SELECT id, storage_key, provider_recording_id FROM call_recordings WHERE call_id = ANY($1::uuid[]) AND (deleted_at IS NULL OR provider_recording_id IS NOT NULL)`,
    [ids],
  );
  // Alerts and the Monday email's call list show the number in one format. An owner's own row never does.
  const named = await ctx.db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM messages WHERE direction = 'out' AND redacted_at IS NULL AND (strpos(body, $1) > 0 OR strpos(COALESCE(email_text, ''), $1) > 0)
       AND kind IN ('missed_call', 'summary')`,
    [shown],
  );
  const counts: ForgetCounts = {
    accounts: new Set([...calls.rows, ...named.rows].map((r) => r.account_id)).size,
    calls: ids.length,
    recordings: recs.rows.length,
    messages: named.rows.length,
    failed: 0,
  };
  if (opts.dryRun) return counts;

  const now = ctx.clock.now();
  for (const r of recs.rows) {
    try {
      if (r.storage_key) await ctx.adapters.storage.delete(r.storage_key);
      await ctx.db.query(`UPDATE call_recordings SET storage_key = NULL WHERE id = $1`, [r.id]);
      if (r.provider_recording_id) await ctx.adapters.voice.deleteRecording(r.provider_recording_id);
      await ctx.db.query(`UPDATE call_recordings SET provider_recording_id = NULL WHERE id = $1`, [r.id]);
    } catch (e) {
      counts.failed++;
      ctx.log.warn("could not delete a caller's recording", { error: (e as Error).message });
    }
  }
  await ctx.db.tx(async (t) => {
    // A file that wouldn't delete keeps its row marked as not deleted, so the daily purge and a second run still find it.
    await t.query(
      `UPDATE call_recordings SET transcript = NULL, provider_url = NULL, deleted_at = CASE WHEN storage_key IS NULL THEN COALESCE(deleted_at, $2) ELSE deleted_at END WHERE call_id = ANY($1::uuid[])`,
      [ids, now],
    );
    // While a file is left, the number stays on the call: it is how a second run finds it.
    await t.query(
      `UPDATE calls c SET caller_name = NULL, job = NULL, summary = NULL, urgency = NULL,
         caller = CASE WHEN EXISTS (SELECT 1 FROM call_recordings r WHERE r.call_id = c.id AND (r.storage_key IS NOT NULL OR r.provider_recording_id IS NOT NULL)) THEN caller ELSE '' END
       WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    await t.query(`UPDATE messages SET body = CASE WHEN kind = 'missed_call' THEN '[removed: the caller asked]' ELSE body END, email_text = NULL, redacted_at = CASE WHEN kind = 'missed_call' THEN $2 ELSE redacted_at END WHERE id = ANY($1::uuid[])`, [
      named.rows.map((m) => m.id),
      now,
    ]);
  });
  return counts;
}
