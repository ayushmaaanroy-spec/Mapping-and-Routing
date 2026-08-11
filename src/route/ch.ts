/**
 * Contraction hierarchies.
 *
 * Dijkstra settles 43% of Ontario to answer one query because it has no idea a
 * Windsor to Toronto trip is going to use the 401. It works out the structure
 * of the road network from scratch every single time. CH works that out once,
 * up front.
 *
 * How it works: keep removing the least important vertex from the graph. When
 * v goes, every shortest path that used to run through v still has to work, so
 * for each pair of neighbours u to v to w, check whether some other route from
 * u to w is already at least as short. If there is one (a witness) then v was
 * not needed for that pair and nothing gets added. If there is not, add a
 * shortcut edge u to w carrying the combined weight.
 *
 * Do that for every vertex and you end up with an ordering, plus a set of
 * shortcuts that guarantee something useful: between any two vertices there is
 * a shortest path that only ever goes up the ordering and then only ever comes
 * back down. So a query becomes two small searches, each climbing the
 * hierarchy, meeting somewhere in the middle, never touching the millions of
 * residential streets in between.
 *
 * Picking the order is the whole game. Contract a busy motorway junction early
 * and you get a blizzard of shortcuts. Contract dead end driveways first and
 * you get almost none. So each vertex gets scored by how much mess contracting
 * it would make, the scores go in a priority queue, and since contracting one
 * vertex changes its neighbours' scores, the minimum gets rechecked lazily
 * before anything is committed.
 */

import type { Csr } from '../graph/csr.ts';
import { Vec, u32, i32, f64, u8 } from '../util/vec.ts';
import { Heap } from './heap.ts';
import type { Metric } from './dijkstra.ts';

/**
 * The minimum a graph must expose to be contracted.
 *
 * Deliberately narrower than `Csr`: contraction does not care about
 * coordinates, road names, or what a vertex physically represents. Keeping the
 * interface this thin is what lets the same code contract both the road graph
 * (vertices are junctions) and the edge-expanded graph (vertices are directed
 * road edges, edges are legal turns) with no changes.
 */
export interface SearchGraph {
  vertexCount: number;
  offset: Uint32Array;
  target: Uint32Array;
  weight: ArrayLike<number>;
}

/** View a road CSR as a contractible graph under one metric. */
export function roadSearchGraph(csr: Csr, metric: Metric = 'time'): SearchGraph {
  return {
    vertexCount: csr.vertexCount,
    offset: csr.offset,
    target: csr.target,
    weight: metric === 'time' ? csr.time : csr.length,
  };
}

/** Tuning knobs for the witness search. See `contract` for why these exist. */
export interface ChOptions {
  /** Max vertices a witness search may settle before giving up. */
  witnessSettleLimit: number;
  /** Max hops a witness path may take. */
  witnessHopLimit: number;
  log: boolean;
}

const DEFAULTS: ChOptions = {
  witnessSettleLimit: 300,
  witnessHopLimit: 6,
  log: true,
};

export interface ChStats {
  vertices: number;
  originalEdges: number;
  shortcuts: number;
  maxDegree: number;
  seconds: number;
}

/**
 * The contracted graph.
 *
 * Edges live in one flat pool shared by the original edges and the shortcuts
 * added during contraction. `childA`/`childB` record which two edges a
 * shortcut replaced, which makes unpacking a query result back into real road
 * segments a simple recursive walk.
 */
export class ContractedGraph {
  rank: Int32Array;

  // Edge pool.
  eSource: Uint32Array;
  eTarget: Uint32Array;
  eWeight: Float64Array;
  eChildA: Int32Array;   // -1 for an original edge
  eChildB: Int32Array;
  eOrig: Int32Array;     // index into the source Csr, -1 for shortcuts

  // Upward search graph: from a vertex, edges that climb the hierarchy.
  upOffset: Uint32Array;
  upEdge: Uint32Array;

  // Downward search graph, stored reversed so the backward search also climbs.
  downOffset: Uint32Array;
  downEdge: Uint32Array;

