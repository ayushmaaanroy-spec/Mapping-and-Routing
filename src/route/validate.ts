/**
 * Randomised comparison harness.
 *
 * Two jobs. First, prove the turn table actually changes routes. It is easy to
 * build a restriction set that resolves cleanly and then never gets used, and
 * a single hand-picked route cannot tell the difference. Second, and more
 * importantly later, act as the oracle for contraction hierarchies: any fast
 * query must return the same cost as the slow search on every sampled pair,
 * or the speedup is worthless.
 */

import type { Csr } from '../graph/csr.ts';
import type { TurnTable } from '../graph/restrictions.ts';
import { haversine } from '../util/geo.ts';
import { edgeDijkstra } from './edge_dijkstra.ts';
import type { Metric } from './dijkstra.ts';

/** Deterministic PRNG so a surprising result can be reproduced exactly. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PairSample {
  source: number;
  target: number;
  km: number;
}

/**
 * Sample vertex pairs separated by roughly `minKm`..`maxKm`.
 *
 * Rejection sampling: pick a source, then draw candidates until one lands in
 * the band. Rural sources can exhaust their budget, so each source gets a
 * bounded number of attempts before we move on rather than looping forever.
 */
export function samplePairs(
  csr: Csr,
  count: number,
  minKm: number,
  maxKm: number,
  seed = 1,
): PairSample[] {
  const rnd = mulberry32(seed);
  const n = csr.vertexCount;
  const out: PairSample[] = [];
  let guard = 0;

  while (out.length < count && guard < count * 400) {
    guard++;
    const s = Math.floor(rnd() * n);
    const t = Math.floor(rnd() * n);
    if (s === t) continue;
    const km = haversine(csr.lat[s], csr.lon[s], csr.lat[t], csr.lon[t]) / 1000;
    if (km < minKm || km > maxKm) continue;
    out.push({ source: s, target: t, km });
  }

  return out;
}

export interface CompareResult {
  pairs: number;
  routed: number;
  unreachable: number;
  changed: number;
  maxDeltaPct: number;
  meanDeltaPct: number;
  restrictedMs: number;
  freeMs: number;
}

/** Route each pair with and without turn restrictions and diff the costs. */
export function compareRestrictions(
  csr: Csr,
  turns: TurnTable,
  pairs: PairSample[],
  metric: Metric = 'time',
): CompareResult {
  let routed = 0;
  let unreachable = 0;
  let changed = 0;
  let maxDeltaPct = 0;
  let sumDeltaPct = 0;
  let restrictedMs = 0;
  let freeMs = 0;

  for (const p of pairs) {
    const withT = edgeDijkstra(csr, p.source, p.target, metric, turns);
    const without = edgeDijkstra(csr, p.source, p.target, metric, null);

    if (!withT || !without) { unreachable++; continue; }
    routed++;
    restrictedMs += withT.millis;
    freeMs += without.millis;

    // Restrictions can only ever make a route worse or leave it alone.
    const delta = withT.cost - without.cost;
    const pct = without.cost > 0 ? (100 * delta) / without.cost : 0;

    // Float32 edge weights mean tiny differences are noise, not routing changes.
    if (Math.abs(delta) > 1e-3) {
      changed++;
      sumDeltaPct += pct;
      if (pct > maxDeltaPct) maxDeltaPct = pct;
    }
  }

  return {
    pairs: pairs.length,
    routed,
    unreachable,
    changed,
    maxDeltaPct,
    meanDeltaPct: changed > 0 ? sumDeltaPct / changed : 0,
    restrictedMs,
    freeMs,
  };
}
