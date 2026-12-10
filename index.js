require('dotenv').config();
const crypto = require('crypto');
const { getRedisClient, isRedisReady } = require('./src/config/redis');
const cache = require('./src/utils/cache');
const { getBreakerStates } = require('./src/utils/circuitBreaker');

const fastify = require('fastify')({
  // Vercel terminates the connection: without this every visitor shares one rate-limit bucket.
  trustProxy: true,
  genReqId: (req) => {
    const incoming = req.headers['x-request-id'];
    if (typeof incoming === 'string' && /^[A-Za-z0-9_.-]{6,64}$/.test(incoming)) {
      return incoming;
    }
    return crypto.randomUUID();
  },
  logger: {
    level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    redact: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.body.password',
      'req.body.newPassword',
      'req.body.oldPassword',
      'req.body.confirmPassword',
      'req.body.twoFactorSecret',
      'req.body.twoFactorCode',
      'req.body.cardNumber',
      'req.body.cvv',
      'req.body.expiry',
      'req.body.token',
      'req.body.refreshToken'
    ]
  }
});
const connectDB = require('./src/config/database');
const errorHandler = require('./src/middleware/errorHandler');
const { getAccessSecret } = require('./src/utils/token');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Ensure uploads directory exists (use /tmp on serverless environments)
const uploadsDir = path.join(os.tmpdir(), 'truck-parts-uploads');
try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch (e) {
  // Ignore filesystem race conditions
}

// 1. Strict Origin Allowlist
const isDev = process.env.NODE_ENV !== 'production';
const { isOriginAllowed, allowedOrigins } = require('./src/utils/origin');

// Register CORS with strict origin validation
fastify.register(require('@fastify/cors'), {
  origin: (origin, cb) => {
    // Non-browser or server-to-server requests have no origin header
    if (!origin) return cb(null, true);

    if (isOriginAllowed(origin)) {
      return cb(null, true);
    }

    return cb(new Error(`CORS blocked for untrusted origin: ${origin}`), false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'Origin',
    'x-session-id',
    'X-Session-Id',
    'x-cart-session',
    'X-Cart-Session',
    'Idempotency-Key',
    'idempotency-key',
    'X-Request-Id',
    'x-request-id'
  ],
  exposedHeaders: ['X-Request-Id']
});

// Gracefully handle empty JSON payloads when Content-Type: application/json is set
// and capture rawBody string for Stripe cryptographic webhook signature verification
fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  req.rawBody = body || '';
  if (!body || body.trim() === '') {
    return done(null, {});
  }
  try {
    const json = JSON.parse(body);
    done(null, json);
  } catch (err) {
    err.statusCode = 400;
    done(err, undefined);
  }
});

// 2. Register Security & Rate Limit Headers
fastify.register(require('@fastify/helmet'), { global: true });

// Vercel runs several instances, each with its own memory, so in-memory limits only count the requests one
// instance happens to see. With REDIS_URL set (e.g. an Upstash rediss:// URL) every instance shares one count.
// If Redis is unreachable the limiter lets requests through (skipOnError) rather than taking the API down.
const rateLimitRedis = getRedisClient(fastify.log);

fastify.register(require('@fastify/rate-limit'), {
  max: isDev ? 5000 : 300,
  timeWindow: '1 minute',
  ...(rateLimitRedis && { redis: rateLimitRedis, nameSpace: 'aurex-rl:', skipOnError: true }),
});

// 3. Register Swagger API Documentation (Disabled in production per OWASP 10.3)
try {
  const { swaggerConfig, swaggerUiConfig } = require('./src/config/swagger');
  fastify.register(require('@fastify/swagger'), swaggerConfig);
  if (isDev && !process.env.VERCEL) {
    fastify.register(require('@fastify/swagger-ui'), swaggerUiConfig);
  }
} catch (swaggerErr) {
  console.warn('Swagger UI skipped:', swaggerErr.message);
}

