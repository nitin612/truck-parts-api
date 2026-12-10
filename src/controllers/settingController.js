const SiteSetting = require('../models/SiteSetting');
const cache = require('../utils/cache');

const getSettings = async (request, reply) => {
  const payload = await cache.wrap('settings', 'site', 300, async () => {
    let settings = await SiteSetting.findOne().lean();
    if (!settings) {
      const created = await SiteSetting.create({});
      settings = created.toObject();
    }
    return {
      success: true,
      settings,
      data: { settings }
    };
  });
  reply.send(payload);
};

const updateSettings = async (request, reply) => {
  let settings = await SiteSetting.findOne();
  const updateData = { ...(request.body || {}) };
  delete updateData._id;
  delete updateData.createdAt;
  delete updateData.updatedAt;
  delete updateData.__v;

  if (!settings) {
    settings = await SiteSetting.create(updateData);
  } else {
    Object.assign(settings, updateData);
    await settings.save();
  }
  await cache.invalidate('settings');
  reply.send({
    success: true,
    message: 'Settings updated successfully',
    settings,
    data: { settings }
  });
};

const resetSettings = async (request, reply) => {
  await SiteSetting.deleteMany({});
  const settings = await SiteSetting.create({
    storeName: 'Aurex Truck Parts',
    shortName: 'Aurex',
    phone: '+61 414 730 467',
    email: 'info@aurextruckparts.com.au',
    address: '77 Capital Link Drive, Campbellfield VIC 3061',
    hours: 'Mon – Fri: 9:00 AM – 5:00 PM',
    freeFreightOver: null,
    standardFee: 18,
    expressFee: 39,
    abn: 'ABN 47 670 781 254',
    announcement: 'Shipped Australia-wide from Campbellfield VIC, with live freight rates at checkout.',
    showAnnouncement: true
  });
  await cache.invalidate('settings');
  reply.send({
    success: true,
    message: 'Settings reset to factory defaults',
    settings,
    data: { settings }
  });
};

module.exports = {
  getSettings,
  updateSettings,
  resetSettings
};

