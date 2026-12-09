#!/usr/bin/env node
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { pathToFileURL } = require('url');
const connectDB = require('../src/config/database');
const Blog = require('../src/models/Blog');

const apply = process.argv.includes('--apply');

(async () => {
  const guidesUrl = pathToFileURL(path.resolve(__dirname, '../../src/data/guides.js')).href;
  const imagesUrl = pathToFileURL(path.resolve(__dirname, '../../src/data/images.js')).href;
  const { GUIDES } = await import(guidesUrl);
  const { GUIDE_COVER } = await import(imagesUrl);

  const conn = await connectDB();
  let created = 0;
  let skipped = 0;

  for (const g of GUIDES) {
    const existing = await Blog.findOne({ slug: g.slug }).lean();
    if (existing) {
      skipped++;
      console.log(`SKIP (exists): ${g.slug}`);
      continue;
    }
    const cover = GUIDE_COVER[g.slug]?.src || '/images/web/aurex-og.jpg';
    const doc = {
      title: g.title,
      slug: g.slug,
      summary: g.description,
      excerpt: g.description,
      body: g.body || [],
      sources: g.sources || [],
      coverImage: { url: cover, publicId: `guide_${g.slug}` },
      img: cover,
      type: 'GUIDE',
      category: 'Guides & Advice',
      tag: 'Technical Guide',
      tags: ['Technical Guide'],
      author: { name: 'Aurex Heavy Duty Tech Team' },
      readTimeMinutes: 6,
      isPublished: true,
      publishedAt: g.updated ? new Date(`${g.updated}T00:00:00Z`) : new Date(),
      seo: {
        metaTitle: g.metaTitle || g.title,
        metaDescription: g.description,
        keywords: '',
      },
    };
    if (apply) {
      await Blog.create(doc);
      console.log(`INSERTED: ${g.slug}`);
    } else {
      console.log(`WOULD INSERT: ${g.slug}`);
    }
    created++;
  }

  console.log(`\nDone (${apply ? 'APPLIED' : 'DRY RUN'}): ${created} to insert, ${skipped} already in DB.`);
  await conn.connection.close();
})();
