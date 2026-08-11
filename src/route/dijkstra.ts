/**
 * Dijkstra. This is the correctness baseline.
 *
 * It is the plain, boring implementation on purpose. It is nowhere near fast
 * enough to ship. A cross province query on Ontario settles millions of
 * vertices and takes seconds. Its whole job is to be obviously right, so that
 * when contraction hierarchies come back with an answer in under a millisecond
 * there is something to check them against. Everything faster that gets built
 * later has to produce the same cost as this file.
 *
 * The priority queue is a binary heap over typed arrays using lazy deletion.
 * Instead of decrease key, push a new entry and throw away stale pops. Slightly
 * more memory, much simpler code, and on a road network each vertex only gets
 * reinserted a couple of times so it costs almost nothing.
 */

import type { Csr } from '../graph/csr.ts';
import { Heap } from './heap.ts';

export interface RouteResult {
  /** Total cost in the metric searched (seconds for time, metres for distance). */
  cost: number;
  /** Vertices from source to target inclusive. */
  path: Uint32Array;
  /** Edge index in CSR order for each hop; length is path.length - 1. */
  edges: Uint32Array;
  /** How many vertices got settled. This is the work the search actually did. */
  settled: number;
  millis: number;
}

export type Metric = 'time' | 'distance';

/**
 * Shortest path from `source` to `target`.
 * Returns null if the target is unreachable.
 */
export function dijkstra(csr: Csr, source: number, target: number, metric: Metric = 'time'): RouteResult | null {
  const n = csr.vertexCount;
  const weights = metric === 'time' ? csr.time : csr.length;

  const dist = new Float64Array(n).fill(Infinity);
  const prevVertex = new Int32Array(n).fill(-1);
  const prevEdge = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);

  const heap = new Heap(1 << 16);
  const started = performance.now();

  dist[source] = 0;
  heap.push(0, source);
  let settled = 0;

  while (heap.size > 0) {
    const u = heap.pop();
    const d = heap.poppedCost;

    // Lazy deletion: a stale entry for an already-settled vertex.
    if (done[u]) continue;
    done[u] = 1;
    settled++;

    if (u === target) break;

    for (let e = csr.offset[u]; e < csr.offset[u + 1]; e++) {
      const v = csr.target[e];
      if (done[v]) continue;
      const nd = d + weights[e];
      if (nd < dist[v]) {
        dist[v] = nd;
        prevVertex[v] = u;
        prevEdge[v] = e;
        heap.push(nd, v);
      }
    }
  }

  if (!done[target]) return null;

  // Walk predecessors backwards, then reverse.
  const revPath: number[] = [];
  const revEdges: number[] = [];
  for (let v = target; v !== -1; v = prevVertex[v]) {
    revPath.push(v);
    if (prevEdge[v] !== -1) revEdges.push(prevEdge[v]);
    if (v === source) break;
  }
  revPath.reverse();
  revEdges.reverse();

  return {
    cost: dist[target],
    path: Uint32Array.from(revPath),
    edges: Uint32Array.from(revEdges),
    settled,
    millis: performance.now() - started,
  };
}
