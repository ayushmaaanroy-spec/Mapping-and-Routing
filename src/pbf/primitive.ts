/**
 * PrimitiveBlock decoding. This turns a decompressed blob into nodes, ways and
 * relations.
 *
 * Two tricks do most of the work in this format, both there to get the planet
 * file down from terabytes to gigabytes:
 *
 * 1. Interned strings. Every tag key and value in a block is stored once in a
 *    StringTable and referenced by index. "highway" appears once per block
 *    instead of once per road.
 *
 * 2. Delta encoding. Node ids, coordinates and way refs are stored as the
 *    difference from the previous value. OSM sorts by id, and nearby ids tend
 *    to be nearby on the map, so the deltas are small and varint down to one or
 *    two bytes instead of eight.
 *
 * Coordinates are fixed point, not floats:
 *   degrees = 1e-9 * (offset + granularity * running total)
 * granularity defaults to 100, which works out to about 1 cm.
 */

import { Reader, utf8 } from './reader.ts';

export interface Member {
  type: 'node' | 'way' | 'relation';
  ref: number;
  role: string;
}

/**
 * A view over one entity's tags that allocates nothing.
 *
 * The same instance gets reused for every entity in a block. Building a plain
 * object per entity would mean tens of millions of allocations on a province
 * sized extract. Here the extractor just asks for the two or three keys it
 * cares about and nothing gets built at all.
 *
 * Do not hold on to a TagView after the callback returns. Copy what you need
 * with toObject().
 */
export class TagView {
  strings: string[] = [];
  keys: number[] = [];
  vals: number[] = [];
  count = 0;

  get(key: string): string | undefined {
    const { strings, keys, vals, count } = this;
    for (let i = 0; i < count; i++) {
      if (strings[keys[i]] === key) return strings[vals[i]];
    }
    return undefined;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  get size(): number {
    return this.count;
  }

  toObject(): Record<string, string> {
    const out: Record<string, string> = {};
    for (let i = 0; i < this.count; i++) out[this.strings[this.keys[i]]] = this.strings[this.vals[i]];
    return out;
  }
}

export interface OsmHandler {
  node?(id: number, lat: number, lon: number, tags: TagView): void;
  /** `refs` is reused between calls; copy it if you need to keep it. */
  way?(id: number, refs: number[], tags: TagView): void;
  relation?(id: number, members: Member[], tags: TagView): void;
}

const MEMBER_TYPES = ['node', 'way', 'relation'] as const;

/** Decode one PrimitiveBlock, invoking handler callbacks as entities appear. */
export function parsePrimitiveBlock(data: Uint8Array, handler: OsmHandler): void {
  const r = new Reader(data);

  const strings: string[] = [];
  const groups: Reader[] = [];
  let granularity = 100;
  let latOffset = 0;
  let lonOffset = 0;

  // Field order inside a PrimitiveBlock is not guaranteed, and a group cannot be
  // decoded until the string table and granularity are known. So collect the
  // groups on a first pass and decode them once the block fields are all in.
  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: readStringTable(r.sub(), strings); break;
      case 2: groups.push(r.sub()); break;
      case 17: granularity = r.varint(); break;
      case 19: latOffset = r.svarint(); break;
      case 20: lonOffset = r.svarint(); break;
      default: r.skip();
    }
  }

  const tags = new TagView();
  tags.strings = strings;

  for (const g of groups) {
    parseGroup(g, strings, tags, granularity, latOffset, lonOffset, handler);
  }
}

/** StringTable: field 1 = repeated bytes. Index 0 is always the empty string. */
function readStringTable(r: Reader, out: string[]): void {
  while (!r.done) {
    const field = r.tag();
    if (field === 1) out.push(utf8(r.bytes()));
    else r.skip();
  }
}

function parseGroup(
  r: Reader,
  strings: string[],
  tags: TagView,
  granularity: number,
  latOffset: number,
  lonOffset: number,
  handler: OsmHandler,
): void {
  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: parseNode(r.sub(), tags, granularity, latOffset, lonOffset, handler); break;
      case 2: parseDenseNodes(r.sub(), strings, tags, granularity, latOffset, lonOffset, handler); break;
      case 3: parseWay(r.sub(), tags, handler); break;
      case 4: parseRelation(r.sub(), strings, tags, handler); break;
      default: r.skip(); // changesets (5) are not present in extracts
    }
  }
}

/** Convert a fixed-point coordinate to degrees. */
function toDegrees(value: number, offset: number, granularity: number): number {
  return 1e-9 * (offset + granularity * value);
}

/**
 * A standalone Node message. Rare, since almost every node is dense, but still
 * valid and some tools emit them.
 */
