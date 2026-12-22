const crypto = require('crypto');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Cart = require('../models/Cart');
const Address = require('../models/Address');
const Product = require('../models/Product');
const Coupon = require('../models/Coupon');
const { findUsableCoupon } = require('../services/couponService');
const SiteSetting = require('../models/SiteSetting');
const OrderStatusHistory = require('../models/OrderStatusHistory');
const InventoryTransaction = require('../models/InventoryTransaction');
const IdempotencyKey = require('../models/IdempotencyKey');
const CustomError = require('../utils/CustomError');
const cache = require('../utils/cache');
const socketService = require('../services/socketService');
const { enqueueJob, runInBackground } = require('../services/jobQueue');
// Transdirect courier keys ("tnt_road_express") as customer-facing names ("TNT Road Express"), as checkout shows them.
// The service ("road", "express") is a freight type, not a carrier, so it is never used as the carrier name.
const courierLabel = (key = '') =>
  String(key)
    .split('_')
    .filter(Boolean)
    .map((w) => (/^(tnt|dhl|ups|fedex)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ') || undefined;

const { calculateOrderTotals } = require('../utils/pricing');
const { stripSupplierCodes } = require('../utils/supplierCodes');
const escapeRegExp = require('../utils/escapeRegExp');
const transdirectService = require('../services/transdirectService');
const { resolveOrderCheckoutShipping } = require('../services/shippingService');
const {
  sendOrderPlacedEmail,
  sendOrderConfirmedEmail,
  sendOrderPackedEmail,
  sendOrderDispatchedEmail,
  sendOrderDeliveredEmail,
  sendAdminNewOrderEmail,
  notifyOrderStatusUpdate
} = require('../services/notificationService');

const generateOrderNumber = () => {
  return 'ATP-' + Date.now().toString().slice(-6) + '-' + Math.floor(Math.random() * 900 + 100);
};

const normalizeOrder = (o) => {
  if (!o) return o;
  const obj = o.toObject ? o.toObject() : o;
  const num = obj.orderNumber || (obj._id ? String(obj._id) : 'ATP-UNKNOWN');
  const items = (obj.items || []).map((i) => ({
    sku: i.sku || '',
    name: i.name || '',
    qty: i.quantity ?? i.qty ?? 1,
    quantity: i.quantity ?? i.qty ?? 1,
    price: i.unitPrice ?? i.price ?? 0,
    unitPrice: i.unitPrice ?? i.price ?? 0,
    total: i.total ?? ((i.quantity ?? i.qty ?? 1) * (i.unitPrice ?? i.price ?? 0)),
    image: i.image || '',
    product: i.product || null
  }));

  const addr = obj.shippingAddress || {};
  const normalizedAddr = {
    name: addr.fullName || addr.name || '',
    fullName: addr.fullName || addr.name || '',
    email: addr.email || obj.guestEmail || obj.user?.email || '',
    phone: addr.phone || '',
    company: addr.companyName || addr.company || '',
    companyName: addr.companyName || addr.company || '',
    address: addr.addressLine1 || addr.address || '',
    addressLine1: addr.addressLine1 || addr.address || '',
    addressLine2: addr.addressLine2 || '',
    suburb: addr.suburbOrCity || addr.suburb || '',
    suburbOrCity: addr.suburbOrCity || addr.suburb || '',
    state: addr.state || 'VIC',
    postcode: addr.postalCode || addr.postcode || '3061',
    postalCode: addr.postalCode || addr.postcode || '3061',
    notes: addr.deliveryInstructions || obj.customerNotes || '',
    hasForkliftOnSite: Boolean(addr.hasForkliftOnSite)
  };

  const grand = obj.pricing?.grandTotal ?? obj.total ?? 0;
  const sub = obj.pricing?.subtotal ?? obj.subtotal ?? grand;
  const shipFee = obj.pricing?.shippingFee ?? obj.shippingFee ?? 0;
  const disc = obj.pricing?.totalDiscount ?? obj.discount ?? 0;

  return {
    ...obj,
    id: num,
    ref: num,
    orderNumber: num,
    placedAt: obj.createdAt || new Date().toISOString(),
    createdAt: obj.createdAt || new Date().toISOString(),
    total: grand,
    subtotal: sub,
    shippingFee: shipFee,
    discount: disc,
    status: obj.orderStatus || 'Confirmed',
    orderStatus: obj.orderStatus || 'Confirmed',
    payment: obj.payment?.method || 'Bank transfer',
    paymentStatus: obj.payment?.status || 'PENDING',
    shipping: obj.shipping?.shippingMethod || 'Standard road',
    // `shipping` is flattened to its method label above, so surface the courier details alongside it
    trackingNumber: obj.shipping?.trackingNumber || '',
    consignmentId: obj.shipping?.consignmentId || '',
    carrier: obj.shipping?.carrier || '',
    trackingUrl: obj.shipping?.trackingUrl || '',
    transdirectBookingId: obj.shipping?.transdirectBookingId || '',
    transdirectCourier: obj.shipping?.transdirectCourier || '',
    transdirectService: obj.shipping?.transdirectService || '',
    transdirectQuotedTotal: obj.shipping?.transdirectQuotedTotal ?? null,
    transdirectPickupDate: obj.shipping?.transdirectPickupDate || '',
    transdirectStatus: obj.shipping?.transdirectStatus || '',
    transdirectBookedAt: obj.shipping?.transdirectBookedAt || null,
    items,
    lines: items,
    address: normalizedAddr,
    shippingAddress: normalizedAddr,
    email: normalizedAddr.email || obj.guestEmail || obj.user?.email || '',
    isGuest: !!obj.isGuest
  };
};

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OBJECT_ID_RX = /^[0-9a-fA-F]{24}$/;
const MAX_LINES = 50;
const MAX_QTY = 99;

// The storefront sends its own labels, API clients send enums. Both resolve to one stored value.
const SHIPPING_METHODS = {
  'standard road': 'Standard road', standard: 'Standard road', 'standard road freight': 'Standard road', 'road freight': 'Standard road',
  'express priority': 'Express priority', express: 'Express priority', express_courier: 'Express priority', 'express freight': 'Express priority', 'express road freight': 'Express priority',
  'click and collect vic': 'Click and Collect VIC', 'click and collect': 'Click and Collect VIC', depot_pickup: 'Click and Collect VIC', pickup: 'Click and Collect VIC'
};
const PAYMENT_METHODS = {
  card: 'Card', credit_card_direct: 'Card', stripe: 'Card',
  'bank transfer': 'Bank transfer', 'bank transfer (eft)': 'Bank transfer', direct_bank_transfer: 'Bank transfer', eft: 'Bank transfer',
  '30 day fleet terms': '30 day fleet terms', trade_account_30_days: '30 day fleet terms', invoice_30_days: '30 day fleet terms', terms: '30 day fleet terms',
  'pay on pickup': 'Pay on pickup', cod_depot_pickup: 'Pay on pickup',
  'purchase order': 'Purchase order', purchase_order: 'Purchase order', po: 'Purchase order'
};
const lookup = (table, value) => {
  if (!value) return null;
  const str = typeof value === 'object' ? (value.id || value.name || value.value || '') : String(value);
  return table[str.trim().toLowerCase()] || null;
};
const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);

const runTransactionalWrite = async (fn) => {
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err) {
    // The driver wraps the standalone-mongod error (code 20) inside a "does not support
    // retryable writes" error, so check the wrapped original as well as the outer error.
    const original = err?.originalError || err?.errorResponse?.originalError || null;
    const msg = `${err?.message || ''} ${original?.message || ''}`;
    const isStandaloneUnsupported =
      err?.code === 20 ||
      original?.code === 20 ||
      err?.codeName === 'IllegalOperation' ||
      original?.codeName === 'IllegalOperation' ||
      /Transaction numbers are only allowed on a replica set|replica set member or mongos|does not support retryable writes/i.test(msg);
    if (isStandaloneUnsupported) {
      return fn(null);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }
};

const createOrder = async (request, reply) => {
  const user = request.user && !['SUPER_ADMIN', 'ADMIN', 'SALES_REP', 'WAREHOUSE_MANAGER'].includes(request.user.role)
    ? request.user
    : null;
  const userId = user?._id || null;
  const isGuest = !userId;

  const body = request.body || {};
  const shippingMethod = lookup(SHIPPING_METHODS, body.shippingMethod || body.shipping) || 'Standard road';
  const isPickup = shippingMethod === 'Click and Collect VIC';

  // 0. Idempotency check: prevent duplicate orders on double-clicks or mobile retries
  const rawIdemKey = clean(request.headers['idempotency-key'] || body.idempotencyKey, 128);
  const idemScope = userId ? `order:u:${userId}` : 'order:guest';
  const idemHash = rawIdemKey
    ? crypto.createHash('sha256').update(JSON.stringify({
      userId: userId ? String(userId) : null,
      items: body.items || [],
      shippingMethod,
      payment: body.paymentMethod || body.payment || '',
      promoCode: body.promoCode || body.couponCode || ''
    })).digest('hex')
    : '';
  let idemClaimed = false;

  if (rawIdemKey) {
    try {
      const existing = await IdempotencyKey.findOneAndUpdate(
        { scope: idemScope, key: rawIdemKey },
        {
          $setOnInsert: {
            scope: idemScope,
            key: rawIdemKey,
            requestHash: idemHash,
            status: 'IN_PROGRESS',
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
          }
        },
        { upsert: true, returnDocument: 'before' }
      ).lean();

      if (existing) {
        if (existing.requestHash && existing.requestHash !== idemHash) {
          throw new CustomError('Idempotency-Key was already used for a different order payload.', 409, 'IDEMPOTENCY_KEY_REUSED');
        }
        if (existing.status === 'COMPLETED' && existing.responseBody) {
          return reply.code(existing.statusCode || 201).send(existing.responseBody);
        }
        throw new CustomError('Your order is already being processed. Please wait a moment.', 409, 'ORDER_IN_PROGRESS');
      }
      idemClaimed = true;
    } catch (idemErr) {
      if (idemErr instanceof CustomError) throw idemErr;
      if (idemErr?.code === 11000) {
        throw new CustomError('Your order is already being processed. Please wait a moment.', 409, 'ORDER_IN_PROGRESS');
      }
    }
  }

  try {
    // 1. Lines: batch-fetch all requested products in a single DB query instead of N serial queries
    let rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0 && userId) {
      const cart = await Cart.findOne({ user: userId }).lean();
      rawItems = (cart?.items || []).map((item) => ({ productId: item.product, quantity: item.quantity }));
    }
    if (rawItems.length === 0) throw new CustomError('Your cart is empty', 400, 'EMPTY_CART');
    if (rawItems.length > MAX_LINES) throw new CustomError(`An order can hold up to ${MAX_LINES} lines.`, 400, 'TOO_MANY_LINES');

    const objectIds = [];
    const skus = [];
    for (const raw of rawItems) {
      const sku = clean(raw?.sku, 60).toUpperCase();
      const productId = clean(raw?.productId, 24);
      if (OBJECT_ID_RX.test(productId)) objectIds.push(productId);
      else if (sku) skus.push(sku);
    }

    const orClauses = [];
    if (objectIds.length) orClauses.push({ _id: { $in: objectIds } });
    if (skus.length) orClauses.push({ sku: { $in: skus } });

    const fetchedProducts = orClauses.length ? await Product.find({ $or: orClauses }).lean() : [];
    const byId = new Map(fetchedProducts.map((p) => [String(p._id), p]));
    const bySku = new Map(fetchedProducts.map((p) => [String(p.sku || '').toUpperCase(), p]));

    const lines = new Map();
    for (const raw of rawItems) {
      const qty = Number(raw?.quantity ?? raw?.qty ?? 1);
      if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
        throw new CustomError(`Quantity must be a whole number between 1 and ${MAX_QTY}.`, 400, 'INVALID_QUANTITY');
      }

      const sku = clean(raw?.sku, 60).toUpperCase();
      const productId = clean(raw?.productId, 24);
      const product = (OBJECT_ID_RX.test(productId) ? byId.get(productId) : null) || (sku ? bySku.get(sku) : null);

      if (!product) {
        throw new CustomError(`Part ${sku || 'in your cart'} is no longer in the catalogue. Remove it and try again.`, 400, 'PRODUCT_NOT_FOUND');
      }
      const isTailLift = product.categorySlug === 'tail-lifts' || (product.sku && /^ATP-TL/i.test(product.sku));
      if (isTailLift) {
        throw new CustomError(`${product.name} is a tail lift product and cannot be ordered directly. Please submit a quotation enquiry first.`, 400, 'TAIL_LIFT_ENQUIRY_REQUIRED');
      }
      if (product.status !== 'PUBLISHED' || product.isBuyable === false) {
        throw new CustomError(`${product.name} is not available to order online right now.`, 400, 'PRODUCT_UNAVAILABLE');
      }
      const unitPrice = Number(product.pricing?.sellingPrice);
      if (product.pricing?.isPOA || !(unitPrice > 0)) {
        throw new CustomError(`${product.name} is priced on enquiry. Send an enquiry and we will quote it.`, 400, 'POA_PRODUCT');
      }

      const key = String(product._id);
      const existing = lines.get(key);
      const quantity = (existing?.quantity || 0) + qty;
      if (quantity > MAX_QTY) {
        throw new CustomError(`Quantity must be a whole number between 1 and ${MAX_QTY}.`, 400, 'INVALID_QUANTITY');
      }
      if (product.inventory?.trackInventory && product.inventory.stock < quantity) {
        throw new CustomError(`Only ${Math.max(0, product.inventory.stock)} of ${product.name} left in stock.`, 400, 'INSUFFICIENT_STOCK');
      }

      lines.set(key, {
        product: product._id,
        name: stripSupplierCodes(product.name, [product.oem, product.oemPartNumber, ...(product.alternatePartNumbers || [])]),
        sku: product.sku,
        brandName: product.brandName,
        image: product.images?.[0]?.url || '',
        quantity,
        unitPrice,
        coreDeposit: product.coreDeposit?.required ? (product.coreDeposit.amount || 0) : 0,
        weightKg: product.dimensions?.weightKg || 1.0,
        lengthCm: product.dimensions?.lengthCm || 0,
        widthCm: product.dimensions?.widthCm || 0,
        heightCm: product.dimensions?.heightCm || 0,
        shippingClass: product.shippingClass || 'PARCEL',
        pickupOnly: Boolean(product.pickupOnly),
        total: Math.round(unitPrice * quantity * 100) / 100
      });
    }
    const verifiedItems = [...lines.values()];

    // 2. Who it is for and where it goes
    let rawAddr = body.address || body.shippingAddress || null;
    if (!rawAddr && body.addressId && userId && OBJECT_ID_RX.test(String(body.addressId))) {
      rawAddr = await Address.findOne({ _id: body.addressId, user: userId }).lean();
    }
    rawAddr = rawAddr && typeof rawAddr === 'object' ? rawAddr : {};

    const shippingAddress = {
      companyName: clean(rawAddr.company || rawAddr.companyName || user?.companyName, 120),
      fullName: clean(rawAddr.name || rawAddr.fullName || (user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() : ''), 80),
      phone: clean(rawAddr.phone || user?.phone, 20),
      email: clean(rawAddr.email || user?.email, 120).toLowerCase(),
      addressLine1: clean(rawAddr.address || rawAddr.addressLine1 || rawAddr.street || rawAddr.line1, 120),
      addressLine2: clean(rawAddr.addressLine2 || rawAddr.line2, 120),
      suburbOrCity: clean(rawAddr.suburb || rawAddr.suburbOrCity || rawAddr.city, 60),
      state: clean(rawAddr.state, 3).toUpperCase(),
      postalCode: clean(rawAddr.postcode || rawAddr.postalCode || rawAddr.zip, 4),
      country: 'Australia',
      deliveryInstructions: clean(rawAddr.notes || rawAddr.deliveryInstructions, 300),
      hasForkliftOnSite: Boolean(rawAddr.hasForkliftOnSite)
    };

    const missing = [];
    if (!shippingAddress.fullName) missing.push('name');
    if (!EMAIL_RX.test(shippingAddress.email)) missing.push('email');
    if (shippingAddress.phone.replace(/\D/g, '').length < 8) missing.push('phone');
    if (isPickup) {
      if (!shippingAddress.addressLine1) {
        Object.assign(shippingAddress, { addressLine1: 'Click and Collect', suburbOrCity: 'Campbellfield', state: 'VIC', postalCode: '3061' });
      }
    } else {
      if (!shippingAddress.addressLine1) missing.push('street address');
      if (!shippingAddress.suburbOrCity) missing.push('suburb');
      if (!shippingAddress.state) missing.push('state');
      if (!/^\d{4}$/.test(shippingAddress.postalCode)) missing.push('postcode');
    }
    if (missing.length) {
      throw new CustomError(`Please check your ${missing.join(', ')}.`, 400, 'INVALID_ADDRESS');
    }

    // 3. Promo code & 4. Site Settings fetched concurrently
    const targetCode = clean(body.promoCode || body.couponCode, 32).toUpperCase();
    const [coupon, siteSettings] = await Promise.all([
      targetCode ? findUsableCoupon(targetCode) : Promise.resolve(null),
      SiteSetting.findOne().lean()
    ]);

    if (targetCode && (!coupon || (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit))) {
      throw new CustomError(`Promo code ${targetCode} is not valid any more.`, 400, 'INVALID_COUPON');
    }

    const tradeDiscountPercent = user?.isTradeApproved ? (user.tradeDiscountPercent || 0) : 0;
    const resolvedFreight = await resolveOrderCheckoutShipping({
      items: verifiedItems,
      shippingAddress,
      shippingMethod,
      transdirectBookingId: clean(body.transdirectBookingId, 40),
      transdirectCourier: clean(body.transdirectCourier, 60),
      siteSettings
    });
    const pricingTotals = calculateOrderTotals({
      items: verifiedItems,
      coupon,
      shippingMethod,
      destinationState: shippingAddress.state,
      tradeDiscountPercent,
      siteSettings,
      customShippingFee: resolvedFreight.shippingFee
    });
    if (coupon && coupon.minimumOrderValue && pricingTotals.couponDiscountAmount === 0) {
      throw new CustomError(`Promo code ${targetCode} needs an order of $${coupon.minimumOrderValue} or more.`, 400, 'MIN_ORDER_UNMET');
    }

    // 5. Payment checks
    const paymentMethod = lookup(PAYMENT_METHODS, body.paymentMethod || body.payment || 'Bank transfer');
    if (!paymentMethod) {
      throw new CustomError('That payment method is not available. Please choose another.', 400, 'PAYMENT_METHOD_UNAVAILABLE');
    }
    if (paymentMethod === 'Card' && !process.env.STRIPE_SECRET_KEY) {
      throw new CustomError('Card payments are not switched on yet. Please choose bank transfer or pay on pickup.', 400, 'CARD_UNAVAILABLE');
    }
    if (paymentMethod === 'Pay on pickup' && !isPickup) {
      throw new CustomError('Pay on pickup is only available with Click and Collect.', 400, 'PAYMENT_METHOD_UNAVAILABLE');
    }

    let paymentStatus = 'PENDING';
    let initialOrderStatus = 'Pending payment';
    if (paymentMethod === '30 day fleet terms') {
      if (!user?.isTradeApproved) {
        throw new CustomError('30 day terms are for approved trade accounts. Log in to your trade account or choose another payment method.', 403, 'TRADE_CREDIT_UNAPPROVED');
      }
      const newBalance = (user.creditBalance || 0) + pricingTotals.grandTotal;
      if (user.creditLimit > 0 && newBalance > user.creditLimit) {
        throw new CustomError('This order is over your available trade credit. Call us to arrange payment.', 400, 'CREDIT_LIMIT_EXCEEDED');
      }
      paymentStatus = 'AUTHORIZED';
      initialOrderStatus = 'Confirmed';
    }

    // 5b-8. Atomic stock/coupon reservation + Order + Credit + Batched Inventory Log + History inside MongoDB ACID transaction
    // (automatically falls back to atomic conditional updates + compensating release if running standalone mongod)
    const orderNumber = generateOrderNumber();
    const { order, reservedStock } = await runTransactionalWrite(async (session) => {
      const opts = session ? { session } : {};
      const reservedList = [];
      let couponClaimed = false;

      const rollbackStandalone = async () => {
        if (session) return; // MongoDB session aborts automatically
        for (const r of reservedList) {
          await Product.updateOne({ _id: r.product }, { $inc: { 'inventory.stock': r.quantity } }).catch(() => {});
        }
        reservedList.length = 0;
        if (couponClaimed) {
          await Coupon.updateOne({ _id: coupon._id }, { $inc: { usedCount: -1 } }).catch(() => {});
          couponClaimed = false;
        }
      };

      try {
        for (const item of verifiedItems) {
          const reserved = await Product.findOneAndUpdate(
            { _id: item.product, 'inventory.trackInventory': true, 'inventory.stock': { $gte: item.quantity } },
            { $inc: { 'inventory.stock': -item.quantity } },
            { returnDocument: 'after', projection: { 'inventory.stock': 1 }, ...opts }
          );
          if (reserved) {
            reservedList.push({ product: item.product, quantity: item.quantity, newStock: reserved.inventory.stock });
          } else if (await Product.exists({ _id: item.product, 'inventory.trackInventory': true })) {
            throw new CustomError(`${item.name || item.sku} just sold out. Please update your cart and try again.`, 400, 'INSUFFICIENT_STOCK');
          }
        }

        if (coupon) {
          const claimed = await Coupon.updateOne(
            {
              _id: coupon._id,
              $or: [{ usageLimit: null }, { usageLimit: { $lte: 0 } }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }]
            },
            { $inc: { usedCount: 1 } },
            opts
          );
          if (!claimed.modifiedCount) {
            throw new CustomError(`Promo code ${targetCode} is not valid any more.`, 400, 'INVALID_COUPON');
          }
          couponClaimed = true;
        }

        const [createdOrder] = await Order.create([{
          orderNumber,
          user: userId,
          isGuest,
          guestEmail: shippingAddress.email,
          items: verifiedItems,
          shippingAddress,
          pricing: pricingTotals,
          coupon: coupon ? coupon._id : undefined,
          payment: {
            method: paymentMethod,
            status: paymentStatus,
            purchaseOrderNumber: clean(body.purchaseOrderNumber, 60) || undefined
          },
          shipping: {
            shippingMethod,
            carrier: resolvedFreight?.tier?.courier ? courierLabel(resolvedFreight.tier.courier) : undefined,
            transdirectBookingId: resolvedFreight?.bookingId || undefined,
            transdirectCourier: resolvedFreight?.tier?.courier || undefined,
            transdirectService: resolvedFreight?.tier?.service || undefined,
            transdirectQuotedTotal: resolvedFreight?.tier ? resolvedFreight.shippingFee : undefined,
            transdirectStatus: resolvedFreight?.bookingId ? 'new' : undefined,
            status: 'PROCESSING'
          },
          orderStatus: initialOrderStatus,
          customerNotes: clean(body.customerNotes, 500) || shippingAddress.deliveryInstructions
        }], opts);

        if (paymentMethod === '30 day fleet terms') {
          await user.constructor.updateOne(
            { _id: user._id },
            { $inc: { creditBalance: pricingTotals.grandTotal } },
            opts
          );
        }

        if (reservedList.length > 0) {
          await InventoryTransaction.insertMany(
            reservedList.map((r) => ({
              product: r.product,
              type: 'SALE',
              quantity: r.quantity,
              previousStock: r.newStock + r.quantity,
              newStock: r.newStock,
              referenceType: 'Order',
              referenceId: createdOrder._id,
              notes: `Order #${createdOrder.orderNumber}`
            })),
            opts
          );
        }

        await OrderStatusHistory.create([{
          order: createdOrder._id,
          status: createdOrder.orderStatus,
          comment: `Order placed with payment method ${paymentMethod}`
        }], opts);

        if (userId && paymentMethod !== 'Card') {
          await Cart.findOneAndUpdate(
            { user: userId },
            { items: [], subtotal: 0, totalCoreDeposit: 0, totalWeightKg: 0 },
            opts
          );
        }

        return { order: createdOrder, reservedStock: reservedList };
      } catch (txErr) {
        await rollbackStandalone();
        throw txErr;
      }
    });

    if (reservedStock.length > 0) {
      await cache.invalidate('catalogue');
    }

    // Automatically save address to user's profile and default addresses (non-critical)
    if (userId && shippingAddress && shippingAddress.addressLine1 && shippingAddress.addressLine1 !== 'Click and Collect') {
      try {
        const existingAddress = await Address.findOne({
          user: userId,
          addressLine1: shippingAddress.addressLine1,
          postalCode: shippingAddress.postalCode
        });
        if (!existingAddress) {
          await Address.updateMany({ user: userId }, { isDefault: false });
          await Address.create({
            user: userId,
            companyName: shippingAddress.companyName || user?.companyName,
            fullName: shippingAddress.fullName,
            phone: shippingAddress.phone,
            email: shippingAddress.email,
            addressLine1: shippingAddress.addressLine1,
            addressLine2: shippingAddress.addressLine2,
            suburbOrCity: shippingAddress.suburbOrCity,
            state: shippingAddress.state,
            postalCode: shippingAddress.postalCode,
            country: shippingAddress.country || 'Australia',
            deliveryInstructions: shippingAddress.deliveryInstructions,
            isDefault: true
          });
        } else {
          existingAddress.isDefault = true;
          existingAddress.fullName = shippingAddress.fullName || existingAddress.fullName;
          existingAddress.phone = shippingAddress.phone || existingAddress.phone;
          existingAddress.email = shippingAddress.email || existingAddress.email;
          existingAddress.suburbOrCity = shippingAddress.suburbOrCity || existingAddress.suburbOrCity;
          existingAddress.state = shippingAddress.state || existingAddress.state;
          await Address.updateMany({ user: userId, _id: { $ne: existingAddress._id } }, { isDefault: false });
          await existingAddress.save();
        }

        if (user) {
          user.shippingAddress = shippingAddress;
          await user.save().catch(() => {});
        }
      } catch { /* noop */ }
    }

    // 10. Realtime notification to Admin & Async Email Dispatch (QStash when configured, short-timeout fallback otherwise)
    socketService.broadcast('NEW_ORDER_PLACED', {
      orderNumber: order.orderNumber,
      customerName: shippingAddress.fullName,
      grandTotal: order.pricing.grandTotal,
      paymentMethod: order.payment.method,
      itemsCount: order.items.length,
      createdAt: order.createdAt
    });

    await enqueueJob(
      'ORDER_CONFIRMATION_EMAILS',
      { orderId: String(order._id) },
      {
        timeoutMs: 2500,
        log: request.log,
        fallback: () =>
          Promise.allSettled([
            order.orderStatus === 'Confirmed' || order.payment?.status === 'PAID'
              ? sendOrderConfirmedEmail(order)
              : sendOrderPlacedEmail(order),
            sendAdminNewOrderEmail(order)
          ])
      }
    );

    const normalized = normalizeOrder(order);
    const responseBody = {
      success: true,
      message: 'Order created successfully',
      order: normalized,
      data: { order: normalized }
    };

    if (idemClaimed && rawIdemKey) {
      await IdempotencyKey.updateOne(
        { scope: idemScope, key: rawIdemKey },
        { $set: { status: 'COMPLETED', statusCode: 201, responseBody } }
      ).catch(() => {});
    }

    reply.status(201).send(responseBody);
  } catch (err) {
    if (idemClaimed && rawIdemKey) {
      await IdempotencyKey.deleteOne({ scope: idemScope, key: rawIdemKey, status: 'IN_PROGRESS' }).catch(() => {});
    }
    throw err;
  }
};

