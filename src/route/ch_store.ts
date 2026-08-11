/**
 * Binary cache for a contracted hierarchy.
 *
 * Contraction is the most expensive step in the whole pipeline. A minute for
 * the junction graph, several for the turn graph. Its output is a pure function
 * of the road graph and the metric, so caching it turns a multi minute
 * startup into a load.
 *
 * Same layout as the graph cache: magic, JSON header describing each section's
 * byte range, then raw typed arrays. Reads slice-and-copy so we never depend on
 * the alignment a packed layout happens to produce.
 */

import { readFile, writeFile, stat } from 'node:fs/promises';
import { ContractedGraph } from './ch.ts';
import type { ChStats } from './ch.ts';

// On disk format tag, not the project name. Changing it would throw away every
// contracted hierarchy already on disk, which is minutes of work each.
const MAGIC = 'ATLASCH1';

interface Section { off: number; len: number }
interface Header {
  vertexCount: number;
  stats: ChStats;
  /** Guards against loading a hierarchy built for a different graph. */
  sourceVertices: number;
  sourceEdges: number;
  sections: Record<string, Section>;
}

function parts(ch: ContractedGraph): [string, ArrayBufferView][] {
  return [
    ['rank', ch.rank],
    ['eSource', ch.eSource], ['eTarget', ch.eTarget], ['eWeight', ch.eWeight],
    ['eChildA', ch.eChildA], ['eChildB', ch.eChildB], ['eOrig', ch.eOrig],
    ['upOffset', ch.upOffset], ['upEdge', ch.upEdge],
    ['downOffset', ch.downOffset], ['downEdge', ch.downEdge],
  ];
}

export async function saveCh(
  path: string, ch: ContractedGraph, sourceVertices: number, sourceEdges: number,
): Promise<number> {
  const list = parts(ch);
  const sections: Record<string, Section> = {};
  let off = 0;
  for (const [name, arr] of list) {
    sections[name] = { off, len: arr.byteLength };
    off += arr.byteLength;
  }

  const header: Header = {
    vertexCount: ch.vertexCount,
    stats: ch.stats,
    sourceVertices,
    sourceEdges,
    sections,
  };

  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(MAGIC.length + 4);
  prefix.write(MAGIC, 0, 'ascii');
  prefix.writeUInt32LE(headerJson.length, MAGIC.length);

  const body = Buffer.alloc(off);
  for (const [name, arr] of list) {
    Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).copy(body, sections[name].off);
  }

  const out = Buffer.concat([prefix, headerJson, body]);
  await writeFile(path, out);
  return out.length;
}

export async function loadCh(
  path: string, sourceVertices: number, sourceEdges: number,
): Promise<ContractedGraph> {
  const buf = await readFile(path);

  if (buf.subarray(0, MAGIC.length).toString('ascii') !== MAGIC) {
    throw new Error(`${path} is not a hierarchy cache`);
  }

  const headerLen = buf.readUInt32LE(MAGIC.length);
  const headerStart = MAGIC.length + 4;
  const header: Header = JSON.parse(buf.subarray(headerStart, headerStart + headerLen).toString('utf8'));

  // A hierarchy is only valid for the exact graph it was built from. Loading a
  // mismatched one would silently return wrong routes, so refuse.
  if (header.sourceVertices !== sourceVertices || header.sourceEdges !== sourceEdges) {
    throw new Error(
      `hierarchy was built for a different graph ` +
      `(${header.sourceVertices}v/${header.sourceEdges}e, expected ${sourceVertices}v/${sourceEdges}e)`,
    );
  }

  const base = headerStart + headerLen;
  const read = <T>(name: string, Ctor: new (b: ArrayBuffer) => T): T => {
    const s = header.sections[name];
    return new Ctor(buf.buffer.slice(buf.byteOffset + base + s.off, buf.byteOffset + base + s.off + s.len));
  };

  return new ContractedGraph({
    rank: read('rank', Int32Array),
    eSource: read('eSource', Uint32Array),
    eTarget: read('eTarget', Uint32Array),
    eWeight: read('eWeight', Float64Array),
    eChildA: read('eChildA', Int32Array),
    eChildB: read('eChildB', Int32Array),
    eOrig: read('eOrig', Int32Array),
    upOffset: read('upOffset', Uint32Array),
    upEdge: read('upEdge', Uint32Array),
    downOffset: read('downOffset', Uint32Array),
    downEdge: read('downEdge', Uint32Array),
    vertexCount: header.vertexCount,
    stats: header.stats,
  });
}

/** Load a cached hierarchy if it matches, otherwise contract and cache. */
export async function loadOrContract(
  cachePath: string,
  sourceVertices: number,
  sourceEdges: number,
  contract: () => ContractedGraph,
  log = true,
): Promise<ContractedGraph> {
  try {
    await stat(cachePath);
    const t0 = performance.now();
    const ch = await loadCh(cachePath, sourceVertices, sourceEdges);
    if (log) process.stderr.write(`  loaded cached hierarchy  ${(performance.now() - t0).toFixed(0)}ms\n`);
    return ch;
  } catch {
    // Missing, stale, or built for another graph: contract fresh.
  }

  const ch = contract();
  const bytes = await saveCh(cachePath, ch, sourceVertices, sourceEdges);
  if (log) process.stderr.write(`  cached hierarchy -> ${cachePath} (${(bytes / 1e6).toFixed(0)} MB)\n`);
  return ch;
}
