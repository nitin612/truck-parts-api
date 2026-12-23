const Product = require('../models/Product');
const Brand = require('../models/Brand');
const escapeRegExp = require('../utils/escapeRegExp');

const handleAssistantChat = async (userMessage, history = []) => {
  const query = String(userMessage || '').toLowerCase().slice(0, 300);
  const pattern = escapeRegExp(query);
  
  // Search products in MongoDB matching user query
  let matchedProducts = [];
  try {
    matchedProducts = await Product.find({
      status: 'PUBLISHED',
      $or: [
        { name: { $regex: pattern, $options: 'i' } },
        { sku: { $regex: pattern, $options: 'i' } },
        { oemPartNumber: { $regex: pattern, $options: 'i' } },
        { alternatePartNumbers: { $regex: pattern, $options: 'i' } },
        { 'fitments.make': { $regex: pattern, $options: 'i' } },
        { 'fitments.model': { $regex: pattern, $options: 'i' } }
      ]
    }).limit(4).select('name sku oemPartNumber pricing images condition dimensions');
  } catch (err) {
    console.error('Chat AI query error:', err.message);
  }

  let replyText = '';
  let recommendations = [];

  if (matchedProducts.length > 0) {
    replyText = `I found ${matchedProducts.length} matching heavy truck parts for your query: "${userMessage}". Here are the top matches from our catalog with current availability:`;
    recommendations = matchedProducts.map(p => ({
      id: p._id,
      name: p.name,
      sku: p.sku,
      oem: p.oemPartNumber,
      price: p.pricing.sellingPrice,
      image: p.images?.[0]?.url || '',
      condition: p.condition
    }));
  } else if (query.includes('vin') || query.includes('chassis')) {
    replyText = `For exact VIN / Chassis part verification, you can submit an online RFQ with your 17-digit VIN number or contact our heavy parts desk directly. Our specialists will cross-reference the OEM parts catalog to ensure 100% fitment.`;
  } else if (query.includes('freight') || query.includes('shipping') || query.includes('pallet')) {
    replyText = `We ship nationwide from Campbellfield VIC via live courier freight quotes calculated at checkout by weight, dimensions and postcode, or free Click & Collect from Campbellfield VIC. Items marked Pickup Only can be collected in Campbellfield VIC or quoted separately by our freight desk.`;
  } else if (query.includes('warranty') || query.includes('guarantee')) {
    replyText = `All our commercial truck parts are covered by a minimum 12-Month / 100,000 km manufacturer warranty against manufacturing defects.`;
  } else {
    replyText = `Welcome to Aurex Truck Parts Support! I can help you find OEM replacement parts by Truck Make (Kenworth, Mack, Volvo, Scania, Freightliner, Isuzu), Part SKU, OEM Number, or cross-reference. How can I assist your fleet today?`;
  }

  return {
    reply: replyText,
    products: recommendations
  };
};

module.exports = {
  handleAssistantChat
};
