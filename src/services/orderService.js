import crypto from 'crypto';
import { query, withTransaction } from '../db/index.js';
import { Errors } from '../utils/errors.js';
import { estimateEta } from '../utils/geo.js';
import { publishOrderEvent } from './realtimeService.js';
import { getRiderLocation } from './locationService.js';
import { getSurgeMetrics } from './surgeService.js';

/**
 * Exact legal order state machine:
 *   PLACED    -> ACCEPTED (requires PAID!), CANCELLED
 *   ACCEPTED  -> READY, CANCELLED
 *   READY     -> PICKED_UP (requires assigned rider!), CANCELLED
 *   PICKED_UP -> DELIVERED
 *   DELIVERED -> (terminal)
 *   CANCELLED -> (terminal)
 */
export const ALLOWED_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

// Role authorization matrix for each transition
const TRANSITION_ROLES = {
  'PLACED->ACCEPTED': ['restaurant', 'admin'],
  'PLACED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED->READY': ['restaurant', 'admin'],
  'ACCEPTED->CANCELLED': ['restaurant', 'admin'],
  'READY->PICKED_UP': ['rider', 'admin'],
  'READY->CANCELLED': ['restaurant', 'admin'],
  'PICKED_UP->DELIVERED': ['rider', 'admin'],
};

let dispatchWakeupCallback = null;
export function registerDispatchWakeup(fn) {
  dispatchWakeupCallback = fn;
}

export function triggerDispatchWakeup() {
  if (typeof dispatchWakeupCallback === 'function') {
    dispatchWakeupCallback();
  }
}

