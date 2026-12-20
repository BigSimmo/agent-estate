const ME_CACHE_MAX_ENTRIES = 1000;
const DEFAULT_TTL_MS = 10_000;

// Bounded TTL cache for /api/me lookups: expired entries are dropped on read, the Map is capped
// (oldest insertion evicted first) and an unref'd sweep removes expired entries. Caches the same values as before.
export function createMeCache({ ttlMs = DEFAULT_TTL_MS, maxEntries = ME_CACHE_MAX_ENTRIES, now = Date.now } = {}) {
  const map = new Map();
  return {
    get(key) {
      const entry = map.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt > now()) return entry.caller;
      map.delete(key);
      return undefined;
    },
    set(key, caller) {
      map.delete(key);
      map.set(key, { caller, expiresAt: now() + ttlMs });
      while (map.size > maxEntries) map.delete(map.keys().next().value);
    },
    sweep() {
      const t = now();
      for (const [k, v] of map) if (v.expiresAt <= t) map.delete(k);
    },
    get size() { return map.size; },
  };
}