function parseNode(
  r: Reader,
  tags: TagView,
  granularity: number,
  latOffset: number,
  lonOffset: number,
  handler: OsmHandler,
): void {
  let id = 0;
  let lat = 0;
  let lon = 0;
  const keys: number[] = [];
  const vals: number[] = [];

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: id = r.svarint(); break;
      case 2: r.packedVarint(keys); break;
      case 3: r.packedVarint(vals); break;
      case 8: lat = r.svarint(); break;
      case 9: lon = r.svarint(); break;
      default: r.skip();
    }
  }

  if (!handler.node) return;
  tags.keys = keys;
  tags.vals = vals;
  tags.count = keys.length;
  handler.node(id, toDegrees(lat, latOffset, granularity), toDegrees(lon, lonOffset, granularity), tags);
}

/**
 * DenseNodes is the main trick in this format. Instead of N node messages you
 * get one message holding N parallel delta streams.
 *
 *   1  id        packed sint64, delta
 *   8  lat       packed sint64, delta
 *   9  lon       packed sint64, delta
 *   10 keys_vals packed int32. Alternating key and value string indices, with a
 *                single 0 ending each node's tag list. An untagged node just
 *                contributes its 0. The field is missing entirely when no node
 *                in the block has tags.
 */
function parseDenseNodes(
  r: Reader,
  strings: string[],
  tags: TagView,
  granularity: number,
  latOffset: number,
  lonOffset: number,
  handler: OsmHandler,
): void {
  const ids: number[] = [];
  const lats: number[] = [];
  const lons: number[] = [];
  const keysVals: number[] = [];

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: r.packedSvarint(ids); break;
      case 8: r.packedSvarint(lats); break;
      case 9: r.packedSvarint(lons); break;
      case 10: r.packedVarint(keysVals); break;
      default: r.skip(); // DenseInfo (5): version/timestamp/uid, not needed
    }
  }

  if (!handler.node) return;

  const keys: number[] = [];
  const vals: number[] = [];
  tags.keys = keys;
  tags.vals = vals;

  let id = 0;
  let lat = 0;
  let lon = 0;
  let kv = 0;

  for (let i = 0; i < ids.length; i++) {
    id += ids[i];
    lat += lats[i];
    lon += lons[i];

    // Walk this node's slice of the shared keys_vals stream.
    keys.length = 0;
    vals.length = 0;
    if (kv < keysVals.length) {
      // Guard the length too. On a truncated stream keysVals[kv] is undefined,
      // which is never 0, so this loop would spin forever.
      while (kv < keysVals.length && keysVals[kv] !== 0) {
        if (kv + 1 >= keysVals.length) {
          throw new Error(`dense keys_vals truncated mid-pair at index ${kv}`);
        }
        keys.push(keysVals[kv++]);
        vals.push(keysVals[kv++]);
      }
      kv++; // step over the terminating 0
    }
    tags.count = keys.length;

    handler.node(id, toDegrees(lat, latOffset, granularity), toDegrees(lon, lonOffset, granularity), tags);
  }
}

/**
 * Way. Field 1 id, 2 keys, 3 vals, 8 refs. The refs are packed sint64 and delta
 * encoded against the previous ref in the same way.
 */
function parseWay(r: Reader, tags: TagView, handler: OsmHandler): void {
  let id = 0;
  const keys: number[] = [];
  const vals: number[] = [];
  const deltas: number[] = [];

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: id = r.varint(); break;
      case 2: r.packedVarint(keys); break;
      case 3: r.packedVarint(vals); break;
      case 8: r.packedSvarint(deltas); break;
      default: r.skip();
    }
  }

  if (!handler.way) return;

  let ref = 0;
  for (let i = 0; i < deltas.length; i++) {
    ref += deltas[i];
    deltas[i] = ref; // decode in place, so deltas ends up holding real refs
  }

  tags.keys = keys;
  tags.vals = vals;
  tags.count = keys.length;
  handler.way(id, deltas, tags);
}

/**
 * Relation. Field 1 id, 2 keys, 3 vals, 8 roles_sid, 9 memids (delta), 10 types.
 * Turn restrictions are relations, which is the only reason I parse these.
 */
function parseRelation(r: Reader, strings: string[], tags: TagView, handler: OsmHandler): void {
  let id = 0;
  const keys: number[] = [];
  const vals: number[] = [];
  const roles: number[] = [];
  const memIds: number[] = [];
  const types: number[] = [];

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: id = r.varint(); break;
      case 2: r.packedVarint(keys); break;
      case 3: r.packedVarint(vals); break;
      case 8: r.packedVarint(roles); break;
      case 9: r.packedSvarint(memIds); break;
      case 10: r.packedVarint(types); break;
      default: r.skip();
    }
  }

  if (!handler.relation) return;

  const members: Member[] = [];
  let ref = 0;
  for (let i = 0; i < memIds.length; i++) {
    ref += memIds[i];
    members.push({ type: MEMBER_TYPES[types[i]] ?? 'node', ref, role: strings[roles[i]] ?? '' });
  }

  tags.keys = keys;
  tags.vals = vals;
  tags.count = keys.length;
  handler.relation(id, members, tags);
}
