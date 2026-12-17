const shippingController = require('../controllers/shippingController');

const perMinute = (max) => ({ rateLimit: { max, timeWindow: '1 minute' } });

async function shippingRoutes(fastify, options) {
  fastify.get('/rates', shippingController.getShippingRates);
  fastify.post('/quotes', { config: perMinute(25) }, shippingController.getLiveQuotes);
  // Checkout address autocomplete: suburb/postcode (Transdirect) and street (Google Places, when keyed)
  fastify.get('/localities', { config: perMinute(90) }, shippingController.searchLocalities);
  fastify.get('/address-suggestions', { config: perMinute(60) }, shippingController.addressSuggestions);
  fastify.get('/address-details/:placeId', { config: perMinute(30) }, shippingController.addressDetails);
  fastify.get('/track/:reference', shippingController.getTrackingInfo);
  fastify.get('/track/:carrier/:trackingNumber', shippingController.getTrackingInfo);
}

module.exports = shippingRoutes;
