/**
 * Compressed sparse row adjacency, plus a grid index for nearest vertex lookup.
 *
 * The extractor hands back an unordered edge list, which is useless for search.
 * Expanding one vertex would mean scanning all 3.2 million edges. CSR sorts the
 * edges by source vertex into one flat array and records where each vertex's
 * block starts. Expanding vertex v is then just a walk from offset[v] to
 * offset[v+1]: sequential memory, no pointer chasing, no array per vertex.
 *
 * The sort is a counting sort rather than a comparison sort. The key range is
 * known up front (0 to V), so two linear passes beat O(E log E).
 */

import type { RoadGraph } from './extract.ts';
import { haversine } from '../util/geo.ts';

export class Csr {
  /** offset[v]..offset[v+1] is the range of out-edges for vertex v. */
  offset: Uint32Array;
  target: Uint32Array;
  time: Float32Array;
  length: Float32Array;
  way: Float64Array;
  name: Uint32Array;
  flags: Uint8Array;
  geomStart: Uint32Array;
  geomCount: Uint32Array;
  geomLat: Int32Array;
  geomLon: Int32Array;

  /** Source vertex per edge; the CSR only implies it, instructions need it. */
  source: Uint32Array;

  lat: Int32Array;
  lon: Int32Array;
  osmId: Float64Array;
  names: string[];

  vertexCount: number;
  edgeCount: number;

  // --- grid index ---
  gridMinLat = 0;
  gridMinLon = 0;
  gridCols = 0;
  gridRows = 0;
  gridStep = 0;
  private cellStart: Uint32Array = new Uint32Array(0);
  private cellItems: Uint32Array = new Uint32Array(0);

  constructor(g: RoadGraph) {
    const v = g.vertexLat.length;
    const e = g.edgeFrom.length;
    this.vertexCount = v;
    this.edgeCount = e;
    this.lat = g.vertexLat;
    this.lon = g.vertexLon;
    this.osmId = g.vertexOsmId;
    this.names = g.names;

    // Pass 1: out-degree per vertex, accumulated into offset[v+1] so the
    // prefix sum below lands each vertex's start in offset[v] directly.
    const offset = new Uint32Array(v + 1);
    for (let i = 0; i < e; i++) offset[g.edgeFrom[i] + 1]++;
    for (let i = 0; i < v; i++) offset[i + 1] += offset[i];

    // Pass 2: scatter. `cursor` tracks the next free slot per vertex.
    const cursor = offset.slice(0, v);
    const target = new Uint32Array(e);
    const time = new Float32Array(e);
    const length = new Float32Array(e);
    const way = new Float64Array(e);
    const name = new Uint32Array(e);
    const flags = new Uint8Array(e);
    const source = new Uint32Array(e);
    const geomStart = new Uint32Array(e);
    const geomCount = new Uint32Array(e);

    for (let i = 0; i < e; i++) {
      const p = cursor[g.edgeFrom[i]]++;
      target[p] = g.edgeTo[i];
      time[p] = g.edgeTime[i];
      length[p] = g.edgeLength[i];
      way[p] = g.edgeWay[i];
      name[p] = g.edgeName[i];
      flags[p] = g.edgeFlags[i];
      source[p] = g.edgeFrom[i];
      geomStart[p] = g.edgeGeomStart[i];
      geomCount[p] = g.edgeGeomCount[i];
    }

    this.offset = offset;
    this.target = target;
    this.time = time;
    this.length = length;
    this.way = way;
    this.name = name;
    this.flags = flags;
    this.source = source;
    this.geomStart = geomStart;
    this.geomCount = geomCount;
    this.geomLat = g.geomLat;
    this.geomLon = g.geomLon;

    this.buildGrid();
  }

  /**
   * A uniform grid over the bounding box, for nearest vertex queries.
   *
   * A k-d tree would look better on paper, but road vertices are dense and
   * fairly even inside populated areas, and a grid needs no tree walk and no
   * object per node. Just two typed arrays built by the same counting sort as
   * above. Cell size aims for a handful of vertices per cell, and a query
   * expands ring by ring until the best hit is provably the closest.
   */
  private buildGrid(): void {
    const n = this.vertexCount;
    if (n === 0) return;

    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (let i = 0; i < n; i++) {
      const la = this.lat[i], lo = this.lon[i];
      if (la < minLat) minLat = la;
      if (la > maxLat) maxLat = la;
      if (lo < minLon) minLon = lo;
      if (lo > maxLon) maxLon = lo;
    }

    // Target ~4 vertices per cell.
    const targetCells = Math.max(1, Math.ceil(n / 4));
    const spanLat = Math.max(1, maxLat - minLat);
    const spanLon = Math.max(1, maxLon - minLon);
    const step = Math.max(1, Math.round(Math.sqrt((spanLat * spanLon) / targetCells)));

    this.gridMinLat = minLat;
    this.gridMinLon = minLon;
    this.gridStep = step;
    this.gridCols = Math.floor(spanLon / step) + 1;
    this.gridRows = Math.floor(spanLat / step) + 1;

    const cells = this.gridCols * this.gridRows;
    const start = new Uint32Array(cells + 1);
    const cellOf = new Uint32Array(n);

    for (let i = 0; i < n; i++) {
      const r = Math.floor((this.lat[i] - minLat) / step);
      const c = Math.floor((this.lon[i] - minLon) / step);
      const idx = r * this.gridCols + c;
      cellOf[i] = idx;
      start[idx + 1]++;
    }
    for (let i = 0; i < cells; i++) start[i + 1] += start[i];

    const cursor = start.slice(0, cells);
    const items = new Uint32Array(n);
    for (let i = 0; i < n; i++) items[cursor[cellOf[i]]++] = i;

    this.cellStart = start;
    this.cellItems = items;
  }

