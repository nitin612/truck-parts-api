const {
  calculateFreightRates,
  getLiveFreightQuotes,
  trackLiveShipment
} = require('../services/shippingService');
const transdirectService = require('../services/transdirectService');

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
  getTrackingInfo
};
