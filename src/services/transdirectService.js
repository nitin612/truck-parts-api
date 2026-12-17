const CustomError = require('../utils/CustomError');

const DEFAULT_BASE_URL = 'https://api.transdirect.com.au/api/v5';

const getBaseUrl = () =>
  String(process.env.TRANSDIRECT_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');

const getApiKey = () => String(process.env.TRANSDIRECT_API_KEY || '').trim();

const isConfigured = () => Boolean(getApiKey());

const isDemoMode = () => String(process.env.TRANSDIRECT_DEMO_MODE || '').toLowerCase() === 'true';

const buildSenderFromEnv = () => ({
  name: process.env.TRANSDIRECT_SENDER_NAME || 'Aurex Truck Parts',
  company_name: process.env.TRANSDIRECT_SENDER_COMPANY || 'Aurex Truck Parts Pty Ltd',
  email: process.env.TRANSDIRECT_SENDER_EMAIL || 'info@aurextruckparts.com.au',
  phone: process.env.TRANSDIRECT_SENDER_PHONE || '0414730467',
  address: process.env.TRANSDIRECT_SENDER_ADDRESS || '77 Capital Link Drive',
  suburb: (process.env.TRANSDIRECT_SENDER_SUBURB || 'CAMPBELLFIELD').toUpperCase(),
  state: (process.env.TRANSDIRECT_SENDER_STATE || 'VIC').toUpperCase(),
  postcode: String(process.env.TRANSDIRECT_SENDER_POSTCODE || '3061'),
  country: 'AU',
  type: 'business'
});

/**
 * Determine Transdirect package description ("Carton" | "Pallet" | "Tube")
 * from product shippingClass and physical dimensions.
 */
const resolvePackageType = ({ shippingClass, lengthCm = 0, widthCm = 0 } = {}) => {
  if (shippingClass === 'PALLET_HEAVY') return 'Pallet';
  if (lengthCm >= 250 && widthCm > 0 && widthCm <= 25) return 'Tube';
  return 'Carton';
};

/**
 * Convert Aurex product / order line items into Transdirect v5 `items[]`.
 * Transdirect expects kg and cm (>= 1 cm per axis, >= 0.1 kg per parcel).
 */
const buildTransdirectItems = (lines = []) => {
  const valid = [];
  for (const line of lines) {
    const qty = Math.max(1, parseInt(line.quantity ?? line.qty ?? 1, 10) || 1);
    const dims = line.dimensions || {};
    const weight = Math.max(0.1, Number(line.weightKg ?? dims.weightKg) || 1.0);
    const length = Math.max(1, Math.ceil(Number(line.lengthCm ?? dims.lengthCm) || 30));
    const width = Math.max(1, Math.ceil(Number(line.widthCm ?? dims.widthCm) || 20));
    const height = Math.max(1, Math.ceil(Number(line.heightCm ?? dims.heightCm) || 10));
    const description = resolvePackageType({
      shippingClass: line.shippingClass,
      lengthCm: length,
      widthCm: width
    });

    valid.push({
      description,
      weight: Math.round(weight * 100) / 100,
      length,
      width,
      height,
      quantity: qty,
      ...(line.sku ? { sku: String(line.sku) } : {})
    });
  }
  return valid;
};

async function tdRequest(path, { method = 'GET', body, timeoutMs = 15000, expectBinary = false } = {}) {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new CustomError('Transdirect API key is not configured on this server.', 503, 'TRANSDIRECT_NOT_CONFIGURED');
  }

  const url = `${getBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = {
    'api-key': apiKey,
    Accept: expectBinary ? 'application/pdf, application/json' : 'application/json'
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw new CustomError(
      `Transdirect API request failed: ${err?.message || 'Network timeout'}`,
      502,
      'TRANSDIRECT_UNREACHABLE'
    );
  }

  if (expectBinary) {
    const arrayBuf = await response.arrayBuffer();
    const contentType = response.headers.get('content-type') || 'application/octet-stream';
    if (!response.ok) {
      let msg = `Transdirect returned ${response.status}`;
      try {
        const parsed = JSON.parse(Buffer.from(arrayBuf).toString('utf8'));
        msg = parsed?.message || parsed?.error || msg;
      } catch {}
      throw new CustomError(msg, response.status >= 400 && response.status < 500 ? response.status : 502, 'TRANSDIRECT_LABEL_ERROR');
    }
    return {
      statusCode: response.status,
      contentType,
      buffer: Buffer.from(arrayBuf)
    };
  }

  const rawText = await response.text();
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = { raw: rawText };
  }

  if (!response.ok) {
    const extractErrorText = (val) => {
      if (!val) return '';
      if (typeof val === 'string') return val;
      if (Array.isArray(val)) return val.map(extractErrorText).filter(Boolean).join('; ');
      if (typeof val === 'object') {
        // Keep the field path, e.g. { receiver: { company_name: ['Required'] } } -> "receiver.company_name: Required"
        return Object.entries(val)
          .map(([key, inner]) => {
            const text = extractErrorText(inner);
            if (!text) return '';
            return inner && typeof inner === 'object' && !Array.isArray(inner) ? text.replace(/(^|; )/g, `$1${key}.`) : `${key}: ${text}`;
          })
          .filter(Boolean)
          .join('; ');
      }
      return String(val);
    };
    const nestedErr = extractErrorText(data?.errors);
    const message = data?.message || nestedErr || data?.error || `Transdirect API error (${response.status})`;
    const err = new CustomError(message, response.status >= 400 && response.status < 500 ? response.status : 502, 'TRANSDIRECT_API_ERROR');
    err.transdirectDetails = data;
    throw err;
  }

  return data;
}

const getMember = () => tdRequest('/member');

const getPaymentMethods = () => tdRequest('/members/payment-methods');

const resolveLivePaymentMethod = async () => {
  const methods = await getPaymentMethods().catch(() => []);
  if (Array.isArray(methods) && methods.length > 0) {
    const preferred = methods.find((m) => m?.is_default) || methods[0];
    if (preferred?.id) return preferred.id;
  }
  const member = await getMember().catch(() => null);
  if (Number(member?.credit_limit_available || member?.credit_limit || 0) > 0) {
    return 'credit';
  }
  throw new CustomError(
    'No active Transdirect payment method found. Add a card in members.transdirect.com.au (Settings -> Payment Methods) or enable Demo Courier.',
    402,
    'TRANSDIRECT_NO_PAYMENT_METHOD'
  );
};

/**
 * Normalize Transdirect's quotes dictionary `{ aramex: {...}, tnt_road_express: {...} }`
 * into a sorted array for frontend & admin consumption.
 */
const normalizeQuotes = (quotesObj = {}) => {
  if (!quotesObj || typeof quotesObj !== 'object') return [];
  return Object.entries(quotesObj)
    .map(([courierKey, q]) => ({
      courier: courierKey,
      service: q?.service || courierKey,
      total: Number(q?.total ?? 0),
      priceExInsurance: Number(q?.price_insurance_ex ?? q?.total ?? 0),
      fee: Number(q?.fee ?? 0),
      appliedGst: Number(q?.applied_gst ?? 0),
      transitTime: q?.transit_time || q?.transit?.text || 'Standard transit',
      minDays: q?.transit?.min_days ?? null,
      maxDays: q?.transit?.max_days ?? null,
      pickupDates: Array.isArray(q?.pickup_dates) ? q.pickup_dates : [],
      pickupTime: q?.pickup_time || null,
      rateCardCode: q?.rate_card_code || ''
    }))
    .filter((q) => Number.isFinite(q.total) && q.total >= 0)
    .sort((a, b) => a.total - b.total);
};

const createQuote = async ({
  sender = {},
  receiver = {},
  items = [],
  goodsDescription = 'Commercial Truck & Trailer Parts',
  tailgatePickup = false,
  tailgateDelivery = false,
  declaredValue = 0,
  pickupDate
}) => {
  const tdSender = {
    ...buildSenderFromEnv(),
    ...sender
  };
  if (tdSender.suburb) tdSender.suburb = String(tdSender.suburb).trim().toUpperCase();
  if (tdSender.state) tdSender.state = String(tdSender.state).trim().toUpperCase();

  const companyName = String(receiver.company_name || receiver.companyName || '').trim();
  const tdReceiver = {
    name: receiver.name || receiver.fullName || 'Customer',
    ...(companyName ? { company_name: companyName } : {}),
    email: receiver.email || buildSenderFromEnv().email,
    phone: receiver.phone || '0400000000',
    address: receiver.address || receiver.addressLine1 || '1 Main Street',
    suburb: String(receiver.suburb || receiver.suburbOrCity || '').trim().toUpperCase(),
    state: String(receiver.state || 'VIC').trim().toUpperCase(),
    postcode: String(receiver.postcode || receiver.postalCode || '').trim(),
    country: 'AU',
    // Transdirect rejects type "business" without company_name at /confirm, so never send that pair.
    type: companyName ? (receiver.type || 'business') : 'residential'
  };

  if (!tdReceiver.suburb || !/^\d{4}$/.test(tdReceiver.postcode)) {
    throw new CustomError('Valid Australian suburb and 4-digit postcode are required for freight quote.', 400, 'INVALID_DESTINATION');
  }

  const tdItems = buildTransdirectItems(items);
  if (!tdItems.length) {
    throw new CustomError('At least one freight item is required for a Transdirect quote.', 400, 'NO_ITEMS');
  }

  const payload = {
    sender: tdSender,
    receiver: tdReceiver,
    items: tdItems,
    goods_description: String(goodsDescription).slice(0, 120),
    tailgate_pickup: Boolean(tailgatePickup),
    tailgate_delivery: Boolean(tailgateDelivery),
    ...(Number(declaredValue) > 0 ? { declared_value: Math.round(Number(declaredValue) * 100) / 100 } : {}),
    ...(pickupDate ? { pickup_date: pickupDate } : {})
  };

  const data = await tdRequest('/quotes', { method: 'POST', body: payload });
  const quotes = normalizeQuotes(data.quotes);

  return {
    bookingId: data.id,
    status: data.status,
    statusCode: data.status_code,
    labelUrl: data.label || null,
    quotes,
    rawQuotes: data.quotes || {},
    quoteErrors: Array.isArray(data.quote_errors) ? data.quote_errors : [],
    items: data.items || tdItems
  };
};

// Suburb / postcode lookup (the same locality list Transdirect quotes against).
// Cached per warm instance: the list barely changes and checkout asks on every keystroke pause.
const locationCache = new Map();
const LOCATION_CACHE_MAX = 500;
const LOCATION_CACHE_MS = 24 * 60 * 60 * 1000;

const searchLocations = async (query, { limit = 10 } = {}) => {
  const q = String(query || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (q.length < 2) return [];
  const key = q.toUpperCase();
  const hit = locationCache.get(key);
  if (hit && Date.now() - hit.at < LOCATION_CACHE_MS) return hit.list.slice(0, limit);

  const data = await tdRequest(`/locations?q=${encodeURIComponent(q)}`, { timeoutMs: 6000 });
  const seen = new Set();
  const list = (Array.isArray(data?.locations) ? data.locations : [])
    .filter((l) => l && l.locality && /^\d{4}$/.test(String(l.postcode || '')) && l.state)
    .map((l) => ({
      suburb: String(l.locality).trim().toUpperCase(),
      state: String(l.state).trim().toUpperCase(),
      postcode: String(l.postcode)
    }))
    .filter((l) => {
      const id = `${l.suburb}|${l.state}|${l.postcode}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    // "hobart" should list Hobart TAS before Hobartville; ties keep Transdirect's order.
    .map((l, i) => {
      const rank = /^\d+$/.test(key)
        ? 0
        : l.suburb === key
        ? 0
        : l.suburb.startsWith(`${key} `)
        ? 1
        : l.suburb.startsWith(key)
        ? 2
        : 3;
      return { l, i, rank };
    })
    .sort((a, b) => a.rank - b.rank || (a.rank > 0 ? a.l.suburb.length - b.l.suburb.length : 0) || a.i - b.i)
    .map((x) => x.l)
    .slice(0, 25);

  if (locationCache.size >= LOCATION_CACHE_MAX) locationCache.delete(locationCache.keys().next().value);
  locationCache.set(key, { at: Date.now(), list });
  return list.slice(0, limit);
};

