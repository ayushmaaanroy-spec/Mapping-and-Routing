/**
 * Geodesic helpers.
 *
 * Coordinates are stored as fixed-point integers scaled by 1e7, which gives
 * ~1.1 cm resolution at the equator and fits latitude and longitude into an
 * Int32Array. Two Int32Arrays cost 8 bytes per node against 16 for doubles;
 * across ~20 million routable nodes in Ontario that is 160 MB saved.
 */

export const COORD_SCALE = 1e7;

export function toFixed(deg: number): number {
  return Math.round(deg * COORD_SCALE);
}

export function toDeg(fixed: number): number {
  return fixed / COORD_SCALE;
}

const EARTH_RADIUS_M = 6_371_008.8; // IUGG mean radius
const DEG_TO_RAD = Math.PI / 180;

/**
 * Great-circle distance in metres between two fixed-point coordinates.
 *
 * Uses the haversine formula. The cheaper equirectangular approximation is
 * tempting given how many times this runs, but its error grows with latitude
 * and we are at 42-56°N; over a 500 km route those errors accumulate into
 * visibly wrong distances.
 */
export function haversine(latA: number, lonA: number, latB: number, lonB: number): number {
  const φ1 = toDeg(latA) * DEG_TO_RAD;
  const φ2 = toDeg(latB) * DEG_TO_RAD;
  const dφ = φ2 - φ1;
  const dλ = (toDeg(lonB) - toDeg(lonA)) * DEG_TO_RAD;

  const sinφ = Math.sin(dφ / 2);
  const sinλ = Math.sin(dλ / 2);
  const a = sinφ * sinφ + Math.cos(φ1) * Math.cos(φ2) * sinλ * sinλ;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Compass bearing in degrees (0 = north, clockwise) from A to B.
 * Needed to decide whether a turn is left, right, or straight on.
 */
export function bearing(latA: number, lonA: number, latB: number, lonB: number): number {
  const φ1 = toDeg(latA) * DEG_TO_RAD;
  const φ2 = toDeg(latB) * DEG_TO_RAD;
  const dλ = (toDeg(lonB) - toDeg(lonA)) * DEG_TO_RAD;

  const y = Math.sin(dλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);

  return (Math.atan2(y, x) / DEG_TO_RAD + 360) % 360;
}
