const Product = require('../models/Product');
const Category = require('../models/Category');
const Brand = require('../models/Brand');
const CustomError = require('../utils/CustomError');
const cache = require('../utils/cache');
const { stripSupplierCodes, looksLikeSupplierCode } = require('../utils/supplierCodes');
const { uploadImage, deleteImage } = require('../services/cloudinaryService');
const { notifyProductChange, productChangePaths } = require('../services/indexNowService');
const { requestStorefrontRebuild } = require('../services/storefrontRebuildService');
const fs = require('fs');

const normalizeProduct = (p) => {
  if (!p) return p;
  const obj = p.toObject ? p.toObject() : p;
  const catSlug = (typeof obj.category === 'object' && obj.category?.slug)
    ? obj.category.slug
    : (typeof obj.category === 'string' ? obj.category : (obj.categories?.[0]?.slug || 'accessories'));

  const imgs = Array.isArray(obj.images)
    ? obj.images.map((img) => (typeof img === 'string' ? img : img?.url)).filter(Boolean)
    : [];

  const priceVal = obj.pricing?.isPOA ? null : (obj.pricing?.sellingPrice ?? obj.price ?? 0);
  const stockLabel = obj.pricing?.isPOA ? 'Enquiry' : (obj.stockStatus || (obj.status === 'PUBLISHED' ? 'In stock VIC' : (obj.status || 'In stock VIC')));

  return {
    ...obj,
    id: obj.sku || String(obj._id),
    sku: obj.sku || '',
    name: obj.name || '',
    price: priceVal,
    pricing: obj.pricing || {
      sellingPrice: priceVal,
      tradePrice: 0,
      mrp: priceVal,
      isPOA: obj.pricing?.isPOA || false,
    },
    category: catSlug || 'accessories',
    sub: obj.subCategory || obj.sub || '',
    brand: obj.brandName || (obj.brand?.name) || obj.brand || '',
    fit: obj.fitmentSummary || obj.fit || '',
    oem: obj.oemPartNumber || obj.oem || '',
    status: stockLabel,
    stockStatus: stockLabel,
    publicationStatus: obj.status || 'PUBLISHED',
    isPublished: obj.status !== 'DRAFT' && obj.status !== 'ARCHIVED',
    isVisible: obj.status !== 'DRAFT' && obj.status !== 'ARCHIVED',
    // 'Ships in 24 hrs' was an old blanket default rather than a real lead time, so it is not shown.
    lead: obj.leadTimeDays
      ? `${obj.leadTimeDays} days`
      : /^ships in 24 ?hrs?$/i.test(String(obj.lead || '').trim()) ? '' : (obj.lead || ''),
    // Only real approved reviews count (reviewController keeps these in step); never invent a score.
    rating: Number(obj.reviewCount) > 0 ? Number(obj.rating) || 0 : 0,
    reviews: Number(obj.reviewCount) > 0 ? Number(obj.reviewCount) : 0,
    badge: obj.badge || (obj.isFeatured ? 'Popular' : ''),
    pickupOnly: Boolean(obj.pickupOnly),
    desc: obj.description || obj.desc || '',
    specs: (obj.specs && Object.keys(obj.specs).length > 0) ? obj.specs : (obj.technicalSpecifications || {}),
    images: imgs.length ? imgs : (obj.image ? [obj.image] : []),
    imageUrl: imgs[0] || obj.image || ''
  };
};

const STAFF_ROLES = ['SUPER_ADMIN', 'ADMIN', 'SALES_REP', 'WAREHOUSE_MANAGER'];
const isStaffRequest = (request) => STAFF_ROLES.includes(request.user?.role);

const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Short terms must start a word ("gl" should not hit "anGLe" or "sinGLe"); longer ones match anywhere.
const publicMatcher = (term) => {
  const body = escapeRegExp(term.toLowerCase());
  const rx = term.length < 4 ? new RegExp(`(^|[^a-z0-9])${body}`, 'i') : new RegExp(body, 'i');
  return (text) => rx.test(String(text || ''));
};

