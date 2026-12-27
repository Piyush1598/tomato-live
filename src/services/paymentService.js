import crypto from 'crypto';
import { env } from '../config/env.js';
import { query, withTransaction } from '../db/index.js';
import { Errors } from '../utils/errors.js';
import { verifyWebhookSignature } from '../utils/hmac.js';
import { publishOrderEvent } from './realtimeService.js';

/**
 * Verify X-Signature HMAC-SHA256 header against exact raw request body bytes,
 * enforce replay window, and process payment events idempotently via `webhook_events`.
 */
export async function processPaymentWebhook({ rawBody, signatureHeader }) {
  // 1. Verify HMAC-SHA256 signature & timestamp replay window
  const check = verifyWebhookSignature({
    headerValue: signatureHeader,
    rawBody,
    secret: env.paymentWebhookSecret,
    toleranceSeconds: env.webhookToleranceSeconds,
  });

  if (!check.valid) {
    throw Errors.unauthorized(`Invalid webhook signature: ${check.reason}`, {
      reason: check.reason,
    });
  }

  // 2. Parse raw JSON payload strictly after signature passes
  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw Errors.validation('Webhook body must be valid JSON');
  }

  const eventId = payload?.id;
  const eventType = payload?.type;
  const orderId = payload?.data?.order_id;
  const amount = payload?.data?.amount;

  if (!eventId || typeof eventId !== 'string') {
    throw Errors.validation('Webhook event missing string field: id');
  }
  if (!eventType || typeof eventType !== 'string') {
    throw Errors.validation('Webhook event missing string field: type');
  }
  if (!orderId || typeof orderId !== 'string') {
    throw Errors.validation('Webhook event missing field: data.order_id');
  }

  // 3. Process idempotently inside a single ACID transaction
  const outcome = await withTransaction(async (client) => {
    // Attempt idempotency ledger insert first (PRIMARY KEY conflict = duplicate replay)
    const insertEvent = await client.query(
      `INSERT INTO webhook_events (event_id, event_type, order_id, amount, payload, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'PROCESSED')
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, eventType, orderId, amount !== undefined ? Number(amount) : null, JSON.stringify(payload)]
    );

    if (insertEvent.rows.length === 0) {
      return { duplicate: true, event_id: eventId, order_id: orderId };
    }

    const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (orderRes.rowCount === 0) {
      throw Errors.notFound(`Order '${orderId}' referenced by webhook not found`);
    }
    const order = orderRes.rows[0];

    if (eventType === 'payment.succeeded') {
      // Optional amount sanity check when amount is provided
      if (amount !== undefined && amount !== null) {
        const receivedAmount = Number(amount);
        const expectedAmount = Number(order.total);
        if (!Number.isFinite(receivedAmount) || Math.abs(receivedAmount - expectedAmount) > 0.01) {
          throw Errors.conflict(
            'PAYMENT_AMOUNT_MISMATCH',
            `Webhook amount (${receivedAmount}) does not match order total (${expectedAmount})`,
            { received_amount: receivedAmount, expected_amount: expectedAmount }
          );
        }
      }

      if (order.payment_status !== 'PAID') {
        await client.query(
          `UPDATE orders
           SET payment_status = 'PAID',
               paid_at = NOW(),
               version = version + 1,
               updated_at = NOW()
           WHERE id = $1`,
          [orderId]
        );

        await client.query(
          `INSERT INTO order_events (id, order_id, event_type, actor_role, metadata)
           VALUES ($1, $2, 'PAYMENT_SUCCEEDED', 'payment_webhook', $3::jsonb)`,
          [crypto.randomUUID(), orderId, JSON.stringify({ event_id: eventId, amount: Number(order.total) })]
        );
      }

      return { duplicate: false, event_id: eventId, order_id: orderId, payment_status: 'PAID' };
    }

    if (eventType === 'payment.failed') {
      if (order.payment_status !== 'PAID') {
        await client.query(
          `UPDATE orders
           SET payment_status = 'FAILED',
               version = version + 1,
               updated_at = NOW()
           WHERE id = $1`,
          [orderId]
        );

        await client.query(
          `INSERT INTO order_events (id, order_id, event_type, actor_role, metadata)
           VALUES ($1, $2, 'PAYMENT_FAILED', 'payment_webhook', $3::jsonb)`,
          [crypto.randomUUID(), orderId, JSON.stringify({ event_id: eventId })]
        );
      }

      return { duplicate: false, event_id: eventId, order_id: orderId, payment_status: 'FAILED' };
    }

    return { duplicate: false, event_id: eventId, order_id: orderId, ignored: true };
  });

  if (!outcome.duplicate && outcome.payment_status) {
    publishOrderEvent(orderId, 'payment', {
      payment_status: outcome.payment_status,
      event_id: eventId,
    });
  }

  return {
    received: true,
    ...outcome,
  };
}

/**
 * Helper to create a mock payment intent (for docs / demos / client apps).
 */
export async function createMockPaymentIntent(orderId) {
  const res = await query('SELECT id, total, status, payment_status FROM orders WHERE id = $1', [orderId]);
  if (res.rowCount === 0) {
    throw Errors.notFound(`Order '${orderId}' not found`);
  }
  const order = res.rows[0];
  return {
    intent_id: `pi_mock_${crypto.randomUUID().slice(0, 12)}`,
    order_id: order.id,
    amount: Number(order.total),
    currency: 'INR',
    payment_status: order.payment_status,
    webhook_hint: 'Send a signed POST /api/payments/webhook event with type="payment.succeeded"',
  };
}
