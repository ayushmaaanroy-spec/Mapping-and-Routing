/**
 * Binary cache for the built graph.
 *
 * Rebuilding Ontario from the .pbf takes about 90 seconds, nearly all of it
 * spent decompressing and decoding blobs that were already decoded once. Tuning
 * contraction means loading the graph dozens of times, so write it once and
 * read it back in about a second instead.
 *
 * Layout is an 8 byte magic, a JSON header listing each section's byte range,
 * then the raw typed array buffers end to end. Reads slice and copy rather than
 * making views in place. A Float64Array view needs 8 byte alignment that a
 * packed layout will not always give you, and the copy only costs milliseconds.
 */

import { readFile, writeFile, stat } from 'node:fs/promises';
import type { RoadGraph, RawRestriction, ExtractStats } from './extract.ts';

// Kept as is on purpose. This is the on disk format tag, not the project name,
// so changing it would invalidate every cache already built.
const MAGIC = 'ATLASG04';

interface Section { off: number; len: number }
interface Header {
  vertices: number;
  edges: number;
  restrictions: number;
  kinds: string[];
  names: string[];
  stats: ExtractStats;
  sections: Record<string, Section>;
}

export async function saveGraph(path: string, g: RoadGraph): Promise<number> {
  // Restriction kinds are a tiny closed vocabulary; intern them so the
  // per-restriction cost is one byte instead of a string.
  const kinds: string[] = [];
  const kindIndex = new Map<string, number>();
  const restKind = new Uint8Array(g.restrictions.length);
  const restFrom = new Float64Array(g.restrictions.length);
  const restVia = new Float64Array(g.restrictions.length);
  const restTo = new Float64Array(g.restrictions.length);

  g.restrictions.forEach((r, i) => {
    let k = kindIndex.get(r.kind);
    if (k === undefined) {
      k = kinds.length;
      kinds.push(r.kind);
      kindIndex.set(r.kind, k);
    }
    restKind[i] = k;
    restFrom[i] = r.fromWay;
    restVia[i] = r.viaNode;
    restTo[i] = r.toWay;
  });

  const parts: [string, ArrayBufferView][] = [
    ['vertexLat', g.vertexLat], ['vertexLon', g.vertexLon], ['vertexOsmId', g.vertexOsmId],
    ['edgeFrom', g.edgeFrom], ['edgeTo', g.edgeTo], ['edgeLength', g.edgeLength],
    ['edgeTime', g.edgeTime], ['edgeWay', g.edgeWay],
    ['edgeName', g.edgeName], ['edgeFlags', g.edgeFlags],
    ['edgeGeomStart', g.edgeGeomStart], ['edgeGeomCount', g.edgeGeomCount],
    ['geomLat', g.geomLat], ['geomLon', g.geomLon],
    ['restFrom', restFrom], ['restVia', restVia], ['restTo', restTo], ['restKind', restKind],
  ];

  const sections: Record<string, Section> = {};
  let off = 0;
  for (const [name, arr] of parts) {
    sections[name] = { off, len: arr.byteLength };
    off += arr.byteLength;
  }

  const header: Header = {
    vertices: g.vertexLat.length,
    edges: g.edgeFrom.length,
    restrictions: g.restrictions.length,
    kinds,
    names: g.names,
    stats: g.stats,
    sections,
  };

  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(MAGIC.length + 4);
  prefix.write(MAGIC, 0, 'ascii');
  prefix.writeUInt32LE(headerJson.length, MAGIC.length);

  const body = Buffer.alloc(off);
  for (const [name, arr] of parts) {
    const s = sections[name];
    Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).copy(body, s.off);
  }

  const out = Buffer.concat([prefix, headerJson, body]);
  await writeFile(path, out);
  return out.length;
}

export async function loadGraph(path: string): Promise<RoadGraph> {
  const buf = await readFile(path);

  if (buf.subarray(0, MAGIC.length).toString('ascii') !== MAGIC) {
    throw new Error(`${path} is not a graph cache, or was written by an older version`);
  }

  const headerLen = buf.readUInt32LE(MAGIC.length);
  const headerStart = MAGIC.length + 4;
  const header: Header = JSON.parse(buf.subarray(headerStart, headerStart + headerLen).toString('utf8'));
  const base = headerStart + headerLen;

  // slice() copies, which sidesteps the alignment constraints that would make
  // a zero-copy view unsafe here.
  const read = <T>(name: string, Ctor: new (b: ArrayBuffer) => T): T => {
    const s = header.sections[name];
    return new Ctor(buf.buffer.slice(buf.byteOffset + base + s.off, buf.byteOffset + base + s.off + s.len));
  };

  const restFrom = read('restFrom', Float64Array);
  const restVia = read('restVia', Float64Array);
  const restTo = read('restTo', Float64Array);
  const restKind = read('restKind', Uint8Array);

  const restrictions: RawRestriction[] = [];
  for (let i = 0; i < header.restrictions; i++) {
    restrictions.push({
      fromWay: restFrom[i],
      viaNode: restVia[i],
      toWay: restTo[i],
      kind: header.kinds[restKind[i]],
    });
  }

  return {
    vertexLat: read('vertexLat', Int32Array),
    vertexLon: read('vertexLon', Int32Array),
    vertexOsmId: read('vertexOsmId', Float64Array),
    edgeFrom: read('edgeFrom', Uint32Array),
    edgeTo: read('edgeTo', Uint32Array),
    edgeLength: read('edgeLength', Float32Array),
    edgeTime: read('edgeTime', Float32Array),
    edgeWay: read('edgeWay', Float64Array),
    edgeName: read('edgeName', Uint32Array),
    edgeFlags: read('edgeFlags', Uint8Array),
    edgeGeomStart: read('edgeGeomStart', Uint32Array),
    edgeGeomCount: read('edgeGeomCount', Uint32Array),
    geomLat: read('geomLat', Int32Array),
    geomLon: read('geomLon', Int32Array),
    names: header.names,
    restrictions,
    stats: header.stats,
  };
}

/**
 * Load `<source>.graph` when it exists and is newer than the source .pbf,
 * otherwise build from the .pbf and cache the result.
 */
export async function loadOrBuild(
  pbfPath: string,
  build: (p: string) => Promise<RoadGraph>,
  log = true,
): Promise<RoadGraph> {
  const cachePath = pbfPath.replace(/\.osm\.pbf$/, '') + '.graph';

  try {
    const [cacheStat, srcStat] = await Promise.all([stat(cachePath), stat(pbfPath)]);
    if (cacheStat.mtimeMs >= srcStat.mtimeMs) {
      const t0 = performance.now();
      const g = await loadGraph(cachePath);
      if (log) {
        process.stderr.write(`  loaded cached graph  ${(performance.now() - t0).toFixed(0)}ms ` +
                             `(${(cacheStat.size / 1e6).toFixed(0)} MB)\n`);
      }
      return g;
    }
  } catch {
    // No cache, or it is stale/unreadable: fall through and rebuild.
  }

  const g = await build(pbfPath);
  const bytes = await saveGraph(cachePath, g);
  if (log) process.stderr.write(`  cached graph -> ${cachePath} (${(bytes / 1e6).toFixed(0)} MB)\n`);
  return g;
}
