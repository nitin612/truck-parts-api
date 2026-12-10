const Redis = require('ioredis');

let client = null;
let initialized = false;

/**
 * Shared Redis client across rate limiting, L3 cache, idempotency checks, and counters.
 * Returns null when REDIS_URL is unset; fail-open options keep the API up if Redis blips.
 */
const getRedisClient = (logger = null) => {
  if (!process.env.REDIS_URL) return null;
  if (!initialized) {
    initialized = true;
    client = new Redis(process.env.REDIS_URL, {
      connectTimeout: 1000,
      commandTimeout: 800,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: false,
    });
    client.on('error', (err) => {
      if (logger?.warn) logger.warn({ err: err.message }, 'Redis connection error');
      else console.warn('[Redis warning]:', err.message);
    });
  }
  return client;
};

const isRedisReady = () => Boolean(client && client.status === 'ready');

module.exports = { getRedisClient, isRedisReady };
