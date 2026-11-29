// src/cache.ts
// Reusable, security-safe in-memory TTL Cache + In-Flight Promise Deduplication helper.
//
// Safety Guarantees:
//   - Bounded size with automatic expired-entry pruning & oldest-entry eviction (no memory leaks).
//   - In-flight promise deduplication collapses concurrent identical reads into one shared call.
//   - Per-key & global invalidation generation counters prevent stale in-flight fetches from
//     overwriting fresh state if a mutation invalidates the key mid-flight.
//   - Rejected promises are NEVER cached (errors clean up `inFlight` immediately).
//   - Callers MUST NOT store secrets, private keys, session tokens, live pre-tx balances,
//     slot counters, or shutdown/anti-abuse flags in this cache.

export interface SafeCacheOptions {
  /** Default time-to-live in milliseconds for entries stored in this cache. */
  defaultTtlMs: number;
  /** Maximum number of cached keys before pruning/eviction triggers (default: 1000). */
  maxEntries?: number;
}

export interface GetOrLoadOptions<V> {
  /** Optional per-call TTL override in milliseconds (values <= 0 skip storing in cache). */
  ttlMs?: number;
  /** When true, bypasses both cached values and in-flight deduplication to force a live read. */
  bypassCache?: boolean;
  /** Optional predicate; returning false skips storing the resolved value in cache. */
  shouldCache?: (value: V) => boolean;
}

interface CacheEntry<V> {
  value: V;
  cachedAt: number;
  expiresAt: number;
}

export class SafeTtlCache<V = unknown> {
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry<V>>();
  private readonly inFlight = new Map<string, Promise<V>>();
  private readonly keyVersions = new Map<string, number>();
  private globalVersion = 0;

  constructor(opts: SafeCacheOptions) {
    this.defaultTtlMs = Math.max(0, Math.floor(opts.defaultTtlMs));
    this.maxEntries = Math.max(10, Math.floor(opts.maxEntries ?? 1_000));
  }

  private getKeyVersion(key: string): number {
    return this.keyVersions.get(key) ?? 0;
  }

  private bumpKeyVersion(key: string): void {
    this.keyVersions.set(key, this.getKeyVersion(key) + 1);
    if (this.keyVersions.size > this.maxEntries * 4) {
      // Bound keyVersions table by bumping globalVersion and resetting per-key map
      this.globalVersion += 1;
      this.keyVersions.clear();
    }
  }

  private prune(now: number): void {
    for (const [k, entry] of this.entries.entries()) {
      if (now >= entry.expiresAt) {
        this.entries.delete(k);
      }
    }
    if (this.entries.size >= this.maxEntries) {
      const excess = this.entries.size - this.maxEntries + 1;
      let removed = 0;
      for (const k of this.entries.keys()) {
        this.entries.delete(k);
        removed++;
        if (removed >= excess) break;
      }
    }
  }

  /** Returns a non-expired cached value for `key`, or `undefined` on miss/expiry. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  /** Stores `value` under `key` for `ttlMs` (defaults to `defaultTtlMs`). */
  set(key: string, value: V, ttlMs = this.defaultTtlMs): void {
    if (ttlMs <= 0) return;
    const now = Date.now();
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      this.prune(now);
    }
    this.entries.set(key, {
      value,
      cachedAt: now,
      expiresAt: now + ttlMs,
    });
  }

  /**
   * Returns a cached value if valid, shares an active in-flight promise if another caller
   * is already loading the same `key`, or executes `loader()` once and caches its result.
   * If `invalidate(key)` / `invalidatePrefix(...)` / `clear()` runs while `loader()` is
   * in flight, the stale result is returned to the caller without poisoning the cache.
   */
  async getOrLoad(
    key: string,
    loader: () => Promise<V>,
    opts?: GetOrLoadOptions<V>,
  ): Promise<V> {
    if (opts?.bypassCache) {
      return await loader();
    }

    const hit = this.get(key);
    if (hit !== undefined) {
      return hit;
    }

    const existingPromise = this.inFlight.get(key);
    if (existingPromise) {
      return await existingPromise;
    }

    const startGlobalVersion = this.globalVersion;
    const startKeyVersion = this.getKeyVersion(key);
    const effectiveTtl = opts?.ttlMs ?? this.defaultTtlMs;

    const loadPromise: Promise<V> = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        const notInvalidatedDuringFlight =
          this.globalVersion === startGlobalVersion &&
          this.getKeyVersion(key) === startKeyVersion;

        if (
          notInvalidatedDuringFlight &&
          effectiveTtl > 0 &&
          (opts?.shouldCache ? opts.shouldCache(value) : true)
        ) {
          this.set(key, value, effectiveTtl);
        }
        return value;
      })
      .finally(() => {
        if (this.inFlight.get(key) === loadPromise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, loadPromise);
    return await loadPromise;
  }

  /** Invalidates a single key and prevents any in-flight load of that key from populating cache. */
  invalidate(key: string): void {
    this.bumpKeyVersion(key);
    this.entries.delete(key);
    this.inFlight.delete(key);
  }

  /** Invalidates all cached & in-flight keys starting with `prefix`. */
  invalidatePrefix(prefix: string): void {
    let matchedAny = false;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k);
        this.bumpKeyVersion(k);
        matchedAny = true;
      }
    }
    for (const k of this.inFlight.keys()) {
      if (k.startsWith(prefix)) {
        this.inFlight.delete(k);
        this.bumpKeyVersion(k);
        matchedAny = true;
      }
    }
    if (!matchedAny) {
      // Bump globalVersion if a prefix invalidation happens when no keys are tracked yet
      this.globalVersion += 1;
    }
  }

  /** Clears all entries and invalidates all active in-flight loads. */
  clear(): void {
    this.globalVersion += 1;
    this.keyVersions.clear();
    this.entries.clear();
    this.inFlight.clear();
  }

  /** Returns lightweight diagnostic counters for observability. */
  stats(): { size: number; inFlightCount: number } {
    return {
      size: this.entries.size,
      inFlightCount: this.inFlight.size,
    };
  }
}

export function createSafeCache<V = unknown>(opts: SafeCacheOptions): SafeTtlCache<V> {
  return new SafeTtlCache<V>(opts);
}