const getMyOrders = async (request, reply) => {
  const userId = request.user?._id;

  if (!userId) {
    return reply.send({ success: true, count: 0, items: [], data: { orders: [], items: [] } });
  }

  // Match on the account only: sign-up doesn't verify email ownership, so matching guest orders by
  // email would show a stranger's orders to whoever registers with that address
  const orders = await Order.find({ user: userId }).sort({ createdAt: -1 });

  const normalized = orders.map(normalizeOrder);

  reply.send({
    success: true,
    count: normalized.length,
    items: normalized,
    data: { orders: normalized, items: normalized }
  });
};

const getOrderByNumber = async (request, reply) => {
  const { orderNumber } = request.params;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(orderNumber);

  const order = await Order.findOne({
    $or: [
      { orderNumber },
      ...(isObjectId ? [{ _id: orderNumber }] : [])
    ]
  });

  if (!order) throw new CustomError('Order not found', 404, 'ORDER_NOT_FOUND');

  // Object-Level Authorization (BOLA/IDOR protection)
  const isStaff = request.user && ['SUPER_ADMIN', 'ADMIN', 'SALES_REP', 'WAREHOUSE_MANAGER'].includes(request.user.role);
  let isFullyAuthorized = Boolean(isStaff);

  if (!isStaff) {
    const isOwner = request.user && order.user && order.user.toString() === request.user._id.toString();
    const guestEmailParam = (request.query?.email || '').trim().toLowerCase();
    const guestPhoneParam = (request.query?.phone || '').trim().replace(/[\s\-\(\)]/g, '');
    const orderPhone = (order.shippingAddress?.phone || '').trim().replace(/[\s\-\(\)]/g, '');
    const sessionIdParam = (request.query?.sessionId || request.query?.session_id || '').trim();
    const matchesSession = Boolean(sessionIdParam && order.payment?.stripeSessionId && order.payment.stripeSessionId === sessionIdParam);

    const matchesEmail = guestEmailParam && (
      (order.guestEmail && order.guestEmail.toLowerCase() === guestEmailParam) ||
      (order.shippingAddress?.email && order.shippingAddress.email.toLowerCase() === guestEmailParam)
    );
    const matchesPhone = guestPhoneParam && orderPhone && orderPhone === guestPhoneParam;

    if (isOwner || matchesEmail || matchesPhone || matchesSession) {
      isFullyAuthorized = true;
    } else {
      if (order.user) {
        throw new CustomError('Access denied: You must be logged in as the order owner to view order details.', 403, 'FORBIDDEN');
      }
      // For guest orders where email query param was omitted, allow safe view rather than fatal crash
      isFullyAuthorized = false;
    }
  }

  const history = await OrderStatusHistory.find({ order: order._id }).sort({ createdAt: 1 });
  const normalized = normalizeOrder(order);

  // If not fully authorized on guest order, mask contact PII
  if (!isFullyAuthorized && order.isGuest) {
    if (normalized.address) {
      normalized.address.fullName = normalized.address.fullName ? normalized.address.fullName[0] + '***' : 'Guest';
      normalized.address.phone = normalized.address.phone ? '***' + normalized.address.phone.slice(-4) : '';
      normalized.address.email = normalized.address.email ? normalized.address.email.replace(/(.).*@/, '$1***@') : '';
    }
    normalized.email = normalized.email ? normalized.email.replace(/(.).*@/, '$1***@') : '';
  }

  reply.send({
    success: true,
    order: normalized,
    data: { order: normalized, history }
  });
};

