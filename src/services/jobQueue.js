const { createCircuitBreaker } = require('../utils/circuitBreaker');

const qstashBreaker = createCircuitBreaker('qstash', { failureThreshold: 3, cooldownMs: 60000 });

/**
 * Serverless-safe background job dispatcher.
 * When QSTASH_TOKEN and API_PUBLIC_URL are configured, publishes durable HTTP jobs with
 * retries + DLQ to Upstash QStash (/api/v1/internal/jobs). Otherwise executes fallback()
 * with a strict timeout guard so slow downstream APIs never stall checkout responses.
 */
const enqueueJob = async (type, payload, { fallback = null, timeoutMs = 2500, log = null } = {}) => {
  const token = (process.env.QSTASH_TOKEN || '').trim();
  const baseUrl = (process.env.API_PUBLIC_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '')).trim().replace(/\/$/, '');

  if (token && baseUrl) {
    const targetUrl = `${baseUrl}/api/v1/internal/jobs`;
    const queued = await qstashBreaker.exec(async () => {
      const res = await fetch(`https://qstash.upstash.io/v2/publish/${encodeURIComponent(targetUrl)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Upstash-Retries': '3',
        },
        body: JSON.stringify({ type, payload }),
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`QStash ${res.status}: ${txt}`);
      }
      log?.info({ jobType: type }, 'Queued background job via QStash');
      return true;
    }, (err) => {
      log?.warn({ jobType: type, err: err?.message || err }, 'QStash enqueue failed, using direct fallback');
      return false;
    });

    if (queued) return { queued: true, provider: 'qstash' };
  }

  if (typeof fallback === 'function') {
    try {
      // Cancel the timer once the job settles: a pending timer keeps the instance busy for nothing.
      let timer;
      try {
        await Promise.race([
          Promise.resolve().then(() => fallback()),
          new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      return { queued: false, ranInline: true };
    } catch (err) {
      log?.warn({ jobType: type, err: err.message }, 'Inline job fallback failed');
      return { queued: false, error: err.message };
    }
  }

  return { queued: false };
};

module.exports = { enqueueJob };