function hashOrderPayload({ restaurant_id, items, total, dropoff }) {
  const canonical = JSON.stringify({
    restaurant_id,
    items: items || [],
    total: Number(total).toFixed(2),
    dropoff,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function formatOrder(row, extras = {}) {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id || null,
    status: row.status,
    payment_status: row.payment_status,
    dispatch_status: row.dispatch_status,
    total: Number(row.total),
    items: Array.isArray(row.items) ? row.items : [],
    pickup: {
      lat: Number(row.pickup_lat),
      lng: Number(row.pickup_lng),
    },
    dropoff: {
      lat: Number(row.dropoff_lat),
      lng: Number(row.dropoff_lng),
      address: row.delivery_address || null,
    },
    surge_multiplier: Number(row.surge_multiplier || 1.0),
    is_batched: Boolean(row.is_batched),
    cancellation_reason: row.cancellation_reason || null,
    timestamps: {
      placed_at: row.placed_at,
      paid_at: row.paid_at,
      accepted_at: row.accepted_at,
      ready_at: row.ready_at,
      assigned_at: row.assigned_at,
      picked_up_at: row.picked_up_at,
      delivered_at: row.delivered_at,
      cancelled_at: row.cancelled_at,
      updated_at: row.updated_at,
    },
    ...extras,
  };
}

/**
 * Create an order idempotently using `Idempotency-Key` header.
 * Returns { order, idempotentReplay }.
 */
export async function createOrder({ customerId, idempotencyKey, payload }) {
  if (!idempotencyKey || !idempotencyKey.trim()) {
    throw Errors.validation('Missing required Idempotency-Key header');
  }
  const cleanKey = idempotencyKey.trim();

  // Compute authoritative total from items if provided, else use payload.total
  let computedTotal = 0;
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (items.length > 0) {
    computedTotal = items.reduce((sum, item) => {
      const qty = Number(item.qty ?? item.quantity ?? 1);
      const price = Number(item.price ?? 0);
      return sum + qty * price;
    }, 0);
  }
  if (payload.total !== undefined && payload.total !== null) {
    computedTotal = Number(payload.total);
  }
  if (!Number.isFinite(computedTotal) || computedTotal <= 0) {
    computedTotal = 100; // Default fallback only if caller passed neither valid items nor total
  }
  computedTotal = Number(computedTotal.toFixed(2));

  // Verify restaurant exists (also extract its coordinates as pickup point)
  const restRes = await query(
    'SELECT id, name, lat, lng, is_open FROM restaurants WHERE id = $1',
    [payload.restaurant_id]
  );
  if (restRes.rowCount === 0) {
    throw Errors.notFound(`Restaurant '${payload.restaurant_id}' not found`);
  }
  const restaurant = restRes.rows[0];
  if (!restaurant.is_open) {
    throw Errors.conflict('RESTAURANT_CLOSED', 'Restaurant is currently closed');
  }

  const pickupLat = payload.pickup?.lat ?? restaurant.lat;
  const pickupLng = payload.pickup?.lng ?? restaurant.lng;
  const dropoffLat = payload.dropoff?.lat ?? payload.dropoff_lat ?? restaurant.lat + 0.01;
  const dropoffLng = payload.dropoff?.lng ?? payload.dropoff_lng ?? restaurant.lng + 0.01;

  const requestHash = hashOrderPayload({
    restaurant_id: payload.restaurant_id,
    items,
    total: computedTotal,
    dropoff: { lat: dropoffLat, lng: dropoffLng },
  });

  // Check if an order already exists for this (customer_id, idempotency_key)
  const existingRes = await query(
    'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [customerId, cleanKey]
  );
  if (existingRes.rowCount > 0) {
    const existing = existingRes.rows[0];
    if (existing.request_hash && existing.request_hash !== requestHash) {
      throw Errors.conflict(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different order payload'
      );
    }
    return { order: formatOrder(existing), idempotentReplay: true };
  }

  const surge = await getSurgeMetrics();
  const orderId = crypto.randomUUID();

  const created = await withTransaction(async (client) => {
    const insertRes = await client.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, payment_status, dispatch_status,
         idempotency_key, request_hash, items, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, delivery_address, surge_multiplier
       )
       VALUES ($1, $2, $3, 'PLACED', 'PENDING', 'UNASSIGNED', $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL
       DO NOTHING
       RETURNING *`,
      [
        orderId,
        customerId,
        restaurant.id,
        cleanKey,
        requestHash,
        JSON.stringify(items),
        computedTotal,
        pickupLat,
        pickupLng,
        dropoffLat,
        dropoffLng,
        payload.delivery_address || payload.dropoff?.address || null,
        surge.surge_multiplier,
      ]
    );

    if (insertRes.rows.length === 0) {
      // Another concurrent request with the same (customer_id, idempotency_key) won the insert
      const replayRes = await client.query(
        'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
        [customerId, cleanKey]
      );
      if (replayRes.rows.length === 0) {
        throw Errors.conflict('IDEMPOTENCY_CONFLICT', 'Concurrent idempotency conflict; please retry');
      }
      const existing = replayRes.rows[0];
      if (existing.request_hash && existing.request_hash !== requestHash) {
        throw Errors.conflict(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used with a different order payload'
        );
      }
      return { row: existing, replay: true };
    }

    await client.query(
      `INSERT INTO order_events (id, order_id, event_type, actor_id, actor_role, from_status, to_status, metadata)
       VALUES ($1, $2, 'ORDER_PLACED', $3, 'customer', NULL, 'PLACED', $4::jsonb)`,
      [
        crypto.randomUUID(),
        orderId,
        customerId,
        JSON.stringify({ total: computedTotal, idempotency_key: cleanKey, surge_multiplier: surge.surge_multiplier }),
      ]
    );

    return { row: insertRes.rows[0], replay: false };
  });

  return { order: formatOrder(created.row), idempotentReplay: created.replay };
}

/**
 * Retrieve an order enriched with live rider location & dynamic ETA.
 */
export async function getOrderById(orderId, { actor } = {}) {
  const res = await query('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (res.rowCount === 0) {
    throw Errors.notFound(`Order '${orderId}' not found`);
  }
  const row = res.rows[0];

  // Authorization check: only involved actors or admin can view the order
  if (actor && actor.role !== 'admin') {
    const allowed =
      row.customer_id === actor.id ||
      row.restaurant_id === actor.id ||
      row.rider_id === actor.id;
    if (!allowed) {
      throw Errors.forbidden('You do not have access to this order');
    }
  }

  let riderLocation = null;
  if (row.rider_id) {
    riderLocation = await getRiderLocation(row.rider_id);
  }

  const eta = estimateEta({
    status: row.status,
    riderLocation:
      riderLocation && riderLocation.lat !== null
        ? { lat: riderLocation.lat, lng: riderLocation.lng }
        : null,
    pickupLocation: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoffLocation: { lat: row.dropoff_lat, lng: row.dropoff_lng },
    speedKmh: riderLocation?.speed_kmh,
    surgeMultiplier: Number(row.surge_multiplier) || 1.0,
  });

  const eventsRes = await query(
    `SELECT event_type, actor_role, from_status, to_status, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );

  return formatOrder(row, {
    rider_location: riderLocation,
    eta_minutes: eta.eta_minutes,
    distance_km: eta.distance_km,
    eta_leg: eta.leg,
    events: eventsRes.rows,
  });
}

/**
 * Transition an order's status inside an ACID transaction.
 * Enforces state machine rules, role ownership, payment gating, and transactional outbox enqueue.
 */
export async function transitionOrderStatus({ orderId, targetStatus, actor, reason = null }) {
  const result = await withTransaction(async (client) => {
    const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (orderRes.rowCount === 0) {
      throw Errors.notFound(`Order '${orderId}' not found`);
    }
    const order = orderRes.rows[0];
    const currentStatus = order.status;

    // 1. Validate legal state machine transition
    const allowedNext = ALLOWED_TRANSITIONS[currentStatus] || [];
    if (!allowedNext.includes(targetStatus)) {
      throw Errors.conflict(
        'INVALID_TRANSITION',
        `Cannot transition order from ${currentStatus} to ${targetStatus}`,
        { from: currentStatus, to: targetStatus, allowed_next: allowedNext }
      );
    }

    // 2. Validate role permission
    const transitionKey = `${currentStatus}->${targetStatus}`;
    const permittedRoles = TRANSITION_ROLES[transitionKey] || [];
    if (!permittedRoles.includes(actor.role)) {
      throw Errors.forbidden(
        `Role '${actor.role}' cannot transition order from ${currentStatus} to ${targetStatus}`
      );
    }

    // 3. Validate resource ownership
    if (actor.role === 'customer' && order.customer_id !== actor.id) {
      throw Errors.forbidden('Customers can only cancel their own orders');
    }
    if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) {
      throw Errors.forbidden('Restaurants can only update their own orders');
    }
    if (actor.role === 'rider' && order.rider_id !== actor.id) {
      throw Errors.forbidden('Only the assigned rider can update pickup/delivery status');
    }

    // 4. Payment gate: order can ONLY be accepted after payment succeeded!
    if (targetStatus === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw Errors.conflict(
        'PAYMENT_REQUIRED',
        'Order cannot be accepted until payment succeeds',
        { payment_status: order.payment_status }
      );
    }

    // 5. Pickup gate: must have an assigned rider before PICKED_UP
    if (targetStatus === 'PICKED_UP' && !order.rider_id) {
      throw Errors.conflict('NO_RIDER_ASSIGNED', 'Order must be assigned to a rider before pickup');
    }

    // Build status timestamp column update
    let timestampClause = '';
    let dispatchUpdateClause = '';
    const params = [orderId, targetStatus];

    if (targetStatus === 'ACCEPTED') {
      timestampClause = ', accepted_at = NOW()';
    } else if (targetStatus === 'READY') {
      timestampClause = ', ready_at = NOW()';
      // Transactional outbox: mark queued for async worker (never dispatch inside HTTP request!)
      dispatchUpdateClause = order.rider_id ? '' : ", dispatch_status = 'QUEUED'";
    } else if (targetStatus === 'PICKED_UP') {
      timestampClause = ', picked_up_at = NOW()';
    } else if (targetStatus === 'DELIVERED') {
      timestampClause = ', delivered_at = NOW()';
    } else if (targetStatus === 'CANCELLED') {
      params.push(reason || 'Cancelled');
      timestampClause = `, cancelled_at = NOW(), cancellation_reason = $${params.length}`;
    }

    const updatedRes = await client.query(
      `UPDATE orders
       SET status = $2,
           version = version + 1,
           updated_at = NOW()
           ${timestampClause}
           ${dispatchUpdateClause}
       WHERE id = $1
       RETURNING *`,
      params
    );
    const updatedOrder = updatedRes.rows[0];

    // Release rider slot when order finishes or is cancelled after assignment
    if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.rider_id) {
      await client.query(
        `UPDATE riders
         SET active_order_count = GREATEST(0, active_order_count - 1)
         WHERE id = $1`,
        [order.rider_id]
      );
    }

    // Cancel any open pending offers if the order was cancelled
    if (targetStatus === 'CANCELLED') {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'SUPERSEDED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
    }

    // Transactional outbox: enqueue async dispatch job when order becomes READY
    let enqueuedDispatch = false;
    if (targetStatus === 'READY' && !order.rider_id) {
      await client.query(
        `INSERT INTO dispatch_jobs (id, job_type, order_id, status, run_at, payload)
         VALUES ($1, 'DISPATCH_ORDER', $2, 'PENDING', NOW(), $3::jsonb)`,
        [crypto.randomUUID(), orderId, JSON.stringify({ attempt: 1 })]
      );
      enqueuedDispatch = true;
    }

    await client.query(
      `INSERT INTO order_events (id, order_id, event_type, actor_id, actor_role, from_status, to_status, metadata)
       VALUES ($1, $2, 'STATUS_CHANGED', $3, $4, $5, $6, $7::jsonb)`,
      [
        crypto.randomUUID(),
        orderId,
        actor.id,
        actor.role,
        currentStatus,
        targetStatus,
        JSON.stringify({ reason, dispatch_queued: enqueuedDispatch }),
      ]
    );

    return { updatedOrder, fromStatus: currentStatus, enqueuedDispatch };
  });

  // Wake up the async worker immediately after commit (still completely outside the HTTP transaction!)
  if (result.enqueuedDispatch) {
    triggerDispatchWakeup();
  }

  // Publish live status event to SSE subscribers
  const eta = estimateEta({
    status: result.updatedOrder.status,
    riderLocation: null,
    pickupLocation: { lat: result.updatedOrder.pickup_lat, lng: result.updatedOrder.pickup_lng },
    dropoffLocation: { lat: result.updatedOrder.dropoff_lat, lng: result.updatedOrder.dropoff_lng },
    surgeMultiplier: Number(result.updatedOrder.surge_multiplier) || 1.0,
  });

  publishOrderEvent(orderId, 'status', {
    status: result.updatedOrder.status,
    previous_status: result.fromStatus,
    dispatch_status: result.updatedOrder.dispatch_status,
    rider_id: result.updatedOrder.rider_id || null,
    eta_minutes: eta.eta_minutes,
    leg: eta.leg,
  });

  return formatOrder(result.updatedOrder, {
    eta_minutes: eta.eta_minutes,
    dispatch_queued: result.enqueuedDispatch,
  });
}

/**
 * List orders filtered by actor role (convenient for dashboards & debugging).
 */
export async function listOrdersForActor(actor, { status, limit = 50 } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const conditions = [];
  const params = [];

  if (actor.role === 'customer') {
    params.push(actor.id);
    conditions.push(`customer_id = $${params.length}`);
  } else if (actor.role === 'restaurant') {
    params.push(actor.id);
    conditions.push(`restaurant_id = $${params.length}`);
  } else if (actor.role === 'rider') {
    params.push(actor.id);
    conditions.push(`rider_id = $${params.length}`);
  }

  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }

  params.push(safeLimit);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(
    `SELECT * FROM orders ${where} ORDER BY placed_at DESC LIMIT $${params.length}`,
    params
  );

  return res.rows.map((row) => formatOrder(row));
}