// 4. Multipart FormData parser for file uploads
const multer = require('fastify-multer');
fastify.addContentTypeParser('multipart/form-data', (request, payload, done) => done(null));

// 5. Cookie Support with validated secret
fastify.register(require('@fastify/cookie'), {
  secret: getAccessSecret()
});

const { sanitizeString } = require('./src/utils/sanitizeXSS');

const SENSITIVE_RAW_FIELDS = new Set([
  'password',
  'newPassword',
  'oldPassword',
  'confirmPassword',
  'twoFactorCode',
  'twoFactorSecret',
  'token',
  'refreshToken'
]);

// 6. Global NoSQL Injection & Stored XSS Sanitizer
function sanitizeMongoInput(target) {
  if (!target || typeof target !== 'object') return target;
  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      if (typeof target[i] === 'string') {
        target[i] = sanitizeString(target[i]);
      } else {
        target[i] = sanitizeMongoInput(target[i]);
      }
    }
    return target;
  }
  for (const key of Object.keys(target)) {
    if (key.startsWith('$') || key.includes('.') || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      delete target[key];
    } else if (typeof target[key] === 'string') {
      if (!SENSITIVE_RAW_FIELDS.has(key)) {
        target[key] = sanitizeString(target[key]);
      }
    } else {
      target[key] = sanitizeMongoInput(target[key]);
    }
  }
  return target;
}

fastify.addHook('preValidation', async (request) => {
  if (request.body && typeof request.body === 'object') {
    sanitizeMongoInput(request.body);
  }
  if (request.query && typeof request.query === 'object') {
    sanitizeMongoInput(request.query);
  }
  if (request.params && typeof request.params === 'object') {
    sanitizeMongoInput(request.params);
  }
});

// 7. CSRF Origin Defense Hook for State-Changing Requests
fastify.addHook('preHandler', async (request, reply) => {
  const method = request.method;
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
    // Webhooks are authenticated via cryptographic Stripe-Signature, not browser CORS/Origin.
    // Match the registered route, not the raw URL, so a query string can't borrow the exemption.
    const routeUrl = request.routeOptions?.url || '';
    if (routeUrl.endsWith('/payments/webhook')) {
      return;
    }

    const originHeader = request.headers.origin || request.headers.referer;
    // Browsers always send Origin on cross-site writes; a cookie-authenticated write with neither header is suspect
    const usesCookieAuth = !request.headers.authorization && /(?:^|;\s*)accessToken=/.test(request.headers.cookie || '');
    if (!originHeader && usesCookieAuth) {
      return reply.code(403).send({
        success: false,
        error: 'CSRF validation blocked: missing origin'
      });
    }
    if (originHeader) {
      let originToCheck = originHeader;
      try {
        const u = new URL(originHeader);
        originToCheck = u.origin;
      } catch (e) { }

      if (!isOriginAllowed(originToCheck)) {
        return reply.code(403).send({
          success: false,
          error: 'CSRF validation blocked: untrusted origin'
        });
      }
    }
  }
});

// 8. Custom Centralized Error Handler
fastify.setErrorHandler(errorHandler);

// Public catalogue responses are the same for every visitor, so let the CDN answer them.
// Anything carrying credentials (staff see drafts and full documents) is never cached.
const CACHEABLE_GET = /^\/api(\/v1)?\/(products|categories|brands|carousel|blogs|settings|promos\/active|payments\/config|welcome-offer|cms)(\/|\?|$)/;
fastify.addHook('onSend', (request, reply, payload, done) => {
  if (request.id && !reply.getHeader('x-request-id')) {
    reply.header('X-Request-Id', request.id);
  }
  const hasCredentials = request.headers.authorization || /(?:^|;\s*)accessToken=/.test(request.headers.cookie || '');
  if (
    request.method === 'GET' &&
    reply.statusCode === 200 &&
    !hasCredentials &&
    !reply.getHeader('cache-control') &&
    CACHEABLE_GET.test(request.url)
  ) {
    reply.header('Cache-Control', 'public, max-age=0, s-maxage=300, stale-while-revalidate=3600');
  }
  done(null, payload);
});

