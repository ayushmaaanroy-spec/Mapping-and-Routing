/**
 * Command line entry point.
 *
 * Usage:
 *   node src/cli.ts scan <file.osm.pbf>    inventory an extract
 */

import { readBlobs } from './pbf/blob.ts';
import { parsePrimitiveBlock } from './pbf/primitive.ts';
import { buildGraph } from './graph/extract.ts';
import { loadOrBuild } from './graph/store.ts';
import { Csr } from './graph/csr.ts';
import { TurnTable } from './graph/restrictions.ts';
import { dijkstra } from './route/dijkstra.ts';
import { edgeDijkstra } from './route/edge_dijkstra.ts';
import { samplePairs, compareRestrictions } from './route/validate.ts';
import { preprocess, ChQuery, roadSearchGraph } from './route/ch.ts';
import { expand } from './graph/expanded.ts';
import { TurnAwareRouter } from './route/ch_turn.ts';
import { loadOrContract } from './route/ch_store.ts';
import { startServer } from './server.ts';
import { buildInstructions, formatInstructions } from './route/instructions.ts';
import { toFixed, toDeg, haversine } from './util/geo.ts';

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}

function bar(label: string, value: number, max: number, width = 28): string {
  const filled = max > 0 ? Math.round((value / max) * width) : 0;
  return `  ${label.padEnd(14)} ${'#'.repeat(filled).padEnd(width)} ${fmt(value).padStart(11)}`;
}

/**
 * Walk an extract and report what is in it.
 *
 * This is the smoke test for the whole ingest path: if the counts look sane and
 * the bounding box lands where the extract claims to be, the decoder is sound.
 */
async function scan(path: string): Promise<void> {
  let nodes = 0;
  let ways = 0;
  let relations = 0;
  let blobs = 0;
  let taggedNodes = 0;

  // Which highway types are present, and how many ways of each. This is the
  // input to the routing profile we build next.
  const highways = new Map<string, number>();
  let restrictions = 0;

  let minLat = Infinity, maxLat = -Infinity;
  let minLon = Infinity, maxLon = -Infinity;

  const started = performance.now();

  for await (const blob of readBlobs(path)) {
    if (blob.type !== 'OSMData') continue;
    blobs++;

    parsePrimitiveBlock(blob.data, {
      node(_id, lat, lon, tags) {
        nodes++;
        if (tags.size > 0) taggedNodes++;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
      },
      way(_id, _refs, tags) {
        ways++;
        const hw = tags.get('highway');
        if (hw) highways.set(hw, (highways.get(hw) ?? 0) + 1);
      },
      relation(_id, _members, tags) {
        relations++;
        if (tags.get('type') === 'restriction') restrictions++;
      },
    });

    if (blobs % 200 === 0) {
      process.stderr.write(`\r  ${fmt(blobs)} blobs, ${fmt(nodes)} nodes...`);
    }
  }

  const secs = (performance.now() - started) / 1000;
  process.stderr.write('\r'.padEnd(60) + '\r');

  console.log(`\n${path}\n`);
  console.log(`  blobs          ${fmt(blobs)}`);
  console.log(`  nodes          ${fmt(nodes)}  (${fmt(taggedNodes)} tagged)`);
  console.log(`  ways           ${fmt(ways)}`);
  console.log(`  relations      ${fmt(relations)}  (${fmt(restrictions)} turn restrictions)`);
  console.log(`  bbox           ${minLat.toFixed(4)},${minLon.toFixed(4)} .. ${maxLat.toFixed(4)},${maxLon.toFixed(4)}`);
  console.log(`  elapsed        ${secs.toFixed(1)}s  (${fmt(Math.round(nodes / secs))} nodes/s)`);

  const top = [...highways.entries()].sort((a, b) => b[1] - a[1]);
  const total = top.reduce((s, [, c]) => s + c, 0);
  console.log(`\n  highway ways   ${fmt(total)} across ${top.length} types\n`);
  const max = top[0]?.[1] ?? 0;
  for (const [k, v] of top.slice(0, 12)) console.log(bar(k, v, max));
  console.log();
}

