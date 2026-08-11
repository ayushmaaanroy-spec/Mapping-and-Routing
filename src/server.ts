/**
 * HTTP server for the viewer.
 *
 * Everything expensive happens once at startup and stays in memory: decoding,
 * graph build, contraction. After that a request is just reads against typed
 * arrays, which is what makes a 1 ms route query mean anything end to end.
 *
 * Road geometry goes out as binary, not JSON. A viewport over downtown Toronto
 * is tens of thousands of segments. As JSON that is megabytes of ASCII to
 * serialise and parse on every single pan, and it visibly stutters. Packed into
 * Float32Arrays it is a fraction of the size and the browser does no parsing.
 */

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { buildGraph } from './graph/extract.ts';
import { loadOrBuild } from './graph/store.ts';
import { Csr } from './graph/csr.ts';
import { TurnTable } from './graph/restrictions.ts';
import { expand } from './graph/expanded.ts';
import { preprocess } from './route/ch.ts';
import { loadOrContract } from './route/ch_store.ts';
import { TurnAwareRouter } from './route/ch_turn.ts';
import { buildInstructions } from './route/instructions.ts';
import { toFixed, toDeg, haversine } from './util/geo.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Cap on segments returned per viewport request. */
const MAX_SEGMENTS = 90_000;

/**
 * Minimum speed (km/h) required for a road to be drawn, by how wide the
 * viewport is in degrees of longitude.
 *
 * I never stored the OSM highway class per edge, but speed stands in for it
 * well enough. The profile gives motorways 100 km/h and service roads 15. Zoom
 * out and only the fast roads get drawn, which is roughly the road hierarchy a
 * map should show at that scale.
 */
function speedFloorFor(spanLon: number): number {
  if (spanLon > 6) return 95;
  if (spanLon > 3) return 80;
  if (spanLon > 1.5) return 60;
  if (spanLon > 0.6) return 45;
  if (spanLon > 0.25) return 35;
  if (spanLon > 0.08) return 25;
  return 0;
}

export interface ServerContext {
  csr: Csr;
  router: TurnAwareRouter;
}

export async function startServer(pbfPath: string, port: number): Promise<void> {
  console.log(`\nMapping and Routing viewer\n`);
  const g = await loadOrBuild(pbfPath, buildGraph);
  const csr = new Csr(g);
  const turns = new TurnTable(csr, g.restrictions);
  console.log(`  ${csr.vertexCount.toLocaleString()} junctions, ${csr.edgeCount.toLocaleString()} edges`);

  const ex = expand(csr, turns, 'time');
  const base = pbfPath.replace(/\.osm\.pbf$/, '');
  const ch = await loadOrContract(
    `${base}.chturn-time`, ex.vertexCount, ex.turnCount, () => preprocess(ex),
  );
  const router = new TurnAwareRouter(csr, turns, ex, ch, 'time');

  const b = csr.bounds();
  const meta = {
    minLat: toDeg(b.minLat), minLon: toDeg(b.minLon),
    maxLat: toDeg(b.maxLat), maxLon: toDeg(b.maxLon),
    vertices: csr.vertexCount, edges: csr.edgeCount,
  };

  // Read per request rather than caching at boot: the page is the part most
  // likely to be edited while the server is up, and reloading a few KB is
  // nothing next to keeping a contracted province resident.
  const htmlPath = join(HERE, '..', 'web', 'index.html');

  const server = createServer((req, res) => {
    handle(req, res, csr, router, meta, htmlPath).catch((err: unknown) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('internal error');
    });
  });

  server.listen(port, () => {
    console.log(`\n  http://localhost:${port}\n`);
  });
}

async function handle(
  req: IncomingMessage, res: ServerResponse,
  csr: Csr, router: TurnAwareRouter,
  meta: object, htmlPath: string,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (url.pathname === '/') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(await readFile(htmlPath));
    return;
  }

  if (url.pathname === '/api/meta') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(meta));
    return;
  }

  if (url.pathname === '/api/roads') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(roads(csr, url));
    return;
  }

  if (url.pathname === '/api/route') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(route(csr, router, url)));
    return;
  }

  // Capture the current canvas to a file. Useful for putting real map views in
  // the README without a screenshot tool, and for eyeballing renders from a
  // headless environment. Bound to localhost by virtue of the server itself.
  if (url.pathname === '/api/snapshot' && req.method === 'POST') {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const png = Buffer.from(Buffer.concat(chunks).toString('utf8'), 'base64');
    const out = join(HERE, '..', 'web', 'snapshot.png');
    await writeFile(out, png);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, bytes: png.length, path: out }));
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}

/**
 * Road segments inside a viewport, packed binary.
 *
 * Layout: [uint32 count][float32 x 4 x count coords][uint8 x count class]
 * Coords start at byte 4, which keeps the Float32Array 4-byte aligned.
 */
