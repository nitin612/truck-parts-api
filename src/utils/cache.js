const { getRedisClient, isRedisReady } = require('../config/redis');

/**
 * Multi-tier Cache (L1 bounded per-instance Map + L2 Upstash Redis when configured)
 * with singleflight in-flight promise coalescing to prevent cache stampedes, plus
 * O(1) namespace version bumps for instant invalidation without slow Redis KEYS scans.
 */
const MAX_LOCAL_ENTRIES = 150;
const localStore = new Map();
const localVersions = new Map();
const inFlight = new Map();

const metrics = {
  hitsLocal: 0,
  hitsRedis: 0,
  misses: 0,
  coalesced: 0,
  invalidations: 0,
};

const getLocalVersion = (group) => localVersions.get(group) || 1;

const getGroupVersion = async (group) => {
  const redis = getRedisClient();
  if (!redis || !isRedisReady()) return getLocalVersion(group);
  try {
    const v = await redis.get(`aurex:cver:${group}`);
    const num = v ? parseInt(v, 10) : 1;
    const valid = Number.isFinite(num) && num > 0 ? num : 1;
    localVersions.set(group, valid);
    return valid;
  } catch {
    return getLocalVersion(group);
  }
};

const setLocal = (fullKey, value, ttlMs) => {
  if (localStore.size >= MAX_LOCAL_ENTRIES) {
    const oldestKey = localStore.keys().next().value;
    if (oldestKey) localStore.delete(oldestKey);
  }
  localStore.set(fullKey, { value, expiresAt: Date.now() + ttlMs });
};

const wrap = async (group, key, ttlSeconds, fetcher) => {
  const ver = await getGroupVersion(group);
  const fullKey = `${group}:v${ver}:${key}`;
  const now = Date.now();

  const localHit = localStore.get(fullKey);
  if (localHit && localHit.expiresAt > now) {
    metrics.hitsLocal++;
    return localHit.value;
  }
  if (localHit) localStore.delete(fullKey);

  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    try {
      const raw = await redis.get(`aurex:c:${fullKey}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        setLocal(fullKey, parsed, Math.min(ttlSeconds, 30) * 1000);
        metrics.hitsRedis++;
        return parsed;
      }
    } catch {
      // Fail-open to DB fetcher
    }
  }

  // Singleflight: coalesce concurrent misses for the same key inside this instance
  if (inFlight.has(fullKey)) {
    metrics.coalesced++;
    return inFlight.get(fullKey);
  }

  const promise = (async () => {
    metrics.misses++;
    const result = await fetcher();
    // Keep local fallback TTL short (<= 30s) so multi-instance updates propagate quickly even without Redis
    const localTtlMs = Math.min(ttlSeconds, 30) * 1000;
    setLocal(fullKey, result, localTtlMs);

    if (redis && isRedisReady()) {
      try {
        await redis.set(`aurex:c:${fullKey}`, JSON.stringify(result), 'EX', ttlSeconds);
      } catch {
        // Non-blocking
      }
    }
    return result;
  })().finally(() => {
    inFlight.delete(fullKey);
  });

  inFlight.set(fullKey, promise);
  return promise;
};

const invalidate = async (group) => {
  metrics.invalidations++;
  localVersions.set(group, getLocalVersion(group) + 1);
  for (const k of localStore.keys()) {
    if (k.startsWith(`${group}:`)) localStore.delete(k);
  }
  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    try {
      const next = await redis.incr(`aurex:cver:${group}`);
      localVersions.set(group, next);
    } catch {
      // Non-blocking
    }
  }
};

const clearLocal = () => {
  localStore.clear();
};

const stats = () => ({
  ...metrics,
  localSize: localStore.size,
  inFlight: inFlight.size,
  redisReady: isRedisReady(),
});

module.exports = { wrap, invalidate, clearLocal, stats };