  vertexCount: number;
  stats: ChStats;

  constructor(init: {
    rank: Int32Array;
    eSource: Uint32Array; eTarget: Uint32Array; eWeight: Float64Array;
    eChildA: Int32Array; eChildB: Int32Array; eOrig: Int32Array;
    upOffset: Uint32Array; upEdge: Uint32Array;
    downOffset: Uint32Array; downEdge: Uint32Array;
    vertexCount: number; stats: ChStats;
  }) {
    this.rank = init.rank;
    this.eSource = init.eSource;
    this.eTarget = init.eTarget;
    this.eWeight = init.eWeight;
    this.eChildA = init.eChildA;
    this.eChildB = init.eChildB;
    this.eOrig = init.eOrig;
    this.upOffset = init.upOffset;
    this.upEdge = init.upEdge;
    this.downOffset = init.downOffset;
    this.downEdge = init.downEdge;
    this.vertexCount = init.vertexCount;
    this.stats = init.stats;
  }

  get bytes(): number {
    return this.rank.byteLength + this.eSource.byteLength + this.eTarget.byteLength +
      this.eWeight.byteLength + this.eChildA.byteLength + this.eChildB.byteLength +
      this.eOrig.byteLength + this.upOffset.byteLength + this.upEdge.byteLength +
      this.downOffset.byteLength + this.downEdge.byteLength;
  }
}

/**
 * Mutable adjacency used only during preprocessing.
 *
 * A CSR cannot absorb shortcuts, so contraction runs on intrusive linked lists
 * held in typed arrays: each edge stores the index of the next edge out of its
 * source and the next edge into its target. Appending a shortcut is O(1) and
 * costs no allocation, and removing a contracted vertex's edges is just a flag.
 */
class DynGraph {
  source = u32(1 << 20);
  target = u32(1 << 20);
  weight = f64(1 << 20);
  childA = i32(1 << 20);
  childB = i32(1 << 20);
  orig = i32(1 << 20);
  nextOut = i32(1 << 20);
  nextIn = i32(1 << 20);
  alive = u8(1 << 20);

  headOut: Int32Array;
  headIn: Int32Array;

  constructor(n: number) {
    this.headOut = new Int32Array(n).fill(-1);
    this.headIn = new Int32Array(n).fill(-1);
  }

  add(s: number, t: number, w: number, childA: number, childB: number, orig: number): number {
    const e = this.source.push(s);
    this.target.push(t);
    this.weight.push(w);
    this.childA.push(childA);
    this.childB.push(childB);
    this.orig.push(orig);
    this.alive.push(1);
    this.nextOut.push(this.headOut[s]);
    this.nextIn.push(this.headIn[t]);
    this.headOut[s] = e;
    this.headIn[t] = e;
    return e;
  }

  get size(): number { return this.source.length; }
}