// 7. Dynamic Swagger Tagging & Bearer Security Hook
fastify.addHook('onRoute', (routeOptions) => {
  if (!routeOptions.schema) routeOptions.schema = {};
  if (!routeOptions.schema.tags) routeOptions.schema.tags = [];

  const url = routeOptions.url;
  const method = routeOptions.method;

  if (url.includes('/admin/auth')) routeOptions.schema.tags.push('Admin Auth');
  else if (url.includes('/admin/logs')) routeOptions.schema.tags.push('Audit Logs');
  else if (url.includes('/admin/customers')) routeOptions.schema.tags.push('Customers');
  else if (url.includes('/admin/dashboard')) routeOptions.schema.tags.push('Dashboard');
  else if (url.includes('/auth')) routeOptions.schema.tags.push('Auth');
  else if (url.includes('/products')) routeOptions.schema.tags.push('Products');
  else if (url.includes('/categories')) routeOptions.schema.tags.push('Categories');
  else if (url.includes('/brands')) routeOptions.schema.tags.push('Brands');
  else if (url.includes('/enquiries')) routeOptions.schema.tags.push('Enquiries');
  else if (url.includes('/cart')) routeOptions.schema.tags.push('Cart');
  else if (url.includes('/orders')) routeOptions.schema.tags.push('Orders');
  else if (url.includes('/payments')) routeOptions.schema.tags.push('Payments');
  else if (url.includes('/shipping')) routeOptions.schema.tags.push('Shipping');
  else if (url.includes('/coupons')) routeOptions.schema.tags.push('Coupons');
  else if (url.includes('/campaigns')) routeOptions.schema.tags.push('Campaigns');
  else if (url.includes('/reviews')) routeOptions.schema.tags.push('Reviews');
  else if (url.includes('/carousel')) routeOptions.schema.tags.push('CMS');
  else if (url.includes('/cms')) routeOptions.schema.tags.push('CMS');
  else if (url.includes('/blogs')) routeOptions.schema.tags.push('Blogs');
  else if (url.includes('/welcome-offer')) routeOptions.schema.tags.push('Welcome Offer');
  else if (url.includes('/chat')) routeOptions.schema.tags.push('AI Assistant');

  let isPublic = false;
  if (url.includes('/login') || url.includes('/register') || url.includes('/rates') || url.includes('/track')) {
    isPublic = true;
  } else if (method === 'GET' || (Array.isArray(method) && method.includes('GET'))) {
    if (
      url.match(/^\/api\/v1\/(products|categories|brands|carousel|cms|blogs|welcome-offer|payments\/config|shipping|settings|sitemap\.xml|feeds)/)
    ) {
      if (!url.includes('/admin/')) isPublic = true;
    }
  }

  if (!isPublic && !routeOptions.schema.security) {
    routeOptions.schema.security = [{ bearerAuth: [] }];
  }
});

// 8. Register API Routes
// Authentication & Identity
fastify.register(require('./src/routes/adminAuthRoutes'), { prefix: '/api/v1/admin/auth' });
fastify.register(require('./src/routes/authRoutes'), { prefix: '/api/v1/auth' });

// Truck Parts & Fitment Catalog
const { brandRoutes, adminBrandRoutes } = require('./src/routes/brandRoutes');
fastify.register(brandRoutes, { prefix: '/api/v1/brands' });
fastify.register(adminBrandRoutes, { prefix: '/api/v1/admin/brands' });

const { categoryRoutes, adminCategoryRoutes } = require('./src/routes/categoryRoutes');
fastify.register(categoryRoutes, { prefix: '/api/v1/categories' });
fastify.register(categoryRoutes, { prefix: '/api/categories' });
fastify.register(adminCategoryRoutes, { prefix: '/api/v1/admin/categories' });