/** Build the routing graph and report its shape. */
async function build(path: string): Promise<void> {
  console.log(`\nBuilding routing graph from ${path}\n`);
  const g = await loadOrBuild(path, buildGraph);
  const s = g.stats;

  const memMB = (
    g.vertexLat.byteLength + g.vertexLon.byteLength + g.vertexOsmId.byteLength +
    g.edgeFrom.byteLength + g.edgeTo.byteLength + g.edgeLength.byteLength +
    g.edgeTime.byteLength + g.edgeWay.byteLength
  ) / 1e6;

  console.log(`\n  routable ways    ${fmt(s.routableWays)}  (${fmt(s.droppedWays)} not drivable)`);
  console.log(`  nodes referenced ${fmt(s.referencedNodes)}`);
  console.log(`  vertices         ${fmt(s.vertices)}  (junctions)`);
  console.log(`  edges            ${fmt(s.edges)}  (directed)`);
  console.log(`  network length   ${fmt(Math.round(s.totalKm))} km`);
  console.log(`  avg degree       ${(s.edges / Math.max(1, s.vertices)).toFixed(2)}`);
  console.log(`  graph memory     ${memMB.toFixed(1)} MB`);
  console.log(`  build time       ${s.seconds.toFixed(1)}s\n`);
}

/**
 * Where a contracted hierarchy is cached.
 *
 * A hierarchy is only valid for one graph and one metric. An ordering built for
 * time gives wrong answers for distance queries, so both go in the filename.
 * Every command has to agree on this, or one writes a cache the next never
 * finds and silently re contracts for eight minutes.
 */
function hierarchyPath(pbfPath: string, kind: 'road' | 'turn', metric: string): string {
  const base = pbfPath.replace(/\.osm\.pbf$/, '');
  return `${base}.${kind === 'turn' ? 'chturn' : 'ch'}-${metric}`;
}

