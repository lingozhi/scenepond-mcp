interface CacheNode<V> {
  value: V;
  expiresAtMs: number; // 0 means no TTL expiration
}

/**
 * Bounded LRU + TTL cache using Map insertion-order eviction.
 * Prevents unbounded memory growth in 24/7 multi-tenant remote HTTP servers.
 */
export class BoundedTtlCache<K, V> {
  private readonly store = new Map<K, CacheNode<V>>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  get size(): number {
    return this.store.size;
  }

  get(key: K, nowMs = Date.now()): V | undefined {
    const node = this.store.get(key);
    if (!node) return undefined;
    if (node.expiresAtMs > 0 && nowMs >= node.expiresAtMs) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh recency
    this.store.delete(key);
    this.store.set(key, node);
    return node.value;
  }

  set(key: K, value: V, expiresAtMs = 0): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      this.evictExpiredOrOldest();
    }
    this.store.set(key, { value, expiresAtMs });
  }

  delete(key: K): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  private evictExpiredOrOldest(): void {
    const nowMs = Date.now();
    for (const [k, node] of this.store.entries()) {
      if (node.expiresAtMs > 0 && nowMs >= node.expiresAtMs) {
        this.store.delete(k);
      }
    }
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }
}