const trackOrderByRef = async (request, reply) => {
  const { orderNumber } = request.params;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(orderNumber);

  const order = await Order.findOne({
    $or: [
      { orderNumber },
      ...(isObjectId ? [{ _id: orderNumber }] : [])
    ]
  });

  if (!order) throw new CustomError('Order not found', 404, 'ORDER_NOT_FOUND');

  const normalized = normalizeOrder(order);

  const trackRef = normalized.consignmentId || normalized.trackingNumber || normalized.transdirectBookingId;
  const liveTracking = trackRef ? await transdirectService.trackReference(trackRef).catch(() => null) : null;

  // Return a safe tracking view that strips private customer PII (credit cards, phone, email, full address)
  const safeTrackingOrder = {
    id: normalized.id,
    ref: normalized.ref,
    orderNumber: normalized.orderNumber,
    placedAt: normalized.placedAt,
    createdAt: normalized.createdAt,
    status: normalized.status,
    orderStatus: normalized.orderStatus,
    shipping: normalized.shipping,
    carrier: normalized.carrier,
    trackingNumber: normalized.trackingNumber,
    consignmentId: normalized.consignmentId,
    trackingUrl: normalized.trackingUrl,
    liveTracking,
    destination: {
      suburb: normalized.address?.suburb || 'VIC',
      state: normalized.address?.state || 'VIC',
      postcode: normalized.address?.postcode || ''
    },
    items: (normalized.items || []).map((i) => ({
      name: i.name,
      qty: i.qty || i.quantity || 1,
      sku: i.sku || ''
    }))
  };

  reply.send({
    success: true,
    order: safeTrackingOrder,
    data: { order: safeTrackingOrder }
  });
};