// What a shopper may see of a part: Aurex numbers only. Supplier codes are stripped from
// every display string and the OEM / alternate-number fields are left out altogether.
const toPublic = (normalized, source) => {
  const own = [source.oem, source.oemPartNumber, ...(source.alternatePartNumbers || [])];
  const clean = (text) => stripSupplierCodes(text, own);
  const out = {
    ...normalized,
    name: clean(normalized.name),
    desc: clean(normalized.desc),
    description: clean(normalized.description),
    shortDescription: clean(normalized.shortDescription)
  };
  if (out.seo && typeof out.seo === 'object') {
    out.seo = Object.fromEntries(Object.entries(out.seo).map(([k, v]) => [k, clean(v)]));
  }
  delete out.oem;
  delete out.oemPartNumber;
  delete out.alternatePartNumbers;
  // Trade pricing is applied at checkout for approved trade accounts; it isn't published to everyone
  // (staff read products through /admin/products, which doesn't pass through here)
  if (out.pricing && typeof out.pricing === 'object') {
    out.pricing = { ...out.pricing };
    delete out.pricing.tradePrice;
    if (out.pricing.isPOA) {
      out.pricing.sellingPrice = null;
      out.pricing.mrp = null;
      out.pricing.discountType = 'NONE';
      out.pricing.discountValue = 0;
    }
  }
  // The manufacturer behind a part is supplier information too: shoppers see the house brand.
  out.brand = 'Aurex';
  out.brandName = 'Aurex';
  return out;
};

const CARD_FIELDS = 'sku name slug category categorySlug sub brandName fit oem oemPartNumber alternatePartNumbers stockStatus lead badge badges ' +
  'pricing.sellingPrice pricing.mrp pricing.isPOA images inventory.stock rating reviewCount ' +
  'isFeatured isBestSeller isBuyable pickupOnly status shortDescription seo';

const toCard = (p) => {
  const n = toPublic(normalizeProduct(p), p);
  delete n.specs;
  delete n.specifications;
  delete n.technicalSpecifications;
  const first = Array.isArray(p.images) ? p.images[0] : null;
  const url = first ? (first.url || first) : '';
  return {
    ...n,
    images: url ? [{ url }] : [],
    imageUrl: url,
    desc: n.shortDescription || '',
    alternatePartNumbers: p.alternatePartNumbers || [],
    oem: p.oem || p.oemPartNumber || ''
  };
};

