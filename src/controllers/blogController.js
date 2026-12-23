const Blog = require('../models/Blog');
const CustomError = require('../utils/CustomError');
const { uploadImage, deleteImage } = require('../services/cloudinaryService');
const fs = require('fs');
const escapeRegExp = require('../utils/escapeRegExp');
const cache = require('../utils/cache');
const { getRedisClient, isRedisReady } = require('../config/redis');
// Articles have build-time HTML snapshots on the storefront, so edits trigger a rebuild.
const { requestStorefrontRebuild } = require('../services/storefrontRebuildService');

const BLOG_VIEWS_HASH = 'aurex:blog:views';

const recordBlogView = (slug, blogId) => {
  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    redis.hincrby(BLOG_VIEWS_HASH, String(slug), 1).catch(() => {});
    return;
  }
  Blog.updateOne({ _id: blogId }, { $inc: { viewsCount: 1 } }).catch(() => {});
};

const flushBlogViews = async () => {
  const redis = getRedisClient();
  if (!redis || !isRedisReady()) return { flushed: 0 };
  const map = await redis.hgetall(BLOG_VIEWS_HASH).catch(() => null);
  if (!map || !Object.keys(map).length) return { flushed: 0 };
  const ops = [];
  for (const [slug, countStr] of Object.entries(map)) {
    const count = parseInt(countStr, 10);
    if (count > 0) {
      ops.push({ updateOne: { filter: { slug }, update: { $inc: { viewsCount: count } } } });
      await redis.hincrby(BLOG_VIEWS_HASH, slug, -count).catch(() => {});
    }
  }
  if (ops.length > 0) await Blog.bulkWrite(ops);
  return { flushed: ops.length };
};

const getBlogs = async (request, reply) => {
  const { tag, category, type, search, page = 1, limit = 10 } = request.query || {};
  const canCache = !search;

  const run = async () => {
    const filter = { isPublished: true };
    if (tag) filter.tags = tag;
    if (category) filter.category = category;
    if (type) filter.type = type;
    if (search) {
      filter.$or = [
        { title: { $regex: escapeRegExp(search), $options: 'i' } },
        { summary: { $regex: escapeRegExp(search), $options: 'i' } }
      ];
    }

    const skip = (Math.max(1, Number(page) || 1) - 1) * Number(limit);
    const [total, blogs] = await Promise.all([
      Blog.countDocuments(filter),
      Blog.find(filter).sort({ publishedAt: -1 }).skip(skip).limit(Number(limit)).lean()
    ]);

    return {
      success: true,
      data: {
        blogs,
        pagination: {
          total,
          page: Number(page),
          pages: Math.ceil(total / Number(limit)),
          limit: Number(limit)
        }
      }
    };
  };

  const payload = canCache
    ? await cache.wrap('blogs', `list:${tag || ''}:${category || ''}:${type || ''}:${page}:${limit}`, 300, run)
    : await run();

  reply.send(payload);
};

const getBlogBySlug = async (request, reply) => {
  const slug = String(request.params.slug || '');
  const payload = await cache.wrap('blogs', `slug:${slug}`, 300, async () => {
    const blog = await Blog.findOne({ slug, isPublished: true }).lean();
    if (!blog) throw new CustomError('Article not found', 404, 'BLOG_NOT_FOUND');

    const related = await Blog.find({
      category: blog.category,
      _id: { $ne: blog._id },
      isPublished: true
    }).limit(3).select('title slug coverImage publishedAt readTimeMinutes').lean();

    return { success: true, data: { blog, related } };
  });

  if (payload?.data?.blog?._id) {
    recordBlogView(slug, payload.data.blog._id);
  }
  reply.send(payload);
};

const mongoose = require('mongoose');

const adminGetBlogs = async (request, reply) => {
  const blogs = await Blog.find().sort({ publishedAt: -1, createdAt: -1 }).lean();
  reply.send({ success: true, count: blogs.length, data: { blogs }, blogs });
};

const adminGetBlogById = async (request, reply) => {
  const filter = mongoose.Types.ObjectId.isValid(request.params.id) ? { _id: request.params.id } : { slug: request.params.id };
  const blog = await Blog.findOne(filter);
  if (!blog) throw new CustomError('Article not found', 404, 'BLOG_NOT_FOUND');
  reply.send({ success: true, data: { blog }, blog });
};

