/**
 * Protobuf wire format reader.
 *
 * I decode protobuf by hand instead of generating code from .proto files. OSM
 * only uses a few wire types, and the hot loop reads millions of packed
 * varints, so working straight off a Uint8Array is faster.
 *
 * Wire types used here:
 *   0 varint          int32, int64, uint64, sint64, bool, enum
 *   2 length delim    string, bytes, sub messages, packed repeated
 *   1 and 5 are fixed width. OSM never uses them, so skip() just jumps past.
 *
 * 64 bit values come back as JS numbers. That is safe for OSM. The biggest node
 * id in existence is about 1.3e10, well under Number.MAX_SAFE_INTEGER (9e15).
 */

const POW32 = 4294967296; // 2^32

export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_BYTES = 2;
export const WIRE_FIXED32 = 5;

export class Reader {
  buf: Uint8Array;
  pos: number;
  end: number;

  constructor(buf: Uint8Array, pos = 0, end = -1) {
    this.buf = buf;
    this.pos = pos;
    this.end = end < 0 ? buf.length : end;
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  wireType = 0;

  /** Read a field tag. Returns the field number and stores the wire type. */
  tag(): number {
    const t = this.varint();
    this.wireType = t & 0x7;
    return t >>> 3;
  }

  /**
   * Decode a base 128 varint. Each byte holds 7 bits, low group first, and the
   * top bit is set on every byte except the last.
   *
   * The first four bytes fit in a 32 bit int, so they stay on the fast path.
   * The fifth byte straddles the boundary: 4 bits go to the low word and 3 to
   * the high word. So peek it without consuming and let varintTail re read it.
   */
  varint(): number {
    const b = this.buf;
    let v: number;
    let byte: number;

    byte = b[this.pos++]; v = byte & 0x7f;         if (byte < 0x80) return v;
    byte = b[this.pos++]; v |= (byte & 0x7f) << 7;  if (byte < 0x80) return v;
    byte = b[this.pos++]; v |= (byte & 0x7f) << 14; if (byte < 0x80) return v;
    byte = b[this.pos++]; v |= (byte & 0x7f) << 21; if (byte < 0x80) return v;
    byte = b[this.pos];   v |= (byte & 0x0f) << 28;

    return this.varintTail(v);
  }

  /** Bytes 5 to 10 of a varint, for values that spill past 32 bits. */
  private varintTail(low: number): number {
    const b = this.buf;
    let hi: number;
    let byte: number;

    byte = b[this.pos++]; hi  = (byte & 0x70) >> 4; if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x7f) << 3;  if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x7f) << 10; if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x7f) << 17; if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x7f) << 24; if (byte < 0x80) return join(low, hi);
    byte = b[this.pos++]; hi |= (byte & 0x01) << 31; if (byte < 0x80) return join(low, hi);

    throw new Error('varint exceeded 10 bytes');
  }

  /**
   * Zigzag varint (protobuf sint32 and sint64).
   *
   * Zigzag maps signed to unsigned so small negatives stay short:
   * 0 to 0, minus 1 to 1, 1 to 2, minus 2 to 3. The usual bit trick
   * (n >>> 1) ^ -(n & 1) only works on 32 bits, so undo it in floating point.
   * That stays exact below 2^53.
   */
  svarint(): number {
    const n = this.varint();
    return n % 2 === 0 ? n / 2 : -(n + 1) / 2;
  }

  /** Length delimited bytes. Returns a view into the buffer, no copy. */
  bytes(): Uint8Array {
    const len = this.varint();
    const start = this.pos;
    this.pos = start + len;
    return this.buf.subarray(start, this.pos);
  }

  /** Length delimited UTF-8 string. */
  string(): string {
    return utf8(this.bytes());
  }

  /** A reader scoped to the next length delimited field. */
  sub(): Reader {
    const len = this.varint();
    const start = this.pos;
    this.pos = start + len;
    return new Reader(this.buf, start, this.pos);
  }

  /**
   * Packed repeated varints, appended to out.
   * Used for way node refs, dense node ids, and coordinate deltas.
   */
  packedVarint(out: number[]): number[] {
    // Bind the length first. Writing `this.pos + this.varint()` reads pos
    // before varint() advances it, so end lands on the length prefix and every
    // packed field comes up one byte short.
    const len = this.varint();
    const end = this.pos + len;
    while (this.pos < end) out.push(this.varint());
    return out;
  }

  /** Packed repeated zigzag varints, appended to out. */
  packedSvarint(out: number[]): number[] {
    const len = this.varint();
    const end = this.pos + len;
    while (this.pos < end) out.push(this.svarint());
    return out;
  }

  /** Jump past a field without decoding it. */
  skip(): void {
    switch (this.wireType) {
      case WIRE_VARINT: this.varint(); break;
      // Same trap as packedVarint. `pos += varint()` reads the old pos before
      // the length is consumed, so bind it first.
      case WIRE_BYTES: { const len = this.varint(); this.pos += len; break; }
      case WIRE_FIXED64: this.pos += 8; break;
      case WIRE_FIXED32: this.pos += 4; break;
      default: throw new Error(`unknown wire type ${this.wireType}`);
    }
  }
}

/** Put the two 32 bit halves back together. Exact below 2^53. */
function join(low: number, hi: number): number {
  return (hi >>> 0) * POW32 + (low >>> 0);
}

const decoder = new TextDecoder('utf-8');

export function utf8(b: Uint8Array): string {
  return decoder.decode(b);
}

/** Big endian uint32. Only the blob framing needs this, outside the protobuf. */
export function readU32BE(b: Uint8Array, pos: number): number {
  return ((b[pos] << 24) | (b[pos + 1] << 16) | (b[pos + 2] << 8) | b[pos + 3]) >>> 0;
}
