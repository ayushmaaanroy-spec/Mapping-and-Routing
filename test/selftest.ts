/**
 * Round trip test for the PBF decoder.
 *
 * This builds a real .osm.pbf file byte by byte: string table, delta encoded
 * dense nodes, ways, a turn restriction relation, zlib compression, blob
 * framing. Then it reads the whole thing back through the real decoder and
 * checks it comes out exactly as it went in.
 *
 * The values are picked to hit the parts that are easy to get wrong:
 *   negative coordinates, so zigzag matters
 *   a node id past 2^32, so the varint spills into the high word
 *   untagged nodes mixed in with tagged ones, for the keys_vals terminator
 *   way refs that jump backwards, so some deltas are negative
 *
 * Run it with: node test/selftest.ts
 */

import { deflateSync } from 'node:zlib';
import { writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBlobs } from '../src/pbf/blob.ts';
import { parsePrimitiveBlock } from '../src/pbf/primitive.ts';
import type { Member } from '../src/pbf/primitive.ts';

// ---------------------------------------------------------------- encoder ---

class Writer {
  bytes: number[] = [];

  varint(v: number): this {
    // Split into 32-bit halves so values above 2^32 encode correctly.
    let lo = v >>> 0;
    let hi = Math.floor(v / 4294967296) >>> 0;
    while (hi > 0 || lo > 0x7f) {
      this.bytes.push((lo & 0x7f) | 0x80);
      lo = ((lo >>> 7) | (hi << 25)) >>> 0;
      hi >>>= 7;
    }
    this.bytes.push(lo);
    return this;
  }

  svarint(v: number): this {
    return this.varint(v < 0 ? -v * 2 - 1 : v * 2);
  }

  tag(field: number, wire: number): this {
    return this.varint((field << 3) | wire);
  }

  /** Length-delimited raw bytes. */
  bytesField(field: number, data: ArrayLike<number>): this {
    this.tag(field, 2).varint(data.length);
    for (let i = 0; i < data.length; i++) this.bytes.push(data[i]);
    return this;
  }

  stringField(field: number, s: string): this {
    return this.bytesField(field, new TextEncoder().encode(s));
  }

  varintField(field: number, v: number): this {
    return this.tag(field, 0).varint(v);
  }

  svarintField(field: number, v: number): this {
    return this.tag(field, 0).svarint(v);
  }

  packedVarint(field: number, vals: number[]): this {
    const w = new Writer();
    for (const v of vals) w.varint(v);
    return this.bytesField(field, w.bytes);
  }

  packedSvarint(field: number, vals: number[]): this {
    const w = new Writer();
    for (const v of vals) w.svarint(v);
    return this.bytesField(field, w.bytes);
  }

  message(field: number, w: Writer): this {
    return this.bytesField(field, w.bytes);
  }

