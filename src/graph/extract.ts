/**
 * Build the routing graph from an OSM extract.
 *
 * The key thing to understand is that OSM ways are not graph edges. A way is
 * however much road a mapper felt like drawing in one go. Highway 401 might be
 * a single way covering 40 km and 300 intersections, or fifty ways covering the
 * same stretch. Neither shape is a graph.
 *
 * A vertex is a node shared by two or more ways, because that is the only place
 * you can actually change which road you are on. So: count how many routable
 * ways reference each node, promote the shared ones to vertices, then cut every
 * way at those points. The stretch between two vertices becomes one edge, and
 * the nodes in between are kept only as shape.
 *
 * That is also why a bridge is not a junction. An overpass and the road under it
 * cross on screen but share no node, so neither gets promoted and no edge joins
 * them. You get that for free by working from raw data instead of rendered
 * tiles.
 *
 * Three passes, because a .osm.pbf puts all the nodes before all the ways and
 * there is no way to hold a province of coordinates in memory on spec:
 *
 *   1. ways  -> which nodes matter, and how often each is referenced
 *   2. nodes -> coordinates, but only for the nodes pass 1 asked for
 *   3. ways  -> cut into edges, measuring length along the real shape
 */

import { readBlobs } from '../pbf/blob.ts';
import { parsePrimitiveBlock } from '../pbf/primitive.ts';
import type { TagView } from '../pbf/primitive.ts';
import { IdMap } from '../util/idmap.ts';
import { Vec, u32, i32, f32, f64 } from '../util/vec.ts';
import { haversine, toFixed } from '../util/geo.ts';
import { evaluateWay, FORWARD, BACKWARD } from './profile.ts';

export interface ExtractStats {
  routableWays: number;
  referencedNodes: number;
  vertices: number;
  edges: number;
  totalKm: number;
  droppedWays: number;
  missingNodes: number;
  restrictions: number;
  viaWayRestrictions: number;
  seconds: number;
}

/**
 * A turn restriction the way OSM states it, before it gets mapped onto edges.
 *
 * OSM writes "no left turn from King onto Main" as a relation with three
 * members: a from way, a via node (the junction), and a to way. None of that is
 * in the geometry. The relation is the only record that the turn is illegal,
 * which is exactly why a router built on rendered tiles can never get it right.
 */
export interface RawRestriction {
  fromWay: number;
  /** OSM node id of the junction, or -1 when `via` is a way (unsupported). */
  viaNode: number;
  toWay: number;
  /** e.g. 'no_left_turn', 'only_straight_on'. */
  kind: string;
}

export interface RoadGraph {
  /** Fixed-point coordinates, indexed by vertex id. */
  vertexLat: Int32Array;
  vertexLon: Int32Array;

  /** Parallel edge arrays. */
  edgeFrom: Uint32Array;
  edgeTo: Uint32Array;
  edgeLength: Float32Array;   // metres
  edgeTime: Float32Array;     // seconds
  edgeWay: Float64Array;      // originating OSM way id, for turn restrictions
  edgeName: Uint32Array;      // index into `names`
  edgeFlags: Uint8Array;      // bit 0: roundabout, bit 1: geometry reversed

  /**
   * Interior shape points, excluding both endpoints (those are the edge's
   * vertices). A bidirectional road stores its shape once; the reverse edge
   * points at the same range with the reversed flag set.
   */
  geomLat: Int32Array;
  geomLon: Int32Array;
  edgeGeomStart: Uint32Array;
  edgeGeomCount: Uint32Array;

  /** Interned road names; index 0 is the empty string (unnamed road). */
  names: string[];

  /** Original OSM node id for each vertex, needed to resolve turn restrictions. */
  vertexOsmId: Float64Array;

  /** Turn restrictions in OSM terms; resolve against the CSR to use them. */
  restrictions: RawRestriction[];

  stats: ExtractStats;
}

/**
 * Restriction relation types that apply to cars. `restriction` is the general
 * form; the suffixed variants target a single vehicle class, and we honour the
 * motorcar and motor_vehicle ones while ignoring bus/hgv/bicycle rules.
 */
