const Campaign = require('../models/Campaign');
const CustomError = require('../utils/CustomError');
const { pickFields } = require('../utils/pickFields');

const ALLOWED_CAMPAIGN_FIELDS = [
  'title',
  'subtitle',
  'bannerImage',
  'discountText',
  'linkUrl',
  'startDate',
  'endDate',
  'isActive',
  'sortOrder'
];

const getActiveCampaigns = async (request, reply) => {
  const campaigns = await Campaign.find({
    isActive: true,
    startDate: { $lte: new Date() },
    endDate: { $gte: new Date() }
  }).sort({ sortOrder: 1 });

  reply.send({ success: true, count: campaigns.length, data: { campaigns } });
};

const adminGetCampaigns = async (request, reply) => {
  const campaigns = await Campaign.find().sort({ createdAt: -1 });
  reply.send({ success: true, count: campaigns.length, data: { campaigns } });
};

const adminCreateCampaign = async (request, reply) => {
  const payload = pickFields(request.body, ALLOWED_CAMPAIGN_FIELDS);
  const campaign = await Campaign.create(payload);
  reply.status(201).send({ success: true, message: 'Campaign created successfully', data: { campaign } });
};

const adminUpdateCampaign = async (request, reply) => {
  const payload = pickFields(request.body, ALLOWED_CAMPAIGN_FIELDS);
  const campaign = await Campaign.findByIdAndUpdate(request.params.id, payload, { new: true, runValidators: true });
  if (!campaign) throw new CustomError('Campaign not found', 404, 'CAMPAIGN_NOT_FOUND');
  reply.send({ success: true, message: 'Campaign updated successfully', data: { campaign } });
};

const adminDeleteCampaign = async (request, reply) => {
  const campaign = await Campaign.findByIdAndDelete(request.params.id);
  if (!campaign) throw new CustomError('Campaign not found', 404, 'CAMPAIGN_NOT_FOUND');
  reply.send({ success: true, message: 'Campaign deleted successfully' });
};

module.exports = {
  getActiveCampaigns,
  adminGetCampaigns,
  adminCreateCampaign,
  adminUpdateCampaign,
  adminDeleteCampaign
};
