import type { FastifyInstance } from "fastify";
import { WebhookAuthError } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { enqueue } from "../queue/queue.js";
import { handleBillingEvent } from "../services/billing.js";
import { handleInboundSms } from "../services/inbound.js";

/**
 * Webhooks: Telnyx (inbound texts), Google Pub/Sub (review notifications), Stripe (billing).
 * Each one is authenticated before anything is read, and does as little as possible
 * before answering; real work happens in jobs.
 */
export function registerWebhooks(app: FastifyInstance, ctx: AppContext): void {
  app.post("/webhooks/telnyx", async (req, reply) => {
    let sms;
    try {
      sms = ctx.adapters.sms.parseInbound(req.rawBody ?? "", req.headers);
    } catch (e) {
      if (e instanceof WebhookAuthError) return reply.code(401).send({ error: "unauthorized" });
      return reply.code(400).send({ error: "bad request" });
    }
    if (!sms) return reply.code(200).send({ ok: true });
    await handleInboundSms(ctx, sms);
    return reply.code(200).send({ ok: true });
  });

  app.post("/webhooks/google-pubsub", async (req, reply) => {
    if (!(await ctx.adapters.pubsub.verify(req.headers.authorization))) return reply.code(401).send({ error: "unauthorized" });
    const body = req.body as { message?: { data?: string; messageId?: string; message_id?: string } } | undefined;
    const msg = body?.message;
    if (!msg?.data) return reply.code(204).send();
    // Google documents the notification only in passing. Live messages carry type, location and review (full resource names).
    let n: { type?: string; review?: string; review_name?: string; reviewName?: string };
    try {
      n = JSON.parse(Buffer.from(msg.data, "base64").toString("utf8"));
    } catch {
      return reply.code(204).send(); // unparseable: acknowledge so Pub/Sub stops redelivering
    }
    const type = n.type ?? "";
    const named = n.review ?? n.review_name ?? n.reviewName ?? "";
    if (!["NEW_REVIEW", "UPDATED_REVIEW"].includes(type) || !named) return reply.code(204).send();

    // accounts/{a}/locations/{l}/reviews/{r}
    const m = /^accounts\/[^/]+\/locations\/([^/]+)\/reviews\/([^/]+)$/.exec(named);
    if (!m) return reply.code(204).send();
    const [, locationId, reviewId] = m;
    // Matched on the location alone (one live account per location): the same profile can be named under the
    // owner's own account or a business group. The review is then named the way this account reads it.
    const accounts = await ctx.db.query<{ id: string; google_account_name: string }>(
      `SELECT id, google_account_name FROM accounts WHERE google_location_id = $1 AND google_account_name IS NOT NULL AND status = 'active'`,
      [locationId],
    );
    const messageId = msg.messageId ?? msg.message_id ?? named;
    for (const a of accounts.rows) {
      const reviewName = `${a.google_account_name}/locations/${locationId}/reviews/${reviewId}`;
      await enqueue(ctx, "review.notification", { accountId: a.id, reviewName, notificationType: type }, { dedupeKey: `pubsub:${messageId}:${a.id}` });
    }
    return reply.code(204).send();
  });

  app.post("/webhooks/stripe", async (req, reply) => {
    let ev;
    try {
      ev = ctx.adapters.billing.parseWebhook(req.rawBody ?? "", req.headers["stripe-signature"] as string | undefined);
    } catch (e) {
      if (e instanceof WebhookAuthError) return reply.code(400).send({ error: "bad signature" });
      throw e;
    }
    await handleBillingEvent(ctx, ev);
    return reply.code(200).send({ received: true });
  });
}
