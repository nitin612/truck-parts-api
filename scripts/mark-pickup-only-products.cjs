require('dotenv').config({ quiet: true });
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');

/**
 * Marks the 57 client-specified SKUs as `pickupOnly: true` (skip Transdirect API,
 * Click & Collect Campbellfield VIC first, custom freight quote on request) and updates
 * their `seo.metaDescription` to reflect Campbellfield VIC pickup + delivery by quote.
 *
 * Dry run by default; pass --apply to write changes and save a JSON backup in os.tmpdir().
 *
 *   node scripts/mark-pickup-only-products.cjs          # dry run
 *   node scripts/mark-pickup-only-products.cjs --apply  # write + backup
 */

const PICKUP_ONLY_SKUS = [
  // ATP-TP (40 SKUs)
  'ATP-TP-07', 'ATP-TP-08', 'ATP-TP-09', 'ATP-TP-10', 'ATP-TP-11',
  'ATP-TP-12', 'ATP-TP-13', 'ATP-TP-26', 'ATP-TP-29', 'ATP-TP-30',
  'ATP-TP-32', 'ATP-TP-33', 'ATP-TP-34', 'ATP-TP-35', 'ATP-TP-36',
  'ATP-TP-37', 'ATP-TP-50', 'ATP-TP-52', 'ATP-TP-54', 'ATP-TP-71',
  'ATP-TP-72', 'ATP-TP-80', 'ATP-TP-81', 'ATP-TP-83', 'ATP-TP-84',
  'ATP-TP-85', 'ATP-TP-86', 'ATP-TP-87', 'ATP-TP-88', 'ATP-TP-89',
  'ATP-TP-90', 'ATP-TP-91', 'ATP-TP-97', 'ATP-TP-98', 'ATP-TP-99',
  'ATP-TP-100', 'ATP-TP-104', 'ATP-TP-105', 'ATP-TP-106', 'ATP-TP-107',
  // ATP-TL (6 SKUs)
  'ATP-TL-01', 'ATP-TL-02', 'ATP-TL-03', 'ATP-TL-04', 'ATP-TL-05', 'ATP-TL-06',
  // ATP-ACC (11 SKUs)
  'ATP-ACC-06', 'ATP-ACC-07', 'ATP-ACC-08', 'ATP-ACC-09', 'ATP-ACC-10',
  'ATP-ACC-11', 'ATP-ACC-12', 'ATP-ACC-13', 'ATP-ACC-14', 'ATP-ACC-15',
  'ATP-ACC-16'
];

const SUFFIX_LONG = 'Pickup in Campbellfield VIC; delivery by quote.';
const SUFFIX_SHORT = 'Campbellfield VIC pickup; quote freight.';

const TRAILING_RULES = [
  [/\s*Shop this commercial vehicle lifting solution at Aurex Australia\.?$/i, ''],
  [/\s*Find truck lifting equipment at Aurex Truck Parts Australia\.?$/i, ''],
  [/\s*Shop heavy-duty lifting equipment at Aurex Australia\.?$/i, ''],
  [/\s*Buy hydraulic truck equipment and components online from Aurex Truck Parts Australia\.?$/i, ''],
  [/\s*Buy online from Aurex Truck Parts Australia\.?$/i, ''],
  [/\s*Buy from Aurex Truck Parts Australia\.?$/i, ''],
  [/\s*Shop commercial truck body structural parts at Aurex Australia\.?$/i, ''],
  [/\s*Shop quality truck body fittings online at Aurex!?$/i, ''],
  [/\s*Buy trailer fittings online at Aurex Australia!?$/i, ''],
  [/\s*Shop durable commercial trailer track fittings online at Aurex Truck Parts!?$/i, ''],
  [/\s*(?:Buy|Shop)(?:\s+online)?(?:\s+at|\s+from)?\s+Aurex(?:\s+Truck\s+Parts)?(?:\s+Australia)?[.!]?$/i, ''],
  [/\s*(?:Commercial supply\s+)?(?:at|from)\s+Aurex(?:\s+Truck\s+Parts)?(?:\s+Australia)?[.!]?$/i, ''],
  [/\s*Provides flexible, continuous sealing for truck and trailer doors\.?$/i, ''],
];

function tighten(text) {
  return text
    .replace(/^Request a quote on\s+/i, 'Quote ')
    .replace(/^Enquire on\s+/i, 'Enquire: ')
    .replace(/\bto help prevent\b/gi, 'to prevent')
    .replace(/\bHelps prevent\b/g, 'Blocks')
    .replace(/\bfor commercial\s+/gi, 'for ')
    .replace(/\s+and\s+/g, ' & ')
    .trim();
}

