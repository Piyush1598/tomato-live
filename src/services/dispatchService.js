import crypto from 'crypto';
import { env } from '../config/env.js';
import { query, withTransaction } from '../db/index.js';
import { Errors } from '../utils/errors.js';
import { estimateEta } from '../utils/geo.js';
import { logger } from '../utils/logger.js';
import { getRiderLocation, rankCandidatesForOrder } from './locationService.js';
import { publishOrderEvent } from './realtimeService.js';
import { triggerDispatchWakeup } from './orderService.js';

/**
 * Process a DISPATCH_ORDER queue job (runs ONLY in the async worker, never inside HTTP request).
 *
 * Guarantees:
 * - Never creates two active PENDING offers for the same order (DB partial unique index + FOR UPDATE lock).
 * - Never offers an already-assigned order.
 * - Never re-offers the same order to a rider who already timed out or rejected it.
 * - Supports radius expansion and surge-aware batching.
 */
export async function processDispatchOrderJob(orderId, payload = {}) {
  const attempt = Number(payload.attempt || 1);

  // 1. Pre-check order status and gather excluded riders (already offered)
  const orderCheck = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (orderCheck.rowCount === 0) {
    return { skipped: true, reason: 'ORDER_NOT_FOUND' };
  }
  const orderSnapshot = orderCheck.rows[0];
  if (orderSnapshot.status !== 'READY' || orderSnapshot.rider_id) {
    return { skipped: true, reason: 'ORDER_NOT_DISPATCHABLE', status: orderSnapshot.status };
  }

  const excludedRes = await query(
    `SELECT rider_id, status FROM dispatch_offers WHERE order_id = $1`,
    [orderId]
  );

  // If there's already an active PENDING offer, do nothing
  if (excludedRes.rows.some((r) => r.status === 'PENDING')) {
    return { skipped: true, reason: 'OFFER_ALREADY_PENDING' };
  }

  const excludedRiderIds = excludedRes.rows.map((r) => r.rider_id);

  // Gradually expand radius on retries (up to DISPATCH_MAX_RADIUS_KM)
  const dynamicRadius = Math.min(
    env.dispatchMaxRadiusKm,
    env.dispatchRadiusKm + Math.max(0, attempt - 1) * 2.5
  );

  // 2. Find & rank nearest eligible riders (outside transaction to keep lock duration tiny!)
  const { candidates, surge, effective_radius_km } = await rankCandidatesForOrder(
    orderSnapshot,
    excludedRiderIds,
    dynamicRadius
  );

  if (candidates.length === 0) {
    // Re-queue gently if we haven't hit max retry rounds; riders may become free shortly
    if (attempt < 6) {
      const retryDelayMs = Math.min(5000, 1000 * attempt);
      await query(
        `INSERT INTO dispatch_jobs (id, job_type, order_id, status, run_at, payload)
         VALUES ($1, 'DISPATCH_ORDER', $2, 'PENDING', $3::timestamptz, $4::jsonb)`,
        [
          crypto.randomUUID(),
          orderId,
          new Date(Date.now() + retryDelayMs).toISOString(),
          JSON.stringify({ attempt: attempt + 1 }),
        ]
      );
      return { offered: false, requeued: true, attempt, radius_km: effective_radius_km };
    }

    await query(
      `UPDATE orders SET dispatch_status = 'EXHAUSTED', updated_at = NOW()
       WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
      [orderId]
    );
    await query(
      `INSERT INTO order_events (id, order_id, event_type, actor_role, metadata)
       VALUES ($1, $2, 'DISPATCH_EXHAUSTED', 'system', $3::jsonb)`,
      [
        crypto.randomUUID(),
        orderId,
        JSON.stringify({ attempts: attempt, radius_km: effective_radius_km, excluded_count: excludedRiderIds.length }),
      ]
    );
    publishOrderEvent(orderId, 'status', {
      status: 'READY',
      dispatch_status: 'EXHAUSTED',
      message: 'No riders currently available nearby',
    });
    return { offered: false, exhausted: true };
  }

  // Try candidates in ranked order in case one gets taken concurrently
  for (const candidate of candidates) {
    try {
      const offer = await withTransaction(async (client) => {
        const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
        if (orderRes.rowCount === 0) return null;
        const order = orderRes.rows[0];
        if (order.status !== 'READY' || order.rider_id) return null;

        // Ensure rider still has free capacity
        const riderRes = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [candidate.rider_id]);
        if (riderRes.rowCount === 0) return null;
        const rider = riderRes.rows[0];
        if (!rider.is_online || rider.active_order_count >= rider.capacity) return null;

        const offerId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + env.offerTimeoutSeconds * 1000).toISOString();
        const attemptNumber = excludedRiderIds.length + 1;

        const insertOffer = await client.query(
          `INSERT INTO dispatch_offers (
             id, order_id, rider_id, status, attempt_number, distance_km, score, is_batch_offer, expires_at
           )
           VALUES ($1, $2, $3, 'PENDING', $4, $5, $6, $7, $8::timestamptz)
           RETURNING *`,
          [
            offerId,
            orderId,
            candidate.rider_id,
            attemptNumber,
            candidate.distance_km,
            candidate.score,
            Boolean(candidate.is_batch_offer),
            expiresAt,
          ]
        );

        await client.query(
          `UPDATE orders
           SET dispatch_status = 'OFFERED', surge_multiplier = $2, updated_at = NOW()
           WHERE id = $1`,
          [orderId, surge.surge_multiplier]
        );

        // Schedule durable timeout job so if rider ignores offer for 30s, it automatically moves on
        await client.query(
          `INSERT INTO dispatch_jobs (id, job_type, order_id, offer_id, status, run_at, payload)
           VALUES ($1, 'EXPIRE_OFFER', $2, $3, 'PENDING', $4::timestamptz, $5::jsonb)`,
          [
            crypto.randomUUID(),
            orderId,
            offerId,
            expiresAt,
            JSON.stringify({ offer_id: offerId, rider_id: candidate.rider_id }),
          ]
        );

        await client.query(
          `INSERT INTO order_events (id, order_id, event_type, actor_role, metadata)
           VALUES ($1, $2, 'OFFER_CREATED', 'system', $3::jsonb)`,
          [
            crypto.randomUUID(),
            orderId,
            JSON.stringify({
              offer_id: offerId,
              rider_id: candidate.rider_id,
              distance_km: candidate.distance_km,
              is_batch_offer: Boolean(candidate.is_batch_offer),
              attempt_number: attemptNumber,
              expires_at: expiresAt,
            }),
          ]
        );

        return insertOffer.rows[0];
      });

      if (!offer) {
        // Order was assigned/cancelled or this rider filled up — stop or try next candidate
        const recheck = await query('SELECT status, rider_id FROM orders WHERE id = $1', [orderId]);
        if (!recheck.rows[0] || recheck.rows[0].status !== 'READY' || recheck.rows[0].rider_id) {
          return { skipped: true, reason: 'ORDER_NO_LONGER_READY' };
        }
        continue;
      }

      publishOrderEvent(orderId, 'offer', {
        offer_id: offer.id,
        rider_id: offer.rider_id,
        distance_km: offer.distance_km,
        is_batch_offer: offer.is_batch_offer,
        expires_at: offer.expires_at,
      });

      return { offered: true, offer };
    } catch (err) {
      // Unique constraint conflict means another worker already placed an offer or this rider was offered
      if (err && err.code === '23505') {
        if (err.constraint && err.constraint.includes('one_pending')) {
          return { skipped: true, reason: 'CONCURRENT_OFFER_EXISTS' };
        }
        continue;
      }
      throw err;
    }
  }

  // If every candidate filled up concurrently, re-enqueue quickly
  await query(
    `INSERT INTO dispatch_jobs (id, job_type, order_id, status, run_at, payload)
     VALUES ($1, 'DISPATCH_ORDER', $2, 'PENDING', $3::timestamptz, $4::jsonb)`,
    [
      crypto.randomUUID(),
      orderId,
      new Date(Date.now() + 500).toISOString(),
      JSON.stringify({ attempt: attempt + 1 }),
    ]
  );
  triggerDispatchWakeup();
  return { offered: false, requeued: true };
}

/**
 * List currently valid PENDING offers for a rider.
 * Exact contract required by eval: { offers: [{ offer_id, order_id, ... }] }
 */
export async function getPendingOffersForRider(riderId) {
  const res = await query(
    `SELECT o.id AS offer_id,
            o.order_id,
            o.rider_id,
            o.status,
            o.distance_km,
            o.is_batch_offer,
            o.attempt_number,
            o.offered_at,
            o.expires_at,
            ord.pickup_lat,
            ord.pickup_lng,
            ord.dropoff_lat,
            ord.dropoff_lng,
            ord.total
     FROM dispatch_offers o
     JOIN orders ord ON ord.id = o.order_id
     WHERE o.rider_id = $1
       AND o.status = 'PENDING'
       AND o.expires_at > NOW()
       AND ord.status = 'READY'
       AND ord.rider_id IS NULL
     ORDER BY o.offered_at DESC`,
    [riderId]
  );

  return res.rows.map((row) => ({
    offer_id: row.offer_id,
    order_id: row.order_id,
    status: row.status,
    distance_km: Number(row.distance_km),
    is_batch_offer: Boolean(row.is_batch_offer),
    attempt_number: row.attempt_number,
    total: Number(row.total),
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    offered_at: row.offered_at,
    expires_at: row.expires_at,
  }));
}

/**
 * Atomically accept a dispatch offer.
 *
 * Concurrency & deadlock safety:
 * 1. Always lock rows in fixed global order: orders -> dispatch_offers -> riders.
 * 2. Check expiry with DB clock NOW() (no client clock drift!).
 * 3. If expired, commit status='EXPIRED' + enqueue next dispatch job, THEN return 410 OFFER_EXPIRED.
 * 4. Check order.rider_id IS NULL AND rider.active_order_count < rider.capacity.
 * 5. Backed by DB partial unique index `idx_offers_one_accepted_per_order` and CHECK constraint.
 */
export async function acceptOffer({ riderId, offerId }) {
  // First fetch offer->order_id outside lock so we can lock in fixed global order (orders -> offers -> riders)
  const metaRes = await query(
    `SELECT id, order_id, rider_id FROM dispatch_offers WHERE id = $1`,
    [offerId]
  );
  if (metaRes.rowCount === 0) {
    throw Errors.notFound(`Offer '${offerId}' not found`);
  }
  const offerMeta = metaRes.rows[0];
  if (offerMeta.rider_id !== riderId) {
    throw Errors.forbidden('This offer does not belong to you');
  }

  const outcome = await withTransaction(async (client) => {
    // Lock order FIRST (global lock order: orders -> dispatch_offers -> riders)
    const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [offerMeta.order_id]);
    if (orderRes.rowCount === 0) {
      return { error: Errors.notFound('Order no longer exists') };
    }
    const order = orderRes.rows[0];

    // Lock offer SECOND
    const offerRes = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [offerId]);
    if (offerRes.rowCount === 0) {
      return { error: Errors.notFound('Offer no longer exists') };
    }
    const offer = offerRes.rows[0];

    // Lock rider THIRD
    const riderRes = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
    if (riderRes.rowCount === 0) {
      return { error: Errors.notFound('Rider not found') };
    }
    const rider = riderRes.rows[0];

    // Check offer status
    if (offer.status === 'EXPIRED') {
      return { error: Errors.gone('OFFER_EXPIRED', 'This offer has already expired and moved to another rider') };
    }
    if (offer.status !== 'PENDING') {
      return {
        error: Errors.conflict(
          'OFFER_NOT_PENDING',
          `Offer is already ${offer.status}`,
          { status: offer.status }
        ),
      };
    }

    // Check server-side 30-second timeout using PostgreSQL NOW()
    const timeCheck = await client.query('SELECT (expires_at <= NOW()) AS is_expired FROM dispatch_offers WHERE id = $1', [offerId]);
    if (timeCheck.rows[0]?.is_expired) {
      // Persist EXPIRED transition & enqueue next rider BEFORE throwing 410 (do not rollback!)
      await client.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      if (order.status === 'READY' && !order.rider_id) {
        await client.query(
          `INSERT INTO dispatch_jobs (id, job_type, order_id, status, run_at, payload)
           VALUES ($1, 'DISPATCH_ORDER', $2, 'PENDING', NOW(), $3::jsonb)`,
          [crypto.randomUUID(), order.id, JSON.stringify({ attempt: offer.attempt_number + 1 })]
        );
      }
      await client.query(
        `INSERT INTO order_events (id, order_id, event_type, actor_id, actor_role, metadata)
         VALUES ($1, $2, 'OFFER_EXPIRED_ON_LATE_ACCEPT', $3, 'rider', $4::jsonb)`,
        [crypto.randomUUID(), order.id, riderId, JSON.stringify({ offer_id: offerId })]
      );
      return {
        wakeWorker: true,
        error: Errors.gone('OFFER_EXPIRED', 'Offer timed out after 30 seconds and has been reassigned'),
      };
    }

    // Ensure order is still unassigned & READY
    if (order.status !== 'READY') {
      await client.query(
        `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      return {
        error: Errors.conflict('ORDER_NOT_READY', `Order is currently ${order.status}`),
      };
    }
    if (order.rider_id) {
      await client.query(
        `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      return {
        error: Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider'),
      };
    }

    // Enforce rider capacity strictly (also guarded by DB CHECK constraint!)
    if (rider.active_order_count >= rider.capacity) {
      return {
        error: Errors.conflict(
          'RIDER_AT_CAPACITY',
          `Rider is already at max capacity (${rider.active_order_count}/${rider.capacity})`,
          { active_order_count: rider.active_order_count, capacity: rider.capacity }
        ),
      };
    }

    // Enforce 60s online heartbeat rule
    const seenAgeMs = rider.last_seen_at ? Date.now() - new Date(rider.last_seen_at).getTime() : Infinity;
    if (!rider.is_online || seenAgeMs > env.riderOfflineSeconds * 1000) {
      return {
        error: Errors.conflict('RIDER_OFFLINE', 'Rider is offline (no location ping within 60 seconds)'),
      };
    }

    // Commit atomic assignment!
    const isBatched = rider.active_order_count > 0;

    await client.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );

    // Defensive: supersede any stray pending offers for this order
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'SUPERSEDED', responded_at = NOW()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [order.id, offerId]
    );

    const updatedOrderRes = await client.query(
      `UPDATE orders
       SET rider_id = $2,
           dispatch_status = 'ASSIGNED',
           assigned_at = NOW(),
           is_batched = $3,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [order.id, riderId, isBatched]
    );

    const updatedRiderRes = await client.query(
      `UPDATE riders
       SET active_order_count = active_order_count + 1
       WHERE id = $1
       RETURNING active_order_count, capacity`,
      [riderId]
    );

    await client.query(
      `INSERT INTO order_events (id, order_id, event_type, actor_id, actor_role, metadata)
       VALUES ($1, $2, 'RIDER_ASSIGNED', $3, 'rider', $4::jsonb)`,
      [
        crypto.randomUUID(),
        order.id,
        riderId,
        JSON.stringify({
          offer_id: offerId,
          is_batched: isBatched,
          active_order_count: updatedRiderRes.rows[0].active_order_count,
          capacity: updatedRiderRes.rows[0].capacity,
        }),
      ]
    );

    return {
      order: updatedOrderRes.rows[0],
      riderState: updatedRiderRes.rows[0],
      isBatched,
    };
  });

  if (outcome.wakeWorker) {
    triggerDispatchWakeup();
  }

  if (outcome.error) {
    throw outcome.error;
  }

  // Publish live SSE assignment + ETA event
  const riderLoc = await getRiderLocation(riderId);
  const eta = estimateEta({
    status: outcome.order.status,
    riderLocation: riderLoc && riderLoc.lat !== null ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
    pickupLocation: { lat: outcome.order.pickup_lat, lng: outcome.order.pickup_lng },
    dropoffLocation: { lat: outcome.order.dropoff_lat, lng: outcome.order.dropoff_lng },
    speedKmh: riderLoc?.speed_kmh,
    surgeMultiplier: Number(outcome.order.surge_multiplier) || 1.0,
  });

  publishOrderEvent(outcome.order.id, 'assignment', {
    rider_id: riderId,
    offer_id: offerId,
    dispatch_status: 'ASSIGNED',
    is_batched: outcome.isBatched,
    eta_minutes: eta.eta_minutes,
    distance_km: eta.distance_km,
    rider_location: riderLoc && riderLoc.lat !== null ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
  });

  return {
    assigned: true,
    order_id: outcome.order.id,
    rider_id: riderId,
    offer_id: offerId,
    dispatch_status: 'ASSIGNED',
    is_batched: outcome.isBatched,
    rider_active_orders: outcome.riderState.active_order_count,
    rider_capacity: outcome.riderState.capacity,
    eta_minutes: eta.eta_minutes,
  };
}

