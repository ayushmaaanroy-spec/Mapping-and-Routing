/**
 * Map OSM turn restrictions onto graph edges.
 *
 * A restriction shows up as three OSM ids: from way, via node, to way. What I
 * need instead is a set of banned (incoming edge, outgoing edge) pairs. The
 * mapping is not one to one. The extractor cut each OSM way into many edges, so
 * "the from way arriving at this junction" could be several edges, and only the
 * ones actually touching the via node count.
 *
 * There are two forms and they behave very differently:
 *
 *   no_*    bans one specific turn.
 *   only_*  bans every turn except one. A single only_straight_on at a four way
 *           junction bans three turns, so these expand instead of translating.
 *
 * U turns get handled here too. OSM almost never tags them, since they are
 * illegal by default in most places. A router that does not ban them will
 * happily flip around mid road to save thirty seconds.
 */

import type { Csr } from './csr.ts';
import type { RawRestriction } from './extract.ts';
import { IdMap } from '../util/idmap.ts';

/**
 * Bit width for packing an (in edge, out edge) pair into a single number key.
 * 23 bits covers 8.3M edges, well above Ontario's 3.2M, and the packed key
 * stays under 2^46, so it is still exact as a double.
 */
const EDGE_BITS = 23;
const EDGE_LIMIT = 1 << EDGE_BITS;

export interface RestrictionStats {
  total: number;
  applied: number;
  unresolved: number;
  bannedPairs: number;
  uTurnsBanned: number;
}

export class TurnTable {
  /** Set of banned (inEdge, outEdge) pairs, packed into a single key. */
  private banned: IdMap;
  /** Reverse adjacency: in-edges per vertex, needed to find "arriving" edges. */
  inOffset: Uint32Array;
  inEdge: Uint32Array;
  stats: RestrictionStats;

  constructor(csr: Csr, raw: RawRestriction[], banUTurns = true) {
    if (csr.edgeCount >= EDGE_LIMIT) {
      throw new Error(`edge count ${csr.edgeCount} exceeds packing limit ${EDGE_LIMIT}`);
    }

    // --- reverse adjacency, by the same counting sort as the forward CSR ---
    const v = csr.vertexCount;
    const e = csr.edgeCount;
    const inOffset = new Uint32Array(v + 1);
    for (let i = 0; i < e; i++) inOffset[csr.target[i] + 1]++;
    for (let i = 0; i < v; i++) inOffset[i + 1] += inOffset[i];

    const cursor = inOffset.slice(0, v);
    const inEdge = new Uint32Array(e);
    for (let i = 0; i < e; i++) inEdge[cursor[csr.target[i]]++] = i;

    this.inOffset = inOffset;
    this.inEdge = inEdge;

    // --- map OSM node id -> vertex, to locate each restriction's junction ---
    const vertexOf = new IdMap(Math.max(1024, v * 2));
    for (let i = 0; i < v; i++) vertexOf.set(csr.osmId[i], i);

    const sourceOf = csr.source;
    const banned = new IdMap(1 << 16);
    let applied = 0;
    let unresolved = 0;
    let uTurnsBanned = 0;

    const ban = (inE: number, outE: number) => {
      // +1 because IdMap reserves key 0 as its empty-slot sentinel.
      banned.set(inE * EDGE_LIMIT + outE + 1, 1);
    };

    for (const r of raw) {
      const via = vertexOf.get(r.viaNode);
      if (via === -1) { unresolved++; continue; }

      // Candidate in-edges: arrive at `via` and came from the `from` way.
      const ins: number[] = [];
      for (let i = inOffset[via]; i < inOffset[via + 1]; i++) {
        const edge = inEdge[i];
        if (csr.way[edge] === r.fromWay) ins.push(edge);
      }

      // Candidate out-edges: leave `via`.
      const outsAll: number[] = [];
      const outsTo: number[] = [];
      for (let i = csr.offset[via]; i < csr.offset[via + 1]; i++) {
        outsAll.push(i);
        if (csr.way[i] === r.toWay) outsTo.push(i);
      }

      if (ins.length === 0 || outsTo.length === 0) { unresolved++; continue; }

      const isOnly = r.kind.startsWith('only_');

      for (const inE of ins) {
        if (isOnly) {
          // Ban every departure except the mandated one. The edge that simply
          // reverses the approach is left alone; the U-turn pass owns that.
          for (const outE of outsAll) {
            if (outsTo.includes(outE)) continue;
            ban(inE, outE);
          }
        } else {
          for (const outE of outsTo) ban(inE, outE);
        }
      }
      applied++;
    }

    // --- U-turns ---
    // The reversal of edge e is the out-edge of e's head that returns to e's
    // tail along the same OSM way. Banned unless the junction is a dead end,
    // where turning around is the only legal move.
    if (banUTurns) {
      for (let inE = 0; inE < e; inE++) {
        const head = csr.target[inE];
        const tail = sourceOf[inE];
        const outStart = csr.offset[head];
        const outEnd = csr.offset[head + 1];
        if (outEnd - outStart <= 1) continue; // dead end: allow the turnaround

        for (let outE = outStart; outE < outEnd; outE++) {
          if (csr.target[outE] === tail && csr.way[outE] === csr.way[inE]) {
            ban(inE, outE);
            uTurnsBanned++;
          }
        }
      }
    }

    this.banned = banned;
    this.stats = {
      total: raw.length,
      applied,
      unresolved,
      bannedPairs: banned.size,
      uTurnsBanned,
    };
  }

  /** True if travelling `inEdge` then `outEdge` is prohibited. */
  isBanned(inEdge: number, outEdge: number): boolean {
    return this.banned.get(inEdge * EDGE_LIMIT + outEdge + 1) !== -1;
  }

  get bytes(): number {
    return this.banned.bytes + this.inOffset.byteLength + this.inEdge.byteLength;
  }
}
