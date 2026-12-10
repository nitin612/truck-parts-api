require('dotenv').config({ quiet: true });
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');

/**
 * Removes retired delivery promises ("order by 2pm for same-day dispatch", "Ships in 24 hrs",
 * "free road freight", 4-hour pickup) from stored catalogue, blog/guide and site-setting text.
 * Freight is now quoted live per order, so those fixed promises are no longer accurate.
 *
 * Touches: products (lead, seo.keywords, description text), blogs (body text), sitesettings
 * (announcement, promise, FAQ answers). Reviews/testimonials and audit logs are left alone.
 *
 * Dry run by default; pass --apply to write. A JSON backup of every changed field is written
 * to the OS temp folder before anything changes.
 *
 *   node scripts/remove-delivery-claims.cjs            # dry run
 *   node scripts/remove-delivery-claims.cjs --apply    # write
 */

const NEUTRAL = 'Shipped Australia-wide from Campbellfield VIC, with live freight rates at checkout.';
const FREIGHT_FAQ =
  'Freight is quoted live at checkout from Australian couriers, based on weight, dimensions and destination postcode, and the estimated transit time from the courier is shown before you pay. Click and Collect from Campbellfield is free, Monday to Friday.';

// Exact phrases seen in stored content, replaced in place (longest first).
const PHRASES = [
  ['Stocked in Campbellfield VIC for same-day dispatch on orders before 2 pm', 'Stocked in Campbellfield VIC, shipped Australia-wide'],
  ['are stocked separately for same-day dispatch before 2pm.', 'are stocked separately at our Campbellfield VIC warehouse.'],
  ['Same-day dispatch on stocked lines ordered by 2pm', 'Live courier freight rates at checkout'],
  ['Same-day dispatch ordered by 2pm', 'Shipped Australia-wide from Campbellfield VIC'],
  ['Free road freight over the threshold, Australia-wide', 'Live courier freight rates at checkout, Australia-wide'],
];

const CLAIM = /same[- ]day|order(ed)? by 2 ?pm|before 2 ?pm|ships in 24|overnight|4[- ]hour|flat \$18|\$18 flat|free (road )?freight/i;

function cleanString(value, key) {
  if (key === 'lead' && /^ships in 24 ?hrs?$/i.test(value.trim())) return '';
  if (key === 'keywords') {
    return value
      .split(',')
      .filter((k) => !/same[- ]day/i.test(k))
      .join(',');
  }
  let out = value;
  for (const [from, to] of PHRASES) out = out.split(from).join(to);
  return out;
}

// Returns a cleaned deep copy, or the same reference when nothing changed.
function clean(value, key) {
  if (typeof value === 'string') return cleanString(value, key);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((v) => {
      const c = clean(v, key);
      if (c !== v) changed = true;
      return c;
    });
    return changed ? next : value;
  }
  if (value && typeof value === 'object' && !(value instanceof Date) && !value._bsontype) {
    let changed = false;
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      const c = clean(v, k);
      if (c !== v) changed = true;
      next[k] = c;
    }
    return changed ? next : value;
  }
  return value;
}

function leftovers(value, at, out) {
  if (typeof value === 'string') {
    const m = value.match(CLAIM);
    if (m) {
      const i = value.indexOf(m[0]);
      out.push(`${at}: …${value.slice(Math.max(0, i - 50), i + 60).replace(/\s+/g, ' ')}…`);
    }
  } else if (value && typeof value === 'object' && !(value instanceof Date) && !value._bsontype) {
    for (const [k, v] of Object.entries(value)) leftovers(v, `${at}.${k}`, out);
  }
}

async function run() {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');

  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;
  console.log(`Database: ${mongoose.connection.name} @ ${mongoose.connection.host}${apply ? '' : '  (DRY RUN)'}`);

  const backup = [];
  const updates = [];
  const remaining = [];

  for (const name of ['products', 'blogs']) {
    const docs = await db.collection(name).find({}).toArray();
    let count = 0;
    for (const doc of docs) {
      const set = {};
      for (const [field, value] of Object.entries(doc)) {
        if (field === '_id') continue;
        const next = clean(value, field);
        if (next !== value) set[field] = next;
      }
      const label = `${name}:${doc.sku || doc.slug || doc._id}`;
      if (Object.keys(set).length) {
        count++;
        backup.push({ collection: name, _id: doc._id, before: Object.fromEntries(Object.keys(set).map((f) => [f, doc[f]])) });
        updates.push({ collection: name, _id: doc._id, set });
      }
      leftovers({ ...doc, ...set, _id: undefined }, label, remaining);
    }
    console.log(`${name}: ${count} of ${docs.length} documents to update`);
  }

  // Site settings: whole-field replacements, since these are short marketing lines.
  const settingsDocs = await db.collection('sitesettings').find({}).toArray();
  for (const s of settingsDocs) {
    const set = {};
    for (const f of ['announcement', 'promise']) {
      if (typeof s[f] === 'string' && CLAIM.test(s[f])) set[f] = NEUTRAL;
    }
    if (Array.isArray(s.faqs) && s.faqs.some((f) => CLAIM.test(f?.a || ''))) {
      set.faqs = s.faqs.map((f) => (CLAIM.test(f?.a || '') && /freight|dispatch|deliver|ship/i.test(f?.q || '') ? { ...f, a: FREIGHT_FAQ } : f));
    }
    if (Object.keys(set).length) {
      backup.push({ collection: 'sitesettings', _id: s._id, before: Object.fromEntries(Object.keys(set).map((f) => [f, s[f]])) });
      updates.push({ collection: 'sitesettings', _id: s._id, set });
      console.log(`sitesettings: updating ${Object.keys(set).join(', ')}`);
    }
    leftovers({ ...s, ...set, _id: undefined }, 'sitesettings', remaining);
  }

  if (remaining.length) {
    console.log(`\nStill matching after cleanup (review by hand in admin):`);
    for (const r of remaining) console.log(`  ${r}`);
  } else {
    console.log('\nNo delivery promises left in products, blogs or site settings after cleanup.');
  }

  if (!apply) {
    console.log(`\nDry run: ${updates.length} documents would change. Re-run with --apply to write.`);
  } else if (updates.length) {
    const file = path.join(os.tmpdir(), `aurex-delivery-claims-backup-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(backup, null, 2));
    console.log(`\nBackup written: ${file}`);
    for (const u of updates) {
      await db.collection(u.collection).updateOne({ _id: u._id }, { $set: u.set });
    }
    console.log(`Updated ${updates.length} documents.`);
    console.log('Clear the API catalogue cache (redeploy, or wait for its TTL) so storefront pages pick this up.');
  }

  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