const adminGetOrders = async (request, reply) => {
  const isStaff = request.user && ['SUPER_ADMIN', 'ADMIN', 'SALES_REP', 'WAREHOUSE_MANAGER'].includes(request.user.role);
  if (!isStaff) {
    throw new CustomError('Staff authorization required to view orders index', 403, 'FORBIDDEN');
  }

  const { status, paymentStatus, search, page = 1, limit = 100 } = request.query || {};
  const filter = {};

  if (status) filter.orderStatus = status;
  if (paymentStatus) filter['payment.status'] = paymentStatus;
  if (search) {
    filter.$or = [
      { orderNumber: { $regex: escapeRegExp(search), $options: 'i' } },
      { guestEmail: { $regex: escapeRegExp(search), $options: 'i' } },
      { 'shippingAddress.fullName': { $regex: escapeRegExp(search), $options: 'i' } },
      { 'shippingAddress.email': { $regex: escapeRegExp(search), $options: 'i' } },
      { 'shippingAddress.companyName': { $regex: escapeRegExp(search), $options: 'i' } },
      { 'shippingAddress.phone': { $regex: escapeRegExp(search), $options: 'i' } },
      { 'items.name': { $regex: escapeRegExp(search), $options: 'i' } },
      { 'items.sku': { $regex: escapeRegExp(search), $options: 'i' } }
    ];
  }

  const skip = (Number(page) - 1) * Number(limit);
  const [total, orders] = await Promise.all([
    Order.countDocuments(filter),
    Order.find(filter)
      .populate('user', 'firstName lastName email companyName')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit))
      .lean()
  ]);

  const normalized = orders.map(normalizeOrder);

  reply.send({
    success: true,
    count: normalized.length,
    items: normalized,
    data: {
      orders: normalized,
      items: normalized,
      pagination: {
        total,
        page: Number(page),
        pages: Math.ceil(total / Number(limit)),
        limit: Number(limit)
      }
    }
  });
};

