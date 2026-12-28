import type { FastifyInstance } from "fastify";
import { parsePostmarkEvent } from "../adapters/postmark.js";
import { type InboundSms, WebhookAuthError } from "../adapters/types.js";
import type { AppContext } from "../context.js";
import { safeEqual } from "../lib/crypto.js";
import { enqueue } from "../queue/queue.js";
import { alertOnce } from "../services/alerting.js";
import { handleBillingEvent } from "../services/billing.js";
import { queueWatchFor } from "../services/profile-watch.js";
import { recordAddressEvent, recordReceipt } from "../services/delivery.js";
import { forgetInbound, handleInboundSms } from "../services/inbound.js";

/** Waits between tries at an inbound text: about five seconds in all. Past two, Telnyx asks again meanwhile, which is answered as a text we already have. */
const INBOUND_RETRY_MS = [400, 1500, 3000];

/**
 * Telnyx tries a webhook up to three times within seconds (its messaging guide, Dec 2026), then its failover address if
 * there is one, and then drops it for good. A database restart lasts longer than that, and the text lost could be a YES or a STOP. So we try again ourselves before giving up, and
 * tell a person when even that fails. handleInboundSms is safe to repeat: it knows a text it has already handled.
 */
async function receiveText(ctx: AppContext, sms: InboundSms): Promise<void> {
  let uncleared: string | undefined;
  for (let i = 0; ; i++) {
    try {
      if (uncleared) await forgetInbound(ctx, uncleared);
      uncleared = undefined;
      await handleInboundSms(ctx, sms);
      return;
    } catch (e) {
      uncleared ??= (e as { loggedAs?: string }).loggedAs;
      const wait = INBOUND_RETRY_MS[i];
      ctx.log.warn("inbound text failed", { attempt: i + 1, error: (e as Error).message });
      if (wait === undefined) {
        await alertOnce(ctx, "inbound_text_lost", 15 * 60_000, { title: "a text from an owner could not be handled: find it in the Telnyx portal by this id", detail: { telnyxMessageId: sms.providerId, error: (e as Error).message } });
        throw e;
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/**
 * Webhooks: Telnyx (inbound texts and delivery receipts), Google Pub/Sub (review notifications), Stripe (billing), Postmark (bounces).
 * Each one is authenticated before anything is read, and does as little as possible
 * before answering; real work happens in jobs.
 */
export function registerWebhooks(app: FastifyInstance, ctx: AppContext): void {
  app.post("/webhooks/telnyx", async (req, reply) => {
    let event;
    try {
      event = ctx.adapters.sms.parseWebhook(req.rawBody ?? "", req.headers);
    } catch (e) {
      if (e instanceof WebhookAuthError) return reply.code(401).send({ error: "unauthorized" });
      return reply.code(400).send({ error: "bad request" });
    }
    if (event.type === "inbound") await receiveText(ctx, event.sms);
    if (event.type === "receipt" && !(await recordReceipt(ctx, event.receipt))) {
      // A fast failure can be reported before our own "sent" is saved.
      await enqueue(ctx, "message.receipt", { receipt: event.receipt }, { dedupeKey: `receipt:${event.receipt.providerId}`, maxAttempts: 3 });
    }
    return reply.code(200).send({ ok: true });
  });

  // Postmark doesn't sign its webhooks: the password goes in the URL it is given (https://postmark:PASSWORD@host/webhooks/postmark).
  app.post("/webhooks/postmark", async (req, reply) => {
    const secret = ctx.config.POSTMARK_WEBHOOK_SECRET;
    if (!secret) return reply.code(404).send({ error: "not found" });
    const [scheme, credentials] = String(req.headers.authorization ?? "").split(" ");
    const given = scheme?.toLowerCase() === "basic" ? Buffer.from(credentials ?? "", "base64").toString("utf8") : "";
    if (!safeEqual(given.slice(given.indexOf(":") + 1), secret)) return reply.code(401).send({ error: "unauthorized" });
    const event = parsePostmarkEvent(req.body);
    if (event) await recordAddressEvent(ctx, event);
    return reply.code(200).send({ ok: true });
  });

  app.post("/webhooks/google-pubsub", async (req, reply) => {
    if (!(await ctx.adapters.pubsub.verify(req.headers.authorization))) return reply.code(401).send({ error: "unauthorized" });
    const body = req.body as { message?: { data?: string; messageId?: string; message_id?: string } } | undefined;
    const msg = body?.message;
    if (!msg?.data) return reply.code(204).send();
    // Google documents the notification only in passing. Live messages carry type, location and review (full resource names).
    let n: { type?: string; review?: string; review_name?: string; reviewName?: string; location?: string; location_name?: string; locationName?: string };
    try {
      n = JSON.parse(Buffer.from(msg.data, "base64").toString("utf8")) ?? {};
    } catch {
      return reply.code(204).send(); // unparseable: acknowledge so Pub/Sub stops redelivering
    }
    const type = n.type ?? "";
    const named = n.review ?? n.review_name ?? n.reviewName ?? "";
    // Google changed something on the profile, or stopped (or started) showing it: look now, not at the daily check.
    if (["GOOGLE_UPDATE", "VOICE_OF_MERCHANT_UPDATED"].includes(type)) {
      await queueWatchFor(ctx, n.location ?? n.location_name ?? n.locationName ?? "", msg.messageId ?? msg.message_id ?? "");
      return reply.code(204).send();
    }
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
