/**
 * Binary min-heap of (cost, item) pairs over typed arrays.
 *
 * Uses lazy deletion rather than decrease-key: a relaxed item is pushed again
 * and stale pops are discarded by the caller checking a `done` flag. On road
 * networks each item is reinserted only a couple of times, so the wasted space
 * is small and we avoid maintaining a position index entirely.
 */
export class Heap {
  private cost: Float64Array;
  private item: Uint32Array;
  size = 0;

  /** Cost of the most recent pop. */
  poppedCost = 0;

  constructor(capacity = 1024) {
    this.cost = new Float64Array(capacity);
    this.item = new Uint32Array(capacity);
  }

  private grow(): void {
    const c = new Float64Array(this.cost.length * 2);
    const i = new Uint32Array(this.item.length * 2);
    c.set(this.cost); i.set(this.item);
    this.cost = c; this.item = i;
  }

  push(cost: number, item: number): void {
    if (this.size === this.cost.length) this.grow();
    let i = this.size++;
    this.cost[i] = cost;
    this.item[i] = item;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.cost[parent] <= this.cost[i]) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  /** Least cost currently in the heap. Caller must check `size` first. */
  peekCost(): number {
    return this.cost[0];
  }

  pop(): number {
    const item = this.item[0];
    this.poppedCost = this.cost[0];

    const last = --this.size;
    this.cost[0] = this.cost[last];
    this.item[0] = this.item[last];

    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let min = i;
      if (l < this.size && this.cost[l] < this.cost[min]) min = l;
      if (r < this.size && this.cost[r] < this.cost[min]) min = r;
      if (min === i) break;
      this.swap(i, min);
      i = min;
    }
    return item;
  }

  private swap(a: number, b: number): void {
    const c = this.cost[a]; this.cost[a] = this.cost[b]; this.cost[b] = c;
    const t = this.item[a]; this.item[a] = this.item[b]; this.item[b] = t;
  }

  clear(): void { this.size = 0; }
}