const adminGetOrderDetail = async (request, reply) => {
  const order = await Order.findById(request.params.id)
    .populate('user', 'firstName lastName email companyName abnOrTaxId phone');
  if (!order) throw new CustomError('Order not found', 404, 'ORDER_NOT_FOUND');

  const history = await OrderStatusHistory.find({ order: order._id })
    .populate('updatedBy', 'name role')
    .sort({ createdAt: 1 });

  const normalized = normalizeOrder(order);

  reply.send({
    success: true,
    order: normalized,
    data: { order: normalized, history }
  });
};

const FULFILMENT_STATUSES = ['Confirmed', 'Packed', 'Packed in Campbellfield VIC', 'Courier booked', 'In transit', 'Dispatched', 'Delivered'];
const SHIPPED_STATUSES = ['Courier booked', 'In transit', 'Dispatched', 'Delivered'];
const RELEASED_STATUSES = ['Cancelled', 'Payment failed'];
const ORDER_STATUS_VALUES = [...FULFILMENT_STATUSES, 'Pending payment', ...RELEASED_STATUSES, 'Refunded'];

const updateOrderStatusByRef = async (request, reply) => {
  const isStaff = request.user && ['SUPER_ADMIN', 'ADMIN', 'SALES_REP', 'WAREHOUSE_MANAGER'].includes(request.user.role);
  if (!isStaff) {
    throw new CustomError('Staff authorization required to modify order status', 403, 'FORBIDDEN');
  }

  const ref = request.params.orderNumber || request.params.id;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(ref);

  const order = await Order.findOne({
    $or: [
      { orderNumber: ref },
      ...(isObjectId ? [{ _id: ref }] : [])
    ]
  });

  if (!order) throw new CustomError('Order not found', 404, 'ORDER_NOT_FOUND');

  const { status, note, trackingNumber, carrier, consignmentId } = request.body || {};
  if (status && !ORDER_STATUS_VALUES.includes(status)) {
    throw new CustomError(`Unknown order status "${String(status).slice(0, 40)}".`, 400, 'INVALID_STATUS');
  }

  const previousStatus = order.orderStatus;
  const previousTracking = order.shipping?.trackingNumber;
  const statusChanged = !!status && status !== previousStatus;

  if (status) order.orderStatus = status;
  // We only pack once money has landed (or is collected at the counter), so moving an order
  // into fulfilment is also what records an outstanding payment as received.
  // Card orders are the exception: only Stripe (webhook / verify-session) can mark those paid.
  if (statusChanged && FULFILMENT_STATUSES.includes(status) && order.payment?.status === 'PENDING' && !/^card$/i.test(order.payment?.method || '')) {
    order.payment.status = 'PAID';
    order.payment.paidAt = new Date();
    order.payment.paidAmount = order.pricing?.grandTotal || 0;
  }

  // Stock was taken when the order was placed: give it back when staff cancel an order that hasn't shipped,
  // and take it again if a cancelled order is reopened
  const wasReleased = RELEASED_STATUSES.includes(previousStatus);
  const isReleased = RELEASED_STATUSES.includes(order.orderStatus);
  const stockDelta = statusChanged && !wasReleased && isReleased && !SHIPPED_STATUSES.includes(previousStatus) ? 1
    : statusChanged && wasReleased && !isReleased ? -1
    : 0;
  if (stockDelta) {
    for (const item of order.items || []) {
      if (!item.product) continue;
      const updated = await Product.findOneAndUpdate(
        { _id: item.product, 'inventory.trackInventory': true },
        { $inc: { 'inventory.stock': stockDelta * (item.quantity || 1) } },
        { returnDocument: 'after', projection: { 'inventory.stock': 1 } }
      );
      if (updated) {
        await InventoryTransaction.create({
          product: item.product,
          type: 'ADJUSTMENT',
          quantity: item.quantity || 1,
          previousStock: updated.inventory.stock - stockDelta * (item.quantity || 1),
          newStock: updated.inventory.stock,
          referenceType: 'Order',
          referenceId: order._id,
          notes: `${stockDelta > 0 ? 'Restocked' : 'Re-reserved'} for #${order.orderNumber} (${previousStatus} → ${order.orderStatus})`
        }).catch(() => {});
      }
    }
    if (stockDelta > 0 && order.payment?.status === 'PENDING') {
      order.payment.status = 'CANCELLED';
    }
  }
  if (trackingNumber) order.shipping.trackingNumber = trackingNumber;
  if (carrier) order.shipping.carrier = carrier;
  if (consignmentId) order.shipping.consignmentId = consignmentId;

  const st = String(status || '').toLowerCase();
  if (st.includes('dispatch') || st.includes('transit') || st.includes('courier')) {
    order.shipping.status = 'DISPATCHED';
    if (!order.shipping.dispatchedAt) order.shipping.dispatchedAt = new Date();
  } else if (st.includes('deliver')) {
    order.shipping.status = 'DELIVERED';
    if (!order.shipping.deliveredAt) order.shipping.deliveredAt = new Date();
  }

  await order.save();

  await OrderStatusHistory.create({
    order: order._id,
    status: order.orderStatus,
    comment: note || `Order status updated to ${order.orderStatus}`,
    updatedBy: request.user?._id
  });

  socketService.broadcast('ORDER_STATUS_CHANGED', {
    orderNumber: order.orderNumber,
    status: order.orderStatus,
    trackingNumber: order.shipping.trackingNumber
  });

  // Trigger customer lifecycle notification email (Confirmed, Packed, Dispatched, Delivered),
  // but only when something the customer cares about changed — re-saving must not re-email them
  if (statusChanged || (trackingNumber && trackingNumber !== previousTracking)) {
    runInBackground(notifyOrderStatusUpdate(order, order.orderStatus, {
      trackingNumber: order.shipping.trackingNumber,
      carrier: order.shipping.carrier,
      consignmentId: order.shipping.consignmentId,
      note
    }), 'Order Lifecycle Notification Error');
  }

  const normalized = normalizeOrder(order);

  reply.send({
    success: true,
    message: 'Order status updated successfully',
    order: normalized,
    data: { order: normalized }
  });
};
const { generateInvoiceHtml } = require('../utils/invoice');