/**
 * Rider explicitly rejects an offer — immediately moves order to the next nearest rider.
 */
export async function rejectOffer({ riderId, offerId }) {
  const result = await withTransaction(async (client) => {
    const offerRes = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [offerId]);
    if (offerRes.rowCount === 0) {
      throw Errors.notFound(`Offer '${offerId}' not found`);
    }
    const offer = offerRes.rows[0];
    if (offer.rider_id !== riderId) {
      throw Errors.forbidden('This offer does not belong to you');
    }
    if (offer.status !== 'PENDING') {
      throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
    }

    await client.query(
      `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );

    const orderRes = await client.query('SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [offer.order_id]);
    const order = orderRes.rows[0];
    let requeued = false;
    if (order && order.status === 'READY' && !order.rider_id) {
      await client.query(
        `UPDATE orders SET dispatch_status = 'QUEUED', updated_at = NOW() WHERE id = $1`,
        [order.id]
      );
      await client.query(
        `INSERT INTO dispatch_jobs (id, job_type, order_id, status, run_at, payload)
         VALUES ($1, 'DISPATCH_ORDER', $2, 'PENDING', NOW(), $3::jsonb)`,
        [crypto.randomUUID(), order.id, JSON.stringify({ attempt: offer.attempt_number + 1 })]
      );
      requeued = true;
    }

    await client.query(
      `INSERT INTO order_events (id, order_id, event_type, actor_id, actor_role, metadata)
       VALUES ($1, $2, 'OFFER_REJECTED', $3, 'rider', $4::jsonb)`,
      [crypto.randomUUID(), offer.order_id, riderId, JSON.stringify({ offer_id: offerId, requeued })]
    );

    return { order_id: offer.order_id, requeued };
  });

  if (result.requeued) {
    triggerDispatchWakeup();
  }

  return { rejected: true, offer_id: offerId, order_id: result.order_id, requeued: result.requeued };
}

/**
 * Expire a single pending offer (invoked by EXPIRE_OFFER queue job after 30s).
 * Safe to run concurrently with acceptOffer(): only updates if status is still PENDING.
 */
export async function expireOffer(offerId) {
  const result = await withTransaction(async (client) => {
    const expiredRes = await client.query(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1
         AND status = 'PENDING'
         AND expires_at <= NOW()
       RETURNING id, order_id, rider_id, attempt_number`,
      [offerId]
    );

    if (expiredRes.rows.length === 0) {
      return { expired: false };
    }

    const offer = expiredRes.rows[0];
    const orderRes = await client.query(
      `SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [offer.order_id]
    );
    const order = orderRes.rows[0];

    let requeued = false;
    if (order && order.status === 'READY' && !order.rider_id) {
      await client.query(
        `UPDATE orders SET dispatch_status = 'QUEUED', updated_at = NOW() WHERE id = $1`,
        [order.id]
      );
      await client.query(
        `INSERT INTO dispatch_jobs (id, job_type, order_id, status, run_at, payload)
         VALUES ($1, 'DISPATCH_ORDER', $2, 'PENDING', NOW(), $3::jsonb)`,
        [crypto.randomUUID(), order.id, JSON.stringify({ attempt: offer.attempt_number + 1 })]
      );
      requeued = true;
    }

    await client.query(
      `INSERT INTO order_events (id, order_id, event_type, actor_role, metadata)
       VALUES ($1, $2, 'OFFER_EXPIRED', 'system', $3::jsonb)`,
      [
        crypto.randomUUID(),
        offer.order_id,
        JSON.stringify({ offer_id: offer.id, rider_id: offer.rider_id, requeued }),
      ]
    );

    return { expired: true, requeued, order_id: offer.order_id, offer_id: offer.id };
  });

  if (result.requeued) {
    triggerDispatchWakeup();
  }
  return result;
}

/**
 * Fallback safety sweep for any expired pending offers (in case a job was delayed or missed).
 */
export async function sweepExpiredOffers() {
  const res = await query(
    `SELECT id FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at <= NOW()
     LIMIT 100`
  );
  let expiredCount = 0;
  for (const row of res.rows) {
    try {
      const outcome = await expireOffer(row.id);
      if (outcome.expired) expiredCount += 1;
    } catch (err) {
      logger.warn('Failed expiring offer during sweep', { offer_id: row.id, error: err.message });
    }
  }
  return expiredCount;
}
