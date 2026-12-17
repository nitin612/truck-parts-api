const {
  calculateFreightRates,
  getLiveFreightQuotes,
  trackLiveShipment
} = require('../services/shippingService');
const transdirectService = require('../services/transdirectService');
const placesService = require('../services/placesService');

const getShippingRates = async (request, reply) => {
  const { totalWeightKg = 5, postalCode = '2000', hasForklift = true } = request.query || {};

  const rates = calculateFreightRates({
    totalWeightKg: Number(totalWeightKg),
    postalCode: String(postalCode),
    hasForklift: hasForklift === 'true' || hasForklift === true
  });

  reply.send({
    success: true,
    data: { rates, transdirectConfigured: transdirectService.isConfigured() }
  });
};

const getLiveQuotes = async (request, reply) => {
  const { items = [], receiver = {}, hasForklift = true } = request.body || {};
  const result = await getLiveFreightQuotes({
    items: Array.isArray(items) ? items : [],
    receiver: receiver && typeof receiver === 'object' ? receiver : {},
    hasForklift: hasForklift !== false
  });

  reply.send({
    success: true,
    ...result,
    data: result
  });
};

// Checkout suburb / postcode suggestions. Never fails the page: an outage just means no suggestions.
const searchLocalities = async (request, reply) => {
  const q = String(request.query?.q || '');
  let localities = [];
  // lookupOk=false means the list could not be checked (outage / no key), not that the place doesn't exist.
  let lookupOk = false;
  try {
    if (transdirectService.isConfigured()) {
      localities = await transdirectService.searchLocations(q);
      lookupOk = true;
    }
  } catch (err) {
    request.log?.warn?.({ err: err?.message }, 'locality lookup failed');
  }
  reply
    .header('Cache-Control', localities.length ? 'public, max-age=3600, s-maxage=86400' : 'no-store')
    .send({ success: true, data: { localities, lookupOk } });
};

const addressSuggestions = async (request, reply) => {
  const { q = '', session } = request.query || {};
  let result = { enabled: placesService.isConfigured(), suggestions: [] };
  try {
    result = await placesService.suggestAddresses(q, session);
  } catch (err) {
    request.log?.warn?.({ err: err?.message }, 'address suggestions failed');
  }
  reply.header('Cache-Control', 'no-store').send({ success: true, data: result });
};

const addressDetails = async (request, reply) => {
  const { placeId } = request.params || {};
  const { session } = request.query || {};
  let result = { enabled: placesService.isConfigured(), address: null };
  try {
    result = await placesService.getAddressDetails(placeId, session);
  } catch (err) {
    request.log?.warn?.({ err: err?.message }, 'address details failed');
  }
  reply.header('Cache-Control', 'no-store').send({ success: true, data: result });
};

const getTrackingInfo = async (request, reply) => {
  const { carrier, trackingNumber, reference } = request.params || {};
  const tracking = await trackLiveShipment(carrier, trackingNumber || reference);

  reply.send({
    success: true,
    data: { tracking }
  });
};

module.exports = {
  getShippingRates,
  getLiveQuotes,
  searchLocalities,
  addressSuggestions,
  addressDetails,
  getTrackingInfo
};