const getOrderInvoice = async (request, reply) => {
  const param = request.params.orderNumber || request.params.id;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(param);

  const order = await Order.findOne({
    $or: [
      { orderNumber: param },
      ...(isObjectId ? [{ _id: param }] : [])
    ]
  });

  if (!order) throw new CustomError('Order not found', 404, 'ORDER_NOT_FOUND');

  const isStaff = request.user && ['SUPER_ADMIN', 'ADMIN', 'SALES_REP', 'WAREHOUSE_MANAGER'].includes(request.user.role);
  if (!isStaff) {
    const isOwner = request.user && order.user && order.user.toString() === request.user._id.toString();
    const guestEmailParam = (request.query?.email || '').trim().toLowerCase();
    const matchesEmail = guestEmailParam && (
      (order.guestEmail && order.guestEmail.toLowerCase() === guestEmailParam) ||
      (order.shippingAddress?.email && order.shippingAddress.email.toLowerCase() === guestEmailParam)
    );
    // Guest orders have no owner, so they need the checkout email too; an order number alone is not proof
    if (!isOwner && !matchesEmail) {
      throw new CustomError('Access denied: You must be logged in as the order owner to view the tax invoice.', 403, 'FORBIDDEN');
    }
  }

  const normalized = normalizeOrder(order);

  if (request.query?.format === 'json') {
    return reply.send({
      success: true,
      order: normalized
    });
  }

  const html = generateInvoiceHtml(normalized);
  reply.type('text/html; charset=utf-8').send(html);
};