const { productRoutes, adminProductRoutes } = require('./src/routes/productRoutes');
fastify.register(productRoutes, { prefix: '/api/v1/products' });
fastify.register(productRoutes, { prefix: '/api/products' });
fastify.register(adminProductRoutes, { prefix: '/api/v1/admin/products' });

// Quote Requests & VIN Lookups
const { enquiryRoutes, adminEnquiryRoutes } = require('./src/routes/enquiryRoutes');
fastify.register(enquiryRoutes, { prefix: '/api/v1/enquiries' });
fastify.register(enquiryRoutes, { prefix: '/api/enquiries' });
fastify.register(adminEnquiryRoutes, { prefix: '/api/v1/admin/enquiries' });
fastify.register(adminEnquiryRoutes, { prefix: '/api/admin/enquiries' });

// Cart, Addresses & Saved Parts
fastify.register(require('./src/routes/cartRoutes'), { prefix: '/api/v1/cart' });
fastify.register(require('./src/routes/wishlistRoutes'), { prefix: '/api/v1/wishlist' });
fastify.register(require('./src/routes/addressRoutes'), { prefix: '/api/v1/addresses' });

// Orders & Payments (No Razorpay)
const { orderRoutes, adminOrderRoutes } = require('./src/routes/orderRoutes');
fastify.register(orderRoutes, { prefix: '/api/v1/orders' });
fastify.register(adminOrderRoutes, { prefix: '/api/v1/admin/orders' });

fastify.register(require('./src/routes/paymentRoutes'), { prefix: '/api/v1/payments' });
fastify.register(require('./src/routes/paymentRoutes'), { prefix: '/api/payments' });

// Freight & Logistics
fastify.register(require('./src/routes/shippingRoutes'), { prefix: '/api/v1/shipping' });

// Promotions & Discounts
const { couponRoutes, adminCouponRoutes } = require('./src/routes/couponRoutes');
fastify.register(couponRoutes, { prefix: '/api/v1/coupons' });
fastify.register(adminCouponRoutes, { prefix: '/api/v1/admin/coupons' });

// Storefront & Admin Promos
fastify.register(require('./src/routes/promoRoutes'), { prefix: '/api/v1/promos' });
fastify.register(require('./src/routes/promoRoutes'), { prefix: '/api/promos' });

// File Uploads
fastify.register(require('./src/routes/uploadRoutes'), { prefix: '/api/v1/uploads' });
fastify.register(require('./src/routes/uploadRoutes'), { prefix: '/uploads' });

const { campaignRoutes, adminCampaignRoutes } = require('./src/routes/campaignRoutes');
fastify.register(campaignRoutes, { prefix: '/api/v1/campaigns' });
fastify.register(adminCampaignRoutes, { prefix: '/api/v1/admin/campaigns' });

const { welcomeOfferRoutes, adminWelcomeOfferRoutes } = require('./src/routes/welcomeOfferRoutes');
fastify.register(welcomeOfferRoutes, { prefix: '/api/v1/welcome-offer' });
fastify.register(adminWelcomeOfferRoutes, { prefix: '/api/v1/admin/welcome-offer' });

// Storefront Content & Blogs
const { carouselRoutes, adminCarouselRoutes } = require('./src/routes/carouselRoutes');
fastify.register(carouselRoutes, { prefix: '/api/v1/carousel' });
fastify.register(carouselRoutes, { prefix: '/api/carousel' });
fastify.register(adminCarouselRoutes, { prefix: '/api/v1/admin/carousel' });

const { cmsRoutes, adminCmsRoutes } = require('./src/routes/cmsRoutes');
fastify.register(cmsRoutes, { prefix: '/api/v1/cms' });
fastify.register(adminCmsRoutes, { prefix: '/api/v1/admin/cms' });

const { blogRoutes, adminBlogRoutes } = require('./src/routes/blogRoutes');
fastify.register(blogRoutes, { prefix: '/api/v1/blogs' });
fastify.register(adminBlogRoutes, { prefix: '/api/v1/admin/blogs' });