function rewriteMetaDescription(raw) {
  const original = String(raw || '').trim();
  if (!original) return original;
  if (/campbellfield vic/i.test(original) && /pickup|pick up/i.test(original)) {
    return original;
  }

  let base = original;
  for (const [rx, repl] of TRAILING_RULES) {
    if (rx.test(base)) {
      base = base.replace(rx, repl).trim();
      break;
    }
  }

  base = base.replace(/^(?:Buy|Shop)\s+(?:an?\s+|the\s+)?/i, '');
  if (base) base = base.charAt(0).toUpperCase() + base.slice(1);
  base = base.replace(/[.\s]+$/, '');

  const build = (b, s) => (b ? `${b}. ${s}` : s);
  let candidate = build(base, SUFFIX_LONG);
  if (candidate.length <= 160) return candidate;

  candidate = build(base, SUFFIX_SHORT);
  if (candidate.length <= 160) return candidate;

  const tightBase = tighten(base);
  candidate = build(tightBase, SUFFIX_LONG);
  if (candidate.length <= 160) return candidate;

  candidate = build(tightBase, SUFFIX_SHORT);
  if (candidate.length <= 160) return candidate;

  if (/^(Enquire|Quote)/i.test(tightBase)) {
    candidate = build(tightBase, 'Pickup in Campbellfield VIC.');
    if (candidate.length <= 160) return candidate;
  }

  const maxBase = 160 - 'Pickup Campbellfield VIC; quote.'.length - 2;
  const fallback = tightBase.slice(0, maxBase).replace(/\s+\S*$/, '').replace(/[,;:\-\s]+$/, '');
  return build(fallback, 'Pickup Campbellfield VIC; quote.');
}

async function run() {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');

  await mongoose.connect(process.env.MONGO_URI);
  const col = mongoose.connection.db.collection('products');
  const docs = await col.find({ sku: { $in: PICKUP_ONLY_SKUS } }).sort({ sku: 1 }).toArray();

  const foundSet = new Set(docs.map((d) => String(d.sku || '').toUpperCase()));
  const missing = PICKUP_ONLY_SKUS.filter((s) => !foundSet.has(s));

  const changes = [];
  for (const doc of docs) {
    const oldPickupOnly = Boolean(doc.pickupOnly);
    const oldMeta = doc.seo?.metaDescription || '';
    const newMeta = rewriteMetaDescription(oldMeta);
    const needsFlag = oldPickupOnly !== true;
    const needsMeta = Boolean(newMeta && newMeta !== oldMeta);

    if (needsFlag || needsMeta) {
      changes.push({
        _id: doc._id,
        sku: doc.sku,
        status: doc.status,
        oldPickupOnly: doc.pickupOnly,
        newPickupOnly: true,
        oldMeta,
        newMeta
      });
    }
  }

  console.log(`Target SKUs: ${PICKUP_ONLY_SKUS.length} | Found in DB: ${docs.length} | Missing: ${missing.length}`);
  if (missing.length) console.log('Missing SKUs:', missing.join(', '));
  console.log(`Products to update: ${changes.length}`);

  for (const c of changes) {
    console.log(
      `\n${c.sku} [${c.status}] pickupOnly: ${String(c.oldPickupOnly)} -> true` +
      (c.oldMeta !== c.newMeta
        ? `\n  OLD (${c.oldMeta.length}): ${c.oldMeta}\n  NEW (${c.newMeta.length}): ${c.newMeta}`
        : '\n  META unchanged')
    );
  }

  if (!apply) {
    console.log('\nDRY RUN ONLY — no database writes made. Pass --apply after approval to execute.');
    await mongoose.disconnect();
    return;
  }

  const backupPath = path.join(os.tmpdir(), `aurex-pickup-only-backup-${Date.now()}.json`);
  fs.writeFileSync(backupPath, JSON.stringify(changes, null, 2));
  console.log(`\nBackup saved to: ${backupPath}`);

  let updated = 0;
  for (const c of changes) {
    const $set = { pickupOnly: true };
    if (c.newMeta && c.newMeta !== c.oldMeta) {
      $set['seo.metaDescription'] = c.newMeta;
    }
    await col.updateOne({ _id: c._id }, { $set });
    updated++;
  }

  console.log(`Applied pickupOnly update to ${updated} product(s).`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
