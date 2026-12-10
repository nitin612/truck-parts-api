const Coupon = require('../models/Coupon');

/**
 * Promo codes the business keeps running permanently. They never expire, have no usage cap and
 * cannot be switched off by accident in admin: each time one is used, its record is restored to
 * these terms (and created if the database doesn't have it yet).
 */
const PERMANENT_COUPONS = {
  AUREX10: {
    discountType: 'PERCENTAGE',
    discountValue: 10,
    description: '10% off all truck and trailer parts'
  }
};

const FOREVER = new Date('9999-12-31T23:59:59.000Z');
const SINCE = new Date('2020-01-01T00:00:00.000Z');

const isPermanentCoupon = (code) => Object.prototype.hasOwnProperty.call(PERMANENT_COUPONS, String(code || '').toUpperCase());

/**
 * Returns the coupon a customer may use right now, or null.
 * Permanent codes are always returned (restored to their permanent terms); other codes must be
 * active and inside their start/end dates. Usage limits are checked by the caller.
 */
async function findUsableCoupon(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return null;

  if (isPermanentCoupon(code)) {
    const terms = PERMANENT_COUPONS[code];
    return Coupon.findOneAndUpdate(
      { code },
      {
        $set: {
          ...terms,
          isActive: true,
          usageLimit: null,
          minimumOrderValue: 0,
          maximumDiscount: null,
          startDate: SINCE,
          endDate: FOREVER
        },
        $setOnInsert: { code, usedCount: 0 }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  }

  const now = new Date();
  return Coupon.findOne({ code, isActive: true, startDate: { $lte: now }, endDate: { $gte: now } });
}

module.exports = { PERMANENT_COUPONS, isPermanentCoupon, findUsableCoupon };