// Site Settings & Configuration
const { settingRoutes, adminSettingRoutes } = require('./src/routes/settingRoutes');
fastify.register(settingRoutes, { prefix: '/api/v1/settings' });
fastify.register(adminSettingRoutes, { prefix: '/api/v1/admin/settings' });

// Customer Feedback & Reviews
const { reviewRoutes, adminReviewRoutes } = require('./src/routes/reviewRoutes');
fastify.register(reviewRoutes, { prefix: '/api/v1' });
fastify.register(adminReviewRoutes, { prefix: '/api/v1/admin/reviews' });

// Customer & Admin Activity Logs
const { activityRoutes, adminActivityRoutes } = require('./src/routes/activityRoutes');
fastify.register(activityRoutes, { prefix: '/api/v1/activity' });
fastify.register(adminActivityRoutes, { prefix: '/api/v1/admin/logs' });

fastify.register(require('./src/routes/adminLogRoutes'), { prefix: '/api/v1/admin/audit-trail' });
fastify.register(require('./src/routes/customerRoutes'), { prefix: '/api/v1/admin/customers' });
fastify.register(require('./src/routes/dashboardRoutes'), { prefix: '/api/v1/admin/dashboard' });
fastify.register(require('./src/routes/dashboardRoutes'), { prefix: '/api/v1/admin/stats' });

// AI Assistant
fastify.register(require('./src/routes/chatRoutes'), { prefix: '/api/v1/chat' });

// SEO: the storefront rewrites /sitemap.xml to this route
fastify.register(require('./src/routes/sitemapRoutes'), { prefix: '/api/v1' });
// Google Merchant Center product feed (fetched by Merchant Center on a schedule)
fastify.register(require('./src/routes/feedRoutes'), { prefix: '/api/v1/feeds' });

// Scheduled jobs (Vercel Cron, see vercel.json)
fastify.register(require('./src/routes/internalRoutes'), { prefix: '/api/v1/internal' });

// 9. Automated Admin Audit Hook + Latency/Error Telemetry
const { logAdminAction, inferActionAndDescription } = require('./src/services/auditLogger');
fastify.addHook('onResponse', async (request, reply) => {
  try {
    const url = request.raw.url || request.url || '';
    const method = request.method;
    const durationMs = Math.round(reply.elapsedTime || 0);

    if (reply.statusCode >= 500 || durationMs >= 1000) {
      request.log.warn(
        { requestId: request.id, method, url, statusCode: reply.statusCode, durationMs },
        reply.statusCode >= 500 ? 'Server 5xx response' : 'Slow API response'
      );
    }

    if (
      url.includes('/api/v1/admin') &&
      !url.includes('/api/v1/admin/logs') &&
      !url.includes('/api/v1/admin/audit-trail') &&
      !url.includes('/api/v1/admin/auth/login') &&
      ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) &&
      reply.statusCode >= 200 &&
      reply.statusCode < 300 &&
      request.user
    ) {
      const { action, module, description } = inferActionAndDescription(method, url, request.body);
      const ip = request.headers['x-forwarded-for'] || request.ip || '127.0.0.1';

      await logAdminAction({
        admin: request.user,
        action,
        module,
        description,
        method,
        path: url,
        statusCode: reply.statusCode,
        ipAddress: ip,
        userAgent: request.headers['user-agent'] || '',
        details: request.body
      });
    }
  } catch (err) {
    // Non-blocking
  }
});

// Root Health & Welcome endpoint
fastify.get('/', async () => {
  return {
    success: true,
    name: 'Aurex Truck Parts & Heavy Vehicle Equipment REST API',
    status: 'ONLINE',
    version: '1.0.0',
    ...(isDev ? { docs: '/api/docs' } : {}),
    timestamp: new Date().toISOString()
  };
});