  toUint8(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

/** Delta-encode an absolute series. */
function deltas(values: number[]): number[] {
  const out: number[] = [];
  let prev = 0;
  for (const v of values) {
    out.push(v - prev);
    prev = v;
  }
  return out;
}

/** Encode degrees to the fixed-point units the format stores (granularity 100). */
function fixed(deg: number): number {
  return Math.round(deg * 1e9 / 100);
}

// ------------------------------------------------------------- fixtures ----

const STRINGS = ['', 'highway', 'residential', 'name', 'Ouellette Ave', 'motorway',
                 'type', 'restriction', 'no_left_turn', 'oneway', 'yes', 'from', 'via', 'to'];
const S = new Map(STRINGS.map((s, i) => [s, i]));

interface ExpectedNode { id: number; lat: number; lon: number; tags: Record<string, string> }

// Windsor, Ontario coordinates: negative longitude exercises zigzag.
// The last id is deliberately above 2^32.
const NODES: ExpectedNode[] = [
  { id: 1,           lat: 42.3149, lon: -83.0364, tags: {} },
  { id: 2,           lat: 42.3155, lon: -83.0370, tags: { highway: 'residential' } },
  { id: 900,         lat: 42.3161, lon: -83.0381, tags: {} },
  { id: 12_345_678_901, lat: 42.3170, lon: -83.0399, tags: { name: 'Ouellette Ave', highway: 'motorway' } },
];

// Refs jump backwards, forcing negative deltas.
const WAY_REFS = [12_345_678_901, 2, 900, 1];
const WAY_ID = 555_000_111;
const WAY_TAGS: Record<string, string> = { highway: 'residential', name: 'Ouellette Ave', oneway: 'yes' };

const REL_ID = 77_777;
const REL_MEMBERS: Member[] = [
  { type: 'way',  ref: WAY_ID, role: 'from' },
  { type: 'node', ref: 900,    role: 'via' },
  { type: 'way',  ref: 42,     role: 'to' },
];

function buildPrimitiveBlock(): Uint8Array {
  const block = new Writer();

  const st = new Writer();
  for (const s of STRINGS) st.stringField(1, s);
  block.message(1, st);

  const group = new Writer();

  // --- DenseNodes ---
  const dense = new Writer();
  dense.packedSvarint(1, deltas(NODES.map(n => n.id)));
  dense.packedSvarint(8, deltas(NODES.map(n => fixed(n.lat))));
  dense.packedSvarint(9, deltas(NODES.map(n => fixed(n.lon))));
  const kv: number[] = [];
  for (const n of NODES) {
    for (const [k, v] of Object.entries(n.tags)) {
      kv.push(S.get(k)!, S.get(v)!);
    }
    kv.push(0); // terminator, present even for untagged nodes
  }
  dense.packedVarint(10, kv);
  group.message(2, dense);

  // --- Way ---
  const way = new Writer();
  way.varintField(1, WAY_ID);
  way.packedVarint(2, Object.keys(WAY_TAGS).map(k => S.get(k)!));
  way.packedVarint(3, Object.values(WAY_TAGS).map(v => S.get(v)!));
  way.packedSvarint(8, deltas(WAY_REFS));
  group.message(3, way);

  // --- Relation (turn restriction) ---
  const rel = new Writer();
  rel.varintField(1, REL_ID);
  rel.packedVarint(2, [S.get('type')!, S.get('restriction')!]);
  rel.packedVarint(3, [S.get('restriction')!, S.get('no_left_turn')!]);
  rel.packedVarint(8, REL_MEMBERS.map(m => S.get(m.role)!));
  rel.packedSvarint(9, deltas(REL_MEMBERS.map(m => m.ref)));
  rel.packedVarint(10, REL_MEMBERS.map(m => ['node', 'way', 'relation'].indexOf(m.type)));
  group.message(4, rel);

  block.message(2, group);
  block.varintField(17, 100); // granularity
  return block.toUint8();
}

/** Wrap a payload in Blob + BlobHeader + big-endian length prefix. */
function frame(type: string, payload: Uint8Array): Uint8Array {
  const compressed = deflateSync(payload);

  const blob = new Writer();
  blob.varintField(2, payload.length);        // raw_size
  blob.bytesField(3, compressed);             // zlib_data
  const blobBytes = blob.toUint8();

  const header = new Writer();
  header.stringField(1, type);
  header.varintField(3, blobBytes.length);
  const headerBytes = header.toUint8();

  const out = new Uint8Array(4 + headerBytes.length + blobBytes.length);
  new DataView(out.buffer).setUint32(0, headerBytes.length, false); // big-endian
  out.set(headerBytes, 4);
  out.set(blobBytes, 4 + headerBytes.length);
  return out;
}

function buildFile(): Uint8Array {
  const headerBlock = new Writer();
  headerBlock.stringField(4, 'OsmSchema-V0.6'); // required_features
  const a = frame('OSMHeader', headerBlock.toUint8());
  const b = frame('OSMData', buildPrimitiveBlock());
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// ----------------------------------------------------------------- checks ---

let passed = 0;
let failed = 0;

function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n       expected ${e}\n       actual   ${a}`);
  }
}

/** Coordinates round-trip through fixed point, so compare at 1e-7 degrees. */
function near(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-7;
}

async function main(): Promise<void> {
  const path = join(tmpdir(), `atlas-selftest-${process.pid}.osm.pbf`);
  await writeFile(path, buildFile());

  const gotNodes: ExpectedNode[] = [];
  const gotWays: { id: number; refs: number[]; tags: Record<string, string> }[] = [];
  const gotRels: { id: number; members: Member[]; tags: Record<string, string> }[] = [];
  const blobTypes: string[] = [];

  try {
    for await (const blob of readBlobs(path)) {
      blobTypes.push(blob.type);
      if (blob.type !== 'OSMData') continue;
      parsePrimitiveBlock(blob.data, {
        node(id, lat, lon, tags) {
          gotNodes.push({ id, lat, lon, tags: tags.toObject() });
        },
        way(id, refs, tags) {
          gotWays.push({ id, refs: refs.slice(), tags: tags.toObject() });
        },
        relation(id, members, tags) {
          gotRels.push({ id, members, tags: tags.toObject() });
        },
      });
    }
  } finally {
    await rm(path, { force: true });
  }

  console.log('\nPBF decoder round-trip\n');

  check('blob framing', blobTypes, ['OSMHeader', 'OSMData']);
  check('node count', gotNodes.length, NODES.length);
  check('node ids (incl. > 2^32)', gotNodes.map(n => n.id), NODES.map(n => n.id));
  check('node tags', gotNodes.map(n => n.tags), NODES.map(n => n.tags));
  check(
    'node coords (negative lon)',
    gotNodes.every((n, i) => near(n.lat, NODES[i].lat) && near(n.lon, NODES[i].lon)),
    true,
  );

  check('way id', gotWays.map(w => w.id), [WAY_ID]);
  check('way refs (negative deltas)', gotWays[0]?.refs, WAY_REFS);
  check('way tags', gotWays[0]?.tags, WAY_TAGS);

  check('relation id', gotRels.map(r => r.id), [REL_ID]);
  check('relation members', gotRels[0]?.members, REL_MEMBERS);
  check('relation tags', gotRels[0]?.tags, { type: 'restriction', restriction: 'no_left_turn' });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exitCode = 1;
}

main();