const findOrderByRef = async (ref) => {
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(String(ref || ''));
  const order = await Order.findOne({
    $or: [
      { orderNumber: ref },
      ...(isObjectId ? [{ _id: ref }] : [])
    ]
  });
  if (!order) throw new CustomError('Order not found', 404, 'ORDER_NOT_FOUND');
  return order;
};

const hydrateOrderItemsFreight = async (items = []) => {
  const skus = items.map((i) => String(i.sku || '').trim().toUpperCase()).filter(Boolean);
  const productIds = items.map((i) => i.product).filter(Boolean);
  const orClauses = [];
  if (productIds.length) orClauses.push({ _id: { $in: productIds } });
  if (skus.length) orClauses.push({ sku: { $in: skus } });

  const dbProducts = orClauses.length
    ? await Product.find({ $or: orClauses }).select('sku name dimensions shippingClass').lean()
    : [];
  const byId = new Map(dbProducts.map((p) => [String(p._id), p]));
  const bySku = new Map(dbProducts.map((p) => [String(p.sku || '').toUpperCase(), p]));

  return items.map((item) => {
    const prod = (item.product && byId.get(String(item.product))) || bySku.get(String(item.sku || '').trim().toUpperCase());
    return {
      sku: item.sku,
      name: item.name,
      quantity: item.quantity || 1,
      weightKg: item.weightKg > 1 || !prod?.dimensions?.weightKg ? (item.weightKg || prod?.dimensions?.weightKg || 1.0) : prod.dimensions.weightKg,
      lengthCm: item.lengthCm > 0 ? item.lengthCm : (prod?.dimensions?.lengthCm || 30),
      widthCm: item.widthCm > 0 ? item.widthCm : (prod?.dimensions?.widthCm || 20),
      heightCm: item.heightCm > 0 ? item.heightCm : (prod?.dimensions?.heightCm || 10),
      shippingClass: item.shippingClass && item.shippingClass !== 'PARCEL' ? item.shippingClass : (prod?.shippingClass || item.shippingClass || 'PARCEL')
    };
  });
};

const adminGetTransdirectQuotes = async (request, reply) => {
  const order = await findOrderByRef(request.params.id || request.params.orderNumber);
  if (/click|collect|pickup/i.test(order.shipping?.shippingMethod || '')) {
    throw new CustomError('Click & Collect orders do not require Transdirect courier dispatch.', 400, 'PICKUP_ORDER');
  }

  const body = request.body || {};
  // A new quote creates a new draft booking; replacing the ID of a confirmed booking would orphan
  // its label and tracking, so staff must pass force=true to re-quote a booked order on purpose.
  if (order.shipping?.transdirectBookedAt && !body.force) {
    throw new CustomError(
      `Order #${order.orderNumber} is already booked with Transdirect (#${order.shipping.transdirectBookingId}). Download its label instead of re-quoting.`,
      409,
      'ALREADY_BOOKED'
    );
  }
  const addr = order.shippingAddress || {};
  const freightItems = await hydrateOrderItemsFreight(order.items || []);
  const totalWeightKg = Math.round(freightItems.reduce((sum, i) => sum + i.weightKg * i.quantity, 0) * 100) / 100;
  const hasHeavy = freightItems.some((i) => i.shippingClass === 'PALLET_HEAVY' || i.weightKg * i.quantity > 40 || i.lengthCm >= 250);
  const tailgateDelivery = body.tailgateDelivery !== undefined
    ? Boolean(body.tailgateDelivery)
    : Boolean(hasHeavy && !addr.hasForkliftOnSite);

  const result = await transdirectService.createQuote({
    receiver: {
      name: addr.fullName || 'Customer',
      company_name: addr.companyName || '',
      email: addr.email || order.guestEmail || '',
      phone: addr.phone || '0400000000',
      address: addr.addressLine1 || '',
      suburb: addr.suburbOrCity || '',
      state: addr.state || 'VIC',
      postcode: addr.postalCode || '',
      // Same rule as checkout (business only with a company name), so staff quote the same
      // service class the customer was charged for.
      type: addr.companyName ? (body.receiverType || 'business') : 'residential'
    },
    items: freightItems,
    goodsDescription: `Truck Parts Order ${order.orderNumber}`,
    tailgatePickup: Boolean(body.tailgatePickup),
    tailgateDelivery,
    declaredValue: order.pricing?.subtotal || 0,
    pickupDate: body.pickupDate
  });

  if (!order.shipping) order.shipping = {};
  order.shipping.transdirectBookingId = String(result.bookingId);
  order.shipping.transdirectStatus = result.statusCode || 'new';
  order.shipping.transdirectLabelUrl = result.labelUrl || order.shipping.transdirectLabelUrl;
  await order.save();

  const normalized = normalizeOrder(order);
  reply.send({
    success: true,
    data: {
      bookingId: result.bookingId,
      quotes: result.quotes,
      quoteErrors: result.quoteErrors,
      items: freightItems,
      totalWeightKg,
      tailgateDelivery,
      order: normalized
    }
  });
};

