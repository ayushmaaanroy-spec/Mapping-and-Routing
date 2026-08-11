# Mapping and Routing

A routing engine built from scratch on raw OpenStreetMap data.

No map libraries. No tile providers. No existing routing engine. No npm
dependencies at all. Node 24 strips TypeScript on its own, so there is no build
step either. Every file here runs directly.

Scope is province level (Ontario), and the goal is routing and directions.

---

## Why this is harder than it looks

Routing seems like a solved textbook problem until you meet real data. Dijkstra
over a province is about 5 million edges. A naive version answers Toronto to
Windsor in seconds. Google answers in single digit milliseconds. Closing that
gap is basically the whole project.

The road network also is not a graph when you get it. OSM gives you ways, which
are polylines with tags. They cross each other without connecting, they encode
one way streets in a tag with about eight legal spellings, and "no left turn
here" is a relation pointing at three separate objects. Turning that into a
graph where an edge means "you are allowed to drive this" is most of the work.

## Pipeline

```
  ontario-latest.osm.pbf
          |
          |  [1] decode          hand written protobuf reader
          v
  nodes / ways / relations
          |
          |  [2] extract         apply the profile, find real intersections
          v
  routing graph  (CSR adjacency, typed arrays)
          |
          |  [3] contract        contraction hierarchies
          v
  contracted graph  (+ shortcuts)
          |
          |  [4] query           bidirectional search, about a millisecond
          v
  path -> turn by turn directions
```

## Layout

```
src/pbf/reader.ts          protobuf wire format: varints, zigzag, packed fields
src/pbf/blob.ts            .osm.pbf framing and decompression
src/pbf/primitive.ts       string tables, delta decoded dense nodes, ways
src/graph/profile.ts       what a car can drive, and how fast
src/graph/extract.ts       ways -> graph, three streaming passes
src/graph/csr.ts           CSR adjacency + grid index for nearest vertex
src/graph/restrictions.ts  OSM relations -> banned turn pairs
src/graph/expanded.ts      road graph -> turn graph
src/graph/store.ts         binary graph cache
src/route/dijkstra.ts      the slow, obviously correct baseline
src/route/edge_dijkstra.ts turn aware search
src/route/ch.ts            contraction hierarchies
src/route/ch_turn.ts       turn aware queries
src/route/ch_store.ts      hierarchy cache
src/route/instructions.ts  edges -> directions
src/route/validate.ts      random query comparison against the baseline
src/server.ts              HTTP server for the viewer
web/index.html             the viewer, one file
test/selftest.ts           builds a synthetic .osm.pbf and round trips it
```

## Results on Ontario

`ontario-latest.osm.pbf`, 969 MB, from Geofabrik.

| | |
|---|---|
| routable ways | 1,014,010 |
| junctions | 1,336,413 |
| directed edges | 3,186,066 |
| network length | 315,385 km |
| graph memory | 98 MB |
| build time | 91 s |

Windsor City Hall to Toronto City Hall comes out at **369.0 km, 3h 43m**,
against Google's roughly 370 km and 3h 40m. The route runs down the 401 through
Tilbury, London, Woodstock and Oakville.

### Turn restrictions

Ontario has 13,293 usable turn restrictions and 12,706 of them resolve onto
graph edges. With banned U turns that comes to 2.75M forbidden
(in edge, out edge) pairs.

Across 300 random routes of 1 to 6 km, enforcing them changes **15.6%** of
routes, by 1.42% on average and 11.8% at worst.

### Contraction hierarchies

Two hierarchies get built. One over the junction graph, one over the turn graph.

| | Dijkstra | CH |
|---|---|---|
| junction graph, vertices settled | 638,259 | **633** |
| junction graph, query time | 327.8 ms | **1.00 ms** |
| turn graph, vertices settled | 193,205 | **707** |
| turn graph, query time | 121.4 ms | **1.20 ms** |

Both are exact. Every sampled query matched the Dijkstra baseline to the bit.
That check lives in `src/route/validate.ts` and runs on every change, because a
fast wrong answer is worth nothing.