const getBooking = (bookingId) => {
  if (!bookingId) throw new CustomError('Booking ID is required', 400, 'MISSING_BOOKING_ID');
  return tdRequest(`/bookings/${encodeURIComponent(bookingId)}`);
};

const confirmBooking = async (bookingId, { courier, pickupDate, paymentMethod, payment } = {}) => {
  if (!bookingId) throw new CustomError('Transdirect booking ID is required.', 400, 'MISSING_BOOKING_ID');
  if (!courier) throw new CustomError('Courier selection is required to confirm booking.', 400, 'MISSING_COURIER');

  const resolvedCourier = String(courier).trim();
  const isDemo = resolvedCourier === 'demo' || isDemoMode();
  const resolvedPayment = paymentMethod || (payment ? undefined : (isDemo ? 'demo' : await resolveLivePaymentMethod()));

  const body = {
    courier: resolvedCourier,
    ...(pickupDate ? { pickup_date: pickupDate } : {}),
    ...(payment ? { payment } : { payment_method: resolvedPayment })
  };

  const confirmRes = await tdRequest(`/bookings/${encodeURIComponent(bookingId)}/confirm`, {
    method: 'POST',
    body,
    timeoutMs: 20000
  });
  // Transdirect /confirm returns 204 No Content with an empty body; fetch the booking right after
  // so we return the generated courier connote, booking status, and label URL.
  if (!confirmRes || (!confirmRes.connote && !confirmRes.id)) {
    const freshBooking = await getBooking(bookingId).catch(() => null);
    if (freshBooking) return freshBooking;
  }
  return confirmRes || { id: bookingId };
};

