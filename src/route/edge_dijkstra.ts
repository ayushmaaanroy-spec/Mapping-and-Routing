/**
 * Shortest path that respects turn restrictions.
 *
 * Plain Dijkstra labels vertices, which quietly assumes the best way to reach a
 * junction has nothing to do with how you got there. Turn restrictions break
 * that. Arriving on the wrong approach can make the turn you need illegal, so a
 * cheaper arrival can actually be the worse one.
 *
 * The fix is to label edges instead. The search state becomes "I have just
 * driven edge e", and expanding it means looking at every out edge of e's head
 * that the turn table allows. That puts optimal substructure back, because the
 * state now carries the approach direction that legality depends on.
 *
 * Same idea as building the edge expanded graph, but done on the fly. The 7.6M
 * turn edges Ontario would need never get materialised, they just get
 * enumerated during expansion. Cost is one Float64 and one Int32 per directed
 * edge, about 38 MB for a province.
 */

import type { Csr } from '../graph/csr.ts';
import type { TurnTable } from '../graph/restrictions.ts';
import { Heap } from './heap.ts';
import type { Metric, RouteResult } from './dijkstra.ts';

/**
 * Shortest path from `source` to `target` honouring turn restrictions.
 * Pass `turns = null` to search without them, which is useful for measuring
 * exactly how much difference the restrictions make.
 */
export function edgeDijkstra(
  csr: Csr,
  source: number,
  target: number,
  metric: Metric = 'time',
  turns: TurnTable | null = null,
): RouteResult | null {
  const e = csr.edgeCount;
  const weights = metric === 'time' ? csr.time : csr.length;

  const started = performance.now();

  if (source === target) {
    return { cost: 0, path: Uint32Array.of(source), edges: new Uint32Array(0), settled: 0, millis: 0 };
  }

  const dist = new Float64Array(e).fill(Infinity);
  const prev = new Int32Array(e).fill(-1);
  const done = new Uint8Array(e);

  const heap = new Heap(1 << 16);

  // Seed with every edge leaving the source. There is no arriving edge yet, so
  // no turn is being made and nothing can be restricted.
  for (let i = csr.offset[source]; i < csr.offset[source + 1]; i++) {
    dist[i] = weights[i];
    heap.push(dist[i], i);
  }

  let settled = 0;
  let finalEdge = -1;

  while (heap.size > 0) {
    const cur = heap.pop();
    const d = heap.poppedCost;

    if (done[cur]) continue; // stale entry
    done[cur] = 1;
    settled++;

    const head = csr.target[cur];
    if (head === target) { finalEdge = cur; break; }

    for (let next = csr.offset[head]; next < csr.offset[head + 1]; next++) {
      if (done[next]) continue;
      if (turns !== null && turns.isBanned(cur, next)) continue;

      const nd = d + weights[next];
      if (nd < dist[next]) {
        dist[next] = nd;
        prev[next] = cur;
        heap.push(nd, next);
      }
    }
  }

  if (finalEdge === -1) return null;

  // Walk the edge chain backwards.
  const revEdges: number[] = [];
  for (let cur = finalEdge; cur !== -1; cur = prev[cur]) revEdges.push(cur);
  revEdges.reverse();

  // Vertices are the source followed by each edge's head.
  const path = new Uint32Array(revEdges.length + 1);
  path[0] = source;
  for (let i = 0; i < revEdges.length; i++) path[i + 1] = csr.target[revEdges[i]];

  return {
    cost: dist[finalEdge],
    path,
    edges: Uint32Array.from(revEdges),
    settled,
    millis: performance.now() - started,
  };
}
