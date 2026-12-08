/**
 * Gives every product a clean, readable slug made from its current name, without the "-atp-tp-70" style
 * SKU suffix: /product/sliding-post-base-locking-assembly-for-curtain-siders instead of ...-atp-tp-70.
 *
 * The old slug is kept in legacySlugs, which getProductBySkuOrSlug already resolves, so old links keep working
 * in the app. The storefront's vercel.json 301s each old URL to the new one (see the storefront change that
 * came with this script). Run this BEFORE deploying that storefront change: the new URLs only exist once the
 * slugs here are updated.
 *
 *   node scripts/clean-product-slugs.cjs           dry run: prints old -> new, writes nothing
 *   node scripts/clean-product-slugs.cjs --apply   updates the database, then triggers a storefront rebuild
 *                                                  if STOREFRONT_DEPLOY_HOOK_URL is set
 */
const path = require('path');
const mongoose = require('mongoose');
const slugify = require('slugify');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const Product = require('../src/models/Product');
const { stripSupplierCodes } = require('../src/utils/supplierCodes');

const apply = process.argv.includes('--apply');
const slugFor = (name) => slugify(String(name || ''), { lower: true, strict: true });

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected to database "${mongoose.connection.name}" (${apply ? 'APPLY' : 'dry run'})`);

  const products = await Product.find({}, 'sku name slug legacySlugs oem oemPartNumber alternatePartNumbers').lean();
  const plan = products.map((p) => {
    const own = [p.oem, p.oemPartNumber, ...(p.alternatePartNumbers || [])];
    const publicName = stripSupplierCodes(p.name, own) || p.name;
    return { p, next: slugFor(publicName) };
  });

  // Refuse to run if two products would share a slug, or a new slug is blank.
  const seen = new Map();
  for (const { p, next } of plan) {
    if (!next) throw new Error(`${p.sku} has no name to make a slug from`);
    if (seen.has(next)) throw new Error(`${p.sku} and ${seen.get(next)} would both get "${next}": rename one first`);
    seen.set(next, p.sku);
  }

  let changed = 0;
  for (const { p, next } of plan) {
    if (p.slug === next) continue;
    changed++;
    console.log(`${p.sku.padEnd(12)} ${p.slug} -> ${next}`);
    if (!apply) continue;
    const legacy = [...new Set([...(p.legacySlugs || []), p.slug].filter((s) => s && s !== next))];
    await Product.updateOne({ _id: p._id }, { $set: { slug: next, legacySlugs: legacy } });
  }
  console.log(`${changed} of ${products.length} product slugs ${apply ? 'updated' : 'would change'}`);

  if (apply && changed && process.env.STOREFRONT_DEPLOY_HOOK_URL) {
    const res = await fetch(process.env.STOREFRONT_DEPLOY_HOOK_URL, { method: 'POST' });
    console.log(`Storefront rebuild requested: ${res.status}`);
  }
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