const getProducts = async (request, reply, { staffView = false } = {}) => {
  const {
    category,
    brand,
    make,
    model,
    year,
    condition,
    placement,
    search,
    minPrice,
    maxPrice,
    inStock,
    isFeatured,
    isNewProduct,
    isPOA,
    sort = 'newest',
    page = 1,
    limit = 500
  } = request.query || {};

  // The shop catalogue is identical for every caller, staff included. Only the admin
  // route (which requires a staff login) asks for the staff view.
  const isStaff = staffView && isStaffRequest(request);

  const isSimplePublicQuery =
    !isStaff &&
    !brand && !make && !model && !year && !condition && !placement &&
    !search && !minPrice && !maxPrice && !inStock &&
    isFeatured === undefined && isNewProduct === undefined && isPOA === undefined;

  const runQuery = async () => {
    // Shoppers only ever see published parts; staff tools can list drafts and archived lines too.
    const query = {};
    if (!isStaff) {
      query.status = 'PUBLISHED';
    } else if (request.query?.status) {
      query.status = request.query.status;
    }

    if (category && category !== 'All') {
      const isObjectId = /^[0-9a-fA-F]{24}$/.test(category);
      const cat = await Category.findOne({ $or: [{ _id: isObjectId ? category : null }, { slug: category }] }).lean();
      const targetSlug = cat ? cat.slug : category;
      const catId = cat ? cat._id : (isObjectId ? category : null);

      const catConditions = [
        { categorySlug: targetSlug },
        ...(catId ? [
          { category: catId },
          { category: String(catId) },
          { categories: catId },
          { categories: String(catId) }
        ] : [])
      ];

      if (!query.$and) query.$and = [];
      query.$and.push({ $or: catConditions });
    }

    if (brand) {
      const isObjectId = /^[0-9a-fA-F]{24}$/.test(brand);
      const br = await Brand.findOne({ $or: [{ _id: isObjectId ? brand : null }, { slug: brand }] }).lean();
      const brId = br ? br._id : (isObjectId ? brand : null);
      if (brId) {
        if (!query.$and) query.$and = [];
        query.$and.push({
          $or: [
            { brand: brId },
            { brand: String(brId) },
            { brandName: br?.name || brand }
          ]
        });
      }
    }

    if (make) query['fitments.make'] = { $regex: new RegExp(`^${escapeRegExp(make)}$`, 'i') };
    if (model) query['fitments.model'] = { $regex: new RegExp(escapeRegExp(model), 'i') };
    if (year) {
      const numYear = parseInt(year, 10);
      query['fitments.yearFrom'] = { $lte: numYear };
      query['fitments.yearTo'] = { $gte: numYear };
    }

    if (condition) query.condition = condition;
    if (placement) query.placementPosition = placement;
    if (isFeatured !== undefined) query.isFeatured = isFeatured === 'true';
    if (isNewProduct !== undefined) query.isNewProduct = isNewProduct === 'true';
    if (isPOA !== undefined) query['pricing.isPOA'] = isPOA === 'true';
    if (inStock === 'true') query['inventory.stock'] = { $gt: 0 };

    if (minPrice || maxPrice) {
      query['pricing.sellingPrice'] = {};
      if (minPrice) query['pricing.sellingPrice'].$gte = Number(minPrice);
      if (maxPrice) query['pricing.sellingPrice'].$lte = Number(maxPrice);
    }

    // Search. Staff can find a part by any number we hold for it. Shoppers search Aurex
    const term = String(search || '').trim().slice(0, 80);
    if (term) {
      const words = term.split(/[\s,*]+/).filter(Boolean);
      const wordConditions = words.map((w) => {
        const wrx = { $regex: escapeRegExp(w), $options: 'i' };
        return {
          $or: [
            { sku: wrx },
            { name: wrx },
            { oem: wrx },
            { oemPartNumber: wrx },
            { alternatePartNumbers: wrx },
            { sub: wrx },
            { fit: wrx },
            { shortDescription: wrx },
            { description: wrx }
          ]
        };
      });
      if (!query.$and) query.$and = [];
      query.$and.push(...wordConditions);
    }

    let sortOption = { sku: 1 };
    if (sort === 'price_asc') sortOption = { 'pricing.sellingPrice': 1 };
    else if (sort === 'price_desc') sortOption = { 'pricing.sellingPrice': -1 };
    else if (sort === 'name_asc') sortOption = { name: 1 };
    else if (sort === 'newest') sortOption = { createdAt: -1 };
    // Parts ticked "Best Seller" in the admin lead, so the homepage list doesn't hinge on review counts.
    else if (sort === 'popular') sortOption = { isBestSeller: -1, reviewCount: -1, rating: -1, sku: 1 };

    const parsedLimit = Math.min(2000, Number(limit) || 500);
    const skip = (Math.max(1, Number(page) || 1) - 1) * parsedLimit;
    let find = Product.find(query)
      .populate('category', 'name slug')
      .sort(sortOption)
      .skip(skip)
      .limit(parsedLimit);

    // Listing pages only draw cards, so the public list carries card fields once.
    find = isStaff
      ? find.populate('categories', 'name slug').populate('brand', 'name slug logo').lean()
      : find.select(CARD_FIELDS).lean();

    const [total, products] = await Promise.all([
      Product.countDocuments(query),
      find
    ]);
    let items = isStaff ? products.map(normalizeProduct) : products.map(toCard);
    if (term && !isStaff) {
      const words = term.toLowerCase().split(/[\s,*]+/).filter(Boolean);
      items = items.filter((c) => {
        const combined = `${c.sku} ${c.name} ${c.sub || ''} ${c.fit || ''} ${c.shortDescription || ''} ${c.desc || ''} ${(c.alternatePartNumbers || []).join(' ')} ${c.oem || ''}`.toLowerCase();
        return words.every((w) => combined.includes(w));
      });
    }

    return {
      success: true,
      count: items.length,
      ...(isStaff ? { items } : {}),
      data: {
        products: items,
        pagination: {
          total: term && !isStaff ? items.length : total,
          page: Number(page),
          pages: Math.ceil(total / parsedLimit),
          limit: parsedLimit
        }
      }
    };
  };

  const responsePayload = isSimplePublicQuery
    ? await cache.wrap('catalogue', `list:${category || 'all'}:${sort}:${page}:${limit}`, 180, runQuery)
    : await runQuery();

  reply.send(responsePayload);
};

