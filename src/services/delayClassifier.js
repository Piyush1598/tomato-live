import { env } from '../config/env.js';
import { query } from '../db/index.js';

/**
 * Deterministic delay reason classifier used by both Ops (`GET /api/ops/delays`)
 * and AI Support (`classify_delay_reason` tool call).
 */
export function classifyOrderDelay({ order, riderLocation = null, offers = [] }) {
  const nowMs = Date.now();
  const minutesSince = (ts) => (ts ? Math.max(0, (nowMs - new Date(ts).getTime()) / 60_000) : 0);

  if (order.status === 'DELIVERED') {
    const totalMin =
      order.delivered_at && order.placed_at
        ? Math.round((new Date(order.delivered_at).getTime() - new Date(order.placed_at).getTime()) / 60_000)
        : 0;
    return {
      code: 'DELIVERED',
      category: 'COMPLETE',
      severity: 'NONE',
      summary: `Order was delivered in ${totalMin} minutes.`,
      evidence: { total_minutes: totalMin },
    };
  }

  if (order.status === 'CANCELLED') {
    return {
      code: 'CANCELLED',
      category: 'COMPLETE',
      severity: 'NONE',
      summary: `Order was cancelled${order.cancellation_reason ? `: ${order.cancellation_reason}` : '.'}`,
      evidence: { cancellation_reason: order.cancellation_reason || null },
    };
  }

  // 1. Payment pending
  if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
    const waitMin = minutesSince(order.placed_at);
    return {
      code: order.payment_status === 'FAILED' ? 'PAYMENT_FAILED' : 'PAYMENT_PENDING',
      category: 'PAYMENT',
      severity: waitMin > 5 ? 'HIGH' : 'LOW',
      summary:
        order.payment_status === 'FAILED'
          ? 'Payment failed; restaurant cannot accept the order yet.'
          : `Order is waiting for payment confirmation (${waitMin.toFixed(1)} min elapsed).`,
      evidence: { payment_status: order.payment_status, waiting_minutes: Number(waitMin.toFixed(1)) },
    };
  }

  // 2. Waiting for restaurant confirmation after payment
  if (order.status === 'PLACED' && order.payment_status === 'PAID') {
    const waitMin = minutesSince(order.paid_at || order.placed_at);
    return {
      code: waitMin > 3 ? 'RESTAURANT_CONFIRM_DELAY' : 'ON_TIME',
      category: waitMin > 3 ? 'RESTAURANT' : 'NORMAL',
      severity: waitMin > 7 ? 'HIGH' : waitMin > 3 ? 'MEDIUM' : 'NONE',
      summary:
        waitMin > 3
          ? `Paid order has been awaiting restaurant acceptance for ${waitMin.toFixed(1)} minutes.`
          : 'Order is paid and awaiting restaurant acceptance.',
      evidence: { waiting_minutes: Number(waitMin.toFixed(1)) },
    };
  }

  // 3. Kitchen preparation delay
  if (order.status === 'ACCEPTED') {
    const prepMin = minutesSince(order.accepted_at || order.placed_at);
    return {
      code: prepMin > 20 ? 'KITCHEN_PREP_DELAY' : 'ON_TIME',
      category: prepMin > 20 ? 'RESTAURANT' : 'NORMAL',
      severity: prepMin > 30 ? 'HIGH' : prepMin > 20 ? 'MEDIUM' : 'NONE',
      summary:
        prepMin > 20
          ? `Restaurant preparation is taking longer than expected (${prepMin.toFixed(1)} min).`
          : `Restaurant is preparing your order (${prepMin.toFixed(1)} min elapsed).`,
      evidence: { prep_minutes: Number(prepMin.toFixed(1)) },
    };
  }

  // 4. Rider dispatch delays when order is READY
  if (order.status === 'READY' && !order.rider_id) {
    const expiredOffers = offers.filter((o) => o.status === 'EXPIRED').length;
    const rejectedOffers = offers.filter((o) => o.status === 'REJECTED').length;
    const waitMin = minutesSince(order.ready_at || order.placed_at);

    if (order.dispatch_status === 'EXHAUSTED') {
      return {
        code: 'NO_RIDER_AVAILABLE',
        category: 'SUPPLY',
        severity: 'HIGH',
        summary: 'No available riders were found within the dispatch radius.',
        evidence: {
          waiting_minutes: Number(waitMin.toFixed(1)),
          expired_offers: expiredOffers,
          rejected_offers: rejectedOffers,
          surge_multiplier: Number(order.surge_multiplier || 1.0),
        },
      };
    }

    if (expiredOffers + rejectedOffers >= 2) {
      return {
        code: 'OFFER_TIMEOUT_CHURN',
        category: 'DISPATCH',
        severity: 'HIGH',
        summary: `Dispatch retried multiple riders (${expiredOffers} timed out, ${rejectedOffers} rejected).`,
        evidence: {
          waiting_minutes: Number(waitMin.toFixed(1)),
          expired_offers: expiredOffers,
          rejected_offers: rejectedOffers,
        },
      };
    }

    if (waitMin > 5) {
      return {
        code: 'DISPATCH_DELAY',
        category: 'DISPATCH',
        severity: 'MEDIUM',
        summary: `Order has been READY for ${waitMin.toFixed(1)} minutes and is still being matched to a rider.`,
        evidence: {
          waiting_minutes: Number(waitMin.toFixed(1)),
          dispatch_status: order.dispatch_status,
          offer_attempts: offers.length,
        },
      };
    }

    return {
      code: 'ON_TIME',
      category: 'NORMAL',
      severity: 'NONE',
      summary: `Order is READY and actively being matched to a nearby rider (${offers.length} offer attempt(s)).`,
      evidence: { waiting_minutes: Number(waitMin.toFixed(1)), offer_attempts: offers.length },
    };
  }

  // 5. Assigned rider went silent (> 60s)
  if (order.rider_id && riderLocation && !riderLocation.is_online) {
    return {
      code: 'RIDER_OFFLINE',
      category: 'RIDER',
      severity: 'HIGH',
      summary: `Assigned rider has not sent a location update in ${riderLocation.last_seen_seconds_ago ?? '60+'} seconds.`,
      evidence: {
        rider_id: order.rider_id,
        last_seen_seconds_ago: riderLocation.last_seen_seconds_ago,
        offline_threshold_seconds: env.riderOfflineSeconds,
      },
    };
  }

  // 6. Slow pickup after assignment
  if (order.status === 'READY' && order.rider_id) {
    const waitPickupMin = minutesSince(order.assigned_at || order.ready_at);
    if (waitPickupMin > 12) {
      return {
        code: 'PICKUP_TRANSIT_DELAY',
        category: 'TRAFFIC',
        severity: 'MEDIUM',
        summary: `Rider has been on the way to the restaurant for ${waitPickupMin.toFixed(1)} minutes.`,
        evidence: { minutes_since_assignment: Number(waitPickupMin.toFixed(1)) },
      };
    }
    return {
      code: 'ON_TIME',
      category: 'NORMAL',
      severity: 'NONE',
      summary: 'A rider is assigned and heading to the restaurant for pickup.',
      evidence: { minutes_since_assignment: Number(waitPickupMin.toFixed(1)) },
    };
  }

  // 7. In transit to customer
  if (order.status === 'PICKED_UP') {
    const transitMin = minutesSince(order.picked_up_at || order.assigned_at);
    if (transitMin > 25) {
      return {
        code: 'TRAFFIC_OR_SLOW_TRANSIT',
        category: 'TRAFFIC',
        severity: 'MEDIUM',
        summary: `Delivery transit has taken ${transitMin.toFixed(1)} minutes, possibly due to heavy traffic.`,
        evidence: {
          transit_minutes: Number(transitMin.toFixed(1)),
          speed_kmh: riderLocation?.speed_kmh ?? null,
        },
      };
    }
    return {
      code: 'ON_TIME',
      category: 'NORMAL',
      severity: 'NONE',
      summary: 'Order has been picked up and is on the way to you.',
      evidence: {
        transit_minutes: Number(transitMin.toFixed(1)),
        speed_kmh: riderLocation?.speed_kmh ?? null,
      },
    };
  }

  return {
    code: 'ON_TIME',
    category: 'NORMAL',
    severity: 'NONE',
    summary: 'Order is progressing normally.',
    evidence: {},
  };
}

