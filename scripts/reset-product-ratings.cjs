require('dotenv').config({ quiet: true });
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const Product = require('../src/models/Product');
const Review = require('../src/models/Review');

/**
 * Removes seeded (fake) product star ratings and reviews, then recomputes every product's
 * rating / reviewCount from real approved customer reviews only (0 when there are none).
 *
 * - Real product reviews can only be created by a signed-in customer (POST /reviews needs auth),
 *   so they always have `user`. Product reviews without a user came from seed scripts.
 * - Homepage testimonials (isFeaturedTestimonial: true) are left untouched.
 *
 * Dry run by default; pass --apply to write. A JSON backup of every deleted review and every
 * changed product rating is written to the OS temp folder before anything changes.
 *
 *   node scripts/reset-product-ratings.cjs            # dry run
 *   node scripts/reset-product-ratings.cjs --apply    # write
 */
async function run() {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');

  await mongoose.connect(process.env.MONGO_URI);
  const { host, name } = mongoose.connection;
  console.log(`Database: ${name} @ ${host}${apply ? '' : '  (DRY RUN)'}`);

  // 1. Seeded product reviews: attached to a product, not a homepage testimonial, no customer account.
  const fakeFilter = {
    product: { $ne: null },
    isFeaturedTestimonial: { $ne: true },
    $or: [{ user: null }, { user: { $exists: false } }]
  };
  const fakeReviews = await Review.find(fakeFilter).lean();
  const testimonials = await Review.countDocuments({ isFeaturedTestimonial: true });
  console.log(`Seeded product reviews to remove: ${fakeReviews.length}`);
  for (const r of fakeReviews) console.log(`  - ${r.reviewerName || 'unnamed'} (${r.rating}★) on product ${r.product}`);
  console.log(`Homepage testimonials kept: ${testimonials}`);

  // 2. Real approved reviews per product, after the seeded ones are gone.
  const fakeIds = fakeReviews.map((r) => r._id);
  const realStats = await Review.aggregate([
    { $match: { product: { $ne: null }, isApproved: true, isFeaturedTestimonial: { $ne: true }, _id: { $nin: fakeIds } } },
    { $group: { _id: '$product', avgRating: { $avg: '$rating' }, count: { $sum: 1 } } }
  ]);
  const realByProduct = new Map(
    realStats.map((s) => [String(s._id), { rating: Math.round(s.avgRating * 10) / 10, reviewCount: s.count }])
  );

  const products = await Product.find({}).select('sku rating reviewCount').lean();
  const changes = [];
  for (const p of products) {
    const target = realByProduct.get(String(p._id)) || { rating: 0, reviewCount: 0 };
    if ((p.rating || 0) !== target.rating || (p.reviewCount || 0) !== target.reviewCount) {
      changes.push({ _id: p._id, sku: p.sku, from: { rating: p.rating, reviewCount: p.reviewCount }, to: target });
    }
  }
  console.log(`Products whose rating/reviewCount change: ${changes.length} of ${products.length}`);
  for (const c of changes.slice(0, 15)) {
    console.log(`  - ${c.sku}: ${c.from.rating ?? 0}★ (${c.from.reviewCount ?? 0}) -> ${c.to.rating}★ (${c.to.reviewCount})`);
  }
  if (changes.length > 15) console.log(`  … and ${changes.length - 15} more`);
  console.log(`Products keeping real review stars: ${realByProduct.size}`);

  if (!apply) {
    console.log('DRY RUN ONLY (pass --apply to write).');
    await mongoose.disconnect();
    return;
  }

  const backupFile = path.join(os.tmpdir(), `aurex-rating-reset-backup-${Date.now()}.json`);
  fs.writeFileSync(backupFile, JSON.stringify({ database: `${name}@${host}`, fakeReviews, changes }, null, 2));
  console.log(`Backup written: ${backupFile}`);

  if (fakeIds.length) {
    const del = await Review.deleteMany({ _id: { $in: fakeIds } });
    console.log(`Deleted ${del.deletedCount} seeded product reviews.`);
  }
  if (changes.length) {
    const res = await Product.bulkWrite(
      changes.map((c) => ({ updateOne: { filter: { _id: c._id }, update: { $set: c.to } } }))
    );
    console.log(`Updated ${res.modifiedCount} products.`);
  }
  console.log('Done. Clear the API catalogue cache (or wait ~3 min) and rebuild the storefront so crawler snapshots drop the stars.');
  await mongoose.disconnect();
}

run().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