const getProductBySkuOrSlug = async (request, reply) => {
  const { identifier } = request.params;
  const cleanId = String(identifier || '').trim();
  const staffCaller = isStaffRequest(request);

  const loadDetail = async () => {
    const isObjectId = /^[0-9a-fA-F]{24}$/.test(cleanId);
    const lowerId = cleanId.toLowerCase();
    const upperId = cleanId.toUpperCase();

    const product = await Product.findOne({
      $or: [
        ...(isObjectId ? [{ _id: cleanId }] : []),
        { sku: upperId },
        { sku: cleanId },
        { slug: lowerId },
        { slug: cleanId },
        { legacySlugs: lowerId },
        { legacySlugs: cleanId },
        { legacySlugs: upperId }
      ]
    })
      .populate('category', 'name slug')
      .populate('categories', 'name slug')
      .populate('brand', 'name slug logo website originCountry')
      .lean();

    if (!product) {
      throw new CustomError('Truck part not found', 404, 'PRODUCT_NOT_FOUND');
    }

    if (product.status !== 'PUBLISHED' && !staffCaller) {
      throw new CustomError('Truck part not found', 404, 'PRODUCT_NOT_FOUND');
    }

    const relatedProducts = await Product.find({
      category: product.category?._id,
      _id: { $ne: product._id },
      status: 'PUBLISHED'
    })
      .limit(4)
      .select('name sku slug oem oemPartNumber alternatePartNumbers pricing images condition status')
      .lean();
    const present = (doc) => toPublic(normalizeProduct(doc), doc);
    const normalized = present(product);

    return {
      success: true,
      product: normalized,
      data: {
        product: normalized,
        relatedProducts: relatedProducts.map(present)
      }
    };
  };

  const payload = !staffCaller
    ? await cache.wrap('catalogue', `detail:${cleanId.toLowerCase()}`, 180, loadDetail)
    : await loadDetail();

  reply.send(payload);
};

const crossReferenceLookup = async (request, reply) => {
  const { partNumber } = request.query || {};
  if (!partNumber) {
    throw new CustomError('Please provide a part number or OEM cross-reference', 400, 'MISSING_PARAM');
  }

  // Public lookup: Aurex numbers only. Supplier numbers are searchable from the admin product list.
  const rx = { $regex: escapeRegExp(partNumber.trim().toUpperCase()), $options: 'i' };
  const products = await Product.find({ status: 'PUBLISHED', sku: rx }).populate('brand', 'name slug').limit(10);

  const items = products.map((doc) => toPublic(normalizeProduct(doc), doc));

  reply.send({
    success: true,
    searchedPartNumber: partNumber,
    count: items.length,
    items,
    data: { products: items, items }
  });
};

const adminGetProducts = (request, reply) => getProducts(request, reply, { staffView: true });

const DB_STATUSES = ['DRAFT', 'PUBLISHED', 'ARCHIVED'];
const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

