const crypto = require('crypto');
const Order = require('../models/Order');
const { flushStorefrontRebuild } = require('../services/storefrontRebuildService');
const { submitPaths } = require('../services/indexNowService');
const { flushBlogViews } = require('../controllers/blogController');
const {
  sendOrderPlacedEmail,
  sendOrderConfirmedEmail,
  sendAdminNewOrderEmail
} = require('../services/notificationService');

// Vercel Cron calls these with "Authorization: Bearer <CRON_SECRET>" when CRON_SECRET is set on the project.
const isCronRequest = (request) => {
  const secret = process.env.CRON_SECRET;
  const given = request.headers.authorization || '';
  const expected = `Bearer ${secret}`;
  return Boolean(secret) && given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
};

// Verify Upstash QStash JWT signature (HS256 signed by QSTASH_CURRENT_SIGNING_KEY / QSTASH_NEXT_SIGNING_KEY).
const verifyQStashSignature = (request) => {
  const sig = request.headers['upstash-signature'];
  const keys = [process.env.QSTASH_CURRENT_SIGNING_KEY, process.env.QSTASH_NEXT_SIGNING_KEY].filter(Boolean);
  if (!sig || !keys.length) return false;
  const parts = String(sig).split('.');
  if (parts.length !== 3) return false;
  const [headerB64, payloadB64, signatureB64] = parts;
  const signingInput = `${headerB64}.${payloadB64}`;
  for (const key of keys) {
    const digest = crypto.createHmac('sha256', key).update(signingInput).digest('base64url');
    if (digest.length === signatureB64.length &&
      crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(signatureB64))) {
      return true;
    }
  }
  return false;
};

async function internalRoutes(fastify, options) {
  fastify.get('/storefront-rebuild', async (request, reply) => {
    if (!isCronRequest(request)) return reply.code(401).send({ success: false, error: 'Unauthorized' });
    const [rebuild, blogViews] = await Promise.all([
      flushStorefrontRebuild(request.log),
      flushBlogViews().catch((err) => ({ error: err.message }))
    ]);
    reply.send({ success: true, ...rebuild, blogViews });
  });

  fastify.post('/jobs', async (request, reply) => {
    if (!isCronRequest(request) && !verifyQStashSignature(request)) {
      return reply.code(401).send({ success: false, error: 'Unauthorized' });
    }
    const { type, payload = {} } = request.body || {};

    switch (type) {
      case 'ORDER_CONFIRMATION_EMAILS': {
        if (!payload.orderId) return reply.code(400).send({ success: false, error: 'Missing orderId' });
        const order = await Order.findById(payload.orderId);
        if (!order) return reply.send({ success: true, skipped: 'ORDER_NOT_FOUND' });
        const tasks = [
          order.orderStatus === 'Confirmed' || order.payment?.status === 'PAID'
            ? sendOrderConfirmedEmail(order)
            : sendOrderPlacedEmail(order),
          sendAdminNewOrderEmail(order, payload.adminOptions || undefined)
        ];
        await Promise.allSettled(tasks);
        return reply.send({ success: true, job: type });
      }

      case 'FLUSH_BLOG_VIEWS': {
        const res = await flushBlogViews();
        return reply.send({ success: true, job: type, ...res });
      }

      case 'INDEXNOW_SUBMIT': {
        await submitPaths(Array.isArray(payload.paths) ? payload.paths : [], request.log);
        return reply.send({ success: true, job: type });
      }

      case 'STOREFRONT_REBUILD': {
        const res = await flushStorefrontRebuild(request.log);
        return reply.send({ success: true, job: type, ...res });
      }

      default:
        return reply.code(400).send({ success: false, error: `Unknown job type: ${type}` });
    }
  });
}

module.exports = internalRoutes;
