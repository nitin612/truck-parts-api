const Product = require('../models/Product');
const Category = require('../models/Category');
const Blog = require('../models/Blog');
// The storefront proxies /sitemap.xml here, so every <loc> must be on the storefront's canonical host.
const { SITE_URL } = require('../utils/siteUrl');

// Indexable storefront pages that aren't backed by a catalogue document.
const STATIC_PATHS = [
  '/',
  '/shop',
  '/tail-lift-enquiry',
  '/about',
  '/contact',
  '/policies',
  '/track',
  '/blogs'
];

const FALLBACK_GUIDE_SLUGS = [
  'rear-marking-plates-vsb12',
  'truck-trailer-door-hardware',
  'frp-honeycomb-vs-plywood-vs-xps-panels',
  'choosing-a-tail-lift',
  'adr-84-side-guards-lateral-protection',
  'cargo-track-e-track-f-track-q-track-guide',
  'tipper-tailgate-hinges-grain-locks-guide',
  'curtainsider-tautliner-gates-tensioners-guide',
  'truck-toolboxes-latches-wheel-nut-accessories'
];

const escapeXml = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const isoDate = (date) => (date ? new Date(date).toISOString().slice(0, 10) : null);

const latest = (...dates) => dates.filter(Boolean).reduce((a, b) => (new Date(a) > new Date(b) ? a : b), null);

const urlEntry = (path, lastmod) =>
  `  <url><loc>${escapeXml(SITE_URL + path)}</loc>${lastmod ? `<lastmod>${isoDate(lastmod)}</lastmod>` : ''}</url>`;

/**
 * Sitemap built from the live catalogue: only published parts, active categories and published posts,
 * so deleted or renumbered SKUs drop out on their own.
 */
const getSitemap = async (request, reply) => {
  const [products, categories, allBlogs] = await Promise.all([
    Product.find({ status: 'PUBLISHED' }).select('sku slug name images imageUrl categorySlug updatedAt').sort({ sku: 1 }).lean(),
    Category.find({ isActive: true }).select('slug updatedAt').sort({ sortOrder: 1 }).lean(),
    Blog.find({}).select('slug type isPublished updatedAt').sort({ updatedAt: -1 }).lean()
  ]);

  const dbSlugs = new Set(allBlogs.map((b) => b.slug).filter(Boolean));
  const publishedBlogs = allBlogs.filter((b) => b.isPublished && b.slug);
  const fallbackGuides = FALLBACK_GUIDE_SLUGS.filter((slug) => !dbSlugs.has(slug));

  // A category page changes whenever one of its parts does.
  const categoryUpdated = {};
  for (const p of products) {
    if (p.categorySlug) categoryUpdated[p.categorySlug] = latest(categoryUpdated[p.categorySlug], p.updatedAt);
  }
  const catalogueUpdated = latest(...products.map((p) => p.updatedAt));

  const entries = [
    ...STATIC_PATHS.map((path) => urlEntry(path, path === '/shop' ? catalogueUpdated : null)),
    ...categories
      .filter((c) => c.slug)
      .map((c) => urlEntry(`/shop/${encodeURIComponent(c.slug)}`, latest(c.updatedAt, categoryUpdated[c.slug]))),
    ...fallbackGuides.map((slug) => urlEntry(`/guides/${encodeURIComponent(slug)}`, null)),
    ...publishedBlogs.map((b) =>
      urlEntry(`${b.type === 'GUIDE' ? '/guides/' : '/blogs/'}${encodeURIComponent(b.slug)}`, b.updatedAt)
    ),
    ...products.filter((p) => p.sku).map((p) => {
      const rawImg = (Array.isArray(p.images) && p.images[0]) || p.imageUrl || `/images/products/${p.sku}.jpg`;
      const imgPath = typeof rawImg === 'string' ? rawImg : rawImg?.url || `/images/products/${p.sku}.jpg`;
      const imgUrl = imgPath.startsWith('http') ? imgPath : `${SITE_URL}${imgPath.startsWith('/') ? '' : '/'}${imgPath}`;
      return `  <url>\n    <loc>${escapeXml(SITE_URL + '/product/' + encodeURIComponent(p.slug || p.sku))}</loc>${p.updatedAt ? `\n    <lastmod>${isoDate(p.updatedAt)}</lastmod>` : ''}\n    <image:image>\n      <image:loc>${escapeXml(imgUrl)}</image:loc>\n      <image:title>${escapeXml(p.name || p.sku)}</image:title>\n    </image:image>\n  </url>`;
    })
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${entries.join('\n')}
</urlset>
`;

  reply
    .header('Content-Type', 'application/xml; charset=utf-8')
    // Admin edits show up within the hour without every crawler hit querying Mongo.
    .header('Cache-Control', 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400')
    .send(xml);
};

module.exports = { getSitemap };
