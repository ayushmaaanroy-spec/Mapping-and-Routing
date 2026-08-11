/**
 * The routing profile. These are the rules for what a car can drive and how
 * fast.
 *
 * This is the part that stops being an algorithms problem and turns into a data
 * problem. OSM has no idea of a road network. It has polylines with freeform
 * tags typed in by millions of people. The profile is the opinionated layer
 * that reads those tags and answers three things:
 *
 *   1. Can a car drive this at all?
 *   2. Which direction, or both?
 *   3. How fast, so length can become travel time?
 *
 * Number 3 is the one that makes or breaks the router. Cost by distance alone
 * and it will send you down residential side streets to save 200 metres off a
 * highway route. Technically shortest, completely useless.
 */

import type { TagView } from '../pbf/primitive.ts';

export const FORWARD = 1;
export const BACKWARD = 2;
export const BOTH = FORWARD | BACKWARD;

export interface WayInfo {
  /** FORWARD, BACKWARD, or BOTH. */
  direction: number;
  /** Speed in km/h. Used to turn length into seconds. */
  speed: number;
  /** Part of a roundabout. Affects direction and instructions. */
  roundabout: boolean;
}

/**
 * Default speeds in km/h by highway class, tuned for Ontario.
 *
 * The lower classes sit deliberately under the posted limit. Nobody actually
 * drives a residential street posted at 50 at 50, once you count stop signs,
 * parked cars and turns. What matters is that these are sensible relative to
 * each other, not that any single one is exact.
 */
const SPEEDS: Record<string, number> = {
  motorway: 100,
  motorway_link: 60,
  trunk: 85,
  trunk_link: 50,
  primary: 65,
  primary_link: 40,
  secondary: 55,
  secondary_link: 40,
  tertiary: 45,
  tertiary_link: 35,
  unclassified: 40,
  residential: 30,
  living_street: 10,
  service: 15,
  road: 30,
  track: 15,
};

/**
 * Tag values that block access. "no" and "private" are the common ones.
 * "customers" and "delivery" are really conditional, but I treat them as closed
 * rather than route a stranger through someone's loading dock.
 */
const BLOCKED_ACCESS = new Set(['no', 'private', 'customers', 'delivery', 'agricultural', 'forestry']);

/** Values that override a blanket access denial. */
const ALLOWED_ACCESS = new Set(['yes', 'permissive', 'designated', 'destination']);

const ONEWAY_FORWARD = new Set(['yes', 'true', '1']);
const ONEWAY_BACKWARD = new Set(['-1', 'reverse']);
const ONEWAY_NONE = new Set(['no', 'false', '0']);

/**
 * Turn a maxspeed tag into km/h.
 *
 * Handles bare numbers ("50"), explicit units ("30 mph", "80 km/h"), and the
 * walk form. Returns null when the value makes no sense, which happens more
 * than you would think. maxspeed=signals and maxspeed=variable are both real
 * tags in the wild, and falling back to the class default is the right move.
 */
export function parseMaxspeed(raw: string | undefined): number | null {
  if (!raw) return null;

  const value = raw.trim().toLowerCase();
  if (value === 'none') return 130; // German autobahn convention
  if (value === 'walk') return 7;

  const match = /^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|kph)?$/.exec(value);
  if (!match) return null;

  const n = parseFloat(match[1]);
  if (!Number.isFinite(n) || n <= 0) return null;

  return match[2] === 'mph' ? n * 1.609344 : n;
}

/**
 * Work out whether a way is drivable and how.
 * Returns null if it should not be in the car graph at all.
 */
export function evaluateWay(tags: TagView): WayInfo | null {
  const highway = tags.get('highway');
  if (!highway) return null;

  // Mapped as a polygon, like a pedestrian plaza or a parking area. The
  // geometry is an outline, not a centreline, so routing over it is nonsense.
  if (tags.get('area') === 'yes') return null;

  const base = SPEEDS[highway];
  if (base === undefined) return null; // footway, cycleway, steps, path, etc

  // Construction and proposed roads carry the class they will eventually be,
  // so without this they slip past the check above.
  if (highway === 'construction' || highway === 'proposed') return null;

  // Access. A specific motor vehicle permission beats the general access tag,
  // so check specific first.
  const motorcar = tags.get('motorcar');
  const motorVehicle = tags.get('motor_vehicle');
  const access = tags.get('access');

  const specific = motorcar ?? motorVehicle;
  if (specific !== undefined) {
    if (BLOCKED_ACCESS.has(specific)) return null;
  } else if (access !== undefined && BLOCKED_ACCESS.has(access) && !ALLOWED_ACCESS.has(access)) {
    return null;
  }

  // Barriers usually sit on a node, but occasionally they end up on the way.
  if (tags.get('barrier') === 'gate' && access === undefined && highway === 'track') return null;

  const speed = parseMaxspeed(tags.get('maxspeed')) ?? base;

  // Direction. A roundabout is one way even when nobody tagged it that way, and
  // that assumption matters. Treat roundabouts as bidirectional and the router
  // will happily send you around them backwards.
  const junction = tags.get('junction');
  const roundabout = junction === 'roundabout' || junction === 'circular';

  let direction = BOTH;
  const oneway = tags.get('oneway');

  if (oneway !== undefined) {
    if (ONEWAY_FORWARD.has(oneway)) direction = FORWARD;
    else if (ONEWAY_BACKWARD.has(oneway)) direction = BACKWARD;
    else if (ONEWAY_NONE.has(oneway)) direction = BOTH;
  } else if (roundabout || highway === 'motorway' || highway === 'motorway_link') {
    // Motorway carriageways get mapped as separate one way ways. The tag often
    // gets left off because mappers treat it as obvious.
    direction = FORWARD;
  }

  // Note that an explicit oneway=no overrides the roundabout assumption, which
  // the branch order above already handles.

  return {
    direction,
    // Clamp to something a car could actually do. Bad maxspeed values exist.
    speed: Math.max(5, Math.min(speed, 140)),
    roundabout,
  };
}

/** Highway classes by importance. Used to rank contraction order. */
export const CLASS_RANK: Record<string, number> = {
  motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4,
  unclassified: 5, residential: 6, living_street: 7, service: 8, track: 9, road: 5,
  motorway_link: 0, trunk_link: 1, primary_link: 2, secondary_link: 3, tertiary_link: 4,
};
