const Product = require('../models/Product');
const CustomError = require('../utils/CustomError');
const transdirectService = require('./transdirectService');

const calculateFreightRates = ({ totalWeightKg = 5, postalCode = '2000', hasForklift = true }) => {
  const isHeavyPallet = totalWeightKg > 40;
  const rates = [
    {
      id: 'STANDARD',
      title: 'Standard Commercial Freight (Road Express)',
      carrier: 'Toll Express / TNT',
      estimatedDays: '2-4 Business Days',
      price: Math.max(25, Math.round((20 + (totalWeightKg * 1.5)) * 100) / 100),
      isHeavyPallet: false
    },
    {
      id: 'EXPRESS_COURIER',
      title: 'Urgent Breakdown Freight (Air / Priority Road)',
      carrier: 'StarTrack Express',
      estimatedDays: '1-2 Business Days',
      price: Math.max(45, Math.round((35 + (totalWeightKg * 3.2)) * 100) / 100),
      isHeavyPallet: false
    }
  ];

  if (isHeavyPallet) {
    rates.push({
      id: 'HEAVY_FREIGHT_PALLET',
      title: hasForklift ? 'Heavy Pallet Freight (Forklift Unload)' : 'Heavy Pallet Freight (Tail-Lift Truck Required)',
      carrier: 'Northline / Direct Freight Express',
      estimatedDays: '2-5 Business Days',
      price: hasForklift ? 160 + (totalWeightKg * 0.7) : 220 + (totalWeightKg * 0.7),
      isHeavyPallet: true
    });
  }

  rates.push({
    id: 'DEPOT_PICKUP',
    title: 'Warehouse Counter Pickup (Free)',
    carrier: 'Customer Pickup',
    estimatedDays: 'Ready in 2 Hours',
    price: 0,
    isHeavyPallet: false
  });

  return rates;
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Above this, the flat Standard/Express fallback fee can be far below the real courier cost.
const FLAT_RATE_MAX_KG = 40;

/**
 * True when a cart is too big or heavy to deliver at the flat fallback fee, so delivery needs
 * a live courier quote (a 450 kg tail lift must never go out at a $45 flat rate).
 */
const needsLiveFreightQuote = (lines = []) => {
  let totalKg = 0;
  for (const l of lines) {
    const qty = Math.max(1, Number(l.quantity ?? l.qty) || 1);
    const kg = Number(l.weightKg) || 0;
    totalKg += kg * qty;
    if (['PALLET_HEAVY', 'OVERSIZED_BULKY'].includes(l.shippingClass)) return true;
    if (kg * qty > FLAT_RATE_MAX_KG || (Number(l.lengthCm) || 0) >= 250) return true;
  }
  return totalKg > FLAT_RATE_MAX_KG;
};

const liveQuoteRequiredError = () =>
  new CustomError(
    "We couldn't get a live courier price for this address. Please check the suburb and postcode, choose Click & Collect, or contact us for a freight quote.",
    400,
    'FREIGHT_QUOTE_REQUIRED'
  );

/**
 * Estimate transit speed in days so Option A can pick the fastest express option
 * vs cheapest standard option reliably (including "Within 3-5 hours" sub-day couriers).
 */
const transitScoreDays = (q) => {
  const txt = String(q?.transitTime || '');
  if (/hour/i.test(txt)) {
    const m = txt.match(/(\d+(?:\.\d+)?)\s*(?:-|to)?\s*(\d+(?:\.\d+)?)?\s*hour/i);
    const hrs = m ? Number(m[2] || m[1]) : 12;
    return Math.max(0.05, hrs / 24);
  }
  const maxD = Number(q?.maxDays);
  const minD = Number(q?.minDays);
  if (Number.isFinite(maxD) && maxD > 0) return maxD;
  if (Number.isFinite(minD) && minD > 0) return minD;
  const nums = txt.match(/\d+/g);
  if (nums && nums.length) return Number(nums[nums.length - 1]);
  return 99;
};

/**
 * Group raw Transdirect quotes into Option A checkout tiers:
 *   - Standard Road: lowest price non-demo courier
 *   - Express Priority: fastest non-demo courier (with total >= standard price when available)
 */
const summarizeCheckoutTiers = (quotes = [], bookingId = null) => {
  const liveOnly = (Array.isArray(quotes) ? quotes : []).filter(
    (q) => q && q.courier && q.courier !== 'demo' && Number.isFinite(Number(q.total))
  );
  if (!liveOnly.length) return null;

  const byPrice = [...liveOnly].sort((a, b) => a.total - b.total);
  const standard = byPrice[0];
  const stdScore = transitScoreDays(standard);

  // Express: prefer genuinely faster transit than Standard, picking the best-value (cheapest) faster carrier
  // so standard priority road (e.g. TNT Road Express) wins over $1,500+ overnight air charters or 1-hr VIP vans.
  const fasterPool = liveOnly
    .filter((q) => transitScoreDays(q) < stdScore)
    .sort((a, b) => a.total - b.total || transitScoreDays(a) - transitScoreDays(b));

  // Every faster courier costs at least as much as Standard (Standard is the cheapest), so take the
  // cheapest of them. When nothing is faster, there is no Express tier: offering a slower or equal
  // courier at a higher price as "Express" would charge customers more for no speed gain.
  const express = fasterPool[0] || null;

  return {
    bookingId: bookingId ? String(bookingId) : '',
    standard: {
      id: 'Standard road',
      courier: standard.courier,
      service: standard.service,
      price: round2(standard.total),
      estimate: standard.transitTime || '',
      pickupDates: standard.pickupDates || []
    },
    express: express
      ? {
          id: 'Express priority',
          courier: express.courier,
          service: express.service,
          price: round2(Math.max(express.total, standard.total)),
          estimate: express.transitTime || '',
          pickupDates: express.pickupDates || []
        }
      : null
  };
};

const expressUnavailable = () =>
  new CustomError(
    'Express freight is not available to this postcode: Standard is already the fastest courier. Please choose Standard or Click & Collect.',
    400,
    'EXPRESS_UNAVAILABLE'
  );

const pickupOnlyRequiredError = () =>
  new CustomError(
    'One or more items in your cart are Click & Collect pickup only from Campbellfield VIC. Please choose Click & Collect or contact us for a custom freight quote.',
    400,
    'PICKUP_ONLY_REQUIRED'
  );

/**
 * Resolve DB product dimensions for cart items and request live Transdirect v5 courier quotes.
 * Falls back to local commercial freight estimates if Transdirect is unavailable or unconfigured.
 */
const getLiveFreightQuotes = async ({ items = [], receiver = {}, hasForklift = true, includeDemo = false }) => {
  const cleanSkus = [];
  const objectIds = [];
  const hexRx = /^[0-9a-fA-F]{24}$/;

  for (const item of items) {
    if (item?.productId && hexRx.test(String(item.productId))) objectIds.push(String(item.productId));
    if (item?.sku) cleanSkus.push(String(item.sku).trim().toUpperCase());
  }

  const orClauses = [];
  if (objectIds.length) orClauses.push({ _id: { $in: objectIds } });
  if (cleanSkus.length) orClauses.push({ sku: { $in: cleanSkus } });

  const dbProducts = orClauses.length
    ? await Product.find({ $or: orClauses }).select('sku name dimensions shippingClass pickupOnly pricing.sellingPrice').lean()
    : [];

  const byId = new Map(dbProducts.map((p) => [String(p._id), p]));
  const bySku = new Map(dbProducts.map((p) => [String(p.sku || '').toUpperCase(), p]));

  let totalWeightKg = 0;
  let declaredValue = 0;
  let hasHeavyPallet = false;
  let hasPickupOnly = false;
  const resolvedLines = [];

  for (const raw of items) {
    const prod = (raw?.productId && byId.get(String(raw.productId))) || (raw?.sku && bySku.get(String(raw.sku).trim().toUpperCase()));
    const qty = Math.max(1, parseInt(raw?.quantity ?? raw?.qty ?? 1, 10) || 1);
    const weightKg = Number(prod?.dimensions?.weightKg ?? raw?.weightKg) || 1.0;
    const lengthCm = Number(prod?.dimensions?.lengthCm ?? raw?.lengthCm) || 30;
    const widthCm = Number(prod?.dimensions?.widthCm ?? raw?.widthCm) || 20;
    const heightCm = Number(prod?.dimensions?.heightCm ?? raw?.heightCm) || 10;
    const shippingClass = prod?.shippingClass || 'PARCEL';

    if (prod?.pickupOnly) {
      hasPickupOnly = true;
    }
    if (shippingClass === 'PALLET_HEAVY' || weightKg * qty > 40 || lengthCm >= 250) {
      hasHeavyPallet = true;
    }
    totalWeightKg += weightKg * qty;
    declaredValue += (Number(prod?.pricing?.sellingPrice) || 0) * qty;

    resolvedLines.push({
      sku: prod?.sku || raw?.sku || '',
      quantity: qty,
      weightKg,
      lengthCm,
      widthCm,
      heightCm,
      shippingClass,
      pickupOnly: Boolean(prod?.pickupOnly)
    });
  }

  totalWeightKg = Math.round(totalWeightKg * 100) / 100;
  if (hasPickupOnly) {
    return {
      source: 'pickup_only',
      pickupOnly: true,
      totalWeightKg,
      liveQuoteRequired: false,
      tiers: null,
      quotes: []
    };
  }
  // Tells checkout that Standard/Express must not fall back to the flat fee for this cart.
  // With Transdirect connected every delivery needs a live price (no flat-fee fallback at checkout).
  const liveQuoteRequired = transdirectService.isConfigured() || needsLiveFreightQuote(resolvedLines);

  if (!transdirectService.isConfigured() || !resolvedLines.length) {
    return {
      source: 'fallback',
      totalWeightKg,
      liveQuoteRequired,
      quotes: [],
      rates: calculateFreightRates({ totalWeightKg: totalWeightKg || 5, postalCode: receiver?.postcode || '3000', hasForklift })
    };
  }

  try {
    const tdResult = await transdirectService.createQuote({
      receiver,
      items: resolvedLines,
      goodsDescription: 'Truck & Trailer Body Parts',
      tailgatePickup: false,
      tailgateDelivery: hasHeavyPallet && !hasForklift,
      declaredValue
    });

    const filteredQuotes = includeDemo
      ? tdResult.quotes
      : tdResult.quotes.filter((q) => q.courier !== 'demo');
    const tiers = summarizeCheckoutTiers(filteredQuotes, tdResult.bookingId);

    return {
      source: tiers ? 'transdirect' : 'fallback',
      bookingId: tdResult.bookingId,
      totalWeightKg,
      liveQuoteRequired,
      tiers,
      quotes: filteredQuotes,
      quoteErrors: tdResult.quoteErrors,
      ...(!tiers
        ? { rates: calculateFreightRates({ totalWeightKg: totalWeightKg || 5, postalCode: receiver?.postcode || '3000', hasForklift }) }
        : {})
    };
  } catch (err) {
    return {
      source: 'fallback',
      warning: err.message,
      totalWeightKg,
      liveQuoteRequired,
      tiers: null,
      quotes: [],
      rates: calculateFreightRates({ totalWeightKg: totalWeightKg || 5, postalCode: receiver?.postcode || '3000', hasForklift })
    };
  }
};

/**
 * Server-side authoritative shipping verifier at Order Creation.
 * Never trusts client-supplied shipping fees: validates existing draft booking or re-quotes Transdirect live,
 * falling back cleanly to SiteSettings fees if Transdirect cannot return live quotes.
 */
const resolveOrderCheckoutShipping = async ({
  items = [],
  shippingAddress = {},
  shippingMethod = 'Standard road',
  transdirectBookingId = '',
  transdirectCourier = '',
  siteSettings = null
}) => {
  const normMethod = String(shippingMethod || '').toLowerCase();
  if (normMethod.includes('click') || normMethod.includes('collect') || normMethod.includes('pickup')) {
    return { shippingFee: 0, tier: null };
  }

  // Server-authoritative guard: any pickupOnly product in the order blocks delivery methods
  if (items.some((i) => i?.pickupOnly)) {
    throw pickupOnlyRequiredError();
  }
  const hasExplicitFlags = items.length > 0 && items.every((i) => typeof i?.pickupOnly === 'boolean');
  if (!hasExplicitFlags) {
    const itemIds = items.map((i) => i?.product).filter(Boolean);
    const itemSkus = items.map((i) => String(i?.sku || '').trim().toUpperCase()).filter(Boolean);
    if (itemIds.length || itemSkus.length) {
      const pickupMatch = await Product.exists({
        pickupOnly: true,
        $or: [
          ...(itemIds.length ? [{ _id: { $in: itemIds } }] : []),
          ...(itemSkus.length ? [{ sku: { $in: itemSkus } }] : [])
        ]
      });
      if (pickupMatch) {
        throw pickupOnlyRequiredError();
      }
    }
  }

  const isExpress = normMethod.includes('express');
  const expectedWeight = round2(items.reduce((s, i) => s + (Number(i.weightKg) || 1.0) * (Number(i.quantity) || 1), 0));
  const targetPostcode = String(shippingAddress.postalCode || shippingAddress.postcode || '').trim();

  // 1. Reuse matching draft booking when cart weight/postcode/tailgate match cleanly (avoids redundant quote calls)
  const needsTailgate =
    items.some((i) => i.shippingClass === 'PALLET_HEAVY' || (Number(i.weightKg) || 1) * (Number(i.quantity) || 1) > 40 || (Number(i.lengthCm) || 0) >= 250) &&
    !Boolean(shippingAddress.hasForkliftOnSite);
  if (transdirectBookingId && transdirectService.isConfigured() && /^\d{4}$/.test(targetPostcode)) {
    let draftTiers = null;
    try {
      const booking = await transdirectService.getBooking(transdirectBookingId);
      const bPostcode = String(booking?.receiver?.postcode || '').trim();
      const bWeight = round2((booking?.items || []).reduce((s, it) => s + (Number(it.weight) || 0) * (Number(it.quantity) || 1), 0));
      const weightMatches = Math.abs(bWeight - expectedWeight) <= Math.max(0.5, expectedWeight * 0.02);
      const tailgateMatches = Boolean(booking?.tailgate_delivery) === Boolean(needsTailgate);

      if (bPostcode === targetPostcode && weightMatches && tailgateMatches && booking?.quotes) {
        draftTiers = summarizeCheckoutTiers(transdirectService.normalizeQuotes(booking.quotes), booking.id || transdirectBookingId);
      }
    } catch {
      // Draft invalid/expired -> fall through to live re-quote
    }
    if (draftTiers) {
      const picked = isExpress ? draftTiers.express : draftTiers.standard;
      if (!picked) throw expressUnavailable();
      return {
        shippingFee: picked.price,
        tier: picked,
        bookingId: draftTiers.bookingId,
        estimate: picked.estimate
      };
    }
  }

  // 2. Authoritative live Transdirect quote
  if (transdirectService.isConfigured() && shippingAddress.suburbOrCity && /^\d{4}$/.test(targetPostcode)) {
    const live = await getLiveFreightQuotes({
      items,
      receiver: {
        name: shippingAddress.fullName,
        companyName: shippingAddress.companyName,
        email: shippingAddress.email,
        phone: shippingAddress.phone,
        address: shippingAddress.addressLine1,
        suburb: shippingAddress.suburbOrCity,
        state: shippingAddress.state,
        postcode: targetPostcode
      },
      hasForklift: Boolean(shippingAddress.hasForkliftOnSite),
      includeDemo: false
    });

    if (live?.tiers) {
      const picked = isExpress ? live.tiers.express : live.tiers.standard;
      if (!picked) throw expressUnavailable();
      return {
        shippingFee: picked.price,
        tier: picked,
        bookingId: live.tiers.bookingId || String(live.bookingId || ''),
        estimate: picked.estimate
      };
    }
  }

  // 3. With Transdirect connected, delivery is only sold at a live courier price: a flat fee here meant
  //    misspelt or wrong addresses were charged $18 and the real freight cost far more. The flat
  //    SiteSettings rate is left only for servers without Transdirect (local development).
  if (transdirectService.isConfigured() || needsLiveFreightQuote(items)) throw liveQuoteRequiredError();
  const fallbackStd = Number.isFinite(Number(siteSettings?.standardFee)) ? Number(siteSettings.standardFee) : 18;
  const fallbackExp = Number.isFinite(Number(siteSettings?.expressFee)) ? Number(siteSettings.expressFee) : 39;
  return {
    shippingFee: round2(isExpress ? fallbackExp : fallbackStd),
    tier: null,
    bookingId: ''
  };
};

const trackShipment = (carrier, trackingNumber) => ({
  carrier: carrier || 'Toll Express',
  trackingNumber: trackingNumber || 'N/A',
  status: 'IN_TRANSIT',
  events: [
    { timestamp: new Date(Date.now() - 86400000).toISOString(), location: 'Melbourne Heavy Freight Hub (Campbellfield VIC)', description: 'Consignment Manifested & Scanned' },
    { timestamp: new Date(Date.now() - 43200000).toISOString(), location: 'Regional Transit Depot', description: 'In Transit on Linehaul Semi' },
    { timestamp: new Date().toISOString(), location: 'Local Delivery Network', description: 'Out for Delivery to Customer Workshop' }
  ]
});

const trackLiveShipment = async (carrier, trackingNumber) => {
  const ref = trackingNumber && trackingNumber !== 'N/A' ? trackingNumber : carrier;
  const live = await transdirectService.trackReference(ref);
  if (live) {
    return {
      source: 'transdirect',
      carrier: carrier || 'Transdirect',
      trackingNumber: live.reference,
      status: live.state || 'IN_TRANSIT',
      statusPhrase: live.statusPhrase,
      headline: live.headline,
      summary: live.summary,
      events: live.events
    };
  }
  return {
    source: 'fallback',
    ...trackShipment(carrier, trackingNumber)
  };
};

module.exports = {
  calculateFreightRates,
  needsLiveFreightQuote,
  summarizeCheckoutTiers,
  getLiveFreightQuotes,
  resolveOrderCheckoutShipping,
  trackShipment,
  trackLiveShipment
};
