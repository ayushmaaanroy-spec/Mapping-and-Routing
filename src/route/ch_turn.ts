/**
 * Turn-aware routing: CH queries over the edge-expanded graph.
 *
 * The contracted hierarchy here is built from turns, not junctions, so its
 * answers already respect restrictions. What is left is translation at the
 * boundaries: callers speak in junctions ("route from vertex 412 to vertex
 * 9981") while the hierarchy speaks in road edges. A journey out of a junction
 * may begin on any road leaving it, so the search is seeded with all of them.
 */

import type { Csr } from '../graph/csr.ts';
import type { TurnTable } from '../graph/restrictions.ts';
import type { ExpandedGraph } from '../graph/expanded.ts';
import { departures, arrivals } from '../graph/expanded.ts';
import type { ContractedGraph } from './ch.ts';
import { ChQuery } from './ch.ts';
import type { Metric } from './dijkstra.ts';

export interface TurnRoute {
  cost: number;
  /** Road edge indices (into the Csr), in travel order. */
  edges: number[];
  settled: number;
  millis: number;
}

export class TurnAwareRouter {
  private csr: Csr;
  private turns: TurnTable;
  private expanded: ExpandedGraph;
  private engine: ChQuery;
  private metric: Metric;

  constructor(csr: Csr, turns: TurnTable, expanded: ExpandedGraph, ch: ContractedGraph, metric: Metric = 'time') {
    this.csr = csr;
    this.turns = turns;
    this.expanded = expanded;
    this.engine = new ChQuery(ch);
    this.metric = metric;
  }

  route(source: number, target: number): TurnRoute | null {
    const started = performance.now();
    if (source === target) return { cost: 0, edges: [], settled: 0, millis: 0 };

    const from = departures(this.csr, source, this.metric);
    const to = arrivals(this.turns, target);
    if (from.nodes.length === 0 || to.nodes.length === 0) return null;

    const r = this.engine.runMulti(from.nodes, from.costs, to.nodes, to.costs);
    if (!r) return null;

    // The forward search starts *on* a road edge, so that first edge is part
    // of the path but is not represented by any turn. Every turn after it
    // names the road edge it enters.
    const edges: number[] = [r.startNode];
    for (const t of r.edges) edges.push(this.expanded.roadEdgeOf[t]);

    return { cost: r.cost, edges, settled: r.settled, millis: performance.now() - started };
  }
}
