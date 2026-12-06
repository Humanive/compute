// Lightweight in-memory TTL + Stale-While-Revalidate (SWR) cache with
// in-flight request deduplication. Zero external dependencies.

interface CacheEntry<T> {
  value: T;
  fetchedAt: number;
}

export interface CacheResult<T> {
  value: T;
  cached: boolean;
  stale: boolean;
  age_ms: number;
}

export class SwrCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly versions = new Map<string, number>();

  async getOrFetch<T>(
    key: string,
    fetcher: () => Promise<T>,
    {
      ttlMs,
      staleMs = ttlMs * 4,
      forceRefresh = false,
      shouldCache = () => true,
    }: { ttlMs: number; staleMs?: number; forceRefresh?: boolean; shouldCache?: (val: T) => boolean }
  ): Promise<CacheResult<T>> {
    const now = Date.now();
    const existing = this.store.get(key) as CacheEntry<T> | undefined;

    if (!forceRefresh && existing) {
      const age = now - existing.fetchedAt;
      if (age <= ttlMs) {
        return { value: existing.value, cached: true, stale: false, age_ms: age };
      }
      if (age <= staleMs) {
        // Return stale snapshot immediately and refresh once in background
        if (!this.inflight.has(key)) {
          this.runFetch(key, fetcher, shouldCache).catch(() => {});
        }
        return { value: existing.value, cached: true, stale: true, age_ms: age };
      }
    }

    const value = await this.runFetch(key, fetcher, shouldCache);
    return { value, cached: false, stale: false, age_ms: 0 };
  }

  private runFetch<T>(
    key: string,
    fetcher: () => Promise<T>,
    shouldCache: (val: T) => boolean
  ): Promise<T> {
    const pending = this.inflight.get(key) as Promise<T> | undefined;
    if (pending) return pending;

    const version = this.versions.get(key) ?? 0;
    const p = fetcher()
      .then((val) => {
        if ((this.versions.get(key) ?? 0) === version && shouldCache(val)) {
          this.store.set(key, { value: val, fetchedAt: Date.now() });
        }
        return val;
      })
      .finally(() => {
        if (this.inflight.get(key) === p) {
          this.inflight.delete(key);
        }
      });
    this.inflight.set(key, p);
    return p;
  }

  delete(key: string): void {
    this.store.delete(key);
    this.inflight.delete(key);
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
  }

  invalidate(prefix = ""): void {
    if (!prefix) {
      for (const k of new Set([...this.store.keys(), ...this.inflight.keys()])) {
        this.versions.set(k, (this.versions.get(k) ?? 0) + 1);
      }
      this.store.clear();
      this.inflight.clear();
      return;
    }
    for (const k of new Set([...this.store.keys(), ...this.inflight.keys()])) {
      if (k.startsWith(prefix)) {
        this.store.delete(k);
        this.inflight.delete(k);
        this.versions.set(k, (this.versions.get(k) ?? 0) + 1);
      }
    }
  }
}

export const gatewayCache = new SwrCache();
