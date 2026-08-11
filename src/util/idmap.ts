/**
 * Open-addressing hash map from OSM ids to uint32 values.
 *
 * A JS `Map<number, number>` boxes every entry into a hash-table record with
 * pointers; measured cost is roughly 60-90 bytes per entry. Ontario needs
 * ~20 million entries to count node references, which is well over a gigabyte
 * of overhead for what is morally an array of pairs.
 *
 * This stores keys and values in two parallel typed arrays: 12 bytes per slot,
 * no per-entry objects, nothing for the GC to trace. At 0.7 load factor that is
 * ~17 bytes per live entry, a 4-5x saving, and lookups stay in cache.
 *
 * Collisions use linear probing, which is kinder to the cache line than
 * chaining. There is no delete. Nothing here needs it, and leaving it out means
 * no tombstones to deal with.
 */

/** Key 0 marks an empty slot. OSM ids start at 1, so this is unambiguous. */
const EMPTY = 0;

const MAX_LOAD = 0.7;

export class IdMap {
  private keys: Float64Array;
  private vals: Uint32Array;
  private mask: number;
  private limit: number;
  size = 0;

  constructor(initialCapacity = 1 << 16) {
    let cap = 1;
    while (cap < initialCapacity) cap <<= 1;
    this.keys = new Float64Array(cap);
    this.vals = new Uint32Array(cap);
    this.mask = cap - 1;
    this.limit = Math.floor(cap * MAX_LOAD);
  }

  get capacity(): number {
    return this.keys.length;
  }

  /**
   * Hash a value that may exceed 32 bits.
   *
   * OSM ids run past 2^32, so hashing only the low word would collide heavily
   * once ids cross that boundary. We fold the high word in with a golden-ratio
   * multiply, then run murmur3's finalizer to spread bits into the low
   * positions that the mask actually selects.
   */
  private hash(id: number): number {
    const lo = id >>> 0;
    const hi = Math.floor(id / 4294967296);
    let h = lo ^ Math.imul(hi, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) & this.mask;
  }

  /** Returns the stored value, or -1 if the key is absent. */
  get(id: number): number {
    const { keys, mask } = this;
    let i = this.hash(id);
    for (;;) {
      const k = keys[i];
      if (k === id) return this.vals[i];
      if (k === EMPTY) return -1;
      i = (i + 1) & mask;
    }
  }

  has(id: number): boolean {
    return this.get(id) !== -1;
  }

  set(id: number, value: number): void {
    const { keys, mask } = this;
    let i = this.hash(id);
    for (;;) {
      const k = keys[i];
      if (k === id) { this.vals[i] = value; return; }
      if (k === EMPTY) {
        keys[i] = id;
        this.vals[i] = value;
        if (++this.size > this.limit) this.grow();
        return;
      }
      i = (i + 1) & mask;
    }
  }

  /**
   * Add `delta` to the value for `id`, inserting it if absent.
   * Saturates at 0xffffffff rather than wrapping.
   *
   * This is the reference-counting primitive the graph extractor runs ~20
   * million times, so it is a single probe rather than a get-then-set pair.
   */
  increment(id: number, delta = 1): number {
    const { keys, mask } = this;
    let i = this.hash(id);
    for (;;) {
      const k = keys[i];
      if (k === id) {
        const next = Math.min(this.vals[i] + delta, 0xffffffff);
        this.vals[i] = next;
        return next;
      }
      if (k === EMPTY) {
        keys[i] = id;
        this.vals[i] = delta;
        if (++this.size > this.limit) this.grow();
        return delta;
      }
      i = (i + 1) & mask;
    }
  }

  /** Double capacity and reinsert. Amortized O(1) per insert overall. */
  private grow(): void {
    const oldKeys = this.keys;
    const oldVals = this.vals;
    const cap = oldKeys.length * 2;

    this.keys = new Float64Array(cap);
    this.vals = new Uint32Array(cap);
    this.mask = cap - 1;
    this.limit = Math.floor(cap * MAX_LOAD);

    const { keys, vals, mask } = this;
    for (let j = 0; j < oldKeys.length; j++) {
      const id = oldKeys[j];
      if (id === EMPTY) continue;
      let i = this.hash(id);
      while (keys[i] !== EMPTY) i = (i + 1) & mask;
      keys[i] = id;
      vals[i] = oldVals[j];
    }
  }

  /** Iterate live entries. Order is unspecified and changes across growth. */
  forEach(fn: (id: number, value: number) => void): void {
    const { keys, vals } = this;
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] !== EMPTY) fn(keys[i], vals[i]);
    }
  }

  /** Approximate heap footprint in bytes. */
  get bytes(): number {
    return this.keys.length * 12;
  }
}
