import type { AppContext } from "../context.js";
import { DAY } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { requireAccount } from "./accounts.js";

/**
 * Leaving and data retention.
 *
 * Google requires us to remove our access within 7 business days of a request; we do
 * it straight away in a job. API content (review text, reviewer names, metrics in
 * texts) is purged after 30 days for everyone.
 */

export async function requestCancellation(ctx: AppContext, accountId: string, reason: string): Promise<void> {
  const now = ctx.clock.now();
  await ctx.db.query(`UPDATE accounts SET status = 'cancelled', deletion_requested_at = COALESCE(deletion_requested_at, $2) WHERE id = $1 AND status <> 'deleted'`, [
    accountId,
    now,
  ]);
  await enqueue(ctx, "account.offboard", { accountId, reason }, { dedupeKey: `offboard:${accountId}`, maxAttempts: 10 });
}

export async function offboard(ctx: AppContext, accountId: string): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  if (a.status === "deleted") return;

  if (a.stripe_subscription_id && !["canceled", "incomplete_expired"].includes(a.billing_status)) {
    await ctx.adapters.billing.cancelSubscription(a.stripe_subscription_id);
  }
  if (a.google_refresh_token_enc) {
    await ctx.adapters.google.revoke(ctx.cipher.decrypt(a.google_refresh_token_enc, `${a.id}:refresh`));
  }

  const photos = await ctx.db.query<{ id: string; storage_key: string }>(
    `SELECT id, storage_key FROM photos WHERE account_id = $1 AND storage_key IS NOT NULL AND storage_deleted_at IS NULL`,
    [accountId],
  );
  for (const p of photos.rows) await ctx.adapters.storage.delete(p.storage_key);

  const now = ctx.clock.now();
  await ctx.db.tx(async (t) => {
    await t.query(`DELETE FROM api_content WHERE account_id = $1`, [accountId]);
    await t.query(`UPDATE photos SET storage_deleted_at = $2, storage_key = NULL, source_url = NULL, owner_text = NULL, caption = NULL WHERE account_id = $1`, [accountId, now]);
    await t.query(`UPDATE review_drafts SET status = 'skipped', decision = COALESCE(decision, 'cancelled') WHERE account_id = $1 AND status IN ('queued', 'awaiting', 'approved')`, [accountId]);
    await t.query(`UPDATE messages SET body = '[removed: account closed]', email_text = NULL, redacted_at = $2 WHERE account_id = $1 AND redacted_at IS NULL AND kind <> 'stop_confirm'`, [
      accountId,
      now,
    ]);
    await t.query(
      `UPDATE accounts SET status = 'deleted', deleted_at = $2, billing_status = CASE WHEN stripe_subscription_id IS NULL THEN billing_status ELSE 'canceled' END,
         google_refresh_token_enc = NULL, google_access_token_enc = NULL, google_token_expires_at = NULL,
         google_account_name = NULL, google_location_id = NULL, google_location_title = NULL, google_sub = NULL, google_email = NULL
       WHERE id = $1`,
      [accountId, now],
    );
  });
  // Kept: the account row (owner's own name, mobile, email) and consent records, which prove opt-in/opt-out history.
}

/** Daily purge of Google API content older than the retention window, plus housekeeping. */
export async function purgeExpired(ctx: AppContext): Promise<{ apiContent: number; messages: number; photos: number }> {
  const now = ctx.clock.now();
  const cutoff = new Date(now.getTime() - ctx.config.API_CONTENT_RETENTION_DAYS * DAY);

  const api = await ctx.db.query(`DELETE FROM api_content WHERE fetched_at < $1`, [cutoff]);
  const msgs = await ctx.db.query(
    `UPDATE messages SET body = '[removed after ${ctx.config.API_CONTENT_RETENTION_DAYS} days: contained Google data]', email_text = NULL, redacted_at = $2
     WHERE contains_api_content AND redacted_at IS NULL AND created_at < $1`,
    [cutoff, now],
  );
  const old = await ctx.db.query<{ id: string; storage_key: string }>(
    `SELECT id, storage_key FROM photos WHERE storage_key IS NOT NULL AND storage_deleted_at IS NULL AND created_at < $1`,
    [cutoff],
  );
  for (const p of old.rows) {
    await ctx.adapters.storage.delete(p.storage_key);
    await ctx.db.query(`UPDATE photos SET storage_deleted_at = $2, storage_key = NULL WHERE id = $1`, [p.id, now]);
  }
  await ctx.db.query(`DELETE FROM oauth_states WHERE created_at < $1`, [new Date(now.getTime() - 3600_000)]);
  await ctx.db.query(`DELETE FROM jobs WHERE status = 'done' AND finished_at < $1`, [cutoff]);
  return { apiContent: api.rowCount, messages: msgs.rowCount, photos: old.rows.length };
}
