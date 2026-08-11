/**
 * The edge expanded graph, sometimes called a line graph.
 *
 * The road graph puts junctions at the vertices, which cannot express a turn
 * restriction. "No left from King onto Main" is a fact about a pair of roads,
 * and a vertex has no memory of how you arrived at it. edge_dijkstra.ts gets
 * around that by making the search state an edge, but contraction works on
 * vertices, so a hierarchy built over the road graph bakes in shortcuts through
 * turns that are illegal.
 *
 * The fix is to change the graph, not the algorithm. Here every directed road
 * edge becomes a vertex and every legal turn becomes an edge. A restriction
 * stops being a rule the search has to check and simply becomes a turn that
 * does not exist. Contraction needs to know nothing special, and a shortcut can
 * only ever be built out of legal moves.
 *
 * The price is size. Ontario's 3.19M directed edges turn into 3.19M vertices
 * with roughly 7M turns between them. Traversing a turn from e to f costs the
 * weight of f, so a path total is still just the sum of the road edges on it.
 */

import type { Csr } from './csr.ts';
import type { TurnTable } from './restrictions.ts';
import type { SearchGraph } from '../route/ch.ts';
import type { Metric } from '../route/dijkstra.ts';

export interface ExpandedGraph extends SearchGraph {
  /**
   * The road edge that turn j leads into. Same array as target, just named for
   * what it means when rebuilding a path.
   */
  roadEdgeOf: Uint32Array;
  turnCount: number;
  bannedTurns: number;
  seconds: number;
}

/**
 * Build the expanded graph.
 *
 * Two passes for the same reason the road extractor uses them: we must know
 * each vertex's out-degree before we can lay out a CSR, and counting is far
 * cheaper than growing.
 */
export function expand(csr: Csr, turns: TurnTable | null, metric: Metric = 'time'): ExpandedGraph {
  const started = performance.now();
  const n = csr.edgeCount;              // vertices here == road edges
  const w = metric === 'time' ? csr.time : csr.length;

  const offset = new Uint32Array(n + 1);
  let banned = 0;

  // Pass 1: count legal turns out of each road edge.
  for (let e = 0; e < n; e++) {
    const head = csr.target[e];
    let count = 0;
    for (let f = csr.offset[head]; f < csr.offset[head + 1]; f++) {
      if (turns !== null && turns.isBanned(e, f)) { banned++; continue; }
      count++;
    }
    offset[e + 1] = count;
  }
  for (let i = 0; i < n; i++) offset[i + 1] += offset[i];

  const m = offset[n];
  const target = new Uint32Array(m);
  const weight = new Float32Array(m);

  // Pass 2: fill. The weight of a turn is the cost of the road edge it enters,
  // so summing turn weights along a path yields the travel cost of the roads.
  let p = 0;
  for (let e = 0; e < n; e++) {
    const head = csr.target[e];
    for (let f = csr.offset[head]; f < csr.offset[head + 1]; f++) {
      if (turns !== null && turns.isBanned(e, f)) continue;
      target[p] = f;
      weight[p] = w[f];
      p++;
    }
  }

  return {
    vertexCount: n,
    offset,
    target,
    weight,
    roadEdgeOf: target,
    turnCount: m,
    bannedTurns: banned,
    seconds: (performance.now() - started) / 1000,
  };
}

/**
 * Road edges leaving `vertex`, with the cost of entering each.
 * These seed the forward search in the expanded graph.
 */
export function departures(csr: Csr, vertex: number, metric: Metric = 'time'): {
  nodes: Uint32Array; costs: Float64Array;
} {
  const w = metric === 'time' ? csr.time : csr.length;
  const start = csr.offset[vertex];
  const end = csr.offset[vertex + 1];
  const nodes = new Uint32Array(end - start);
  const costs = new Float64Array(end - start);
  for (let i = start; i < end; i++) {
    nodes[i - start] = i;
    costs[i - start] = w[i];
  }
  return { nodes, costs };
}

/**
 * Road edges arriving at `vertex`, at zero extra cost.
 * These seed the backward search; their own weight was already paid when the
 * forward search entered them.
 */
export function arrivals(turns: TurnTable, vertex: number): {
  nodes: Uint32Array; costs: Float64Array;
} {
  const start = turns.inOffset[vertex];
  const end = turns.inOffset[vertex + 1];
  const nodes = new Uint32Array(end - start);
  const costs = new Float64Array(end - start);
  for (let i = start; i < end; i++) nodes[i - start] = turns.inEdge[i];
  return { nodes, costs };
}