const healthCheckHandler = async () => {
  return {
    status: 'healthy',
    uptime: Math.round(process.uptime()),
    region: process.env.VERCEL_REGION || 'local',
    dbState: require('mongoose').connection.readyState === 1 ? 'connected' : 'connecting'
  };
};

const readinessCheckHandler = async (request, reply) => {
  const mongoose = require('mongoose');
  const dbReady = mongoose.connection.readyState === 1;
  let dbPingOk = false;
  if (dbReady && mongoose.connection.db) {
    try {
      await mongoose.connection.db.admin().command({ ping: 1 });
      dbPingOk = true;
    } catch {
      dbPingOk = false;
    }
  }
  const redisConfigured = Boolean(process.env.REDIS_URL);
  let redisOk = !redisConfigured;
  if (redisConfigured && rateLimitRedis && isRedisReady()) {
    try {
      await rateLimitRedis.ping();
      redisOk = true;
    } catch {
      redisOk = false;
    }
  }
  const ok = dbReady && dbPingOk;
  return reply.code(ok ? 200 : 503).send({
    status: ok ? 'ready' : 'degraded',
    requestId: request.id,
    region: process.env.VERCEL_REGION || 'local',
    checks: {
      mongodb: dbPingOk ? 'ok' : 'down',
      redis: redisConfigured ? (redisOk ? 'ok' : 'degraded') : 'not_configured',
    },
    cache: cache.stats(),
    breakers: getBreakerStates(),
  });
};

fastify.get('/api/health', healthCheckHandler);
fastify.get('/api/v1/health', healthCheckHandler);
fastify.get('/health', healthCheckHandler);
fastify.get('/api/v1/ready', readinessCheckHandler);
fastify.get('/ready', readinessCheckHandler);

// Server Initialization
const socketService = require('./src/services/socketService');
const mongoose = require('mongoose');

let isFastifyReady = false;

// Static serving for local uploads directory with traversal defense
fastify.get('/uploads/:filename', async (request, reply) => {
  const rawParam = request.params.filename || '';
  const safeFilename = path.basename(rawParam);

  if (!safeFilename || safeFilename.startsWith('.') || safeFilename.includes('\0')) {
    return reply.code(400).send({ error: 'Invalid filename' });
  }

  const filePath = path.resolve(uploadsDir, safeFilename);
  if (!filePath.startsWith(path.resolve(uploadsDir))) {
    return reply.code(403).send({ error: 'Access denied: path traversal detected' });
  }

  if (fs.existsSync(filePath)) {
    const ext = path.extname(safeFilename).toLowerCase();
    const MIME_MAP = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.avif': 'image/avif',
      '.pdf': 'application/pdf'
    };
    const mimeType = MIME_MAP[ext] || 'application/octet-stream';

    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('Cache-Control', 'public, max-age=86400');
    return reply.type(mimeType).send(fs.createReadStream(filePath));
  }
  return reply.code(404).send({ error: 'Image not found' });
});

