const shippingController = require('../controllers/shippingController');

const perMinute = (max) => ({ rateLimit: { max, timeWindow: '1 minute' } });

async function shippingRoutes(fastify, options) {
  fastify.get('/rates', shippingController.getShippingRates);
  fastify.post('/quotes', { config: perMinute(25) }, shippingController.getLiveQuotes);
  fastify.get('/track/:reference', shippingController.getTrackingInfo);
  fastify.get('/track/:carrier/:trackingNumber', shippingController.getTrackingInfo);
}

module.exports = shippingRoutes;
