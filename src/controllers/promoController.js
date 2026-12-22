const Coupon = require('../models/Coupon');
const CustomError = require('../utils/CustomError');
const { PERMANENT_COUPONS, isPermanentCoupon } = require('../services/couponService');

const permanentPromoError = (code) =>
  new CustomError(`${code} is a permanent promo code. It can't be switched off, changed or deleted.`, 400, 'PERMANENT_PROMO');

const getPromos = async (request, reply) => {
  const coupons = await Coupon.find().sort({ createdAt: -1 });
  const items = coupons.map((c) => ({
    code: c.code,
    label: c.description || (c.discountType === 'FIXED' ? `$${c.discountValue} off` : `${c.discountValue}% off`),
    type: c.discountType,
    pct: c.discountValue,
    active: !!c.isActive
  }));

  reply.send({
    success: true,
    count: items.length,
    items,
    data: { items }
  });
};

const getActivePromos = async (request, reply) => {
  const now = new Date();
  const coupons = await Coupon.find({ isActive: true, startDate: { $lte: now }, endDate: { $gte: now } })
    .sort({ discountValue: -1 });

  const items = coupons
    .filter((c) => !c.usageLimit || c.usedCount < c.usageLimit)
    .map((c) => ({
      code: c.code,
      label: c.description || (c.discountType === 'FIXED' ? `$${c.discountValue} off` : `${c.discountValue}% off`),
      type: c.discountType,
      value: c.discountValue,
      // `pct` is what older storefront builds price with, so it is only set for true percentages.
      pct: c.discountType === 'PERCENTAGE' ? c.discountValue : 0,
      minOrder: c.minimumOrderValue || 0,
      maxDiscount: c.maximumDiscount || null,
      active: true
    }));

  // Permanent codes are always on offer, even if their database record is missing or out of date.
  for (const [code, terms] of Object.entries(PERMANENT_COUPONS)) {
    if (items.some((i) => i.code === code)) continue;
    items.push({
      code,
      label: terms.description,
      type: terms.discountType,
      value: terms.discountValue,
      pct: terms.discountType === 'PERCENTAGE' ? terms.discountValue : 0,
      minOrder: 0,
      maxDiscount: null,
      active: true
    });
  }

  reply.send({
    success: true,
    count: items.length,
    items,
    data: { items }
  });
};

const createPromo = async (request, reply) => {
  const { code, pct, label } = request.body || {};
  if (!code || !code.trim()) {
    throw new CustomError('Promo code is required', 400, 'CODE_REQUIRED');
  }

  const cleanCode = code.trim().toUpperCase();
  const n = Number(pct);
  if (!(n > 0 && n <= 90)) {
    throw new CustomError('Discount percentage must be between 1 and 90', 400, 'INVALID_PERCENT');
  }

  const coupon = await Coupon.findOneAndUpdate(
    { code: cleanCode },
    {
      code: cleanCode,
      description: (typeof label === 'string' && label.trim()) ? label.trim() : `${n}% off`,
      discountType: 'PERCENTAGE',
      discountValue: n,
      startDate: new Date(Date.now() - 864e5),
      endDate: new Date(Date.now() + 365 * 864e5 * 5),
      isActive: true
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  const formatted = {
    code: coupon.code,
    label: coupon.description,
    pct: coupon.discountValue,
    active: coupon.isActive
  };

  reply.status(201).send({
    success: true,
    message: 'Promo code saved successfully',
    promo: formatted,
    data: { promo: formatted }
  });
};

const updatePromo = async (request, reply) => {
  const code = (request.params.code || '').trim().toUpperCase();
  const { active, pct, label } = request.body || {};
  if (isPermanentCoupon(code) && (active === false || (pct !== undefined && Number(pct) !== PERMANENT_COUPONS[code].discountValue))) {
    throw permanentPromoError(code);
  }

  const coupon = await Coupon.findOne({ code });
  if (!coupon) {
    throw new CustomError('Promo code not found', 404, 'PROMO_NOT_FOUND');
  }

  if (active !== undefined) coupon.isActive = Boolean(active);
  if (pct !== undefined) coupon.discountValue = Number(pct);
  if (label !== undefined) coupon.description = String(label).trim();

  await coupon.save();

  const formatted = {
    code: coupon.code,
    label: coupon.description,
    pct: coupon.discountValue,
    active: coupon.isActive
  };

  reply.send({
    success: true,
    message: 'Promo code updated',
    promo: formatted,
    data: { promo: formatted }
  });
};

const deletePromo = async (request, reply) => {
  const code = (request.params.code || '').trim().toUpperCase();
  if (isPermanentCoupon(code)) throw permanentPromoError(code);
  const deleted = await Coupon.findOneAndDelete({ code });
  if (!deleted) {
    throw new CustomError('Promo code not found', 404, 'PROMO_NOT_FOUND');
  }

  reply.send({
    success: true,
    message: `Promo code ${code} deleted successfully`
  });
};

module.exports = {
  getPromos,
  getActivePromos,
  createPromo,
  updatePromo,
  deletePromo
};