export function preprocess(sg: SearchGraph, opts: Partial<ChOptions> = {}): ContractedGraph {
  const o = { ...DEFAULTS, ...opts };
  const n = sg.vertexCount;
  const weights = sg.weight;
  const started = performance.now();
  const say = (m: string) => { if (o.log) process.stderr.write(m); };

  // ---------------------------------------------------------------- setup ---
  const g = new DynGraph(n);
  for (let u = 0; u < n; u++) {
    for (let e = sg.offset[u]; e < sg.offset[u + 1]; e++) {
      g.add(u, sg.target[e], weights[e], -1, -1, e);
    }
  }
  const originalEdges = g.size;

  const contracted = new Uint8Array(n);
  const rank = new Int32Array(n).fill(-1);
  /** How many of a vertex's neighbours are already gone: keeps the order spread out. */
  const contractedNeighbours = new Int32Array(n);
  /** Longest chain of contractions that led here; approximates hierarchy depth. */
  const depth = new Int32Array(n);

  // Scratch space for witness searches. The stamp saves clearing an N sized
  // array every search. A value only counts if its stamp matches the search id.
  const wDist = new Float64Array(n);
  const wStamp = new Int32Array(n).fill(-1);
  const wHops = new Int32Array(n);
  let stampCounter = 0;
  const wHeap = new Heap(1 << 12);

  // Reusable buffers for a vertex's neighbourhood.
  const inEdges: number[] = [];
  const outEdges: number[] = [];

  /**
   * One local Dijkstra from `from`, avoiding `via`, bounded by cost and hops.
   * Marks the stamp/dist of everything it settles so the caller can ask, for
   * each candidate w, "did you reach it for at most this much?".
   */
  const witnessSearch = (from: number, via: number, maxCost: number): number => {
    const stamp = ++stampCounter;
    wHeap.clear();
    wDist[from] = 0;
    wStamp[from] = stamp;
    wHops[from] = 0;
    wHeap.push(0, from);

    let settled = 0;
    while (wHeap.size > 0) {
      const u = wHeap.pop();
      const d = wHeap.poppedCost;
      if (d > maxCost) break;              // everything further is irrelevant
      if (wStamp[u] !== stamp || d > wDist[u]) continue;
      if (++settled > o.witnessSettleLimit) break;
      if (wHops[u] >= o.witnessHopLimit) continue;

      for (let e = g.headOut[u]; e !== -1; e = g.nextOut.get(e)) {
        if (!g.alive.get(e)) continue;
        const v = g.target.get(e);
        if (v === via || contracted[v]) continue;
        const nd = d + g.weight.get(e);
        if (nd > maxCost) continue;
        if (wStamp[v] !== stamp || nd < wDist[v]) {
          wStamp[v] = stamp;
          wDist[v] = nd;
          wHops[v] = wHops[u] + 1;
          wHeap.push(nd, v);
        }
      }
    }
    return stamp;
  };

  /** Collect v's live in/out edges among vertices not yet contracted. */
  const gather = (v: number): void => {
    inEdges.length = 0;
    outEdges.length = 0;
    for (let e = g.headIn[v]; e !== -1; e = g.nextIn.get(e)) {
      if (g.alive.get(e) && !contracted[g.source.get(e)]) inEdges.push(e);
    }
    for (let e = g.headOut[v]; e !== -1; e = g.nextOut.get(e)) {
      if (g.alive.get(e) && !contracted[g.target.get(e)]) outEdges.push(e);
    }
  };

  /**
   * Core routine. When `apply` is false this only counts the shortcuts that
   * contracting v *would* need, which is how we score it without committing.
   */
  const contract = (v: number, apply: boolean): number => {
    gather(v);
    if (inEdges.length === 0 || outEdges.length === 0) {
      if (apply) markRemoved(v);
      return 0;
    }

    // Longest single hop out of v bounds every witness search from a given u.
    let maxOut = 0;
    for (const e of outEdges) {
      const w = g.weight.get(e);
      if (w > maxOut) maxOut = w;
    }

    let added = 0;

    for (const inE of inEdges) {
      const u = g.source.get(inE);
      const inW = g.weight.get(inE);

      // One search per u serves every candidate w.
      const stamp = witnessSearch(u, v, inW + maxOut);

      for (const outE of outEdges) {
        const w = g.target.get(outE);
        if (w === u) continue;                 // would be a U-turn through v
        const total = inW + g.weight.get(outE);

        // A witness at most as long means v is not needed for this pair.
        if (wStamp[w] === stamp && wDist[w] <= total) continue;

        added++;
        if (!apply) continue;

        // Prefer improving an existing u->w edge over adding a parallel one:
        // parallel edges make later neighbourhoods denser and searches slower.
        let existing = -1;
        for (let e = g.headOut[u]; e !== -1; e = g.nextOut.get(e)) {
          if (g.alive.get(e) && g.target.get(e) === w) { existing = e; break; }
        }

        if (existing !== -1) {
          if (g.weight.get(existing) > total) {
            g.weight.set(existing, total);
            g.childA.set(existing, inE);
            g.childB.set(existing, outE);
            g.orig.set(existing, -1);
          }
        } else {
          g.add(u, w, total, inE, outE, -1);
        }
      }
    }

    if (apply) markRemoved(v);
    return added;
  };

  const markRemoved = (v: number): void => {
    for (let e = g.headIn[v]; e !== -1; e = g.nextIn.get(e)) g.alive.set(e, 0);
    for (let e = g.headOut[v]; e !== -1; e = g.nextOut.get(e)) g.alive.set(e, 0);
  };

  /**
   * Vertex priority. Lower means contracted sooner.
   *
   * edgeDifference is the main term: shortcuts created minus edges destroyed,
   * which is a direct measure of how much the graph grows. The other two are
   * tie breakers that keep the order spread out geographically and the
   * hierarchy shallow. That matters more than it sounds. Order purely by edge
   * difference and you get long chains and mediocre query times.
   */
  const priority = (v: number): number => {
    gather(v);
    const degree = inEdges.length + outEdges.length;
    const shortcuts = contract(v, false);
    const edgeDifference = shortcuts * 2 - degree;
    return edgeDifference * 10 + contractedNeighbours[v] * 4 + depth[v];
  };

  // ------------------------------------------------------------ ordering ---
  say('  scoring vertices...');
  const queue = new Heap(n + 1);
  for (let v = 0; v < n; v++) queue.push(priority(v), v);

  say(`\r  contracting ${n.toLocaleString()} vertices...`);

  let order = 0;
  let lazyRechecks = 0;
  let lastReport = performance.now();

  while (queue.size > 0) {
    const v = queue.pop();
    if (contracted[v]) continue;

    // Lazy update: the score was computed before its neighbours changed. If
    // recomputing makes it worse than the new minimum, put it back and take
    // the better one. This keeps the queue correct without eagerly updating
    // every neighbour after every contraction.
    const p = priority(v);
    if (queue.size > 0 && p > queue.peekCost()) {
      queue.push(p, v);
      lazyRechecks++;
      continue;
    }

    // Snapshot the neighbours first: contracting v marks all its edges dead,
    // so gathering afterwards would find nothing to update.
    gather(v);
    const neighbours: number[] = [];
    for (const e of inEdges) neighbours.push(g.source.get(e));
    for (const e of outEdges) neighbours.push(g.target.get(e));

    contract(v, true);
    contracted[v] = 1;
    rank[v] = order++;

    const nextDepth = depth[v] + 1;
    for (const u of neighbours) {
      contractedNeighbours[u]++;
      if (nextDepth > depth[u]) depth[u] = nextDepth;
    }

    if (o.log && performance.now() - lastReport > 1000) {
      lastReport = performance.now();
      const pct = (100 * order / n).toFixed(1);
      say(`\r  contracting ${n.toLocaleString()} vertices... ${pct}%  ` +
          `(+${(g.size - originalEdges).toLocaleString()} shortcuts)   `);
    }
  }

  const shortcuts = g.size - originalEdges;
  say(`\r  contracted ${n.toLocaleString()} vertices, +${shortcuts.toLocaleString()} shortcuts` +
      ` (${lazyRechecks.toLocaleString()} lazy rechecks)          \n`);

  // ------------------------------------------------- build search graphs ---
  // Every edge, original or shortcut, goes into exactly one of the two graphs
  // depending on whether it climbs or descends the ordering.
  say('  building search graphs...');

  const m = g.size;
  const upCount = new Uint32Array(n + 1);
  const downCount = new Uint32Array(n + 1);

  for (let e = 0; e < m; e++) {
    const s = g.source.get(e);
    const t = g.target.get(e);
    if (rank[s] < rank[t]) upCount[s + 1]++;
    else downCount[t + 1]++;   // reversed: backward search climbs from t
  }
  for (let i = 0; i < n; i++) {
    upCount[i + 1] += upCount[i];
    downCount[i + 1] += downCount[i];
  }

  const upEdge = new Uint32Array(upCount[n]);
  const downEdge = new Uint32Array(downCount[n]);
  const upCursor = upCount.slice(0, n);
  const downCursor = downCount.slice(0, n);

  for (let e = 0; e < m; e++) {
    const s = g.source.get(e);
    const t = g.target.get(e);
    if (rank[s] < rank[t]) upEdge[upCursor[s]++] = e;
    else downEdge[downCursor[t]++] = e;
  }

  let maxDegree = 0;
  for (let v = 0; v < n; v++) {
    const d = (upCount[v + 1] - upCount[v]) + (downCount[v + 1] - downCount[v]);
    if (d > maxDegree) maxDegree = d;
  }

  const seconds = (performance.now() - started) / 1000;
  say(`\r  search graphs built (max degree ${maxDegree})            \n`);

  return new ContractedGraph({
    rank,
    eSource: g.source.trim(),
    eTarget: g.target.trim(),
    eWeight: g.weight.trim(),
    eChildA: g.childA.trim(),
    eChildB: g.childB.trim(),
    eOrig: g.orig.trim(),
    upOffset: upCount,
    upEdge,
    downOffset: downCount,
    downEdge,
    vertexCount: n,
    stats: { vertices: n, originalEdges, shortcuts, maxDegree, seconds },
  });
}