function hms(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Route between two lat,lon pairs. */
async function route(path: string, fromArg: string, toArg: string, metric: 'time' | 'distance'): Promise<void> {
  const parse = (s: string, label: string): [number, number] => {
    const parts = s.split(',').map(x => parseFloat(x.trim()));
    if (parts.length !== 2 || !parts.every(Number.isFinite)) {
      throw new Error(`bad ${label} coordinate "${s}" (expected "lat,lon")`);
    }
    return [parts[0], parts[1]];
  };

  const [fromLat, fromLon] = parse(fromArg, 'from');
  const [toLat, toLon] = parse(toArg, 'to');

  console.log(`\nLoading graph from ${path}...`);
  const g = await loadOrBuild(path, buildGraph);
  const t0 = performance.now();
  const csr = new Csr(g);
  console.log(`  indexed          ${(performance.now() - t0).toFixed(0)}ms\n`);

  const src = csr.nearest(toFixed(fromLat), toFixed(fromLon));
  const dst = csr.nearest(toFixed(toLat), toFixed(toLon));
  if (src === -1 || dst === -1) { console.error('no vertices in graph'); process.exitCode = 1; return; }

  const snapFrom = haversine(toFixed(fromLat), toFixed(fromLon), csr.lat[src], csr.lon[src]);
  const snapTo = haversine(toFixed(toLat), toFixed(toLon), csr.lat[dst], csr.lon[dst]);

  console.log(`  from   ${fromLat},${fromLon}  -> vertex ${fmt(src)} (snapped ${snapFrom.toFixed(0)}m)`);
  console.log(`  to     ${toLat},${toLon}  -> vertex ${fmt(dst)} (snapped ${snapTo.toFixed(0)}m)\n`);

  const t1 = performance.now();
  const turns = new TurnTable(csr, g.restrictions);
  const ts = turns.stats;
  console.log(`  turn table       ${fmt(ts.applied)}/${fmt(ts.total)} restrictions applied, ` +
              `${fmt(ts.uTurnsBanned)} u-turns banned, ${fmt(ts.bannedPairs)} banned pairs ` +
              `(${(performance.now() - t1).toFixed(0)}ms)`);
  if (ts.unresolved) {
    console.log(`                   ${fmt(ts.unresolved)} unresolved (way not drivable or junction not a vertex)`);
  }
  if (g.stats.viaWayRestrictions) {
    console.log(`                   ${fmt(g.stats.viaWayRestrictions)} via-way restrictions unsupported, not enforced`);
  }
  console.log();

  // Route over the turn-aware hierarchy. Contraction is cached, so this is a
  // one-time cost the first time a given extract and metric are used.
  const ex = expand(csr, turns, metric);
  const contracted = await loadOrContract(
    hierarchyPath(path, 'turn', metric), ex.vertexCount, ex.turnCount, () => preprocess(ex),
  );
  const router = new TurnAwareRouter(csr, turns, ex, contracted, metric);
  console.log();

  const r = router.route(src, dst);
  if (!r) { console.error('  no route found (disconnected)\n'); process.exitCode = 1; return; }

  // Total the other metric along the path for reporting.
  let metres = 0;
  let seconds = 0;
  for (const e of r.edges) { metres += csr.length[e]; seconds += csr.time[e]; }

  console.log(`  optimising for   ${metric}`);
  console.log(`  distance         ${(metres / 1000).toFixed(1)} km`);
  console.log(`  travel time      ${hms(seconds)}`);
  console.log(`  road segments    ${fmt(r.edges.length)}`);
  console.log(`  settled          ${fmt(r.settled)} turn-graph vertices ` +
              `(${(100 * r.settled / ex.vertexCount).toFixed(3)}% of graph)`);
  console.log(`  query time       ${r.millis.toFixed(2)}ms`);

  // Verify against the slow turn-aware search, and show what restrictions cost.
  const oracle = edgeDijkstra(csr, src, dst, metric, turns);
  if (oracle) {
    const diff = Math.abs(r.cost - oracle.cost);
    const ok = diff <= 1e-6 * Math.max(1, oracle.cost);
    console.log(`  vs Dijkstra      ${ok ? 'exact match' : `MISMATCH (${diff.toExponential(2)})`}` +
                `, ${oracle.millis.toFixed(0)}ms (${(oracle.millis / Math.max(1e-9, r.millis)).toFixed(0)}x slower)`);
  }
  const free = edgeDijkstra(csr, src, dst, metric, null);
  if (free) {
    const delta = r.cost - free.cost;
    const pct = free.cost > 0 ? (100 * delta / free.cost) : 0;
    console.log(`  cost of turn rules +${(delta / (metric === 'time' ? 60 : 1000)).toFixed(1)}` +
                `${metric === 'time' ? ' min' : ' km'} (+${pct.toFixed(2)}%)`);
  }
  console.log();

  const steps = formatInstructions(buildInstructions(csr, r.edges));
  console.log(`  directions (${fmt(steps.length)} steps):`);
  // Long routes produce dozens of steps; show the ends and elide the middle.
  const show = 14;
  if (steps.length <= show) {
    for (const s of steps) console.log(`    ${s}`);
  } else {
    for (const s of steps.slice(0, show / 2)) console.log(`    ${s}`);
    console.log(`    ... ${fmt(steps.length - show)} more ...`);
    for (const s of steps.slice(-show / 2)) console.log(`    ${s}`);
  }
  console.log();
}

/** Measure how much turn restrictions change routes across random pairs. */
async function bench(path: string, count: number, minKm: number, maxKm: number): Promise<void> {
  console.log(`\nLoading graph from ${path}...`);
  const g = await loadOrBuild(path, buildGraph);
  const csr = new Csr(g);
  const turns = new TurnTable(csr, g.restrictions);

  console.log(`  ${fmt(turns.stats.applied)} restrictions applied, ${fmt(turns.stats.bannedPairs)} banned pairs`);
  console.log(`\nSampling ${fmt(count)} pairs between ${minKm} and ${maxKm} km apart...\n`);

  const pairs = samplePairs(csr, count, minKm, maxKm);
  if (pairs.length === 0) { console.error('  no pairs found in that distance band\n'); return; }

  const r = compareRestrictions(csr, turns, pairs);

  console.log(`  pairs sampled    ${fmt(r.pairs)}`);
  console.log(`  routed           ${fmt(r.routed)}  (${fmt(r.unreachable)} unreachable)`);
  console.log(`  routes changed   ${fmt(r.changed)}  (${(100 * r.changed / Math.max(1, r.routed)).toFixed(1)}% of routed)`);
  if (r.changed > 0) {
    console.log(`  mean detour      +${r.meanDeltaPct.toFixed(2)}%`);
    console.log(`  worst detour     +${r.maxDeltaPct.toFixed(2)}%`);
  }
  console.log(`  avg query        ${(r.restrictedMs / Math.max(1, r.routed)).toFixed(0)}ms restricted, ` +
              `${(r.freeMs / Math.max(1, r.routed)).toFixed(0)}ms unrestricted\n`);
}

/**
 * Preprocess with contraction hierarchies, then verify every sampled query
 * against plain Dijkstra. A speedup that returns wrong answers is not a
 * speedup, so correctness is checked before any timing is reported.
 */
async function ch(path: string, count: number): Promise<void> {
  console.log(`\nLoading graph from ${path}...`);
  const g = await loadOrBuild(path, buildGraph);
  const csr = new Csr(g);
  console.log(`  ${fmt(csr.vertexCount)} vertices, ${fmt(csr.edgeCount)} edges\n`);

  console.log('Contracting...');
  const sg = roadSearchGraph(csr, 'time');
  const contracted = await loadOrContract(
    hierarchyPath(path, 'road', 'time'), sg.vertexCount, csr.edgeCount, () => preprocess(sg),
  );
  const cs = contracted.stats;
  console.log(`  shortcuts        ${fmt(cs.shortcuts)}  (+${(100 * cs.shortcuts / cs.originalEdges).toFixed(1)}% edges)`);
  console.log(`  max degree       ${fmt(cs.maxDegree)}`);
  console.log(`  preprocess time  ${cs.seconds.toFixed(1)}s`);
  console.log(`  memory           ${(contracted.bytes / 1e6).toFixed(0)} MB\n`);

  // Long pairs: the regime where Dijkstra is worst and CH should shine.
  const pairs = samplePairs(csr, count, 20, 600);
  console.log(`Validating ${fmt(pairs.length)} random long-distance queries...\n`);

  let mismatches = 0;
  let chMs = 0;
  let djMs = 0;
  let chSettled = 0;
  let djSettled = 0;
  let compared = 0;
  let worstAbs = 0;

  const engine = new ChQuery(contracted);

  for (const p of pairs) {
    const fast = engine.run(p.source, p.target);
    const slow = dijkstra(csr, p.source, p.target, 'time');

    if (!fast || !slow) {
      if (Boolean(fast) !== Boolean(slow)) mismatches++;
      continue;
    }
    compared++;
    chMs += fast.millis; djMs += slow.millis;
    chSettled += fast.settled; djSettled += slow.settled;

    // Float32 weights summed in different orders differ in the last bits.
    const diff = Math.abs(fast.cost - slow.cost);
    if (diff > worstAbs) worstAbs = diff;
    if (diff > 1e-6 * Math.max(1, slow.cost)) mismatches++;
  }

  console.log(`  queries compared ${fmt(compared)}`);
  console.log(`  cost mismatches  ${fmt(mismatches)} ${mismatches === 0 ? '(exact match)' : '<-- BUG'}`);
  console.log(`  worst abs diff   ${worstAbs.toExponential(2)} s`);
  console.log(`  settled  CH      ${fmt(Math.round(chSettled / Math.max(1, compared)))} vertices/query`);
  console.log(`  settled  Dijkstra${fmt(Math.round(djSettled / Math.max(1, compared)))} vertices/query`);
  console.log(`  avg time CH      ${(chMs / Math.max(1, compared)).toFixed(2)}ms`);
  console.log(`  avg time Dijkstra${(djMs / Math.max(1, compared)).toFixed(1)}ms`);
  console.log(`  speedup          ${(djMs / Math.max(1e-9, chMs)).toFixed(0)}x\n`);

  if (mismatches > 0) process.exitCode = 1;
}

/**
 * Turn-aware CH: contract the edge-expanded graph, then verify against the
 * turn-aware Dijkstra oracle. This is the configuration where fast and correct
 * finally agree.
 */
async function chturn(path: string, count: number): Promise<void> {
  console.log(`\nLoading graph from ${path}...`);
  const g = await loadOrBuild(path, buildGraph);
  const csr = new Csr(g);
  const turns = new TurnTable(csr, g.restrictions);
  console.log(`  ${fmt(csr.vertexCount)} junctions, ${fmt(csr.edgeCount)} road edges`);
  console.log(`  ${fmt(turns.stats.applied)} restrictions, ${fmt(turns.stats.bannedPairs)} banned pairs\n`);

  console.log('Expanding to the turn graph...');
  const ex = expand(csr, turns, 'time');
  console.log(`  vertices         ${fmt(ex.vertexCount)}  (was ${fmt(csr.vertexCount)})`);
  console.log(`  turns            ${fmt(ex.turnCount)}  (${fmt(ex.bannedTurns)} removed as illegal)`);
  console.log(`  expand time      ${ex.seconds.toFixed(1)}s\n`);

  console.log('Contracting the turn graph...');
  const contracted = await loadOrContract(
    hierarchyPath(path, 'turn', 'time'), ex.vertexCount, ex.turnCount, () => preprocess(ex),
  );
  const cs = contracted.stats;
  console.log(`  shortcuts        ${fmt(cs.shortcuts)}  (+${(100 * cs.shortcuts / cs.originalEdges).toFixed(1)}%)`);
  console.log(`  max degree       ${fmt(cs.maxDegree)}`);
  console.log(`  preprocess time  ${cs.seconds.toFixed(1)}s`);
  console.log(`  memory           ${(contracted.bytes / 1e6).toFixed(0)} MB\n`);

  const router = new TurnAwareRouter(csr, turns, ex, contracted, 'time');

  // Short pairs: the regime where restrictions actually bind.
  const pairs = samplePairs(csr, count, 2, 30);
  console.log(`Validating ${fmt(pairs.length)} queries against turn-aware Dijkstra...\n`);

  let mismatches = 0;
  let compared = 0;
  let fastMs = 0;
  let slowMs = 0;
  let fastSettled = 0;
  let slowSettled = 0;
  let worst = 0;

  for (const p of pairs) {
    const fast = router.route(p.source, p.target);
    const slow = edgeDijkstra(csr, p.source, p.target, 'time', turns);

    if (!fast || !slow) { if (Boolean(fast) !== Boolean(slow)) mismatches++; continue; }
    compared++;
    fastMs += fast.millis; slowMs += slow.millis;
    fastSettled += fast.settled; slowSettled += slow.settled;

    const diff = Math.abs(fast.cost - slow.cost);
    if (diff > worst) worst = diff;
    if (diff > 1e-6 * Math.max(1, slow.cost)) mismatches++;
  }

  console.log(`  queries compared ${fmt(compared)}`);
  console.log(`  cost mismatches  ${fmt(mismatches)} ${mismatches === 0 ? '(exact match)' : '<-- BUG'}`);
  console.log(`  worst abs diff   ${worst.toExponential(2)} s`);
  console.log(`  settled  CH      ${fmt(Math.round(fastSettled / Math.max(1, compared)))} /query`);
  console.log(`  settled  Dijkstra${fmt(Math.round(slowSettled / Math.max(1, compared)))} /query`);
  console.log(`  avg time CH      ${(fastMs / Math.max(1, compared)).toFixed(2)}ms`);
  console.log(`  avg time Dijkstra${(slowMs / Math.max(1, compared)).toFixed(1)}ms`);
  console.log(`  speedup          ${(slowMs / Math.max(1e-9, fastMs)).toFixed(0)}x\n`);

  if (mismatches > 0) process.exitCode = 1;
}

const USAGE = `usage:
  node src/cli.ts scan  <file.osm.pbf>                     inventory an extract
  node src/cli.ts build <file.osm.pbf>                     build the routing graph
  node src/cli.ts route <file.osm.pbf> <lat,lon> <lat,lon> [--distance]
  node src/cli.ts bench <file.osm.pbf> [count] [minKm] [maxKm]
  node src/cli.ts ch      <file.osm.pbf> [count]           contract + validate
  node src/cli.ts chturn  <file.osm.pbf> [count]           turn-aware CH + validate
  node src/cli.ts serve   <file.osm.pbf> [port]            map viewer on localhost`;

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);

  if ((cmd === 'scan' || cmd === 'build') && !args[0]) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  switch (cmd) {
    case 'scan': await scan(args[0]); break;
    case 'build': await build(args[0]); break;
    case 'route': {
      if (!args[1] || !args[2]) { console.error(USAGE); process.exitCode = 1; return; }
      const metric = args.includes('--distance') ? 'distance' : 'time';
      await route(args[0], args[1], args[2], metric);
      break;
    }
    case 'bench': {
      if (!args[0]) { console.error(USAGE); process.exitCode = 1; return; }
      await bench(args[0], Number(args[1] ?? 200), Number(args[2] ?? 1), Number(args[3] ?? 8));
      break;
    }
    case 'ch': {
      if (!args[0]) { console.error(USAGE); process.exitCode = 1; return; }
      await ch(args[0], Number(args[1] ?? 200));
      break;
    }
    case 'chturn': {
      if (!args[0]) { console.error(USAGE); process.exitCode = 1; return; }
      await chturn(args[0], Number(args[1] ?? 200));
      break;
    }
    case 'serve': {
      if (!args[0]) { console.error(USAGE); process.exitCode = 1; return; }
      await startServer(args[0], Number(args[1] ?? 8787));
      break;
    }
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