const adminCreateBlog = async (request, reply) => {
  const data = { ...(request.body || {}) };

  if (typeof data.tags === 'string') {
    try { data.tags = JSON.parse(data.tags); } catch (e) { data.tags = data.tags.split(',').map(t => t.trim()).filter(Boolean); }
  }
  if (typeof data.body === 'string') {
    try { data.body = JSON.parse(data.body); } catch (e) {}
  }
  if (typeof data.seo === 'string') {
    try { data.seo = JSON.parse(data.seo); } catch (e) {}
  }
  if (typeof data.sources === 'string') {
    try { data.sources = JSON.parse(data.sources); } catch (e) {}
  }
  if (typeof data.isPublished === 'string') {
    data.isPublished = data.isPublished === 'true';
  }
  if (data.readTimeMinutes !== undefined) {
    data.readTimeMinutes = Number(data.readTimeMinutes) || 4;
  }
  if (!data.slug && data.title) {
    const slugify = require('slugify');
    data.slug = slugify(data.title, { lower: true, strict: true });
  }

  if (data.slug) {
    const existing = await Blog.findOne({ slug: data.slug });
    if (existing) {
      throw new CustomError(`An article with slug "${data.slug}" already exists. Slugs must be unique.`, 400, 'SLUG_CONFLICT');
    }
  }

  if (request.file) {
    const uploaded = await uploadImage(request.file.path, 'aurex_truck_parts/blogs');
    data.coverImage = uploaded;
    data.img = uploaded.url;
    try { fs.unlinkSync(request.file.path); } catch (e) {}
  } else if (data.imageUrl && !data.coverImage) {
    data.coverImage = { url: data.imageUrl, publicId: 'blog_' + Date.now() };
    data.img = data.imageUrl;
  } else if (typeof data.coverImage === 'string') {
    data.coverImage = { url: data.coverImage, publicId: 'blog_' + Date.now() };
    data.img = data.coverImage.url;
  }

  const blog = await Blog.create(data);
  await cache.invalidate('blogs');
  await requestStorefrontRebuild(request.log);
  reply.status(201).send({ success: true, message: 'Article created successfully', data: { blog }, blog });
};

const adminUpdateBlog = async (request, reply) => {
  const filter = mongoose.Types.ObjectId.isValid(request.params.id) ? { _id: request.params.id } : { slug: request.params.id };
  const blog = await Blog.findOne(filter);
  if (!blog) throw new CustomError('Article not found', 404, 'BLOG_NOT_FOUND');

  const data = { ...(request.body || {}) };
  if (typeof data.tags === 'string') {
    try { data.tags = JSON.parse(data.tags); } catch (e) { data.tags = data.tags.split(',').map(t => t.trim()).filter(Boolean); }
  }
  if (typeof data.body === 'string') {
    try { data.body = JSON.parse(data.body); } catch (e) {}
  }
  if (typeof data.seo === 'string') {
    try { data.seo = JSON.parse(data.seo); } catch (e) {}
  }
  if (typeof data.sources === 'string') {
    try { data.sources = JSON.parse(data.sources); } catch (e) {}
  }
  if (typeof data.isPublished === 'string') {
    data.isPublished = data.isPublished === 'true';
  }
  if (data.readTimeMinutes !== undefined) {
    data.readTimeMinutes = Number(data.readTimeMinutes) || 4;
  }
  if (data.slug && data.slug !== blog.slug) {
    const existing = await Blog.findOne({ slug: data.slug, _id: { $ne: blog._id } });
    if (existing) {
      throw new CustomError(`An article with slug "${data.slug}" already exists. Slugs must be unique.`, 400, 'SLUG_CONFLICT');
    }
  }

  if (request.file) {
    if (blog.coverImage?.publicId) await deleteImage(blog.coverImage.publicId);
    const uploaded = await uploadImage(request.file.path, 'aurex_truck_parts/blogs');
    data.coverImage = uploaded;
    data.img = uploaded.url;
    try { fs.unlinkSync(request.file.path); } catch (e) {}
  } else if (data.imageUrl) {
    data.coverImage = { url: data.imageUrl, publicId: blog.coverImage?.publicId || ('blog_' + Date.now()) };
    data.img = data.imageUrl;
  } else if (typeof data.coverImage === 'string') {
    data.coverImage = { url: data.coverImage, publicId: blog.coverImage?.publicId || ('blog_' + Date.now()) };
    data.img = data.coverImage;
  }

  Object.assign(blog, data);
  await blog.save();
  await cache.invalidate('blogs');
  await requestStorefrontRebuild(request.log);

  reply.send({ success: true, message: 'Article updated successfully', data: { blog }, blog });
};

const adminDeleteBlog = async (request, reply) => {
  const filter = mongoose.Types.ObjectId.isValid(request.params.id) ? { _id: request.params.id } : { slug: request.params.id };
  const blog = await Blog.findOne(filter);
  if (!blog) throw new CustomError('Article not found', 404, 'BLOG_NOT_FOUND');

  if (blog.coverImage?.publicId) await deleteImage(blog.coverImage.publicId);
  await blog.deleteOne();
  await cache.invalidate('blogs');
  await requestStorefrontRebuild(request.log);

  reply.send({ success: true, message: 'Article deleted successfully' });
};

module.exports = {
  getBlogs,
  getBlogBySlug,
  adminGetBlogs,
  adminGetBlogById,
  adminCreateBlog,
  adminUpdateBlog,
  adminDeleteBlog,
  flushBlogViews
};
