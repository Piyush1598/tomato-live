import { env } from '../config/env.js';
import { query } from '../db/index.js';
import { getRedis, isRedisReady } from '../cache/redis.js';
import { boundingBox, estimateEta, haversineKm } from '../utils/geo.js';
import { Errors } from '../utils/errors.js';
import { publishOrderEvent } from './realtimeService.js';
import { getSurgeMetrics } from './surgeService.js';
import { evaluateBatchCompatibility } from './batchingService.js';

const REDIS_GEO_KEY = 'riders:geo';
const redisSeenKey = (riderId) => `rider:seen:${riderId}`;
const redisMetaKey = (riderId) => `rider:meta:${riderId}`;

// In-memory recent speed cache for smoother ETA calculations (also written to Redis meta)
const lastLocationCache = new Map();

/**
 * Ingest a rider location ping (designed for every 5 seconds per rider).
 * Writes to Redis GEO (O(log N)) when available and upserts rider_locations in PostgreSQL.
 * Also computes updated ETA and broadcasts live location SSE events to active orders.
 */
export async function updateRiderLocation(riderId, { lat, lng, heading = null, speed_kmh = null }) {
  const now = new Date();
  const nowMs = now.getTime();

  // Confirm rider exists
  const riderCheck = await query('SELECT id, capacity, active_order_count FROM riders WHERE id = $1', [riderId]);
  if (riderCheck.rowCount === 0) {
    throw Errors.notFound(`Rider '${riderId}' not found`);
  }

  // Infer smoothed speed from previous ping if caller didn't supply speed_kmh
  let computedSpeed = speed_kmh;
  const prev = lastLocationCache.get(riderId);
  if (computedSpeed === null && prev && nowMs > prev.tsMs) {
    const dtHours = (nowMs - prev.tsMs) / 3_600_000;
    if (dtHours >= 0.0005) { // Ignore ultra-rapid duplicate pings (<1.8s)
      const movedKm = haversineKm(prev.lat, prev.lng, lat, lng);
      const instantSpeed = movedKm / dtHours;
      if (instantSpeed >= 3 && instantSpeed <= 80) {
        computedSpeed = Number(instantSpeed.toFixed(1));
      }
    }
  }
  const effectiveSpeed = computedSpeed ?? prev?.speed_kmh ?? env.locationDefaultSpeedKmh;

  lastLocationCache.set(riderId, { lat, lng, speed_kmh: effectiveSpeed, tsMs: nowMs });

  // 1. Write to Redis GEO + 60s heartbeat TTL key (fast O(log N) path)
  const redis = getRedis();
  if (redis) {
    const ttl = env.riderOfflineSeconds;
    await redis
      .pipeline()
      .geoadd(REDIS_GEO_KEY, lng, lat, riderId)
      .set(redisSeenKey(riderId), String(nowMs), 'EX', ttl)
      .hset(redisMetaKey(riderId), {
        lat: String(lat),
        lng: String(lng),
        speed_kmh: String(effectiveSpeed),
        updated_at: now.toISOString(),
      })
      .expire(redisMetaKey(riderId), ttl * 2)
      .exec();
  }

  // 2. Persist latest location & heartbeat in PostgreSQL (durable fallback & SQL joins)
  await query(
    `INSERT INTO rider_locations (rider_id, lat, lng, heading, speed_kmh, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
     ON CONFLICT (rider_id) DO UPDATE SET
       lat = EXCLUDED.lat,
       lng = EXCLUDED.lng,
       heading = COALESCE(EXCLUDED.heading, rider_locations.heading),
       speed_kmh = COALESCE(EXCLUDED.speed_kmh, rider_locations.speed_kmh),
       updated_at = EXCLUDED.updated_at`,
    [riderId, lat, lng, heading, effectiveSpeed, now.toISOString()]
  );

  await query(
    `UPDATE riders
     SET is_online = TRUE, last_seen_at = $2::timestamptz
     WHERE id = $1`,
    [riderId, now.toISOString()]
  );

  // 3. Broadcast live location + recalculated ETA to all active orders assigned to this rider
  const activeOrders = await query(
    `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
     FROM orders
     WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
    [riderId]
  );

  const etaUpdates = [];
  for (const order of activeOrders.rows) {
    const eta = estimateEta({
      status: order.status,
      riderLocation: { lat, lng },
      pickupLocation: { lat: order.pickup_lat, lng: order.pickup_lng },
      dropoffLocation: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      speedKmh: effectiveSpeed,
      surgeMultiplier: Number(order.surge_multiplier) || 1.0,
    });

    publishOrderEvent(order.id, 'location', {
      rider_id: riderId,
      location: { lat, lng, heading, speed_kmh: effectiveSpeed },
      eta_minutes: eta.eta_minutes,
      distance_km: eta.distance_km,
      leg: eta.leg,
    });

    etaUpdates.push({ order_id: order.id, ...eta });
  }

  return {
    rider_id: riderId,
    lat,
    lng,
    heading,
    speed_kmh: effectiveSpeed,
    is_online: true,
    store: isRedisReady() ? 'redis+postgres' : 'postgres',
    updated_at: now.toISOString(),
    active_orders_notified: activeOrders.rowCount,
    etas: etaUpdates,
  };
}

/**
 * Mark a rider's initial location (used by eval actor seeding & demo seed).
 */
export async function seedRiderLocation(riderId, lat, lng) {
  const now = new Date();
  const nowMs = now.getTime();
  lastLocationCache.set(riderId, { lat, lng, speed_kmh: env.locationDefaultSpeedKmh, tsMs: nowMs });

  const redis = getRedis();
  if (redis) {
    await redis
      .pipeline()
      .geoadd(REDIS_GEO_KEY, lng, lat, riderId)
      .set(redisSeenKey(riderId), String(nowMs), 'EX', env.riderOfflineSeconds)
      .exec();
  }

  await query(
    `INSERT INTO rider_locations (rider_id, lat, lng, speed_kmh, updated_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz)
     ON CONFLICT (rider_id) DO UPDATE SET
       lat = EXCLUDED.lat,
       lng = EXCLUDED.lng,
       updated_at = EXCLUDED.updated_at`,
    [riderId, lat, lng, env.locationDefaultSpeedKmh, now.toISOString()]
  );

  await query(
    `UPDATE riders SET is_online = TRUE, last_seen_at = $2::timestamptz WHERE id = $1`,
    [riderId, now.toISOString()]
  );
}

/**
 * Mark riders silent for more than RIDER_OFFLINE_SECONDS (60s) as offline.
 */
export async function sweepOfflineRiders() {
  const cutoffIso = new Date(Date.now() - env.riderOfflineSeconds * 1000).toISOString();
  const res = await query(
    `UPDATE riders
     SET is_online = FALSE
     WHERE is_online = TRUE
       AND (last_seen_at IS NULL OR last_seen_at < $1::timestamptz)
     RETURNING id`,
    [cutoffIso]
  );

  if (res.rowCount > 0) {
    const redis = getRedis();
    if (redis) {
      await redis.zrem(REDIS_GEO_KEY, ...res.rows.map((r) => r.id)).catch(() => {});
    }
    for (const row of res.rows) {
      lastLocationCache.delete(row.id);
    }
  }

  return res.rowCount;
}

/**
 * Get a rider's current location + online status (enforces the 60s silence rule).
 */
export async function getRiderLocation(riderId) {
  const res = await query(
    `SELECT r.id AS rider_id, r.is_online, r.last_seen_at, r.capacity, r.active_order_count,
            l.lat, l.lng, l.heading, l.speed_kmh, l.updated_at
     FROM riders r
     LEFT JOIN rider_locations l ON l.rider_id = r.id
     WHERE r.id = $1`,
    [riderId]
  );
  if (res.rowCount === 0) return null;

  const row = res.rows[0];
  const ageSec = row.last_seen_at
    ? Math.max(0, Math.round((Date.now() - new Date(row.last_seen_at).getTime()) / 1000))
    : null;
  const freshOnline = Boolean(row.is_online && ageSec !== null && ageSec <= env.riderOfflineSeconds);

  return {
    rider_id: row.rider_id,
    is_online: freshOnline,
    last_seen_seconds_ago: ageSec,
    capacity: row.capacity,
    active_order_count: row.active_order_count,
    lat: row.lat,
    lng: row.lng,
    heading: row.heading,
    speed_kmh: row.speed_kmh ?? env.locationDefaultSpeedKmh,
    updated_at: row.updated_at,
  };
}

/**
 * Find nearby online riders with available capacity within `radiusKm`.
 * Uses Redis GEOSEARCH when available, otherwise PostgreSQL bounding-box index + Haversine.
 */
export async function findNearbyRiders({ lat, lng, radiusKm = env.dispatchRadiusKm, excludeRiderIds = [] }) {
  const cutoffIso = new Date(Date.now() - env.riderOfflineSeconds * 1000).toISOString();
  const excludedSet = new Set(excludeRiderIds);

  let redisCandidateMap = null; // riderId -> distanceKm
  const redis = getRedis();

  if (redis) {
    try {
      const results = await redis.geosearch(
        REDIS_GEO_KEY,
        'FROMLONLAT',
        lng,
        lat,
        'BYRADIUS',
        radiusKm,
        'km',
        'ASC',
        'WITHDIST',
        'COUNT',
        100
      );

      if (results.length > 0) {
        const ids = results.map((entry) => entry[0]);
        // Filter out riders whose 60s TTL heartbeat has expired
        const seenChecks = await redis.mget(ids.map((id) => redisSeenKey(id)));
        redisCandidateMap = new Map();
        for (let i = 0; i < results.length; i++) {
          const [riderId, distStr] = results[i];
          if (seenChecks[i] && !excludedSet.has(riderId)) {
            redisCandidateMap.set(riderId, Number(distStr));
          }
        }
      } else {
        redisCandidateMap = new Map();
      }
    } catch {
      redisCandidateMap = null; // Fall back seamlessly to PostgreSQL
    }
  }

  let rows = [];

  if (redisCandidateMap !== null && redisCandidateMap.size > 0) {
    const candidateIds = Array.from(redisCandidateMap.keys());
    const dbRes = await query(
      `SELECT r.id AS rider_id, r.capacity, r.active_order_count, r.last_seen_at,
              l.lat, l.lng, l.speed_kmh
       FROM riders r
       JOIN rider_locations l ON l.rider_id = r.id
       WHERE r.id = ANY($1::text[])
         AND r.is_online = TRUE
         AND r.last_seen_at >= $2::timestamptz
         AND r.active_order_count < r.capacity`,
      [candidateIds, cutoffIso]
    );

    rows = dbRes.rows.map((row) => ({
      ...row,
      distance_km: Number((redisCandidateMap.get(row.rider_id) ?? haversineKm(lat, lng, row.lat, row.lng)).toFixed(3)),
    }));
  } else {
    // PostgreSQL spatial bounding-box pre-filter using B-tree index on (lat, lng)
    const box = boundingBox(lat, lng, radiusKm);
    const dbRes = await query(
      `SELECT r.id AS rider_id, r.capacity, r.active_order_count, r.last_seen_at,
              l.lat, l.lng, l.speed_kmh
       FROM riders r
       JOIN rider_locations l ON l.rider_id = r.id
       WHERE r.is_online = TRUE
         AND r.last_seen_at >= $1::timestamptz
         AND r.active_order_count < r.capacity
         AND l.lat BETWEEN $2 AND $3
         AND l.lng BETWEEN $4 AND $5`,
      [cutoffIso, box.minLat, box.maxLat, box.minLng, box.maxLng]
    );

    rows = dbRes.rows
      .filter((row) => !excludedSet.has(row.rider_id))
      .map((row) => ({
        ...row,
        distance_km: Number(haversineKm(lat, lng, row.lat, row.lng).toFixed(3)),
      }))
      .filter((row) => row.distance_km <= radiusKm);
  }

  rows.sort((a, b) => a.distance_km - b.distance_km);
  return rows;
}

/**
 * Find and rank the best eligible rider(s) for an order, incorporating:
 *   1. Nearest distance
 *   2. Surge-aware radius expansion & batching incentive
 *   3. Route-compatible 2-order batching for riders with capacity >= 2
 */
export async function rankCandidatesForOrder(order, excludeRiderIds = [], radiusKm = null) {
  const surge = await getSurgeMetrics();
  const effectiveRadius = radiusKm ?? surge.dispatch_radius_km;

  const candidates = await findNearbyRiders({
    lat: order.pickup_lat,
    lng: order.pickup_lng,
    radiusKm: effectiveRadius,
    excludeRiderIds,
  });

  if (candidates.length === 0) {
    return { candidates: [], surge, effective_radius_km: effectiveRadius };
  }

  // Fetch active orders for any busy candidate so we can score batching compatibility
  const busyIds = candidates.filter((c) => c.active_order_count > 0).map((c) => c.rider_id);
  const existingOrdersByRider = new Map();

  if (busyIds.length > 0 && env.enableBatching) {
    const activeRes = await query(
      `SELECT rider_id, id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, status
       FROM orders
       WHERE rider_id = ANY($1::text[])
         AND status IN ('READY', 'PICKED_UP')`,
      [busyIds]
    );
    for (const row of activeRes.rows) {
      if (!existingOrdersByRider.has(row.rider_id)) {
        existingOrdersByRider.set(row.rider_id, row);
      }
    }
  }

  const scored = [];
  for (const c of candidates) {
    let isBatch = false;
    let score = c.distance_km;
    let batchMeta = null;

    if (c.active_order_count > 0) {
      const existingOrder = existingOrdersByRider.get(c.rider_id);
      if (existingOrder) {
        const compat = evaluateBatchCompatibility({
          newOrder: order,
          existingOrder,
          riderLocation: { lat: c.lat, lng: c.lng },
          aggressiveBatching: surge.allow_aggressive_batching,
        });
        isBatch = compat.eligible;
        score = Math.max(0.01, c.distance_km + compat.score_adjustment);
        batchMeta = compat;
      } else {
        score = c.distance_km + 0.5;
      }
    }

    scored.push({
      ...c,
      is_batch_offer: isBatch,
      batch_meta: batchMeta,
      score: Number(score.toFixed(3)),
    });
  }

  scored.sort((a, b) => a.score - b.score || a.distance_km - b.distance_km);
  return { candidates: scored, surge, effective_radius_km: effectiveRadius };
}