const CAR_RESTRICTION_TYPES = ['restriction', 'restriction:motorcar', 'restriction:motor_vehicle'];

/** edgeFlags bit 1: this edge walks its shared geometry backwards. */
export const GEOM_REVERSED = 2;

export async function buildGraph(path: string, log = true): Promise<RoadGraph> {
  const started = performance.now();
  const say = (msg: string) => { if (log) process.stderr.write(msg); };

  // ---------------------------------------------------------------- pass 1 --
  // Count references per node across routable ways only. Nodes touched by a
  // single way are interior geometry; nodes touched by two or more are
  // junctions. We seed endpoints at 2 so a way's ends always become vertices,
  // which keeps disconnected stubs addressable and makes way-joining trivial.

  const refCount = new IdMap(1 << 20);

  // Way records, stored flat so we never allocate per-way objects.
  const wayId = f64(1 << 16);
  const waySpeed = f32(1 << 16);
  const wayDir = new Vec(Uint8Array, 1 << 16);
  const wayRefStart = u32(1 << 16);
  const wayRefCount = u32(1 << 16);
  const wayRefs = f64(1 << 20); // concatenated node ids for all routable ways
  const wayName = u32(1 << 16);
  const wayFlags = new Vec(Uint8Array, 1 << 16);

  // Road names repeat constantly. "Main Street" shows up thousands of times
  // across a province, so intern them and have edges store an index instead.
  const names: string[] = [''];
  const nameIndex = new Map<string, number>([['', 0]]);

  const internName = (tags: TagView): number => {
    // Prefer the posted name; fall back to the route reference so motorways,
    // which are usually unnamed, still say "ON 401" rather than nothing.
    const raw = tags.get('name') ?? tags.get('ref') ?? '';
    let idx = nameIndex.get(raw);
    if (idx === undefined) {
      idx = names.length;
      names.push(raw);
      nameIndex.set(raw, idx);
    }
    return idx;
  };

  let routableWays = 0;
  let droppedWays = 0;

  // Turn restrictions ride along in pass 1: relations live in the same blob
  // stream as ways, so collecting them here costs no extra read of the file.
  const restrictions: RawRestriction[] = [];
  let viaWayRestrictions = 0;

  say('  pass 1/3  scanning ways...');

  for await (const blob of readBlobs(path)) {
    if (blob.type !== 'OSMData') continue;
    parsePrimitiveBlock(blob.data, {
      relation(_id, members, tags) {
        const type = tags.get('type');
        if (!type || !CAR_RESTRICTION_TYPES.includes(type)) return;

        const kind = tags.get(type) ?? tags.get('restriction');
        if (!kind) return;

        // `except=motorcar` means this restriction does not apply to us.
        const except = tags.get('except');
        if (except && (except.includes('motorcar') || except.includes('motor_vehicle'))) return;

        let fromWay = -1;
        let toWay = -1;
        let viaNode = -1;
        let viaIsWay = false;

        for (const m of members) {
          if (m.role === 'from' && m.type === 'way') fromWay = m.ref;
          else if (m.role === 'to' && m.type === 'way') toWay = m.ref;
          else if (m.role === 'via') {
            if (m.type === 'node') viaNode = m.ref;
            else if (m.type === 'way') viaIsWay = true;
          }
        }

        if (fromWay === -1 || toWay === -1) return;

        // A via-way restriction spans a whole intermediate segment (common at
        // divided-highway crossings). Honouring it means matching a path, not
        // a single junction; we count them so the gap is visible rather than
        // silently pretending the turn is legal.
        if (viaNode === -1) {
          if (viaIsWay) viaWayRestrictions++;
          return;
        }

        restrictions.push({ fromWay, viaNode, toWay, kind });
      },
      way(id, refs, tags) {
        const info = evaluateWay(tags);
        if (!info) { droppedWays++; return; }
        // A way needs two distinct points to be traversable.
        if (refs.length < 2) { droppedWays++; return; }

        routableWays++;
        wayId.push(id);
        waySpeed.push(info.speed);
        wayDir.push(info.direction);
        wayRefStart.push(wayRefs.length);
        wayRefCount.push(refs.length);
        wayName.push(internName(tags));
        wayFlags.push(info.roundabout ? 1 : 0);

        for (let i = 0; i < refs.length; i++) {
          wayRefs.push(refs[i]);
          // Endpoints count double so they always clear the junction threshold.
          refCount.increment(refs[i], i === 0 || i === refs.length - 1 ? 2 : 1);
        }
      },
    });
  }

  say(`\r  pass 1/3  ${routableWays.toLocaleString()} routable ways, ` +
      `${refCount.size.toLocaleString()} nodes referenced, ` +
      `${restrictions.length.toLocaleString()} turn restrictions\n`);

  // ---------------------------------------------------------------- pass 2 --
  // Assign a dense slot to every referenced node and fill in coordinates.
  // Slots are handed out before reading nodes so pass 2 can write directly
  // into place instead of buffering.

  const slotOf = new IdMap(refCount.capacity);
  const isJunction = new Vec(Uint8Array, refCount.size + 1);
  isJunction.length = refCount.size;

  let slots = 0;
  refCount.forEach((id, count) => {
    slotOf.set(id, slots);
    isJunction.set(slots, count >= 2 ? 1 : 0);
    slots++;
  });

  const nodeLat = new Int32Array(slots);
  const nodeLon = new Int32Array(slots);
  const nodeSeen = new Uint8Array(slots);

  say('  pass 2/3  reading node coordinates...');

  for await (const blob of readBlobs(path)) {
    if (blob.type !== 'OSMData') continue;
    parsePrimitiveBlock(blob.data, {
      node(id, lat, lon) {
        const slot = slotOf.get(id);
        if (slot === -1) return; // not on any drivable road
        nodeLat[slot] = toFixed(lat);
        nodeLon[slot] = toFixed(lon);
        nodeSeen[slot] = 1;
      },
    });
  }

  let missingNodes = 0;
  for (let i = 0; i < slots; i++) if (!nodeSeen[i]) missingNodes++;

  say(`\r  pass 2/3  ${slots.toLocaleString()} coordinates loaded` +
      (missingNodes ? `, ${missingNodes.toLocaleString()} missing (clipped at extract boundary)\n` : '\n'));

  // ---------------------------------------------------------------- pass 3 --
  // Number the junction slots as vertices, then cut ways at them.

  const vertexOf = new Int32Array(slots).fill(-1);
  let vertexCount = 0;
  for (let i = 0; i < slots; i++) {
    if (isJunction.get(i) && nodeSeen[i]) vertexOf[i] = vertexCount++;
  }

  const vertexLat = new Int32Array(vertexCount);
  const vertexLon = new Int32Array(vertexCount);
  const vertexOsmId = new Float64Array(vertexCount);
  slotOf.forEach((osmId, slot) => {
    const v = vertexOf[slot];
    if (v === -1) return;
    vertexLat[v] = nodeLat[slot];
    vertexLon[v] = nodeLon[slot];
    vertexOsmId[v] = osmId;
  });

  const edgeFrom = u32(1 << 18);
  const edgeTo = u32(1 << 18);
  const edgeLength = f32(1 << 18);
  const edgeTime = f32(1 << 18);
  const edgeWay = f64(1 << 18);
  const edgeName = u32(1 << 18);
  const edgeFlags = new Vec(Uint8Array, 1 << 18);
  const edgeGeomStart = u32(1 << 18);
  const edgeGeomCount = u32(1 << 18);
  const geomLat = i32(1 << 20);
  const geomLon = i32(1 << 20);

  say('  pass 3/3  cutting ways into edges...');

  let totalMetres = 0;

  const addEdge = (
    from: number, to: number, metres: number, speedKph: number,
    id: number, nameIdx: number, flags: number,
    geomStart: number, geomCount: number,
  ) => {
    edgeFrom.push(from);
    edgeTo.push(to);
    edgeLength.push(metres);
    edgeTime.push(metres / (speedKph / 3.6)); // km/h -> m/s
    edgeWay.push(id);
    edgeName.push(nameIdx);
    edgeFlags.push(flags);
    edgeGeomStart.push(geomStart);
    edgeGeomCount.push(geomCount);
  };

  const interior: number[] = [];

  for (let w = 0; w < routableWays; w++) {
    const start = wayRefStart.get(w);
    const count = wayRefCount.get(w);
    const speed = waySpeed.get(w);
    const dir = wayDir.get(w);
    const id = wayId.get(w);
    const nameIdx = wayName.get(w);
    const flags = wayFlags.get(w);

    let segStartSlot = -1;   // slot of the vertex the current edge began at
    let prevSlot = -1;
    let metres = 0;
    interior.length = 0;

    for (let i = 0; i < count; i++) {
      const slot = slotOf.get(wayRefs.get(start + i));

      // A node referenced by a way but absent from the file: the extract was
      // clipped mid-way. Break the chain rather than inventing geometry.
      if (slot === -1 || !nodeSeen[slot]) {
        segStartSlot = -1;
        prevSlot = -1;
        metres = 0;
        interior.length = 0;
        continue;
      }

      if (prevSlot !== -1) {
        metres += haversine(nodeLat[prevSlot], nodeLon[prevSlot], nodeLat[slot], nodeLon[slot]);
      }

      if (segStartSlot === -1) {
        // Start measuring from the first usable vertex we encounter.
        if (vertexOf[slot] !== -1) { segStartSlot = slot; metres = 0; interior.length = 0; }
      } else if (vertexOf[slot] !== -1) {
        const a = vertexOf[segStartSlot];
        const b = vertexOf[slot];
        // Skip zero-length self-loops, which appear where a way closes on itself.
        if (a !== b && metres > 0) {
          // Count the physical road once, even when it yields two directed
          // edges, so `totalKm` reports centreline length rather than double it.
          totalMetres += metres;

          // Shape points are written once and shared by both directions.
          const geomStart = geomLat.length;
          for (const s of interior) {
            geomLat.push(nodeLat[s]);
            geomLon.push(nodeLon[s]);
          }
          const geomCount = interior.length;

          if (dir & FORWARD) addEdge(a, b, metres, speed, id, nameIdx, flags, geomStart, geomCount);
          if (dir & BACKWARD) addEdge(b, a, metres, speed, id, nameIdx, flags | GEOM_REVERSED, geomStart, geomCount);
        }
        segStartSlot = slot;
        metres = 0;
        interior.length = 0;
      } else if (segStartSlot !== -1) {
        // An interior shape point: keeps curves looking like curves.
        interior.push(slot);
      }

      prevSlot = slot;
    }
  }

  const seconds = (performance.now() - started) / 1000;
  const totalKm = totalMetres / 1000;

  say(`\r  pass 3/3  ${edgeFrom.length.toLocaleString()} directed edges` + ' '.repeat(20) + '\n');

  return {
    vertexLat,
    vertexLon,
    vertexOsmId,
    restrictions,
    edgeFrom: edgeFrom.trim(),
    edgeTo: edgeTo.trim(),
    edgeLength: edgeLength.trim(),
    edgeTime: edgeTime.trim(),
    edgeWay: edgeWay.trim(),
    edgeName: edgeName.trim(),
    edgeFlags: edgeFlags.trim(),
    edgeGeomStart: edgeGeomStart.trim(),
    edgeGeomCount: edgeGeomCount.trim(),
    geomLat: geomLat.trim(),
    geomLon: geomLon.trim(),
    names,
    stats: {
      routableWays,
      referencedNodes: refCount.size,
      vertices: vertexCount,
      edges: edgeFrom.length,
      totalKm,
      droppedWays,
      missingNodes,
      restrictions: restrictions.length,
      viaWayRestrictions,
      seconds,
    },
  };
}
