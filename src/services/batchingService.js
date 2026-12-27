import { env } from '../config/env.js';
import { haversineKm } from '../utils/geo.js';

/**
 * Bonus feature: Route-compatible 2-order batching.
 *
 * When a rider currently has 1 active order (and capacity >= 2), check if adding
 * the new order is geographically compatible with minimal detour:
 *   1. New pickup is reasonably close to the rider or existing pickup.
 *   2. New dropoff is reasonably close to the existing order's dropoff (or along the same vector).
 *
 * Returns a score adjustment (lower score = preferred candidate).
 */
export function evaluateBatchCompatibility({
  newOrder,
  existingOrder,
  riderLocation,
  aggressiveBatching = false,
}) {
  if (!env.enableBatching || !existingOrder) {
    return { eligible: false, detour_km: null, score_adjustment: 0 };
  }

  const maxPickupGapKm = aggressiveBatching ? 2.5 : 1.5;
  const maxDropoffGapKm = aggressiveBatching ? 3.5 : 2.5;

  const pickupGapKm = Math.min(
    haversineKm(newOrder.pickup_lat, newOrder.pickup_lng, existingOrder.pickup_lat, existingOrder.pickup_lng),
    haversineKm(newOrder.pickup_lat, newOrder.pickup_lng, riderLocation.lat, riderLocation.lng)
  );

  const dropoffGapKm = haversineKm(
    newOrder.dropoff_lat,
    newOrder.dropoff_lng,
    existingOrder.dropoff_lat,
    existingOrder.dropoff_lng
  );

  // Measure extra detour compared to fulfilling orders separately
  const directExisting = haversineKm(
    existingOrder.pickup_lat,
    existingOrder.pickup_lng,
    existingOrder.dropoff_lat,
    existingOrder.dropoff_lng
  );
  const combinedRoute =
    haversineKm(existingOrder.pickup_lat, existingOrder.pickup_lng, newOrder.pickup_lat, newOrder.pickup_lng) +
    haversineKm(newOrder.pickup_lat, newOrder.pickup_lng, existingOrder.dropoff_lat, existingOrder.dropoff_lng) +
    dropoffGapKm;
  const detourKm = Math.max(0, combinedRoute - directExisting);

  const eligible = pickupGapKm <= maxPickupGapKm && dropoffGapKm <= maxDropoffGapKm;

  if (!eligible) {
    return {
      eligible: false,
      pickup_gap_km: Number(pickupGapKm.toFixed(2)),
      dropoff_gap_km: Number(dropoffGapKm.toFixed(2)),
      detour_km: Number(detourKm.toFixed(2)),
      score_adjustment: 100, // Penalize non-compatible batch candidates
    };
  }

  // Reward compatible batches slightly (especially during surge!) so one rider handles both cleanly
  const scoreAdjustment = aggressiveBatching
    ? -(1.2 - Math.min(0.8, detourKm * 0.25))
    : 0.4 + detourKm * 0.25;

  return {
    eligible: true,
    pickup_gap_km: Number(pickupGapKm.toFixed(2)),
    dropoff_gap_km: Number(dropoffGapKm.toFixed(2)),
    detour_km: Number(detourKm.toFixed(2)),
    score_adjustment: Number(scoreAdjustment.toFixed(3)),
  };
}