  /**
   * Nearest vertex to a fixed-point coordinate, or -1 if the graph is empty.
   *
   * Expands in square rings. Once a candidate is found at ring r, one more
   * ring is searched before stopping: a vertex in ring r+1 can still be closer
   * than one in the far corner of ring r.
   */
  nearest(lat: number, lon: number): number {
    if (this.vertexCount === 0) return -1;

    const r0 = Math.floor((lat - this.gridMinLat) / this.gridStep);
    const c0 = Math.floor((lon - this.gridMinLon) / this.gridStep);

    let best = -1;
    let bestDist = Infinity;
    let foundAtRing = -1;

    const maxRing = Math.max(this.gridRows, this.gridCols);

    for (let ring = 0; ring <= maxRing; ring++) {
      if (foundAtRing >= 0 && ring > foundAtRing + 1) break;

      const rLo = r0 - ring, rHi = r0 + ring;
      const cLo = c0 - ring, cHi = c0 + ring;

      for (let r = rLo; r <= rHi; r++) {
        if (r < 0 || r >= this.gridRows) continue;
        for (let c = cLo; c <= cHi; c++) {
          if (c < 0 || c >= this.gridCols) continue;
          // Only the perimeter is new on each ring.
          if (ring > 0 && r !== rLo && r !== rHi && c !== cLo && c !== cHi) continue;

          const cell = r * this.gridCols + c;
          for (let k = this.cellStart[cell]; k < this.cellStart[cell + 1]; k++) {
            const v = this.cellItems[k];
            const d = haversine(lat, lon, this.lat[v], this.lon[v]);
            if (d < bestDist) { bestDist = d; best = v; }
          }
        }
      }

      if (best !== -1 && foundAtRing === -1) foundAtRing = ring;
    }

    return best;
  }

  /**
   * Full shape of an edge, source vertex through target vertex inclusive,
   * appended to `out` as alternating fixed-point lat, lon.
   *
   * Interior points are shared between the two directions of a road, so an
   * edge flagged reversed walks the same range backwards.
   */
  edgeShape(edge: number, out: number[]): void {
    const a = this.source[edge];
    const b = this.target[edge];
    const start = this.geomStart[edge];
    const count = this.geomCount[edge];
    const reversed = (this.flags[edge] & 2) !== 0;

    out.push(this.lat[a], this.lon[a]);
    for (let k = 0; k < count; k++) {
      const i = start + (reversed ? count - 1 - k : k);
      out.push(this.geomLat[i], this.geomLon[i]);
    }
    out.push(this.lat[b], this.lon[b]);
  }

  /**
   * Visit every vertex whose coordinates fall inside the box.
   * Walks only the grid cells the box overlaps, so cost scales with the area
   * asked for rather than the size of the province.
   */
  forEachVertexInBox(
    minLat: number, minLon: number, maxLat: number, maxLon: number,
    fn: (vertex: number) => void,
  ): void {
    if (this.vertexCount === 0) return;

    const rLo = Math.max(0, Math.floor((minLat - this.gridMinLat) / this.gridStep));
    const rHi = Math.min(this.gridRows - 1, Math.floor((maxLat - this.gridMinLat) / this.gridStep));
    const cLo = Math.max(0, Math.floor((minLon - this.gridMinLon) / this.gridStep));
    const cHi = Math.min(this.gridCols - 1, Math.floor((maxLon - this.gridMinLon) / this.gridStep));

    for (let r = rLo; r <= rHi; r++) {
      for (let c = cLo; c <= cHi; c++) {
        const cell = r * this.gridCols + c;
        for (let k = this.cellStart[cell]; k < this.cellStart[cell + 1]; k++) {
          const v = this.cellItems[k];
          if (this.lat[v] < minLat || this.lat[v] > maxLat) continue;
          if (this.lon[v] < minLon || this.lon[v] > maxLon) continue;
          fn(v);
        }
      }
    }
  }

  /** Bounding box of the whole graph, in fixed-point coordinates. */
  bounds(): { minLat: number; minLon: number; maxLat: number; maxLon: number } {
    return {
      minLat: this.gridMinLat,
      minLon: this.gridMinLon,
      maxLat: this.gridMinLat + this.gridRows * this.gridStep,
      maxLon: this.gridMinLon + this.gridCols * this.gridStep,
    };
  }

  get bytes(): number {
    return this.offset.byteLength + this.target.byteLength + this.time.byteLength +
           this.length.byteLength + this.way.byteLength +
           this.cellStart.byteLength + this.cellItems.byteLength;
  }
}