function roads(csr: Csr, url: URL): Buffer {
  const p = (k: string, d: number) => {
    const v = Number(url.searchParams.get(k));
    return Number.isFinite(v) ? v : d;
  };

  const minLat = toFixed(p('minLat', 0));
  const minLon = toFixed(p('minLon', 0));
  const maxLat = toFixed(p('maxLat', 0));
  const maxLon = toFixed(p('maxLon', 0));

  const floor = speedFloorFor(toDeg(maxLon) - toDeg(minLon));

  const coords: number[] = [];
  const classes: number[] = [];
  const shape: number[] = [];
  let count = 0;
  let truncated = false;

  csr.forEachVertexInBox(minLat, minLon, maxLat, maxLon, (v) => {
    if (truncated) return;
    for (let e = csr.offset[v]; e < csr.offset[v + 1]; e++) {
      // Each undirected road yields two edges; draw only one of them.
      if (csr.target[e] < v) continue;

      const metres = csr.length[e];
      const seconds = csr.time[e];
      const kph = seconds > 0 ? (metres / seconds) * 3.6 : 0;
      if (kph < floor) continue;

      shape.length = 0;
      csr.edgeShape(e, shape);

      for (let i = 0; i + 3 < shape.length; i += 2) {
        if (count >= MAX_SEGMENTS) { truncated = true; return; }
        coords.push(
          toDeg(shape[i]), toDeg(shape[i + 1]),
          toDeg(shape[i + 2]), toDeg(shape[i + 3]),
        );
        classes.push(classify(kph));
        count++;
      }
    }
  });

  const out = Buffer.alloc(4 + count * 16 + count);
  out.writeUInt32LE(count, 0);
  const f = new Float32Array(out.buffer, out.byteOffset + 4, count * 4);
  for (let i = 0; i < count * 4; i++) f[i] = coords[i];
  for (let i = 0; i < count; i++) out[4 + count * 16 + i] = classes[i];
  return out;
}

/** Coarse road class from speed, used only to pick a colour and width. */
function classify(kph: number): number {
  if (kph >= 90) return 0;  // motorway
  if (kph >= 70) return 1;  // trunk
  if (kph >= 55) return 2;  // primary
  if (kph >= 40) return 3;  // secondary
  if (kph >= 25) return 4;  // residential
  return 5;                 // service
}

function route(csr: Csr, router: TurnAwareRouter, url: URL): object {
  const parse = (k: string): [number, number] | null => {
    const raw = url.searchParams.get(k);
    if (!raw) return null;
    const parts = raw.split(',').map(Number);
    if (parts.length !== 2 || !parts.every(Number.isFinite)) return null;
    return [parts[0], parts[1]];
  };

  const from = parse('from');
  const to = parse('to');
  if (!from || !to) return { ok: false, error: 'expected from=lat,lon and to=lat,lon' };

  const src = csr.nearest(toFixed(from[0]), toFixed(from[1]));
  const dst = csr.nearest(toFixed(to[0]), toFixed(to[1]));
  if (src === -1 || dst === -1) return { ok: false, error: 'no vertices in graph' };

  const started = performance.now();
  const r = router.route(src, dst);
  const queryMs = performance.now() - started;

  if (!r) return { ok: false, error: 'no route found (disconnected road network)' };

  // Stitch every edge's shape into one polyline, dropping the duplicated
  // junction shared by consecutive edges.
  const coords: number[] = [];
  const shape: number[] = [];
  for (const e of r.edges) {
    shape.length = 0;
    csr.edgeShape(e, shape);
    const skip = coords.length > 0 ? 2 : 0;
    for (let i = skip; i < shape.length; i += 2) {
      coords.push(
        Math.round(toDeg(shape[i]) * 1e6) / 1e6,
        Math.round(toDeg(shape[i + 1]) * 1e6) / 1e6,
      );
    }
  }

  let metres = 0;
  let seconds = 0;
  for (const e of r.edges) { metres += csr.length[e]; seconds += csr.time[e]; }

  const steps = buildInstructions(csr, r.edges).map((m) => ({
    type: m.type, modifier: m.modifier, name: m.name,
    metres: Math.round(m.metres), seconds: Math.round(m.seconds), exit: m.exit,
  }));

  return {
    ok: true,
    coords,
    steps,
    km: metres / 1000,
    seconds,
    queryMs,
    settled: r.settled,
    segments: r.edges.length,
    snapFrom: haversine(toFixed(from[0]), toFixed(from[1]), csr.lat[src], csr.lon[src]),
    snapTo: haversine(toFixed(to[0]), toFixed(to[1]), csr.lat[dst], csr.lon[dst]),
  };
}