export interface ChResult {
  cost: number;
  /** Indices into the contracted graph's source `SearchGraph`, in travel order. */
  edges: number[];
  settled: number;
  millis: number;
  /** Which seed the forward search actually started from (multi-source). */
  startNode: number;
  /** Which seed the backward search actually started from (multi-target). */
  endNode: number;
}

/**
 * Bidirectional search over the hierarchy.
 *
 * Both directions only ever follow edges that climb the ordering, so each
 * search stays inside a small neighbourhood near the top of the hierarchy
 * rather than fanning out across the province. They meet at some vertex, and
 * the answer is the best sum over all vertices settled by both.
 *
 * State lives on the class instead of inside the function. A CH query settles a
 * few hundred vertices out of millions, so allocating and zeroing N sized
 * arrays every query would cost far more than the search itself. Instead each
 * query bumps a counter, and a slot only counts as set when its stamp matches.
 * That makes clearing free.
 */
export class ChQuery {
  private ch: ContractedGraph;
  private distF: Float64Array;
  private distB: Float64Array;
  private seenF: Int32Array;
  private seenB: Int32Array;
  private doneF: Int32Array;
  private doneB: Int32Array;
  private parentF: Int32Array;
  private parentB: Int32Array;
  private heapF = new Heap(1 << 12);
  private heapB = new Heap(1 << 12);
  private stamp = 0;

