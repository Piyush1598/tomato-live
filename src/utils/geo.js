const EARTH_RADIUS_KM = 6371;
const ROAD_FACTOR = 1.3; // City roads are ~30% longer than straight-line distance

export function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in kilometers between two lat/lng points.
 */
export function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Fast SQL bounding-box around a point so Postgres can use B-tree index (lat, lng)
 * before running exact Haversine filtering.
 */
export function boundingBox(lat, lng, radiusKm) {
  const latDelta = radiusKm / 111.32;
  const cosLat = Math.max(0.01, Math.cos(toRadians(lat)));
  const lngDelta = radiusKm / (111.32 * cosLat);
  return {
    minLat: lat - latDelta,
    maxLat: lat + latDelta,
    minLng: lng - lngDelta,
    maxLng: lng + lngDelta,
  };
}

/**
 * Compute dynamic ETA in minutes given order status and locations.
 * Always returns a sensible positive integer for active orders and 0 for DELIVERED/CANCELLED.
 */
export function estimateEta({
  status,
  riderLocation,
  pickupLocation,
  dropoffLocation,
  speedKmh = 25,
  surgeMultiplier = 1.0,
}) {
  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return { eta_minutes: 0, distance_km: 0, leg: 'COMPLETE' };
  }

  // Clamp speed to realistic urban delivery range (10–50 km/h)
  const effectiveSpeed = Math.min(50, Math.max(10, Number(speedKmh) || 25));
  // Mild surge slowdown buffer (traffic usually correlates with demand)
  const surgeBufferMin = Math.max(0, Math.round((surgeMultiplier - 1) * 6));

  let distanceKm = 0;
  let prepMinutes = 0;
  let leg = 'TO_DROPOFF';

  const hasPickup = pickupLocation && Number.isFinite(pickupLocation.lat) && Number.isFinite(pickupLocation.lng);
  const hasDrop = dropoffLocation && Number.isFinite(dropoffLocation.lat) && Number.isFinite(dropoffLocation.lng);
  const hasRider = riderLocation && Number.isFinite(riderLocation.lat) && Number.isFinite(riderLocation.lng);

  if (status === 'PICKED_UP') {
    leg = 'TO_CUSTOMER';
    if (hasRider && hasDrop) {
      distanceKm = haversineKm(riderLocation.lat, riderLocation.lng, dropoffLocation.lat, dropoffLocation.lng);
    } else if (hasPickup && hasDrop) {
      distanceKm = haversineKm(pickupLocation.lat, pickupLocation.lng, dropoffLocation.lat, dropoffLocation.lng);
    }
  } else {
    if (status === 'PLACED') {
      prepMinutes = 14;
      leg = 'AWAITING_PAYMENT_OR_CONFIRMATION';
    } else if (status === 'ACCEPTED') {
      prepMinutes = 10;
      leg = 'PREPARING';
    } else if (status === 'READY') {
      prepMinutes = 2;
      leg = hasRider ? 'RIDER_TO_PICKUP' : 'AWAITING_RIDER';
    }

    const toPickup = hasRider && hasPickup
      ? haversineKm(riderLocation.lat, riderLocation.lng, pickupLocation.lat, pickupLocation.lng)
      : 1.5; // Default average city rider approach distance if unassigned
    const pickupToDrop = hasPickup && hasDrop
      ? haversineKm(pickupLocation.lat, pickupLocation.lng, dropoffLocation.lat, dropoffLocation.lng)
      : 3.0;
    distanceKm = toPickup + pickupToDrop;
  }

  const roadKm = distanceKm * ROAD_FACTOR;
  const travelMinutes = (roadKm / effectiveSpeed) * 60;
  const totalMinutes = Math.max(1, Math.ceil(prepMinutes + travelMinutes + surgeBufferMin));

  return {
    eta_minutes: totalMinutes,
    distance_km: Number(distanceKm.toFixed(2)),
    road_distance_km: Number(roadKm.toFixed(2)),
    speed_kmh: Number(effectiveSpeed.toFixed(1)),
    leg,
  };
}
