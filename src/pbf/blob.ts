/**
 * OSM PBF file framing.
 *
 * A .osm.pbf file is just a run of blobs, one after another:
 *
 *   4 bytes, big endian   length of the BlobHeader that follows
 *   BlobHeader            protobuf: type string and datasize
 *   Blob                  protobuf: the payload, usually zlib compressed
 *
 * There is no index, so the only way to reach blob N is to walk from the start.
 * Each blob unpacks to at most 32 MB and holds up to 8000 entities. That is what
 * makes the format streamable: only one blob is ever in memory.
 *
 * The first blob is always an OSMHeader with the bounding box and required
 * features. Everything after it is OSMData holding a PrimitiveBlock.
 */

import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { inflateSync, brotliDecompressSync, zstdDecompressSync } from 'node:zlib';
import { Reader, readU32BE } from './reader.ts';

export interface Blob {
  /** Either "OSMHeader" or "OSMData". */
  type: string;
  /** Decompressed payload, ready to parse as a PrimitiveBlock. */
  data: Uint8Array;
  /** Where this blob starts in the file. Handy for progress output. */
  offset: number;
}

/** BlobHeader: field 1 is the type string, field 3 is datasize. */
function parseBlobHeader(buf: Uint8Array): { type: string; datasize: number } {
  const r = new Reader(buf);
  let type = '';
  let datasize = 0;
  while (!r.done) {
    const field = r.tag();
    if (field === 1) type = r.string();
    else if (field === 3) datasize = r.varint();
    else r.skip();
  }
  return { type, datasize };
}

/**
 * Blob: exactly one payload field is set.
 *   1 raw (uncompressed)   2 raw_size   3 zlib
 *   4 lzma   6 lz4   7 zstd
 *
 * Geofabrik and the planet file both use zlib. zstd and brotli are free since
 * Node ships them. lzma and lz4 would mean adding a dependency, which defeats
 * the point of the project, so those throw instead of failing quietly.
 */
function parseBlob(buf: Uint8Array): Uint8Array {
  const r = new Reader(buf);
  let raw: Uint8Array | null = null;
  let compressed: Uint8Array | null = null;
  let codec = '';

  while (!r.done) {
    const field = r.tag();
    switch (field) {
      case 1: raw = r.bytes(); break;
      case 2: r.varint(); break; // raw_size is only a sizing hint
      case 3: compressed = r.bytes(); codec = 'zlib'; break;
      case 4: r.bytes(); codec = 'lzma'; break;
      case 6: r.bytes(); codec = 'lz4'; break;
      case 7: compressed = r.bytes(); codec = 'zstd'; break;
      default: r.skip();
    }
  }

  if (raw) return raw;
  if (!compressed) throw new Error(`blob has no payload (codec=${codec || 'none'})`);

  switch (codec) {
    case 'zlib': return inflateSync(compressed);
    case 'zstd': return zstdDecompressSync(compressed);
    case 'brotli': return brotliDecompressSync(compressed);
    default: throw new Error(`unsupported blob compression: ${codec}`);
  }
}

/**
 * Walk every blob in a .osm.pbf file.
 *
 * Reads go through a file handle at explicit offsets instead of a stream. That
 * way a caller can stop early, and later I can hand raw compressed blobs to
 * worker threads without reading the file twice.
 */
export async function* readBlobs(path: string): AsyncGenerator<Blob> {
  const fh: FileHandle = await open(path, 'r');
  try {
    const stat = await fh.stat();
    const size = stat.size;
    const lenBuf = new Uint8Array(4);
    let offset = 0;

    while (offset < size) {
      const startOffset = offset;

      const got = await fh.read(lenBuf, 0, 4, offset);
      if (got.bytesRead === 0) break;
      if (got.bytesRead < 4) throw new Error(`truncated blob length at ${offset}`);
      offset += 4;

      const headerLen = readU32BE(lenBuf, 0);
      // The spec caps BlobHeader at 64 KiB. Anything bigger means we lost sync
      // with the file, so stop rather than allocate something absurd.
      if (headerLen > 64 * 1024) {
        throw new Error(`implausible BlobHeader length ${headerLen} at ${offset - 4}`);
      }

      const headerBuf = new Uint8Array(headerLen);
      await fh.read(headerBuf, 0, headerLen, offset);
      offset += headerLen;

      const { type, datasize } = parseBlobHeader(headerBuf);

      const blobBuf = new Uint8Array(datasize);
      await fh.read(blobBuf, 0, datasize, offset);
      offset += datasize;

      yield { type, data: parseBlob(blobBuf), offset: startOffset };
    }
  } finally {
    await fh.close();
  }
}
