/**
 * Turn-by-turn instruction generation.
 *
 * A path is a list of edges; a set of directions is a list of *decisions*. The
 * gap between them is larger than it looks. Driving 40 km down Highway 401
 * crosses hundreds of edges and dozens of vertices, and every one of them is a
 * non-event. Conversely a single vertex can be the difference between "continue
 * straight" and "take the ramp".
 *
 * So we collapse consecutive edges that share a road name into one step, and
 * emit an instruction only where the name changes or the geometry turns
 * sharply enough to be worth mentioning. The angle comes from the compass
 * bearing either side of the junction, which is why bearing() is in geo.ts.
 */

import type { Csr } from '../graph/csr.ts';
import { bearing } from '../util/geo.ts';

export type Modifier =
  | 'straight' | 'slight left' | 'left' | 'sharp left'
  | 'slight right' | 'right' | 'sharp right' | 'uturn';

export type ManeuverType = 'depart' | 'turn' | 'continue' | 'roundabout' | 'arrive';

export interface Maneuver {
  type: ManeuverType;
  modifier: Modifier | null;
  /** Road being joined. Empty string for unnamed roads. */
  name: string;
  /** Distance travelled *along this step*, in metres. */
  metres: number;
  seconds: number;
  /** Turn angle in degrees, negative left, positive right. */
  angle: number;
  /** Exit number, for roundabouts. */
  exit?: number;
}

/**
 * Classify a turn by its angle.
 *
 * The 20-degree straight band is wider than it may seem necessary because real
 * roads bend. A gentle curve on a highway can register 15 degrees at a
 * junction, and calling that "turn right" produces the kind of directions that
 * make people stop trusting the app.
 */
function classify(angle: number): Modifier {
  const a = Math.abs(angle);
  if (a < 20) return 'straight';
  if (a < 45) return angle < 0 ? 'slight left' : 'slight right';
  if (a < 120) return angle < 0 ? 'left' : 'right';
  if (a < 160) return angle < 0 ? 'sharp left' : 'sharp right';
  return 'uturn';
}

/** Signed difference between two bearings, in (-180, 180]. */
function angleBetween(from: number, to: number): number {
  let d = to - from;
  while (d > 180) d -= 360;
  while (d <= -180) d += 360;
  return d;
}

function edgeBearing(csr: Csr, edge: number): number {
  const a = csr.source[edge];
  const b = csr.target[edge];
  return bearing(csr.lat[a], csr.lon[a], csr.lat[b], csr.lon[b]);
}

/**
 * Build directions for a path given as original Csr edge indices.
 */
export function buildInstructions(csr: Csr, edges: ArrayLike<number>): Maneuver[] {
  const out: Maneuver[] = [];
  if (edges.length === 0) return out;

  const nameOf = (e: number) => csr.names[csr.name[e]] ?? '';
  const isRoundabout = (e: number) => (csr.flags[e] & 1) !== 0;

  let stepMetres = 0;
  let stepSeconds = 0;

  /**
   * Distance is credited to the maneuver it *follows*, not the one it precedes.
   * "Turn left onto King (2 km)" has to mean two kilometres spent on King, so
   * whatever accumulated since the last instruction closes out that
   * instruction before the new one opens.
   */
  const push = (type: ManeuverType, modifier: Modifier | null, name: string, angle: number, exit?: number) => {
    if (out.length > 0) {
      const prev = out[out.length - 1];
      prev.metres = stepMetres;
      prev.seconds = stepSeconds;
    }
    stepMetres = 0;
    stepSeconds = 0;
    const m: Maneuver = { type, modifier, name, metres: 0, seconds: 0, angle };
    if (exit !== undefined) m.exit = exit;
    out.push(m);
  };

  push('depart', null, nameOf(edges[0]), 0);

  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    stepMetres += csr.length[e];
    stepSeconds += csr.time[e];

    const next = i + 1 < edges.length ? edges[i + 1] : -1;
    if (next === -1) break;

    // A roundabout is a run of edges flagged as circular. Collapse the whole
    // run into one instruction and count how many exits we pass, because
    // "take the third exit" is the only useful phrasing.
    if (isRoundabout(next) && !isRoundabout(e)) {
      let j = i + 1;
      let exits = 0;
      while (j < edges.length && isRoundabout(edges[j])) {
        stepMetres += csr.length[edges[j]];
        stepSeconds += csr.time[edges[j]];
        // Every junction on the circle with somewhere else to go is an exit.
        const v = csr.target[edges[j]];
        if (csr.offset[v + 1] - csr.offset[v] > 1) exits++;
        j++;
      }
      const leaveName = j < edges.length ? nameOf(edges[j]) : '';
      push('roundabout', null, leaveName, 0, Math.max(1, exits));
      i = j - 1;
      continue;
    }

    const nameNow = nameOf(e);
    const nameNext = nameOf(next);
    const angle = angleBetween(edgeBearing(csr, e), edgeBearing(csr, next));
    const modifier = classify(angle);

    // Emit only where a driver has to do something: the road name changes, or
    // the road itself bends hard enough that following it is a decision.
    const nameChanged = nameNow !== nameNext;
    const sharp = modifier !== 'straight';

    if (!nameChanged && !sharp) continue;
    // Staying on the same road through a gentle curve is not an instruction.
    if (!nameChanged && (modifier === 'slight left' || modifier === 'slight right')) continue;

    push(nameChanged && !sharp ? 'continue' : 'turn', modifier, nameNext, angle);
  }

  push('arrive', null, nameOf(edges[edges.length - 1]), 0);
  return out;
}

function metres(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 10) * 10} m`;
}

/** Render maneuvers as the lines a navigation app would show. */
export function formatInstructions(list: Maneuver[]): string[] {
  return list.map((m) => {
    const road = m.name || 'unnamed road';
    const dist = m.metres > 0 ? `  (${metres(m.metres)})` : '';

    switch (m.type) {
      case 'depart':
        return `Head out on ${road}`;
      case 'arrive':
        return `Arrive at your destination${dist}`;
      case 'roundabout':
        return `At the roundabout, take exit ${m.exit} onto ${road}${dist}`;
      case 'continue':
        return `Continue onto ${road}${dist}`;
      case 'turn':
      default:
        if (m.modifier === 'uturn') return `Make a U-turn onto ${road}${dist}`;
        if (m.modifier === 'straight') return `Continue onto ${road}${dist}`;
        return `Turn ${m.modifier} onto ${road}${dist}`;
    }
  });
}
