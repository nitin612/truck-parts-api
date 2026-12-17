const { waitUntil } = require('@vercel/functions');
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
    // Start the job, wait up to timeoutMs so fast work finishes before the response, then hand
    // anything still running to Vercel's waitUntil. Without that, Vercel pauses the function as
    // soon as the response is sent and a slow email (Gmail SMTP handshake) is silently lost.
    const work = Promise.resolve()
      .then(() => fallback())
      .catch((err) => {
        log?.warn({ jobType: type, err: err?.message || err }, 'Inline job fallback failed');
      });
    let timer;
    const finishedInTime = await Promise.race([
      work.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    clearTimeout(timer);
    if (!finishedInTime) {
      waitUntil(work);
      log?.info({ jobType: type }, 'Inline job still running, continuing after response');
    }
    return { queued: false, ranInline: true, finishedInTime };
  }

  return { queued: false };
};

/**
 * Keep a fire-and-forget promise (an email, say) running after the response is sent. On Vercel the
 * function is paused once it responds, so un-awaited work is otherwise lost; elsewhere this is a no-op
 * wrapper and the promise simply runs on.
 */
const runInBackground = (promise, label = 'background task') => {
  const guarded = Promise.resolve(promise).catch((err) => console.error(`[${label}]`, err?.message || err));
  waitUntil(guarded);
  return guarded;
};

module.exports = { enqueueJob, runInBackground };