// Staff tools send storefront-shaped products (price, category slug, stock label...).
// Only fields that were actually sent are translated, so a partial edit can never
// reset the price, trade price, RRP or publication state of an existing part.
const prepareProductPayload = async (body, existing = null) => {
  const p = { ...body };
  for (const key of ['_id', 'id', 'reviews', 'slug', 'createdAt', 'updatedAt', '__v']) delete p[key];

  if (p.sku) p.sku = String(p.sku).trim().toUpperCase();
  if (p.name) p.name = String(p.name).trim();

  // "In stock VIC" / "Built to order" / "Enquiry" are stock labels, not publication status.
  const label = typeof p.status === 'string' && !DB_STATUSES.includes(p.status) ? p.status : (p.stockStatus || null);
  if (label) {
    if (label !== 'Enquiry') p.stockStatus = label;
    delete p.status;
  }

  // Visibility & Publication on Client Storefront
  if (p.isVisible !== undefined) {
    p.status = p.isVisible ? 'PUBLISHED' : 'DRAFT';
    p.isBuyable = Boolean(p.isVisible);
    delete p.isVisible;
  } else if (p.isPublished !== undefined) {
    p.status = p.isPublished ? 'PUBLISHED' : 'DRAFT';
    p.isBuyable = Boolean(p.isPublished);
    delete p.isPublished;
  }
  if (!existing && !p.status) p.status = 'PUBLISHED';

  // Price & Pricing
  if ('price' in p || label === 'Enquiry' || 'tradePrice' in p || 'mrp' in p || 'isPOA' in p || 'pricing' in p) {
    const isPOA = p.isPOA === true || p.price === null || p.price === '' || label === 'Enquiry';
    const priceNum = isPOA ? 0 : Number(p.price);
    if (!isPOA && !(priceNum >= 0)) {
      throw new CustomError('Price must be a number.', 400, 'INVALID_PRICE');
    }
    const current = existing?.pricing?.toObject ? existing.pricing.toObject() : (existing?.pricing || {});
    const tradePrice = p.tradePrice !== undefined && p.tradePrice !== '' ? Number(p.tradePrice) : (current.tradePrice || 0);
    const mrp = p.mrp !== undefined && p.mrp !== '' ? Number(p.mrp) : (current.mrp > priceNum ? current.mrp : priceNum);
    p.pricing = {
      ...current,
      sellingPrice: priceNum,
      tradePrice: tradePrice || 0,
      mrp: mrp || priceNum,
      isPOA
    };
  }
  delete p.price;
  delete p.tradePrice;
  delete p.mrp;
  delete p.isPOA;

  // Category
  if (p.category !== undefined) {
    const ref = p.category && typeof p.category === 'object' ? (p.category._id || p.category.slug) : p.category;
    const cat = ref
      ? await Category.findOne(OBJECT_ID.test(String(ref)) ? { _id: ref } : { slug: String(ref) })
      : null;
    if (cat) {
      p.category = cat._id;
      p.categories = [cat._id];
      p.categorySlug = cat.slug;
    } else {
      delete p.category;
    }
  }

  // Brand and sub-category arrive as display names from the storefront tools
  if (p.brand !== undefined) {
    if (p.brand && typeof p.brand === 'object') {
      p.brandName = p.brand.name || p.brandName;
      p.brand = p.brand._id;
    } else if (!OBJECT_ID.test(String(p.brand || ''))) {
      if (p.brand) p.brandName = String(p.brand);
      delete p.brand;
    }
    if (!p.brand) delete p.brand;
  }
  if (typeof p.subCategory === 'string' && !OBJECT_ID.test(p.subCategory)) {
    p.sub = p.sub || p.subCategory;
    delete p.subCategory;
  }

  // Images
  if (Array.isArray(p.images) && p.images.length > 0) {
    p.images = p.images.map((img, i) => {
      if (typeof img === 'string') {
        return { url: img, publicId: `img_${Date.now()}_${i}`, isPrimary: i === 0 };
      }
      return img;
    });
  } else if (p.imageUrl || p.image) {
    const url = p.imageUrl || p.image;
    p.images = [{ url, publicId: `img_${Date.now()}_0`, isPrimary: true }];
  }

  // Stock & Inventory
  if (p.stock !== undefined) {
    const stockNum = Number(p.stock) || 0;
    p.inventory = {
      ...(existing?.inventory?.toObject ? existing.inventory.toObject() : {}),
      stock: stockNum
    };
  }

  // Specs & Fitment
  if (p.specs !== undefined) {
    try {
      p.specs = typeof p.specs === 'string' ? JSON.parse(p.specs) : p.specs;
    } catch {
      p.specs = p.specs || {};
    }
  }

  if (p.fit !== undefined) p.fit = p.fit;
  if (p.sub !== undefined) p.sub = p.sub;
  if (p.lead !== undefined) p.lead = p.lead;
  if (p.badge !== undefined) p.badge = p.badge;
  if (p.isFeatured !== undefined) p.isFeatured = Boolean(p.isFeatured);
  if (p.isBestSeller !== undefined) p.isBestSeller = Boolean(p.isBestSeller);
  if (p.desc) p.description = p.desc;
  if (p.oem) p.oemPartNumber = p.oem;

  // Freight dimensions & shipping class (used by Transdirect quotes & checkout calculation)
  if (p.dimensions && typeof p.dimensions === 'object') {
    const existingDims = existing?.dimensions?.toObject
      ? existing.dimensions.toObject()
      : (existing?.dimensions || {});
    const toPos = (val, fallback) => {
      if (val === undefined || val === null || val === '') return fallback;
      const n = Number(val);
      return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : fallback;
    };
    p.dimensions = {
      lengthCm: toPos(p.dimensions.lengthCm, existingDims.lengthCm ?? 0),
      widthCm: toPos(p.dimensions.widthCm, existingDims.widthCm ?? 0),
      heightCm: toPos(p.dimensions.heightCm, existingDims.heightCm ?? 0),
      // A 0 kg parcel cannot be quoted, so 0 keeps the saved weight like a blank field does.
      weightKg: Number(p.dimensions.weightKg) > 0 ? toPos(p.dimensions.weightKg, existingDims.weightKg ?? 1.0) : (existingDims.weightKg ?? 1.0)
    };
  }
  if (p.shippingClass && ['PARCEL', 'OVERSIZED_BULKY', 'PALLET_HEAVY', 'DANGEROUS_GOODS'].includes(p.shippingClass)) {
    p.shippingClass = p.shippingClass;
  } else if ('shippingClass' in p) {
    delete p.shippingClass;
  }
  if ('pickupOnly' in p) {
    p.pickupOnly = Boolean(p.pickupOnly);
  }

  return p;
};