/**
 * Ops summary endpoint helper: classifies delay reasons across all active orders.
 */
export async function getOpsDelayReport() {
  const ordersRes = await query(
    `SELECT * FROM orders
     WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')
     ORDER BY placed_at ASC
     LIMIT 300`
  );

  const counts = {};
  const delayed = [];

  for (const order of ordersRes.rows) {
    const [offersRes, locRes] = await Promise.all([
      query('SELECT status, offered_at, expires_at FROM dispatch_offers WHERE order_id = $1', [order.id]),
      order.rider_id
        ? query(
            `SELECT r.is_online, r.last_seen_at, l.speed_kmh
             FROM riders r
             LEFT JOIN rider_locations l ON l.rider_id = r.id
             WHERE r.id = $1`,
            [order.rider_id]
          )
        : Promise.resolve({ rows: [] }),
    ]);

    let riderLocation = null;
    if (locRes.rows[0]) {
      const r = locRes.rows[0];
      const ageSec = r.last_seen_at
        ? Math.max(0, Math.round((Date.now() - new Date(r.last_seen_at).getTime()) / 1000))
        : null;
      riderLocation = {
        is_online: Boolean(r.is_online && ageSec !== null && ageSec <= env.riderOfflineSeconds),
        last_seen_seconds_ago: ageSec,
        speed_kmh: r.speed_kmh,
      };
    }

    const classification = classifyOrderDelay({ order, riderLocation, offers: offersRes.rows });
    counts[classification.code] = (counts[classification.code] || 0) + 1;

    if (classification.severity !== 'NONE') {
      delayed.push({
        order_id: order.id,
        status: order.status,
        dispatch_status: order.dispatch_status,
        reason_code: classification.code,
        category: classification.category,
        severity: classification.severity,
        summary: classification.summary,
        evidence: classification.evidence,
      });
    }
  }

  return {
    active_orders_checked: ordersRes.rowCount,
    breakdown_by_reason: counts,
    flagged_orders: delayed,
    generated_at: new Date().toISOString(),
  };
}
