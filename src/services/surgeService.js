import { env } from '../config/env.js';
import { query } from '../db/index.js';

/**
 * Bonus feature: Surge-aware assignment.
 * Measures real-time city demand (unassigned READY orders) vs supply (online riders with free capacity).
 * Adjusts dispatch radius, batching incentive, and ETA traffic buffer dynamically.
 */
export async function getSurgeMetrics() {
  if (!env.enableSurge) {
    return {
      enabled: false,
      demand: 0,
      supply: 0,
      ratio: 0,
      surge_multiplier: 1.0,
      level: 'NORMAL',
      dispatch_radius_km: env.dispatchRadiusKm,
      allow_aggressive_batching: false,
    };
  }

  const cutoffIso = new Date(Date.now() - env.riderOfflineSeconds * 1000).toISOString();

  const [demandRes, supplyRes] = await Promise.all([
    query(
      `SELECT COUNT(*)::int AS count
       FROM orders
       WHERE status = 'READY' AND rider_id IS NULL`
    ),
    query(
      `SELECT COUNT(*)::int AS riders,
              COALESCE(SUM(capacity - active_order_count), 0)::int AS free_slots
       FROM riders
       WHERE is_online = TRUE
         AND last_seen_at >= $1::timestamptz
         AND active_order_count < capacity`,
      [cutoffIso]
    ),
  ]);

  const demand = demandRes.rows[0]?.count || 0;
  const supply = supplyRes.rows[0]?.riders || 0;
  const freeSlots = supplyRes.rows[0]?.free_slots || 0;

  const ratio = freeSlots > 0 ? demand / freeSlots : demand > 0 ? 3.0 : 0;

  let surgeMultiplier = 1.0;
  let level = 'NORMAL';
  let dispatchRadiusKm = env.dispatchRadiusKm;
  let allowAggressiveBatching = false;

  if (ratio >= 2.0) {
    surgeMultiplier = 1.5;
    level = 'PEAK';
    dispatchRadiusKm = Math.min(env.dispatchMaxRadiusKm, env.dispatchRadiusKm * 1.8);
    allowAggressiveBatching = true;
  } else if (ratio >= 1.2) {
    surgeMultiplier = 1.3;
    level = 'HIGH';
    dispatchRadiusKm = Math.min(env.dispatchMaxRadiusKm, env.dispatchRadiusKm * 1.5);
    allowAggressiveBatching = true;
  } else if (ratio >= 0.7) {
    surgeMultiplier = 1.15;
    level = 'MODERATE';
    dispatchRadiusKm = Math.min(env.dispatchMaxRadiusKm, env.dispatchRadiusKm * 1.2);
  }

  return {
    enabled: true,
    demand,
    supply,
    free_slots: freeSlots,
    ratio: Number(ratio.toFixed(2)),
    surge_multiplier: surgeMultiplier,
    level,
    dispatch_radius_km: Number(dispatchRadiusKm.toFixed(2)),
    allow_aggressive_batching: allowAggressiveBatching,
    computed_at: new Date().toISOString(),
  };
}