  constructor(ch: ContractedGraph) {
    const n = ch.vertexCount;
    this.ch = ch;
    this.distF = new Float64Array(n);
    this.distB = new Float64Array(n);
    this.seenF = new Int32Array(n).fill(-1);
    this.seenB = new Int32Array(n).fill(-1);
    this.doneF = new Int32Array(n).fill(-1);
    this.doneB = new Int32Array(n).fill(-1);
    this.parentF = new Int32Array(n);
    this.parentB = new Int32Array(n);
  }

  run(source: number, target: number): ChResult | null {
    if (source === target) {
      return { cost: 0, edges: [], settled: 0, millis: 0, startNode: source, endNode: target };
    }
    return this.runMulti([source], [0], [target], [0]);
  }

  /**
   * Search from any of several seeds to any of several goals.
   *
   * The edge-expanded graph needs this: a journey from junction `s` may leave
   * on any of s's outgoing roads, and each of those is a separate vertex over
   * there. Seeding them all at their entry cost lets one search consider every
   * departure at once, rather than running a query per outgoing road.
   */
  runMulti(
    sources: ArrayLike<number>, sourceCosts: ArrayLike<number>,
    targets: ArrayLike<number>, targetCosts: ArrayLike<number>,
  ): ChResult | null {
    const started = performance.now();
    const ch = this.ch;

    if (sources.length === 0 || targets.length === 0) return null;

    const s = ++this.stamp;
    const { distF, distB, seenF, seenB, doneF, doneB, parentF, parentB, heapF, heapB } = this;

    heapF.clear();
    heapB.clear();

    for (let i = 0; i < sources.length; i++) {
      const v = sources[i];
      const c = sourceCosts[i];
      if (seenF[v] === s && distF[v] <= c) continue;
      distF[v] = c; seenF[v] = s; parentF[v] = -1;
      heapF.push(c, v);
    }
    for (let i = 0; i < targets.length; i++) {
      const v = targets[i];
      const c = targetCosts[i];
      if (seenB[v] === s && distB[v] <= c) continue;
      distB[v] = c; seenB[v] = s; parentB[v] = -1;
      heapB.push(c, v);
    }

    let best = Infinity;
    let meet = -1;
    let settled = 0;

    while (heapF.size > 0 || heapB.size > 0) {
      // Once both frontiers exceed the best known total, nothing can improve it.
      const minF = heapF.size > 0 ? heapF.peekCost() : Infinity;
      const minB = heapB.size > 0 ? heapB.peekCost() : Infinity;
      if (Math.min(minF, minB) > best) break;

      // Advance whichever frontier is cheaper, so neither races ahead.
      const forward = minF <= minB;
      const heap = forward ? heapF : heapB;
      const dist = forward ? distF : distB;
      const seen = forward ? seenF : seenB;
      const done = forward ? doneF : doneB;
      const otherDist = forward ? distB : distF;
      const otherSeen = forward ? seenB : seenF;
      const parent = forward ? parentF : parentB;
      const offset = forward ? ch.upOffset : ch.downOffset;
      const list = forward ? ch.upEdge : ch.downEdge;

      const u = heap.pop();
      const d = heap.poppedCost;
      if (done[u] === s || d > dist[u]) continue;
      done[u] = s;
      settled++;

      // A vertex reached by both searches gives a complete path.
      if (otherSeen[u] === s && d + otherDist[u] < best) {
        best = d + otherDist[u];
        meet = u;
      }

      for (let i = offset[u]; i < offset[u + 1]; i++) {
        const e = list[i];
        // Downward edges point *into* u, so the neighbour is the edge's source.
        const v = forward ? ch.eTarget[e] : ch.eSource[e];
        const nd = d + ch.eWeight[e];
        if (seen[v] !== s || nd < dist[v]) {
          seen[v] = s;
          dist[v] = nd;
          parent[v] = e;
          heap.push(nd, v);
        }
      }
    }

    if (meet === -1) return null;

    // Walk out to both ends. A seed is the node whose parent is -1, which is
    // how we learn which of several seeds the best path actually used.
    const upPath: number[] = [];
    let startNode = meet;
    for (let v = meet; seenF[v] === s && parentF[v] !== -1; v = ch.eSource[parentF[v]]) {
      upPath.push(parentF[v]);
      startNode = ch.eSource[parentF[v]];
    }
    upPath.reverse();

    const downPath: number[] = [];
    let endNode = meet;
    for (let v = meet; seenB[v] === s && parentB[v] !== -1; v = ch.eTarget[parentB[v]]) {
      downPath.push(parentB[v]);
      endNode = ch.eTarget[parentB[v]];
    }

    const edges: number[] = [];
    for (const e of upPath) unpack(ch, e, edges);
    for (const e of downPath) unpack(ch, e, edges);

    return { cost: best, edges, settled, millis: performance.now() - started, startNode, endNode };
  }
}

/** Convenience wrapper; prefer reusing a `ChQuery` for repeated queries. */
export function query(ch: ContractedGraph, source: number, target: number): ChResult | null {
  return new ChQuery(ch).run(source, target);
}

/**
 * Expand a shortcut back into the original road segments it stands for.
 * Iterative rather than recursive: a shortcut near the top of a province-sized
 * hierarchy can nest thousands deep and blow a recursive stack.
 */
function unpack(ch: ContractedGraph, edge: number, out: number[]): void {
  const stack = [edge];
  while (stack.length > 0) {
    const e = stack.pop()!;
    const a = ch.eChildA[e];
    if (a === -1) {
      out.push(ch.eOrig[e]);
    } else {
      // Push in reverse so childA is processed first.
      stack.push(ch.eChildB[e]);
      stack.push(a);
    }
  }
}