const fetchLabelPdf = async (bookingId, { format = 'a4' } = {}) => {
  if (!bookingId) throw new CustomError('Transdirect booking ID is required.', 400, 'MISSING_BOOKING_ID');
  const endpoint = String(format).toLowerCase() === 'a6'
    ? `/bookings/${encodeURIComponent(bookingId)}/a6label`
    : `/bookings/${encodeURIComponent(bookingId)}/label`;
  return tdRequest(endpoint, { method: 'GET', expectBinary: true, timeoutMs: 20000 });
};

/**
 * Public Transdirect v5 tracking endpoint (works with booking ID, connote, or courier ref).
 * Does not require an API key, though falls back gracefully on 404/timeout.
 */
const trackReference = async (reference) => {
  const cleanRef = String(reference || '').trim();
  if (!cleanRef || cleanRef === 'N/A') return null;

  const url = `${getBaseUrl()}/tracking/${encodeURIComponent(cleanRef)}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(getApiKey() ? { 'api-key': getApiKey() } : {})
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      reference: cleanRef,
      state: data.state || data.status_code || null,
      statusPhrase: data.statusPhrase || data.status || null,
      headline: data.headline || null,
      summary: data.summary || null,
      events: Array.isArray(data.events) ? data.events : []
    };
  } catch {
    return null;
  }
};

module.exports = {
  isConfigured,
  isDemoMode,
  buildSenderFromEnv,
  buildTransdirectItems,
  normalizeQuotes,
  getMember,
  getPaymentMethods,
  createQuote,
  getBooking,
  confirmBooking,
  fetchLabelPdf,
  trackReference,
  searchLocations
};
