/**
 * Lightweight bounded LRU cache with entry-count and approximate byte-size caps.
 *
 * Uses Map insertion order for O(1) recency updates and oldest-first eviction.
 */
export interface BoundedLruCacheOptions<V> {
  maxEntries: number;
  maxBytes?: number;
  sizeOf?: (value: V) => number;
}

interface CacheSlot<V> {
  value: V;
  bytes: number;
}

export class BoundedLruCache<K, V> {
  private readonly slots = new Map<K, CacheSlot<V>>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly sizeOf: (value: V) => number;
  private bytesTotal = 0;

  constructor(options: BoundedLruCacheOptions<V>) {
    this.maxEntries = Math.max(1, options.maxEntries);
    this.maxBytes =
      options.maxBytes !== undefined && Number.isFinite(options.maxBytes)
        ? Math.max(1, options.maxBytes)
        : Number.POSITIVE_INFINITY;
    this.sizeOf = options.sizeOf ?? (() => 1);
  }

  get size(): number {
    return this.slots.size;
  }

  get totalBytes(): number {
    return this.bytesTotal;
  }

  has(key: K): boolean {
    return this.slots.has(key);
  }

  peek(key: K): V | undefined {
    return this.slots.get(key)?.value;
  }

  get(key: K): V | undefined {
    const slot = this.slots.get(key);
    if (!slot) return undefined;
    this.slots.delete(key);
    this.slots.set(key, slot);
    return slot.value;
  }

  set(key: K, value: V): K[] {
    const existing = this.slots.get(key);
    if (existing) {
      this.bytesTotal = Math.max(0, this.bytesTotal - existing.bytes);
      this.slots.delete(key);
    }
    const bytes = Math.max(0, this.sizeOf(value));
    this.slots.set(key, { value, bytes });
    this.bytesTotal += bytes;
    return this.evictOverflow();
  }

  delete(key: K): boolean {
    const existing = this.slots.get(key);
    if (!existing) return false;
    this.bytesTotal = Math.max(0, this.bytesTotal - existing.bytes);
    this.slots.delete(key);
    return true;
  }

  clear(): void {
    this.slots.clear();
    this.bytesTotal = 0;
  }

  private evictOverflow(): K[] {
    const evicted: K[] = [];
    while (
      this.slots.size > this.maxEntries ||
      (this.slots.size > 1 && this.bytesTotal > this.maxBytes)
    ) {
      const oldest = this.slots.entries().next();
      if (oldest.done) break;
      const [key, slot] = oldest.value;
      this.slots.delete(key);
      this.bytesTotal = Math.max(0, this.bytesTotal - slot.bytes);
      evicted.push(key);
    }
    return evicted;
  }
}
