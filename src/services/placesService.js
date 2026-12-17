/**
 * Street-address suggestions for checkout via Google Places API (New).
 *
 * The key stays on the server (GOOGLE_MAPS_API_KEY). Without it every call reports
 * `enabled: false` and checkout falls back to plain typing plus the suburb lookup.
 * Calls carry the browser's session token, so Google bills a typed-then-picked
 * address as one session instead of one charge per keystroke.
 */

const PLACES_BASE = 'https://places.googleapis.com/v1';

const getKey = () => String(process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_PLACES_API_KEY || '').trim();

const isConfigured = () => Boolean(getKey());

const cleanToken = (t) => (/^[A-Za-z0-9_-]{8,64}$/.test(String(t || '')) ? String(t) : undefined);

const suggestAddresses = async (input, sessionToken) => {
  if (!isConfigured()) return { enabled: false, suggestions: [] };
  const q = String(input || '').trim().slice(0, 120);
  if (q.length < 3) return { enabled: true, suggestions: [] };

  const res = await fetch(`${PLACES_BASE}/places:autocomplete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': getKey(),
      'X-Goog-FieldMask': 'suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.text'
    },
    body: JSON.stringify({
      input: q,
      includedRegionCodes: ['au'],
      languageCode: 'en-AU',
      regionCode: 'AU',
      ...(cleanToken(sessionToken) ? { sessionToken: cleanToken(sessionToken) } : {})
    }),
    signal: AbortSignal.timeout(5000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('[places] autocomplete failed:', res.status, data?.error?.message || '');
    return { enabled: true, suggestions: [] };
  }

  const suggestions = (Array.isArray(data.suggestions) ? data.suggestions : [])
    .map((s) => s?.placePrediction)
    .filter((p) => p?.placeId)
    .slice(0, 6)
    .map((p) => ({
      placeId: p.placeId,
      main: p.structuredFormat?.mainText?.text || p.text?.text || '',
      secondary: (p.structuredFormat?.secondaryText?.text || '').replace(/,?\s*Australia$/i, '')
    }));
  return { enabled: true, suggestions };
};

const pick = (components, ...types) => {
  for (const type of types) {
    const c = components.find((x) => Array.isArray(x.types) && x.types.includes(type));
    if (c) return c;
  }
  return null;
};

const getAddressDetails = async (placeId, sessionToken) => {
  if (!isConfigured()) return { enabled: false, address: null };
  const id = String(placeId || '').trim();
  if (!/^[A-Za-z0-9_-]{10,300}$/.test(id)) return { enabled: true, address: null };

  const params = new URLSearchParams({ languageCode: 'en-AU', regionCode: 'AU' });
  if (cleanToken(sessionToken)) params.set('sessionToken', cleanToken(sessionToken));

  const res = await fetch(`${PLACES_BASE}/places/${encodeURIComponent(id)}?${params}`, {
    headers: {
      'X-Goog-Api-Key': getKey(),
      'X-Goog-FieldMask': 'addressComponents,formattedAddress'
    },
    signal: AbortSignal.timeout(5000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('[places] details failed:', res.status, data?.error?.message || '');
    return { enabled: true, address: null };
  }

  const comps = Array.isArray(data.addressComponents) ? data.addressComponents : [];
  const text = (c, short = false) => (c ? (short ? c.shortText || c.longText : c.longText || c.shortText) || '' : '');
  const unit = text(pick(comps, 'subpremise'));
  const number = text(pick(comps, 'street_number'));
  const route = text(pick(comps, 'route'));
  const street = [number && unit ? `${unit}/${number}` : number, route].filter(Boolean).join(' ');
  const country = text(pick(comps, 'country'), true);

  return {
    enabled: true,
    address: {
      street,
      hasStreetNumber: Boolean(number),
      suburb: text(pick(comps, 'locality', 'sublocality_level_1', 'sublocality', 'postal_town')),
      state: text(pick(comps, 'administrative_area_level_1'), true).toUpperCase(),
      postcode: text(pick(comps, 'postal_code')),
      country: country.toUpperCase(),
      formatted: data.formattedAddress || ''
    }
  };
};

module.exports = { isConfigured, suggestAddresses, getAddressDetails };