const adminBookTransdirectOrder = async (request, reply) => {
  const order = await findOrderByRef(request.params.id || request.params.orderNumber);
  const body = request.body || {};
  const bookingId = body.bookingId || order.shipping?.transdirectBookingId;
  if (!bookingId) {
    throw new CustomError('Request a Transdirect quote for this order first to create a draft booking ID.', 400, 'MISSING_BOOKING_ID');
  }
  if (order.shipping?.transdirectBookedAt && !body.force) {
    throw new CustomError(
      `Order #${order.orderNumber} already has a confirmed Transdirect booking (#${order.shipping.transdirectBookingId}).`,
      409,
      'ALREADY_BOOKED'
    );
  }

  const confirmed = await transdirectService.confirmBooking(bookingId, {
    courier: body.courier,
    pickupDate: body.pickupDate,
    paymentMethod: body.paymentMethod,
    payment: body.payment
  });

  const connote =
    confirmed?.connote ||
    confirmed?.consignment_id ||
    confirmed?.tracking_number ||
    confirmed?.reference ||
    String(confirmed?.id || bookingId);

  const previousStatus = order.orderStatus;
  const previousTracking = order.shipping?.trackingNumber;

  if (!order.shipping) order.shipping = {};
  order.shipping.transdirectBookingId = String(confirmed?.id || bookingId);
  order.shipping.transdirectCourier = String(body.courier);
  order.shipping.transdirectService = body.service || confirmed?.service || String(body.courier);
  if (body.quotedTotal !== undefined) order.shipping.transdirectQuotedTotal = Number(body.quotedTotal) || 0;
  if (body.pickupDate) order.shipping.transdirectPickupDate = String(body.pickupDate);
  order.shipping.transdirectStatus = confirmed?.status_code || confirmed?.status || 'confirmed';
  order.shipping.transdirectLabelUrl = confirmed?.label || order.shipping.transdirectLabelUrl;
  order.shipping.transdirectBookedAt = new Date();

  order.shipping.carrier = courierLabel(body.courier);
  order.shipping.consignmentId = String(connote);
  order.shipping.trackingNumber = String(connote);
  order.shipping.trackingUrl = `https://www.transdirect.com.au/track/${encodeURIComponent(connote)}`;

  const shouldMarkDispatched = body.markDispatched !== false && order.orderStatus !== 'Delivered';
  if (shouldMarkDispatched) {
    order.orderStatus = 'Dispatched';
    order.shipping.status = 'DISPATCHED';
    if (!order.shipping.dispatchedAt) order.shipping.dispatchedAt = new Date();
  }

  await order.save();

  await OrderStatusHistory.create({
    order: order._id,
    status: order.orderStatus,
    comment: `Booked via Transdirect (${order.shipping.carrier}, Booking #${order.shipping.transdirectBookingId}, Ref #${connote})`,
    updatedBy: request.user?._id
  }).catch(() => {});

  socketService.broadcast('ORDER_STATUS_CHANGED', {
    orderNumber: order.orderNumber,
    status: order.orderStatus,
    trackingNumber: order.shipping.trackingNumber
  });

  if (order.orderStatus !== previousStatus || order.shipping.trackingNumber !== previousTracking) {
    runInBackground(notifyOrderStatusUpdate(order, order.orderStatus, {
      trackingNumber: order.shipping.trackingNumber,
      carrier: order.shipping.carrier,
      consignmentId: order.shipping.consignmentId,
      note: body.note
    }), 'Transdirect Notification Error');
  }

  const normalized = normalizeOrder(order);
  reply.send({
    success: true,
    message: `Transdirect courier booked (${order.shipping.carrier})`,
    order: normalized,
    data: { order: normalized, booking: confirmed }
  });
};

const adminRefreshTransdirectOrder = async (request, reply) => {
  const order = await findOrderByRef(request.params.id || request.params.orderNumber);
  const bookingId = request.query?.bookingId || order.shipping?.transdirectBookingId;
  if (!bookingId) {
    throw new CustomError('No Transdirect booking ID linked to this order yet.', 400, 'MISSING_BOOKING_ID');
  }

  const booking = await transdirectService.getBooking(bookingId);
  const nextStatus = booking?.status_code || booking?.status;
  const nextConnote =
    booking?.connote ||
    booking?.consignment_id ||
    booking?.tracking_number ||
    booking?.reference;

  if (!order.shipping) order.shipping = {};
  if (nextStatus) order.shipping.transdirectStatus = String(nextStatus);
  if (booking?.label) order.shipping.transdirectLabelUrl = booking.label;
  if (booking?.pickup_date || booking?.booked_pickup_date) {
    order.shipping.transdirectPickupDate = String(booking.pickup_date || booking.booked_pickup_date);
  }
  if (nextConnote) {
    order.shipping.consignmentId = String(nextConnote);
    order.shipping.trackingNumber = String(nextConnote);
    order.shipping.trackingUrl = `https://www.transdirect.com.au/track/${encodeURIComponent(nextConnote)}`;
  }
  await order.save();

  const normalized = normalizeOrder(order);
  reply.send({
    success: true,
    order: normalized,
    data: { order: normalized, booking }
  });
};

const adminGetTransdirectLabel = async (request, reply) => {
  const order = await findOrderByRef(request.params.id || request.params.orderNumber);
  const bookingId = request.query?.bookingId || order.shipping?.transdirectBookingId;
  if (!bookingId) {
    throw new CustomError('No Transdirect booking ID linked to this order yet.', 400, 'MISSING_BOOKING_ID');
  }
  const format = String(request.query?.format || 'a4').toLowerCase() === 'a6' ? 'a6' : 'a4';
  const file = await transdirectService.fetchLabelPdf(bookingId, { format });

  reply
    .header('Content-Type', file.contentType || 'application/pdf')
    .header('Content-Disposition', `attachment; filename="transdirect-label-${order.orderNumber}-${format}.pdf"`)
    .send(file.buffer);
};

module.exports = {
  createOrder,
  getMyOrders,
  getOrderByNumber,
  getOrderInvoice,
  trackOrderByRef,
  adminGetOrders,
  adminGetOrderDetail,
  adminUpdateOrderStatus: updateOrderStatusByRef,
  updateOrderStatusByRef,
  adminGetTransdirectQuotes,
  adminBookTransdirectOrder,
  adminRefreshTransdirectOrder,
  adminGetTransdirectLabel,
  normalizeOrder
};