// The fields that decide which storefront URLs a product occupies (for IndexNow and storefront snapshots).
const searchState = (product) => ({ sku: product.sku, status: product.status, categorySlug: product.categorySlug });

// Changes to a part that is, or was, public: invalidate cache, rebuild snapshots and notify Bing.
const publishProductChange = async (before, after, log) => {
  await cache.invalidate('catalogue');
  if (!productChangePaths(before, after).length) return;
  await requestStorefrontRebuild(log);
  await notifyProductChange(before, after, log);
};

const adminCreateProduct = async (request, reply) => {
  const rawData = request.body || {};
  const productData = await prepareProductPayload(rawData);

  // Check existing SKU
  const existing = await Product.findOne({ sku: productData.sku });
  if (existing) {
    throw new CustomError(`Product with SKU ${productData.sku} already exists`, 400, 'SKU_EXISTS');
  }

  const product = await Product.create(productData);
  const normalized = normalizeProduct(product);
  await publishProductChange(null, searchState(product), request.log);

  reply.status(201).send({
    success: true,
    message: 'Truck part created successfully',
    product: normalized,
    data: { product: normalized }
  });
};

const adminUpdateProduct = async (request, reply) => {
  const ref = request.params.id || request.params.sku || request.params.identifier;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(ref);

  const product = await Product.findOne({
    $or: [
      { sku: ref.toUpperCase() },
      ...(isObjectId ? [{ _id: ref }] : [])
    ]
  });

  if (!product) throw new CustomError('Product not found', 404, 'PRODUCT_NOT_FOUND');

  const updateData = await prepareProductPayload(request.body || {}, product);
  const before = searchState(product);

  Object.assign(product, updateData);
  await product.save();

  const normalized = normalizeProduct(product);
  await publishProductChange(before, searchState(product), request.log);

  reply.send({
    success: true,
    message: 'Truck part updated successfully',
    product: normalized,
    data: { product: normalized }
  });
};

const adminDeleteProduct = async (request, reply) => {
  const ref = request.params.id || request.params.sku || request.params.identifier;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(ref);

  const product = await Product.findOne({
    $or: [
      { sku: ref.toUpperCase() },
      ...(isObjectId ? [{ _id: ref }] : [])
    ]
  });

  if (!product) throw new CustomError('Product not found', 404, 'PRODUCT_NOT_FOUND');

  await product.deleteOne();
  await publishProductChange(searchState(product), null, request.log);
  reply.send({ success: true, message: 'Truck part deleted successfully' });
};

module.exports = {
  getProducts,
  getProductBySkuOrSlug,
  crossReferenceLookup,
  adminGetProducts,
  adminCreateProduct,
  adminUpdateProduct,
  adminDeleteProduct,
  normalizeProduct,
  toPublic
};
