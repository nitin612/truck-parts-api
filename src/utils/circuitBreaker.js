/**
 * Lightweight per-instance Circuit Breaker for non-critical external HTTP dependencies.
 * Prevents stalled third-party webhooks/services from tying up serverless worker concurrency.
 */
const breakers = new Map();

const createCircuitBreaker = (name, { failureThreshold = 3, cooldownMs = 30000 } = {}) => {
  if (breakers.has(name)) return breakers.get(name);

  let state = 'CLOSED'; // CLOSED | OPEN | HALF_OPEN
  let failures = 0;
  let openedAt = 0;

  const exec = async (fn, fallback = null) => {
    const now = Date.now();
    if (state === 'OPEN') {
      if (now - openedAt < cooldownMs) {
        return typeof fallback === 'function' ? fallback('CIRCUIT_OPEN') : fallback;
      }
      state = 'HALF_OPEN';
    }

    try {
      const res = await fn();
      failures = 0;
      state = 'CLOSED';
      return res;
    } catch (err) {
      failures++;
      if (failures >= failureThreshold || state === 'HALF_OPEN') {
        state = 'OPEN';
        openedAt = Date.now();
      }
      if (fallback !== null) {
        return typeof fallback === 'function' ? fallback(err) : fallback;
      }
      throw err;
    }
  };

  const getState = () => ({ name, state, failures, openedAt });
  const api = { exec, getState };
  breakers.set(name, api);
  return api;
};

const getBreakerStates = () => [...breakers.values()].map((b) => b.getState());

module.exports = { createCircuitBreaker, getBreakerStates };
