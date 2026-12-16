require('dotenv').config({ quiet: true });
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const mongoose = require('mongoose');

/**
 * Search Console follow-up (Dec 2026):
 *  1. Product SEO titles: give two products titles that use the words people search for (over
 *     centre latch, coaming rail). With --all-titles it also replaces the trailing "| Buy Now" on
 *     every other product with "| Aurex Australia" (or "| Aurex" past 60 characters).
 *  2. Guides stored as blogs: add "What is the maximum weight a tail lift can carry?" to
 *     choosing-a-tail-lift and "I-Track vs E-Track" to the cargo track guide, using the same
 *     blocks as the storefront's src/data/guides.js, and drop the "respond within 4 business
 *     hours" promise from the tail lift guide's note.
 *
 * Idempotent: running it twice changes nothing the second time.
 * Dry run by default; pass --apply to write. A JSON backup of every changed field is written to
 * the OS temp folder before anything changes.
 *
 *   node scripts/seo-titles-and-guide-answers.cjs            # dry run
 *   node scripts/seo-titles-and-guide-answers.cjs --apply    # write
 *   add --all-titles to include the "| Buy Now" swap
 */

const apply = process.argv.includes('--apply');
const allTitles = process.argv.includes('--all-titles');
const MAX_TITLE = 60;

const TITLE_OVERRIDES = {
  'ATP-TP-75': 'Industrial Over Centre Latch, Heavy Duty | Aurex',
  'ATP-TP-90': 'Aluminium Coaming Rail 4.3m, Truck Side Coaming | Aurex',
};

const BUY_NOW = /\s*\|\s*Buy Now\s*$/i;
const PROMISE = /\s*Our Melbourne team aims to respond within 4 business hours\./;

function newTitle(sku, title) {
  if (TITLE_OVERRIDES[sku]) return TITLE_OVERRIDES[sku];
  if (!allTitles || !title || !BUY_NOW.test(title)) return title;
  const base = title.replace(BUY_NOW, '').trim();
  const long = `${base} | Aurex Australia`;
  return long.length <= MAX_TITLE ? long : `${base} | Aurex`;
}

// Blocks to add: [guide slug, heading text, anchor] where anchor finds the block to insert near.
const GUIDE_ADDITIONS = [
  {
    slug: 'choosing-a-tail-lift',
    heading: 'What is the maximum weight a tail lift can carry?',
    after: (b) => typeof b.p === 'string' && b.p.startsWith('Size for the heaviest load'),
  },
  {
    slug: 'cargo-track-e-track-f-track-q-track-guide',
    heading: "I-Track vs E-Track: what's the difference?",
    before: (b) => b.h === 'Pairing end fittings, shoring bars and floor lashing rings',
  },
];

(async () => {
  const guidesUrl = pathToFileURL(path.resolve(__dirname, '../../src/data/guides.js')).href;
  const { GUIDES } = await import(guidesUrl);

  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;
  console.log(`Database: ${mongoose.connection.name} @ ${mongoose.connection.host}${apply ? '' : '  (DRY RUN)'}`);

  const backup = [];
  const updates = [];

  // 1. Product titles
  const products = await db.collection('products').find({}, { projection: { sku: 1, seo: 1 } }).toArray();
  for (const p of products) {
    const before = p.seo?.metaTitle;
    const after = newTitle(p.sku, before);
    if (!after || after === before) continue;
    backup.push({ collection: 'products', _id: p._id, before: { 'seo.metaTitle': before ?? null } });
    updates.push({ collection: 'products', _id: p._id, set: { 'seo.metaTitle': after } });
    console.log(`  ${p.sku}: "${before ?? ''}" -> "${after}"`);
  }
  const productCount = updates.length;

  // 2. Guide sections
  for (const add of GUIDE_ADDITIONS) {
    const src = GUIDES.find((g) => g.slug === add.slug);
    const hi = src ? src.body.findIndex((b) => b.h === add.heading) : -1;
    if (hi < 0 || !src.body[hi + 1]?.p) throw new Error(`guides.js has no "${add.heading}" section for ${add.slug}`);
    const blocks = [src.body[hi], src.body[hi + 1]];

    const blog = await db.collection('blogs').findOne({ slug: add.slug });
    if (!blog || !Array.isArray(blog.body)) {
      console.log(`  blog ${add.slug}: not found, skipped`);
      continue;
    }
    let body = blog.body.map((b) => (typeof b.note === 'string' && PROMISE.test(b.note) ? { ...b, note: b.note.replace(PROMISE, '') } : b));
    if (!body.some((b) => b.h === add.heading)) {
      const at = add.after ? body.findIndex(add.after) + 1 : body.findIndex(add.before);
      if (add.after ? at <= 0 : at < 0) throw new Error(`anchor block not found in blog ${add.slug}`);
      body = [...body.slice(0, at), ...blocks, ...body.slice(at)];
    }
    if (JSON.stringify(body) === JSON.stringify(blog.body)) {
      console.log(`  blog ${add.slug}: already up to date`);
      continue;
    }
    backup.push({ collection: 'blogs', _id: blog._id, before: { body: blog.body } });
    updates.push({ collection: 'blogs', _id: blog._id, set: { body, updatedAt: new Date() } });
    console.log(`  blog ${add.slug}: ${blog.body.length} -> ${body.length} blocks`);
  }

  console.log(`\n${productCount} product titles and ${updates.length - productCount} guides to update.`);

  if (apply && updates.length > 0) {
    const file = path.join(os.tmpdir(), `aurex-seo-titles-guides-backup-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(backup, null, 2));
    console.log(`Backup written to ${file}`);
    for (const u of updates) {
      await db.collection(u.collection).updateOne({ _id: u._id }, { $set: u.set });
    }
    console.log('Applied. Clear the API catalogue cache (redeploy, or wait for its TTL) so storefront pages pick this up.');
  } else if (!apply) {
    console.log('Dry run only. Re-run with --apply to write.');
  }

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
