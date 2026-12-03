import type { BillingEvent } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { localParts, shortDate } from "../lib/time.js";
import { type Account, getAccount, requireAccount } from "./accounts.js";
import { sendToOwner } from "./messaging.js";
import { requestCancellation } from "./offboarding.js";

/** Stripe: 14-day trial with a card on file, $24/mo Pilot plan. */

export async function startCheckout(ctx: AppContext, account: Account): Promise<string> {
  const base = ctx.config.PUBLIC_BASE_URL;
  const { url } = await ctx.adapters.billing.createCheckout({
    accountId: account.id,
    email: account.email,
    successUrl: `${base}/onboarding?checkout=done`,
    cancelUrl: `${base}/onboarding?checkout=cancelled`,
    trialDays: ctx.config.TRIAL_DAYS,
  });
  return url;
}

async function findAccount(ctx: AppContext, ids: { accountId?: string; customerId?: string; subscriptionId?: string }): Promise<Account | null> {
  if (ids.accountId) {
    const a = await getAccount(ctx, ids.accountId);
    if (a) return a;
  }
  const r = await ctx.db.query<Account>(
    `SELECT * FROM accounts WHERE (stripe_customer_id = $1 AND $1 <> '') OR (stripe_subscription_id = $2 AND $2 <> '') ORDER BY created_at DESC LIMIT 1`,
    [ids.customerId ?? "", ids.subscriptionId ?? ""],
  );
  return r.rows[0] ?? null;
}

export async function handleBillingEvent(ctx: AppContext, ev: BillingEvent): Promise<void> {
  switch (ev.type) {
    case "checkout_completed": {
      const a = await findAccount(ctx, ev);
      if (!a) return ctx.log.warn("checkout for unknown account", { accountId: ev.accountId });
      await ctx.db.query(
        `UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3,
           billing_status = CASE WHEN billing_status = 'none' THEN 'trialing' ELSE billing_status END WHERE id = $1`,
        [a.id, ev.customerId, ev.subscriptionId],
      );
      return;
    }
    case "subscription_updated": {
      const a = await findAccount(ctx, ev);
      if (!a) return ctx.log.warn("subscription for unknown account", { customerId: ev.customerId });
      await ctx.db.query(
        `UPDATE accounts SET stripe_customer_id = $2, stripe_subscription_id = $3, billing_status = $4, trial_ends_at = $5 WHERE id = $1`,
        [a.id, ev.customerId, ev.subscriptionId, ev.status, ev.trialEnd],
      );
      return;
    }
    case "subscription_deleted": {
      const a = await findAccount(ctx, ev);
      if (!a) return;
      await ctx.db.query(`UPDATE accounts SET billing_status = 'canceled' WHERE id = $1`, [a.id]);
      // Ending the subscription (e.g. from Stripe's portal) is leaving: revoke Google access and delete data.
      if (a.status !== "deleted" && a.status !== "cancelled") await requestCancellation(ctx, a.id, "subscription ended");
      return;
    }
    case "trial_will_end": {
      const a = await findAccount(ctx, ev);
      if (!a || a.status !== "active" || a.sms_opted_out_at) return;
      await sendTrialEndingText(ctx, a.id, ev.trialEnd);
      return;
    }
    case "ignored":
      return;
  }
}

/** Day-12 text: what we did during the trial (Stripe fires trial_will_end three days before the end). */
export async function sendTrialEndingText(ctx: AppContext, accountId: string, trialEnd: Date | null): Promise<void> {
  const a = await requireAccount(ctx, accountId);
  const replies = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM review_drafts WHERE account_id = $1 AND status = 'posted'`, [a.id]);
  const photos = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM photos WHERE account_id = $1 AND status = 'posted'`, [a.id]);
  const r = Number(replies.rows[0]?.n ?? 0);
  const p = Number(photos.rows[0]?.n ?? 0);
  const when = trialEnd ? ` on ${shortDate(localParts(trialEnd, a.timezone))}` : " soon";
  const did = r || p ? `So far we've posted ${r} ${r === 1 ? "reply" : "replies"} and ${p} ${p === 1 ? "photo" : "photos"} for you.` : "Text a job photo any time and I'll post it.";
  await sendToOwner(ctx, a, {
    kind: "trial_ending",
    body: `Your Profile Pilot trial ends${when}, then it's $24 a month. ${did} To cancel, reply CANCEL.`,
  });
}