Preprocessing costs 61 s for the junction graph and 513 s for the turn graph.
The turn graph is denser, so it generates far more shortcuts: +169.7% against
+66.8%. Both get cached to disk.

## Design notes

**Decoding protobuf by hand.** Generated protobuf code allocates an object per
message. A province has around 40 million nodes, so that is 40 million
allocations for the GC to walk. Reading the wire format straight off a
`Uint8Array` means the hot path allocates nothing. `TagView` is a single reused
instance that indexes into the current block's string table.

**Numbers instead of BigInt.** OSM ids are int64 on paper, but the largest node
id in existence is about 1.3e10, well under `Number.MAX_SAFE_INTEGER` (9.0e15).
Doubles are much faster than BigInt and work with typed arrays.

**Turn restrictions change the graph, not the algorithm.** A hierarchy built
over the junction graph can create shortcuts through illegal turns, because
contraction removes vertices and a vertex does not remember how you arrived. So
instead of teaching contraction about restrictions, contract the edge expanded
graph, where vertices are directed edges and edges are legal turns. An illegal
turn is simply one that does not exist. `preprocess` needed no changes for
this. It takes a `SearchGraph` of `{vertexCount, offset, target, weight}`, so
the same code contracts either graph.

**Keeping query scratch alive.** The first working CH measured only 6x faster
despite settling 236x fewer vertices. The search was fine. Each query was
allocating and zeroing six N sized arrays. `ChQuery` now keeps its buffers and
uses a stamp counter, so clearing is free. That alone took it from 6x to 327x.

## Running

```bash
node test/selftest.ts                                    # decoder round trip
node src/cli.ts scan   data/ontario-latest.osm.pbf       # what is in the file
node src/cli.ts build  data/ontario-latest.osm.pbf       # build and cache
node src/cli.ts route  data/ontario-latest.osm.pbf "42.3149,-83.0364" "43.6534,-79.3841"
node src/cli.ts bench  data/ontario-latest.osm.pbf 300 1 6
node src/cli.ts ch     data/ontario-latest.osm.pbf       # junction graph CH
node src/cli.ts chturn data/ontario-latest.osm.pbf       # turn aware CH
node src/cli.ts serve  data/ontario-latest.osm.pbf       # viewer on :8787
```

Province sized runs need a bigger heap, so prefix with
`node --max-old-space-size=14336`.

Extracts go in `data/`. Everything under it is gitignored, including the
`.graph`, `.ch-time` and `.chturn-time` caches, which all rebuild from the
`.osm.pbf`.

## The viewer

```bash
node --max-old-space-size=14336 src/cli.ts serve data/ontario-latest.osm.pbf
```

Click once for a start, again for a destination. Or type coordinates as
`lat, lon` into the two boxes and hit Enter. Drag to pan, scroll to zoom.

The page is one HTML file with hand written Web Mercator, a canvas renderer, and
binary road geometry fetched per viewport. Roads go over the wire as packed
`Float32Array`s because a downtown Toronto viewport is around 45,000 segments,
and as JSON that is megabytes of ASCII to parse on every pan.

Edges store their shape points. Routing only needs junctions, but drawn that way
every curve turns into a corner cutting straight line, so the graph keeps the
interior points once per physical road and the reverse direction points at the
same range.

The basemap is deliberately rough. There is no highway class stored per edge, so
roads get filtered and coloured by derived speed (length / time). That works up
close and looks fragmented zoomed out to a whole province. Rendering here is a
way to see routes, not a goal in itself.

## Not done

- **No search or geocoding.** You cannot type a place name, only coordinates.
- **1,230 via way turn restrictions are ignored.** They span an intermediate way
  instead of a single junction, so they need path matching, not a lookup.
- **No lane guidance or exit numbers** in the directions.
- The province zoom basemap needs highway class per edge to look right.

None of these are correctness bugs in the router.

## Data

Extracts come from [Geofabrik](https://download.geofabrik.de/) and are ODbL
licensed. They are not in this repo.