async function ensureSeedData() {
  try {
    const Coupon = require('./src/models/Coupon');
    const SiteSetting = require('./src/models/SiteSetting');
    const PaymentSettings = require('./src/models/PaymentSettings');
    const Admin = require('./src/models/Admin');

    const welcome10 = await Coupon.findOne({ code: 'WELCOME10' });
    if (!welcome10) {
      await Coupon.create({
        code: 'WELCOME10',
        description: 'First order 10% off',
        discountType: 'PERCENTAGE',
        discountValue: 10,
        startDate: new Date(Date.now() - 864e5),
        endDate: new Date(Date.now() + 365 * 864e5 * 5),
        isActive: true
      });
      console.log('✅ Seeded promo code WELCOME10 (10% off)');
    }

    const welcome5 = await Coupon.findOne({ code: 'WELCOME5' });
    if (!welcome5) {
      await Coupon.create({
        code: 'WELCOME5',
        description: '5% off order',
        discountType: 'PERCENTAGE',
        discountValue: 5,
        startDate: new Date(Date.now() - 864e5),
        endDate: new Date(Date.now() + 365 * 864e5 * 5),
        isActive: true
      });
    }

    let settings = await SiteSetting.findOne();
    if (!settings) {
      await SiteSetting.create({
        storeName: 'Aurex Truck Parts Australia',
        shortName: 'Aurex',
        legalName: 'Aurex Panels Pty Limited',
        phone: '+61 414 730 467',
        phoneHref: 'tel:+61414730467',
        email: 'info@aurextruckparts.com.au',
        address: '77 Capital Link Drive, Campbellfield VIC 3061',
        hours: 'Mon – Fri: 9:00 AM – 5:00 PM',
        freeFreightOver: null,
        standardFee: 18,
        expressFee: 39,
        abn: 'ABN 47 670 781 254',
        acn: '670 781 254',
        announcement: 'Order by 2pm for same day dispatch from Campbellfield.'
      });
      console.log('✅ Initialized default SiteSettings');
    }

    let paySettings = await PaymentSettings.findOne();
    if (!paySettings) {
      await PaymentSettings.create({
        directBankTransfer: {
          enabled: true,
          bankName: 'NAB Australia Ltd',
          accountName: 'Aurex Panels Pty Limited',
          bsbOrRouting: '083-419',
          accountNumber: '90-287-1454',
          swiftBic: 'NATAAU3303M',
          instructions: 'Please include your Order Number as payment reference. Stock is allocated once EFT remittance is received.'
        },
        codDepotPickup: {
          enabled: true,
          description: 'Pay on collection at Campbellfield Parts Warehouse (Card or Cash).',
          warehouseAddress: '77 Capital Link Drive, Campbellfield VIC 3061'
        }
      });
      console.log('✅ Initialized default PaymentSettings');
    }

    // Category/carousel images and catalogue specs are no longer forced here: staff edits made in the
    // admin console must stick. Re-apply catalogue specs on purpose with `node scripts/update-catalogue-specs.js`.

    // Only seed a staff account from explicit env vars — never from defaults that live in this public repo.
    const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const adminPass = process.env.ADMIN_PASSWORD || '';
    if (adminEmail && adminPass.length >= 12) {
      const adminUser = await Admin.findOne({ email: adminEmail });
      if (!adminUser) {
        await Admin.create({
          name: process.env.ADMIN_NAME || 'Aurex Admin',
          email: adminEmail,
          password: adminPass,
          role: 'SUPER_ADMIN',
          isActive: true
        });
        console.log(`✅ Seeded admin account: ${adminEmail}`);
      }
    }
  } catch (err) {
    console.warn('Seed verification warning:', err.message);
  }
}

if (process.env.VERCEL) {
  const handler = async (req, res) => {
    try {
      // Seeding is a local/one-off job; running it here made every cold start do ~20 serial queries plus a bulk write
      await connectDB();
      if (!isFastifyReady) {
        await fastify.ready();
        isFastifyReady = true;
      }
      fastify.server.emit('request', req, res);
    } catch (err) {
      console.error('Serverless Function Error:', err);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      // Details stay in the function logs; clients get a generic message
      res.end(
        JSON.stringify({
          success: false,
          error: 'Service temporarily unavailable. Please try again shortly.'
        })
      );
    }
  };
  handler.fastify = fastify;
  module.exports = handler;
} else {
  const start = async () => {
    try {
      await connectDB();
      await ensureSeedData();
      const port = parseInt(process.env.PORT || '5001', 10);
      await fastify.listen({ port, host: '0.0.0.0' });
      socketService.initSocket(fastify.server);
      fastify.log.info(`Aurex Truck Parts API & Realtime WebSockets running on port ${port}`);
      console.log(`🚀 API Docs available at http://localhost:${port}/api/docs`);
    } catch (err) {
      fastify.log.error(err);
      process.exit(1);
    }
  };

  start();
}
