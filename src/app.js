require('dotenv').config({ quiet: true });

const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const slugify = require('slugify');

const { config } = require('./config');
const { initDatabase, repositories, transaction } = require('./db');
const { authMiddleware } = require('./middleware/auth');
const { homeTemplate, contentTemplate } = require('./default-templates');
const mediaService = require('./services/media');
const publisher = require('./services/publisher');
const extractor = require('./services/extractor');
const importer = require('./services/importer');
const mirrorEditor = require('./services/mirror-editor');
const { fetchHtml } = require('./services/fetcher');
const { extractSiteName } = require('./services/site-structure');
const { hashPassword } = require('./services/passwords');
const { ROLE_OPTIONS, normalizeRole, publicAccountList, roleLabel } = require('./services/users');
const categoryResolution = require('./services/category-resolution');
const { assertPathInside, safeSegment } = require('./utils/files');

const ALLOWED_UPLOAD_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'video/mp4', 'video/webm', 'video/quicktime',
]);

const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const idOf = (value) => Number.parseInt(value, 10);
const clean = (value) => String(value || '').trim();
const makeSlug = (value, fallback = 'item') => slugify(clean(value), { lower: true, strict: true, locale: 'zh' }) || `${fallback}-${Date.now()}`;
const messageUrl = (url, message) => `${url}${url.includes('?') ? '&' : '?'}message=${encodeURIComponent(message)}`;
const previewGenerationTasks = new Map();

function validationError(message, status = 422) {
  const error = new TypeError(message);
  error.status = status;
  return error;
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function generatePreviewOnce(siteId, previewPath = '') {
  const key = `${siteId}:${previewPath || 'index.html'}`;
  if (!previewGenerationTasks.has(key)) {
    const task = publisher.generateSite(siteId, { previewMode: true, previewPath })
      .finally(() => previewGenerationTasks.delete(key));
    previewGenerationTasks.set(key, task);
  }
  return previewGenerationTasks.get(key);
}

function normalizeExternalUrl(value) {
  const text = clean(value);
  if (!text) return '';
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    return url.href;
  } catch {
    throw validationError('来源网址仅允许有效的 HTTP(S) 地址');
  }
}

async function validateSiteOutput(input, currentId = null) {
  const outputDir = publisher.resolveOutputDir({ outputDir: input.outputDir, slug: input.slug });
  const duplicate = (await repositories.sites.list()).find((site) => {
    if (site.id === currentId) return false;
    try {
      return publisher.resolveOutputDir(site).toLowerCase() === outputDir.toLowerCase();
    } catch {
      return false;
    }
  });
  if (duplicate) throw validationError(`静态输出目录已被站点“${duplicate.name}”使用`, 409);
  return outputDir;
}

async function validateCategoryRelations(input, currentId = null) {
  requireEntity(await repositories.sites.get(input.siteId), '站点');
  if (!input.name) throw validationError('栏目名称不能为空');
  if (!input.parentId) return;
  if (input.parentId === currentId) throw validationError('栏目不能把自己设为上级');
  let parent = requireEntity(await repositories.categories.get(input.parentId), '上级栏目');
  if (parent.siteId !== input.siteId) throw validationError('上级栏目必须属于同一站点');
  const visited = new Set([currentId]);
  while (parent) {
    if (visited.has(parent.id)) throw validationError('栏目层级不能形成循环');
    visited.add(parent.id);
    parent = parent.parentId ? await repositories.categories.get(parent.parentId) : null;
  }
}

async function validateContentRelations(input) {
  requireEntity(await repositories.sites.get(input.siteId), '站点');
  if (!input.title) throw validationError('内容标题不能为空');
  if (input.categoryId) {
    const category = requireEntity(await repositories.categories.get(input.categoryId), '栏目');
    if (category.siteId !== input.siteId) throw validationError('内容栏目必须属于同一站点');
  }
  if (input.coverMediaId) {
    const media = requireEntity(await repositories.media.get(input.coverMediaId), '封面媒体');
    if (media.siteId !== input.siteId) throw validationError('封面媒体必须属于同一站点');
  }
}

async function enrichContents(items, options = {}) {
  const sites = new Map((await repositories.sites.list()).map((item) => [item.id, item]));
  const categories = options.categories || await repositories.categories.list({ limit: 5000 });
  const assignments = options.assignments || await repositories.contentCategories.list({ limit: 5000 });
  return categoryResolution.decorateContents(items, categories, assignments).map((item) => ({
    ...item,
    siteName: sites.get(item.siteId)?.name || '',
    categoryName: item.resolvedCategoryName || '',
  }));
}

function buildCategoryContents(categories = [], contents = []) {
  const byId = new Map(categories.map((category) => [Number(category.id), category]));
  const result = new Map();
  const seenByCategory = new Map();
  for (const content of contents) {
    const assignedIds = content.categoryIds || [content.categoryId].filter(Boolean);
    for (const assignedId of assignedIds) {
      let current = byId.get(Number(assignedId));
      const visited = new Set();
      while (current && !visited.has(Number(current.id))) {
        const categoryId = Number(current.id);
        visited.add(categoryId);
        if (!result.has(categoryId)) result.set(categoryId, []);
        if (!seenByCategory.has(categoryId)) seenByCategory.set(categoryId, new Set());
        if (!seenByCategory.get(categoryId).has(Number(content.id))) {
          seenByCategory.get(categoryId).add(Number(content.id));
          result.get(categoryId).push(content);
        }
        current = current.parentId ? byId.get(Number(current.parentId)) : null;
      }
    }
  }
  return result;
}

async function enrichMedia(items) {
  const sites = new Map((await repositories.sites.list()).map((item) => [item.id, item]));
  return Promise.all(items.map(async (item) => {
    const relativePath = String(item.relativePath || '');
    const filePath = relativePath ? path.join(config.uploadDir, relativePath) : '';
    let fileExists = false;
    if (filePath) {
      try {
        await fs.access(filePath);
        fileExists = true;
      } catch {
        fileExists = false;
      }
    }
    return {
      ...item,
      siteName: sites.get(item.siteId)?.name || '',
      url: relativePath ? `/uploads/${relativePath.replaceAll('\\', '/')}` : '',
      fileExists,
    };
  }));
}

function collectCategoryDescendants(categories, rootId) {
  const byParent = new Map();
  for (const category of categories) {
    const key = category.parentId || category.parent_id || null;
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(category);
  }
  const collected = [];
  const stack = [rootId];
  const seen = new Set();
  while (stack.length) {
    const currentId = stack.pop();
    if (currentId === null || currentId === undefined || seen.has(currentId)) continue;
    seen.add(currentId);
    collected.push(currentId);
    for (const child of byParent.get(currentId) || []) stack.push(child.id);
  }
  return collected;
}

function readMirrorOverrides(content) {
  try {
    const parsed = JSON.parse(content?.mirrorOverridesJson || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function mirrorBlocksWithOverrides(content, linkLabelRules = []) {
  const overrides = readMirrorOverrides(content);
  const blocks = mirrorEditor.parseMirrorBlocks(content?.sourceSnapshotHtml || '').map((block) => {
    const override = overrides[block.id];
    if (!override) return block;
    if (block.type === 'text') return { ...block, value: String(override.text ?? block.original) };
    if (block.type === 'video') {
      return {
        ...block,
        value: override.url || block.original,
        videoUrl: override.url || block.original,
        mediaId: override.mediaId || null,
      };
    }
    return {
      ...block,
      value: override.url || block.original,
      imageUrl: override.url || block.original,
      mediaId: override.mediaId || null,
    };
  });
  const ruleMap = new Map(linkLabelRules.map((rule) => [rule.sourceKey, rule]));
  return blocks.map((block) => {
    const rule = block.linkLabelKey ? ruleMap.get(block.linkLabelKey) : null;
    return rule && block.type === 'text'
      ? { ...block, value: String(rule.labelText), globalLinkLabel: true }
      : block;
  });
}

function normalizeSiteInput(body, existing = {}) {
  return {
    name: clean(body.name),
    slug: makeSlug(body.slug || body.name, 'site'),
    domain: clean(body.domain),
    description: clean(body.description),
    outputDir: clean(body.outputDir) || existing.outputDir || '',
  };
}

async function uniqueSiteSlug(name) {
  const existing = new Set((await repositories.sites.list()).map((site) => site.slug));
  const base = makeSlug(name, 'site');
  let slug = base;
  let suffix = 2;
  while (existing.has(slug)) {
    slug = `${base}-${suffix}`;
    suffix += 1;
  }
  return slug;
}

async function autoCreateSiteFromUrl(url, { allowExpiredTls = false } = {}) {
  const normalizedUrl = normalizeExternalUrl(url);
  const parsedUrl = new URL(normalizedUrl);
  let siteName = '';
  try {
    const homepageUrl = parsedUrl.origin + '/';
    const homepage = await fetchHtml(homepageUrl, {
      allowExpiredTls,
      authorizedOrigin: parsedUrl.origin,
      renderDynamic: true,
    });
    siteName = extractSiteName(homepage.html, homepage.url);
  } catch {}
  if (!siteName) {
    const fetched = await fetchHtml(normalizedUrl, {
      allowExpiredTls,
      authorizedOrigin: parsedUrl.origin,
      renderDynamic: true,
    });
    siteName = extractSiteName(fetched.html, fetched.url);
  }
  siteName = siteName || parsedUrl.hostname.replace(/^www\./i, '');
  const slug = await uniqueSiteSlug(siteName);
  const input = {
    name: siteName,
    slug,
    domain: parsedUrl.origin,
    description: `由 ${parsedUrl.hostname} 自动采集创建`,
    outputDir: slug,
  };
  await validateSiteOutput(input);
  return transaction(async () => {
    const site = await repositories.sites.create(input);
    await repositories.templates.upsertForSite(site.id, { homeTemplate, contentTemplate });
    return site;
  });
}

function normalizeCategoryInput(body) {
  return {
    siteId: idOf(body.siteId),
    parentId: body.parentId ? idOf(body.parentId) : null,
    name: clean(body.name),
    slug: makeSlug(body.slug || body.name, 'category'),
    sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0,
    isVisible: body.isVisible === '1' || body.isVisible === 'on' || body.isVisible === true,
  };
}

function normalizeContentInput(body, current = {}) {
  const status = body.status === 'published' ? 'published' : 'draft';
  const contentType = body.contentType === 'product' || current.contentType === 'product' ? 'product' : 'article';
  const productDataJson = clean(body.productDataJson || current.productDataJson || '{}');
  return {
    siteId: idOf(body.siteId),
    categoryId: body.categoryId ? idOf(body.categoryId) : null,
    title: clean(body.title),
    slug: makeSlug(body.slug || body.title, 'content'),
    summary: clean(body.summary),
    bodyHtml: extractor.sanitizeContent(String(body.bodyHtml || '')),
    sourceUrl: normalizeExternalUrl(body.sourceUrl),
    sourceName: clean(body.sourceName),
    coverMediaId: body.coverMediaId ? idOf(body.coverMediaId) : null,
    contentType,
    productDataJson,
    renderMode: body.renderMode === 'mirror' ? 'mirror' : 'template',
    status,
    publishedAt: status === 'published' ? (clean(body.publishedAt) || new Date().toISOString()) : null,
  };
}

function requireEntity(entity, label = '记录') {
  if (!entity) {
    const error = new Error(`${label}不存在`);
    error.status = 404;
    throw error;
  }
  return entity;
}

function requireSuperadmin(req) {
  if (req.currentUser?.role !== 'superadmin') {
    throw validationError('仅超管可以管理账号', 403);
  }
}

function requireAllowedRole(req, allowedRoles, message = '当前账号无权访问该功能') {
  if (!allowedRoles.includes(req.currentUser?.role)) {
    throw validationError(message, 403);
  }
}

function canAccessSite(user, siteId) {
  if (user?.role === 'superadmin') return true;
  const assignedSiteId = Number(user?.siteId || 0);
  return assignedSiteId > 0 && assignedSiteId === Number(siteId);
}

function filterSitesForUser(sites, user) {
  return user?.role === 'superadmin'
    ? sites
    : sites.filter((site) => canAccessSite(user, site.id));
}

function requireSiteAccess(req, siteId) {
  if (!canAccessSite(req.currentUser, siteId)) {
    throw validationError('当前账号无权访问该站点', 403);
  }
}

async function enforceRoleAccess(req, _res, next) {
  const role = req.currentUser?.role || 'editor';
  const requestPath = req.path;
  if (role === 'superadmin') return next();

  if (requestPath.startsWith('/users')) {
    requireAllowedRole(req, ['superadmin'], '仅超管可以管理账号');
  }

  const isSiteAdminPage = requestPath === '/sites'
    || requestPath === '/sites/new'
    || /^\/sites\/\d+\/edit$/.test(requestPath)
    || (req.method === 'POST' && /^\/sites(?:\/\d+)?(?:\/delete)?$/.test(requestPath));
  if (isSiteAdminPage) {
    requireAllowedRole(req, ['superadmin'], '仅超管可以管理站点');
  }

  const siteManagerOnly = requestPath.startsWith('/categories')
    || requestPath.includes('/categories')
    || requestPath.startsWith('/templates')
    || requestPath.includes('/templates')
    || requestPath.startsWith('/generate')
    || requestPath.includes('/generate')
    || requestPath.includes('/mirror-search')
    || requestPath.includes('/link-label/');
  if (siteManagerOnly) {
    requireAllowedRole(req, ['superadmin', 'site_admin'], '当前账号无权访问站点管理功能');
  }

  const routeSiteId = Number((
    requestPath.match(/^\/(?:api\/)?sites\/(\d+)(?:\/|$)/)
      || requestPath.match(/^\/preview\/(\d+)(?:\/|$)/)
      || []
  )[1] || 0);
  if (routeSiteId) {
    requireSiteAccess(req, routeSiteId);
  }

  const entityMatch = requestPath.match(/^\/(contents|categories|media)\/(\d+)(?:\/|$)/);
  if (entityMatch) {
    const repository = repositories[entityMatch[1]];
    const entity = repository ? await repository.get(idOf(entityMatch[2])) : null;
    if (entity?.siteId) requireSiteAccess(req, entity.siteId);
  }

  const bodySiteId = Number(req.body?.siteId || 0);
  if (bodySiteId && requestPath !== '/api/users') {
    requireSiteAccess(req, bodySiteId);
  }

  if (
    role !== 'superadmin'
    && ['/import', '/media', '/generate'].includes(requestPath)
    && !Number(req.currentUser?.siteId || 0)
  ) {
    throw validationError('当前账号尚未绑定可操作站点', 403);
  }

  return next();
}

function normalizeUserAdminInput(body, existing = {}) {
  const role = normalizeRole(body.role || existing.role);
  const rawSiteId = clean(body.siteId);
  return {
    username: clean(body.username || existing.username),
    displayName: clean(body.displayName) || clean(body.username || existing.username),
    role,
    siteId: role === 'superadmin' || !rawSiteId ? null : idOf(rawSiteId),
    password: String(body.password || ''),
    confirmPassword: String(body.confirmPassword || ''),
  };
}

async function ensureUserInput(input, currentId = null) {
  if (!input.username) throw validationError('账号名不能为空');
  if (input.siteId) requireEntity(await repositories.sites.get(input.siteId), '绑定站点');
  const existing = await repositories.users.getByUsername(input.username);
  if (existing && existing.id !== currentId) throw validationError('账号名已存在', 409);
}

async function ensureSuperadminCanChange(current, nextRole, currentUserId) {
  const superadmins = await repositories.users.list({ role: 'superadmin', limit: 1000 });
  const isLastSuperadmin = current.role === 'superadmin' && superadmins.length <= 1;
  if (isLastSuperadmin && nextRole !== 'superadmin') {
    throw validationError('至少需要保留一个超管账号', 409);
  }
  if (current.id === currentUserId && nextRole !== 'superadmin') {
    throw validationError('不能取消当前登录账号的超管权限', 409);
  }
}

async function createApp() {
  await initDatabase();
  const app = express();
  const auth = authMiddleware(config, repositories);
  const importJobs = new Map();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.maxUploadBytes || 50 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => callback(null, ALLOWED_UPLOAD_TYPES.has(file.mimetype)),
  });

  async function performImport(body, siteId, onProgress = null, user = null) {
    const url = clean(body.url);
    const preserveLayout = body.preserveLayout === '1' || body.preserveLayout === 'on' || body.preserveLayout === true;
    const useAsHomepage = body.useAsHomepage === '1' || body.useAsHomepage === 'on' || body.useAsHomepage === true;
    const allowExpiredTls = body.allowExpiredTls === '1' || body.allowExpiredTls === 'on' || body.allowExpiredTls === true;
    const status = body.status === 'published' ? 'published' : 'draft';
    const importMode = clean(body.importMode) || 'single-page';
    const requestedSiteId = siteId ? idOf(siteId) : null;
    const effectiveSiteId = requestedSiteId || (user?.role === 'superadmin' ? null : Number(user?.siteId || 0));
    if (effectiveSiteId) {
      if (!canAccessSite(user, effectiveSiteId)) {
        throw validationError('当前账号无权向该站点采集', 403);
      }
    } else if (user?.role !== 'superadmin') {
      throw validationError('当前账号尚未绑定可操作站点', 403);
    }
    let sites = await repositories.sites.list();
    let site = effectiveSiteId ? await repositories.sites.get(effectiveSiteId) : null;
    if (effectiveSiteId && !site) requireEntity(site, '站点');
    if (!url) throw validationError('请输入要采集的网址', 422);
    if (!site) {
      site = await autoCreateSiteFromUrl(url, { allowExpiredTls });
      sites = await repositories.sites.list();
    }
    const categories = await repositories.categories.list({ siteId: site.id });
    if (importMode === 'site-structure') {
      const result = await importer.importSiteStructure({
        siteId: site.id,
        url,
        status,
        maxContentPages: body.maxContentPages ? idOf(body.maxContentPages) : 200,
        crawlMode: ['auto', 'standard', 'commerce'].includes(clean(body.crawlMode))
          ? clean(body.crawlMode)
          : 'auto',
        preserveLayout,
        useAsHomepage,
        allowExpiredTls,
        onProgress,
      });
      const reusedCategories = result.categoriesReused
        ? `，复用 ${result.categoriesReused} 个已有栏目`
        : '';
      const warning = result.downloadFailures
        ? `，其中 ${result.downloadFailures} 个资源下载失败`
        : '';
      const crawlWarning = result.crawlFailures
        ? `，${result.crawlFailures} 个页面采集失败：${String(result.crawlErrors?.[0]?.message || '请查看失败页面地址')}`
        : '';
      const linkOnly = result.linkOnlyCount
        ? `，${result.linkOnlyCount} 个大视频按规则保留远程链接`
        : '';
      const homepage = result.homepageUpdated ? '，并已更新站点主页' : '';
      return {
        siteId: site.id,
        redirectUrl: messageUrl(`/sites/${site.id}/categories`, `整站结构采集成功，已创建 ${result.categoriesCreated} 个栏目${reusedCategories}，入库 ${result.contentsCreated} 篇内容${homepage}${warning}${linkOnly}${crawlWarning}`),
        message: `整站结构采集成功，已创建 ${result.categoriesCreated} 个栏目${reusedCategories}，入库 ${result.contentsCreated} 篇内容${homepage}${warning}${linkOnly}${crawlWarning}`,
      };
    }
    const result = await importer.importUrl({
      siteId: site.id,
      url,
      categoryId: body.categoryId ? idOf(body.categoryId) : null,
      status,
      preserveLayout,
      useAsHomepage,
      allowExpiredTls,
    });
    const mode = result.aiUsed ? 'AI' : result.aiError ? 'AI 调用失败，已使用规则回退完成' : '规则';
    const warning = result.downloadFailures
      ? `，${result.downloadFailures} 个媒体下载失败`
      : '';
    const homepage = result.homepageUpdated ? '，并已设为站点主页' : '';
    const message = result.aiUsed || !result.aiError ? `${mode}采集入库成功${homepage}${warning}` : `${mode}${homepage}${warning}`;
    return {
      siteId: site.id,
      redirectUrl: messageUrl(`/contents/${result.content.id}/edit`, message),
      message,
    };
  }

  async function importIntoSite(req, res, siteId) {
    try {
      const result = await performImport(req.body, siteId, null, req.currentUser);
      return res.redirect(result.redirectUrl);
    } catch (error) {
      if (error.status !== 422 || clean(req.body.url)) throw error;
      const sites = filterSitesForUser(await repositories.sites.list(), req.currentUser);
      const effectiveSiteId = siteId
        ? idOf(siteId)
        : (req.currentUser.role === 'superadmin' ? null : Number(req.currentUser.siteId || 0));
      const site = effectiveSiteId ? await repositories.sites.get(effectiveSiteId) : null;
      return res.status(422).render('import/index', {
        sites,
        site,
        categories: site ? await repositories.categories.list({ siteId: site.id }) : [],
        error: error.message,
      });
    }
  }

  function publicImportJob(job) {
    return {
      id: job.id,
      status: job.status,
      progress: job.progress,
      title: job.title,
      message: job.message,
      redirectUrl: job.redirectUrl,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  function startImportJob(user, body, siteId) {
    const id = crypto.randomBytes(12).toString('base64url');
    const job = {
      id,
      userId: user?.id || null,
      username: user?.username || '',
      status: 'running',
      progress: 8,
      title: clean(body.importMode) === 'site-structure' ? '正在迁移整站结构' : '正在采集页面',
      message: '正在连接目标网站。',
      redirectUrl: '',
      error: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    importJobs.set(id, job);

    const setProgress = (progress, message) => {
      job.progress = Math.max(job.progress, Math.min(98, progress));
      if (message) job.message = message;
      job.updatedAt = new Date().toISOString();
    };

    setImmediate(async () => {
      try {
        setProgress(18, '正在识别站点和栏目结构。');
        const timer = setInterval(() => {
          if (job.status !== 'running') return clearInterval(timer);
           setProgress(Math.min(95, job.progress + 1), job.progress < 55 ? '正在发现栏目下的内容页。' : '正在处理内容和资源，请稍候，任务仍在运行。');
        }, 5000);
        const result = await performImport(
          body,
          siteId,
          ({ progress, message }) => setProgress(progress, message),
          user,
        );
        clearInterval(timer);
        job.status = 'finished';
        job.progress = 100;
        job.message = result.message;
        job.redirectUrl = result.redirectUrl;
        job.updatedAt = new Date().toISOString();
      } catch (error) {
        job.status = 'failed';
        job.progress = 100;
        job.error = error instanceof Error ? error.message : String(error);
        job.message = job.error;
        job.updatedAt = new Date().toISOString();
      }
    });

    return job;
  }

  function latestImportJobForUser(user) {
    const userId = user?.id || null;
    const username = user?.username || '';
    const cutoff = Date.now() - 60 * 60 * 1000;
    return [...importJobs.values()]
      .filter((job) => (job.userId ? job.userId === userId : job.username === username))
      .filter((job) => job.status === 'running' || Date.parse(job.updatedAt) >= cutoff)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0] || null;
  }

  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  const publicStaticOptions = {
    maxAge: '1h',
    setHeaders(res, filePath) {
      if (path.extname(filePath).toLowerCase() === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  };
  app.use(express.static(path.join(__dirname, '..', 'public'), publicStaticOptions));
  app.use('/public', express.static(path.join(__dirname, '..', 'public'), publicStaticOptions));
  app.use('/console', express.static(path.join(__dirname, '..', 'public', 'console'), publicStaticOptions));
  app.use('/uploads', express.static(config.uploadDir, { fallthrough: false, setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff') }));
  app.use((req, res, next) => {
    res.locals.currentPath = req.path;
    res.locals.currentUser = null;
    res.locals.message = clean(req.query.message);
    res.locals.error = null;
    next();
  });

  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/console', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'console', 'index.html')));
  app.get('/console/', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'console', 'index.html')));
  app.get('/favicon.ico', (_req, res) => res.redirect(308, '/favicon.svg'));
  app.get('/login', (req, res) => res.render('login', { next: clean(req.query.next) || '/', error: null, demoAccounts: publicAccountList(), registerUrl: '/register' }));
  app.get('/register', (req, res) => res.render('register', { next: clean(req.query.next) || '/', error: null, roleOptions: ROLE_OPTIONS, demoAccounts: publicAccountList() }));
  app.post('/register', asyncRoute(async (req, res) => {
    const username = clean(req.body.username);
    const displayName = clean(req.body.displayName) || username;
    const password = String(req.body.password || '');
    const confirmPassword = String(req.body.confirmPassword || '');
    const role = normalizeRole(req.body.role);
    const next = clean(req.body.next) || '/login';
    if (!username) return res.status(422).render('register', { next, error: '\u8bf7\u8f93\u5165\u8d26\u53f7\u540d', roleOptions: ROLE_OPTIONS, demoAccounts: publicAccountList() });
    if (password.length < 8) return res.status(422).render('register', { next, error: '\u5bc6\u7801\u81f3\u5c11 8 \u4f4d', roleOptions: ROLE_OPTIONS, demoAccounts: publicAccountList() });
    if (password !== confirmPassword) return res.status(422).render('register', { next, error: '\u4e24\u6b21\u8f93\u5165\u7684\u5bc6\u7801\u4e0d\u4e00\u81f4', roleOptions: ROLE_OPTIONS, demoAccounts: publicAccountList() });
    if (await repositories.users.getByUsername(username)) return res.status(409).render('register', { next, error: '\u8d26\u53f7\u540d\u5df2\u5b58\u5728', roleOptions: ROLE_OPTIONS, demoAccounts: publicAccountList() });
    const salt = crypto.randomBytes(16).toString('base64url');
    await repositories.users.create({
      username,
      displayName,
      passwordHash: hashPassword(password, salt),
      passwordSalt: salt,
      role,
      siteId: null,
    });
    return res.redirect(messageUrl('/login', '\u6ce8\u518c\u6210\u529f\uff0c\u8bf7\u4f7f\u7528\u65b0\u8d26\u53f7\u767b\u5f55'));
  }));
  app.post('/login', auth.login);
  app.use(auth.requireAuth);
  app.use(auth.requireCsrf);
  app.post('/logout', auth.logout);
  app.use(asyncRoute(enforceRoleAccess));

  app.post('/api/import-jobs', asyncRoute(async (req, res) => {
    const siteId = req.body.siteId
      ? idOf(req.body.siteId)
      : (req.currentUser.role === 'superadmin' ? null : Number(req.currentUser.siteId || 0));
    if (!siteId && req.currentUser.role !== 'superadmin') {
      throw validationError('当前账号尚未绑定可操作站点', 403);
    }
    if (siteId) requireSiteAccess(req, siteId);
    const job = startImportJob(req.currentUser, req.body, siteId);
    res.status(202).json(publicImportJob(job));
  }));
  app.get('/api/import-jobs/:id', (req, res) => {
    const job = importJobs.get(String(req.params.id));
    if (!job || (job.userId && job.userId !== req.currentUser?.id)) {
      return res.status(404).json({ error: '采集任务不存在' });
    }
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    for (const [id, item] of importJobs) {
      if (Date.parse(item.updatedAt) < cutoff) importJobs.delete(id);
    }
    return res.json(publicImportJob(job));
  });
  app.get('/api/import-jobs-active', (req, res) => {
    const job = latestImportJobForUser(req.currentUser);
    return res.json(job ? publicImportJob(job) : null);
  });
  app.get('/api/auth/me', (req, res) => res.json({
    user: req.currentUser,
    csrfToken: req.session?.csrf || '',
  }));
  app.post('/api/auth/logout', (req, res) => {
    auth.logout(req, res);
  });
  app.get('/api/dashboard', asyncRoute(async (_req, res) => {
    const sites = filterSitesForUser(
      await repositories.sites.list({ limit: 1000 }),
      _req.currentUser,
    );
    const siteIds = new Set(sites.map((item) => Number(item.id)));
    const categories = (await repositories.categories.list({ limit: 1000 }))
      .filter((item) => siteIds.has(Number(item.siteId)));
    const contents = (await repositories.contents.list({ limit: 1000 }))
      .filter((item) => siteIds.has(Number(item.siteId)));
    const media = (await repositories.media.list({ limit: 1000 }))
      .filter((item) => siteIds.has(Number(item.siteId)));
    res.json({
      stats: {
        sites: sites.length,
        categories: categories.length,
        contents: contents.length,
        published: contents.filter((item) => item.status === 'published').length,
        media: media.length,
      },
      sites,
    });
  }));
  app.get('/api/sites', asyncRoute(async (req, res) => {
    res.json(filterSitesForUser(
      await repositories.sites.list({ limit: 1000 }),
      req.currentUser,
    ));
  }));
  app.get('/api/sites/:siteId/contents', asyncRoute(async (req, res) => {
    const siteId = idOf(req.params.siteId);
    const site = requireEntity(await repositories.sites.get(siteId), '站点');
    requireSiteAccess(req, siteId);
    const contents = await repositories.contents.list({ siteId, limit: 1000 });
    const categories = await repositories.categories.list({ siteId, limit: 5000 });
    res.json({ site, contents, categories });
  }));
  app.get('/api/users', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    const sites = await repositories.sites.list({ limit: 1000 });
    const siteMap = new Map(sites.map((item) => [Number(item.id), item.name]));
    const users = (await repositories.users.list({ limit: 1000 })).map((item) => ({
      ...item,
      passwordHash: undefined,
      passwordSalt: undefined,
      siteName: item.siteId ? siteMap.get(Number(item.siteId)) || '绑定站点不存在' : '',
      isCurrentUser: Number(item.id) === Number(req.currentUser.id),
    }));
    res.json({ users, sites });
  }));
  app.post('/api/users', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    const input = normalizeUserAdminInput(req.body);
    await ensureUserInput(input);
    if (input.password.length < 8) throw validationError('密码至少 8 位');
    if (input.password !== input.confirmPassword) throw validationError('两次输入的密码不一致');
    const salt = crypto.randomBytes(16).toString('base64url');
    const user = await repositories.users.create({
      username: input.username,
      displayName: input.displayName,
      passwordHash: hashPassword(input.password, salt),
      passwordSalt: salt,
      role: input.role,
      siteId: input.siteId,
    });
    res.status(201).json({ user });
  }));
  app.put('/api/users/:id', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    const current = requireEntity(await repositories.users.get(idOf(req.params.id)), '账号');
    const input = normalizeUserAdminInput(req.body, current);
    await ensureUserInput(input, current.id);
    await ensureSuperadminCanChange(current, input.role, Number(req.currentUser.id));
    if (input.password || input.confirmPassword) {
      if (input.password.length < 8) throw validationError('新密码至少 8 位');
      if (input.password !== input.confirmPassword) throw validationError('两次输入的新密码不一致');
    }
    const changes = {
      username: input.username,
      displayName: input.displayName,
      role: input.role,
      siteId: input.siteId,
    };
    if (input.password) {
      const salt = crypto.randomBytes(16).toString('base64url');
      changes.passwordHash = hashPassword(input.password, salt);
      changes.passwordSalt = salt;
    }
    res.json({ user: await repositories.users.update(current.id, changes) });
  }));
  app.delete('/api/users/:id', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    const user = requireEntity(await repositories.users.get(idOf(req.params.id)), '账号');
    if (Number(user.id) === Number(req.currentUser.id)) throw validationError('不能删除当前登录账号', 409);
    if (user.role === 'superadmin') {
      const superadmins = await repositories.users.list({ role: 'superadmin', limit: 1000 });
      if (superadmins.length <= 1) throw validationError('至少需要保留一个超管账号', 409);
    }
    await repositories.users.remove(user.id);
    res.status(204).end();
  }));
  app.post('/api/sites', asyncRoute(async (req, res) => {
    requireAllowedRole(req, ['superadmin'], '仅超管可以管理站点');
    const input = normalizeSiteInput(req.body);
    if (!input.name) throw validationError('站点名称不能为空');
    await validateSiteOutput(input);
    const site = await transaction(async () => {
      const created = await repositories.sites.create(input);
      await repositories.templates.upsertForSite(created.id, { homeTemplate, contentTemplate });
      return created;
    });
    res.status(201).json({ site });
  }));
  app.put('/api/sites/:id', asyncRoute(async (req, res) => {
    requireAllowedRole(req, ['superadmin'], '仅超管可以管理站点');
    const current = requireEntity(await repositories.sites.get(idOf(req.params.id)), '站点');
    const input = normalizeSiteInput(req.body, current);
    if (!input.name) throw validationError('站点名称不能为空');
    await validateSiteOutput(input, current.id);
    res.json({ site: await repositories.sites.update(current.id, input) });
  }));
  app.delete('/api/sites/:id', asyncRoute(async (req, res) => {
    requireAllowedRole(req, ['superadmin'], '仅超管可以管理站点');
    const site = requireEntity(await repositories.sites.get(idOf(req.params.id)), '站点');
    for (const item of await repositories.media.list({ siteId: site.id, limit: 1000 })) {
      await mediaService.deleteMedia(item.id);
    }
    const outputDir = publisher.resolveOutputDir(site);
    await repositories.sites.remove(site.id);
    await fs.rm(outputDir, { recursive: true, force: true });
    res.status(204).end();
  }));

  app.get('/users', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    const sites = await repositories.sites.list({ limit: 1000 });
    const siteMap = new Map(sites.map((item) => [Number(item.id), item.name]));
    const users = (await repositories.users.list({ limit: 1000 })).map((item) => ({
      ...item,
      roleName: roleLabel(item.role),
      siteName: item.siteId ? siteMap.get(Number(item.siteId)) || '绑定站点不存在' : '',
      isCurrentUser: Number(item.id) === Number(req.currentUser.id),
    }));
    res.render('users/list', { users, sites });
  }));

  app.get('/users/new', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    res.render('users/form', {
      user: null,
      sites: await repositories.sites.list({ limit: 1000 }),
      roleOptions: ROLE_OPTIONS,
    });
  }));

  app.post('/users', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    const input = normalizeUserAdminInput(req.body);
    const sites = await repositories.sites.list({ limit: 1000 });
    try {
      await ensureUserInput(input);
      if (input.password.length < 8) throw validationError('密码至少 8 位');
      if (input.password !== input.confirmPassword) throw validationError('两次输入的密码不一致');
    } catch (error) {
      return res.status(error.status || 422).render('users/form', {
        user: input,
        sites,
        roleOptions: ROLE_OPTIONS,
        error,
      });
    }
    const salt = crypto.randomBytes(16).toString('base64url');
    await repositories.users.create({
      username: input.username,
      displayName: input.displayName,
      passwordHash: hashPassword(input.password, salt),
      passwordSalt: salt,
      role: input.role,
      siteId: input.siteId,
    });
    res.redirect(messageUrl('/users', '账号创建成功'));
  }));

  app.get('/users/:id/edit', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    res.render('users/form', {
      user: requireEntity(await repositories.users.get(idOf(req.params.id)), '账号'),
      sites: await repositories.sites.list({ limit: 1000 }),
      roleOptions: ROLE_OPTIONS,
    });
  }));

  app.post('/users/:id', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    const current = requireEntity(await repositories.users.get(idOf(req.params.id)), '账号');
    const input = normalizeUserAdminInput(req.body, current);
    const sites = await repositories.sites.list({ limit: 1000 });
    try {
      await ensureUserInput(input, current.id);
      await ensureSuperadminCanChange(current, input.role, Number(req.currentUser.id));
      if (input.password || input.confirmPassword) {
        if (input.password.length < 8) throw validationError('新密码至少 8 位');
        if (input.password !== input.confirmPassword) throw validationError('两次输入的新密码不一致');
      }
    } catch (error) {
      return res.status(error.status || 422).render('users/form', {
        user: { ...current, ...input },
        sites,
        roleOptions: ROLE_OPTIONS,
        error,
      });
    }
    const changes = {
      username: input.username,
      displayName: input.displayName,
      role: input.role,
      siteId: input.siteId,
    };
    if (input.password) {
      const salt = crypto.randomBytes(16).toString('base64url');
      changes.passwordHash = hashPassword(input.password, salt);
      changes.passwordSalt = salt;
    }
    await repositories.users.update(current.id, changes);
    res.redirect(messageUrl('/users', '账号保存成功'));
  }));

  app.post('/users/:id/delete', asyncRoute(async (req, res) => {
    requireSuperadmin(req);
    const user = requireEntity(await repositories.users.get(idOf(req.params.id)), '账号');
    if (Number(user.id) === Number(req.currentUser.id)) {
      throw validationError('不能删除当前登录账号', 409);
    }
    if (user.role === 'superadmin') {
      const superadmins = await repositories.users.list({ role: 'superadmin', limit: 1000 });
      if (superadmins.length <= 1) throw validationError('至少需要保留一个超管账号', 409);
    }
    await repositories.users.remove(user.id);
    res.redirect(messageUrl('/users', '账号已删除'));
  }));

  app.get(/^\/preview\/(\d+)$/, (req, res) => res.redirect(`/preview/${idOf(req.params[0])}/`));
  app.use('/preview/:siteId', asyncRoute(async (req, res, next) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const outputDir = publisher.resolveOutputDir(site);
    const requestPath = String(req.path || '/');
    const normalizedPath = requestPath === '/' ? 'index.html' : path.posix.normalize(requestPath.replace(/^\/+/, ''));
    const filePath = normalizedPath.endsWith('/') ? `${normalizedPath}index.html` : normalizedPath;
    const contentFileMatch = filePath.match(/^contents\/([^/]+\.html)$/i);
    const previewPagePath = filePath === 'index.html'
      || /^categories\/[^/]+\/index\.html$/i.test(filePath);
    const targetPath = assertPathInside(
      outputDir,
      path.join(outputDir, filePath),
      { allowRoot: true },
    );

    const shouldForceRefresh = req.query?.refresh === '1';
    if (previewPagePath && (shouldForceRefresh || !(await pathExists(targetPath)))) {
      await generatePreviewOnce(site.id, filePath);
      return next();
    }
    try {
      await fs.access(targetPath);
    } catch (error) {
      if (error.code === 'ENOENT' && contentFileMatch) {
        const contents = await repositories.contents.list({ siteId: site.id, limit: 1000 });
        const previewContent = contents.find((item) => publisher.contentFileName(item) === contentFileMatch[1]);
        if (previewContent) {
          await publisher.generateContentPreview(previewContent.id);
          return next();
        }
      }
      if (error.code === 'ENOENT' && previewPagePath) {
        await generatePreviewOnce(site.id, filePath);
      } else {
        return next();
      }
    }
    return next();
  }));
  app.use('/preview/:siteId', asyncRoute(async (req, res, next) => {
    try {
      const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
      const outputDir = publisher.resolveOutputDir(site);
      res.setHeader('Content-Security-Policy', "default-src 'self' https: http: data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https: http:; img-src 'self' https: http: data: blob:; media-src 'self' https: http: blob:; font-src 'self' https: http: data:; object-src 'none'; frame-ancestors 'self'; form-action 'none'");
      res.setHeader('Cache-Control', 'no-store');
      return express.static(outputDir, { index: 'index.html', fallthrough: false, dotfiles: 'deny' })(req, res, next);
    } catch (error) {
      return next(error);
    }
  }));

  app.get('/', asyncRoute(async (_req, res) => {
    const sites = filterSitesForUser(await repositories.sites.list(), _req.currentUser);
    const siteIds = new Set(sites.map((item) => Number(item.id)));
    const stats = {
      sites: sites.length,
      categories: (await repositories.categories.list()).filter((item) => siteIds.has(Number(item.siteId))).length,
      contents: (await repositories.contents.list()).filter((item) => siteIds.has(Number(item.siteId))).length,
      published: (await repositories.contents.list({ status: 'published' }))
        .filter((item) => siteIds.has(Number(item.siteId))).length,
      media: (await repositories.media.list()).filter((item) => siteIds.has(Number(item.siteId))).length,
    };
    res.render('dashboard', { sites, stats });
  }));

  app.get('/sites', asyncRoute(async (_req, res) => res.render('sites/list', {
    sites: await repositories.sites.list(),
  })));
  app.get('/sites/new', (_req, res) => res.render('sites/form', { site: null }));
  app.post('/sites', asyncRoute(async (req, res) => {
    const input = normalizeSiteInput(req.body);
    if (!input.name) return res.status(422).render('sites/form', { site: input, error: '站点名称不能为空' });
    await validateSiteOutput(input);
    const site = await transaction(async () => {
      const created = await repositories.sites.create(input);
      await repositories.templates.upsertForSite(created.id, { homeTemplate, contentTemplate });
      return created;
    });
    res.redirect(messageUrl('/sites', '站点创建成功'));
  }));
  app.get('/sites/:id/edit', asyncRoute(async (req, res) => res.render('sites/form', {
    site: requireEntity(await repositories.sites.get(idOf(req.params.id)), '站点'),
  })));
  app.post('/sites/:id', asyncRoute(async (req, res) => {
    const current = requireEntity(await repositories.sites.get(idOf(req.params.id)), '站点');
    const input = normalizeSiteInput(req.body, current);
    if (!input.name) return res.status(422).render('sites/form', { site: { ...current, ...input }, error: '站点名称不能为空' });
    await validateSiteOutput(input, current.id);
    await repositories.sites.update(current.id, input);
    res.redirect(messageUrl('/sites', '站点保存成功'));
  }));
  app.post('/sites/:id/delete', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.id)), '站点');
    for (const item of await repositories.media.list({ siteId: site.id, limit: 1000 })) {
      await mediaService.deleteMedia(item.id);
    }
    const outputDir = publisher.resolveOutputDir(site);
    await repositories.sites.remove(site.id);
    await fs.rm(outputDir, { recursive: true, force: true });
    res.redirect(messageUrl('/sites', '站点已删除'));
  }));

  app.get('/categories', asyncRoute(async (req, res) => {
    const siteId = req.query.siteId ? idOf(req.query.siteId) : (await repositories.sites.list())[0]?.id;
    res.redirect(siteId ? `/sites/${siteId}/categories` : '/sites');
  }));
  app.get('/categories/new', asyncRoute(async (req, res) => {
    const siteId = req.query.siteId ? idOf(req.query.siteId) : (await repositories.sites.list())[0]?.id;
    res.redirect(siteId ? `/sites/${siteId}/categories/new` : '/sites');
  }));
  app.post('/categories', asyncRoute(async (req, res) => {
    const input = normalizeCategoryInput(req.body);
    const site = requireEntity(await repositories.sites.get(input.siteId), '站点');
    if (!input.name) return res.status(422).render('categories/form', { sites: [site], site, category: input, categories: await repositories.categories.list({ siteId: site.id, limit: 5000 }), error: '栏目名称不能为空' });
    await validateCategoryRelations(input);
    await repositories.categories.create(input);
    res.redirect(messageUrl(`/categories?siteId=${site.id}`, '栏目创建成功'));
  }));

  app.get('/sites/:siteId/categories', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const categories = await repositories.categories.list({ siteId: site.id, limit: 5000 });
    const assignments = await repositories.contentCategories.list({ siteId: site.id, limit: 5000 });
    const contents = await enrichContents(
      await repositories.contents.list({ siteId: site.id, limit: 1000 }),
      { categories, assignments },
    );
    res.render('categories/list', {
      sites: [site],
      site,
      categories,
      contents,
      contentsByCategory: buildCategoryContents(categories, contents),
    });
  }));
  app.get('/sites/:siteId/categories/:categoryId/preview', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const category = requireEntity(await repositories.categories.get(idOf(req.params.categoryId)), '栏目');
    if (category.siteId !== site.id) throw validationError('栏目必须属于当前站点', 409);
    const previewPath = path.posix.join(
      'categories',
      safeSegment(category.slug, `category-${category.id}`),
      'index.html',
    );
    const outputDir = publisher.resolveOutputDir(site);
    const targetPath = assertPathInside(outputDir, path.join(outputDir, previewPath));
    if (!(await pathExists(targetPath)) || req.query?.refresh === '1') {
      await publisher.generateSite(site.id, { previewMode: true, previewPath });
    }
    res.redirect(`/preview/${site.id}/categories/${encodeURIComponent(category.slug || `category-${category.id}`)}/`);
  }));
  app.get('/sites/:siteId/categories/new', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    res.render('categories/form', { sites: [site], site, category: { siteId: site.id }, categories: await repositories.categories.list({ siteId: site.id, limit: 5000 }) });
  }));
  app.post('/sites/:siteId/categories', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const input = normalizeCategoryInput({ ...req.body, siteId: site.id });
    if (!input.name) return res.status(422).render('categories/form', { sites: [site], site, category: input, categories: await repositories.categories.list({ siteId: site.id, limit: 5000 }), error: '栏目名称不能为空' });
    await validateCategoryRelations(input);
    await repositories.categories.create(input);
    res.redirect(messageUrl(`/sites/${site.id}/categories`, '栏目创建成功'));
  }));
  app.get('/categories/:id/edit', asyncRoute(async (req, res) => {
    const category = requireEntity(await repositories.categories.get(idOf(req.params.id)), '栏目');
    const site = requireEntity(await repositories.sites.get(category.siteId), '站点');
    res.render('categories/form', { sites: [site], site, category, categories: (await repositories.categories.list({ siteId: site.id, limit: 5000 })).filter((item) => item.id !== category.id) });
  }));
  app.post('/categories/:id', asyncRoute(async (req, res) => {
    const current = requireEntity(await repositories.categories.get(idOf(req.params.id)), '栏目');
    const input = normalizeCategoryInput({ ...req.body, siteId: current.siteId });
    await validateCategoryRelations(input, current.id);
    await repositories.categories.update(current.id, input);
    res.redirect(messageUrl(`/categories?siteId=${current.siteId}`, '栏目保存成功'));
  }));
  app.post('/categories/:id/delete', asyncRoute(async (req, res) => {
    const current = requireEntity(await repositories.categories.get(idOf(req.params.id)), '栏目');
    await repositories.categories.remove(current.id);
    res.redirect(messageUrl(`/categories?siteId=${current.siteId}`, '栏目已删除'));
  }));

  app.get('/contents', asyncRoute(async (req, res) => {
    const siteId = req.query.siteId ? idOf(req.query.siteId) : (await repositories.sites.list())[0]?.id;
    res.redirect(siteId ? `/sites/${siteId}/contents` : '/sites');
  }));
  app.get('/contents/new', asyncRoute(async (req, res) => {
    const siteId = req.query.siteId ? idOf(req.query.siteId) : (await repositories.sites.list())[0]?.id;
    res.redirect(siteId ? `/sites/${siteId}/contents/new` : '/sites');
  }));
  app.post('/contents', asyncRoute(async (req, res) => {
    const input = normalizeContentInput(req.body);
    const site = requireEntity(await repositories.sites.get(input.siteId), '站点');
    if (!input.title) return res.status(422).render('contents/form', { sites: [site], site, content: input, categories: await repositories.categories.list({ siteId: site.id }), media: await enrichMedia(await repositories.media.list({ siteId: site.id })), error: '内容标题不能为空' });
    await validateContentRelations(input);
    await repositories.contents.create(input);
    res.redirect(messageUrl(`/contents?siteId=${site.id}`, '内容创建成功'));
  }));

  app.get('/sites/:siteId/contents', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const categoryId = req.query.categoryId ? idOf(req.query.categoryId) : null;
    const categories = await repositories.categories.list({ siteId: site.id, limit: 5000 });
    const allContents = await repositories.contents.list({ siteId: site.id, limit: 1000 });
    const assignments = await repositories.contentCategories.list({ siteId: site.id, limit: 5000 });
    const decoratedContents = categoryResolution.decorateContents(allContents, categories, assignments);
    res.render('contents/list', {
      sites: [site],
      site,
      contents: await enrichContents(categoryId
        ? decoratedContents.filter((item) => (item.resolvedCategoryIds || [])
          .some((id) => collectCategoryDescendants(categories, categoryId).includes(id)))
        : decoratedContents, { categories, assignments }),
      categories,
      filterCategoryId: categoryId,
    });
  }));
  app.get('/sites/:siteId/mirror-search', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const query = clean(req.query.q).slice(0, 200);
    const normalizedQuery = query.toLocaleLowerCase();
    const contents = (await repositories.contents.list({ siteId: site.id, limit: 1000 }))
      .filter((item) => item.renderMode === 'mirror' && String(item.sourceSnapshotHtml || '').trim());
    const rules = await repositories.linkLabelRules.list({ siteId: site.id, limit: 1000 });
    const ruleMap = new Map(rules.map((rule) => [rule.sourceKey, rule]));
    const groupMap = new Map();
    for (const content of contents) {
      for (const block of mirrorBlocksWithOverrides(content)) {
        if (block.type !== 'text' || !block.linkUrl || !block.linkLabelKey) continue;
        if (!groupMap.has(block.linkLabelKey)) {
          groupMap.set(block.linkLabelKey, {
            sourceKey: block.linkLabelKey,
            sourceText: mirrorEditor.normalizeLinkLabelText(block.original),
            occurrences: [],
          });
        }
        groupMap.get(block.linkLabelKey).occurrences.push({ content, block });
      }
    }
    const allGroups = [...groupMap.values()].map((group) => {
      const rule = ruleMap.get(group.sourceKey) || null;
      return {
        ...group,
        rule,
        labelText: rule?.labelText || group.sourceText,
        targetContentId: rule?.targetContentId || null,
        isVisible: rule ? !(rule.isVisible === false || rule.isVisible === 0) : true,
      };
    });
    const matchedGroups = normalizedQuery
      ? allGroups.filter((group) => {
        const pageText = group.occurrences
          .map(({ content }) => `${content.title}\n${content.sourceUrl || ''}`)
          .join('\n');
        return `${group.sourceText}\n${group.labelText}\n${pageText}`
          .toLocaleLowerCase().includes(normalizedQuery);
      })
      : [];
    const maxResults = 200;
    const groups = matchedGroups.slice(0, maxResults);
    res.render('contents/mirror-search', {
      sites: [site], site, query, groups,
      totalGroups: matchedGroups.length,
      totalOccurrences: matchedGroups.reduce((total, group) => total + group.occurrences.length, 0),
      truncated: matchedGroups.length > groups.length,
      mirrorPageCount: contents.length,
      targetContents: (await repositories.contents.list({ siteId: site.id, status: 'published', limit: 1000 })),
    });
  }));
  app.get('/sites/:siteId/contents/new', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    res.render('contents/form', { sites: [site], site, content: { siteId: site.id }, categories: await repositories.categories.list({ siteId: site.id }), media: await enrichMedia(await repositories.media.list({ siteId: site.id })) });
  }));
  app.post('/sites/:siteId/contents', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const input = normalizeContentInput({ ...req.body, siteId: site.id });
    if (!input.title) return res.status(422).render('contents/form', { sites: [site], site, content: input, categories: await repositories.categories.list({ siteId: site.id }), media: await enrichMedia(await repositories.media.list({ siteId: site.id })), error: '内容标题不能为空' });
    await validateContentRelations(input);
    await repositories.contents.create(input);
    res.redirect(messageUrl(`/sites/${site.id}/contents`, '内容创建成功'));
  }));
  app.get('/contents/:id/edit', asyncRoute(async (req, res) => {
    const content = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    const site = requireEntity(await repositories.sites.get(content.siteId), '站点');
    res.render('contents/form', { sites: [site], site, content, categories: await repositories.categories.list({ siteId: site.id }), media: await enrichMedia(await repositories.media.list({ siteId: site.id })) });
  }));
  app.post('/contents/:id', asyncRoute(async (req, res) => {
    const current = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    const input = normalizeContentInput({ ...req.body, siteId: current.siteId }, current);
    if (!input.title) {
      const site = await repositories.sites.get(current.siteId);
      return res.status(422).render('contents/form', { sites: [site], site, content: { ...current, ...input }, categories: await repositories.categories.list({ siteId: site.id }), media: await enrichMedia(await repositories.media.list({ siteId: site.id })), error: '内容标题不能为空' });
    }
    await validateContentRelations(input);
    await repositories.contents.update(current.id, input);
    res.redirect(messageUrl(`/contents?siteId=${current.siteId}`, '内容保存成功'));
  }));
  app.post('/contents/:id/delete', asyncRoute(async (req, res) => {
    const current = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    await repositories.contents.remove(current.id);
    res.redirect(messageUrl(`/contents?siteId=${current.siteId}`, '内容已删除'));
  }));
  app.post('/contents/:id/refresh-mirror', asyncRoute(async (req, res) => {
    const current = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    const result = await importer.refreshMirror(current.id, {
      useAsHomepage: req.body.useAsHomepage === '1' || req.body.useAsHomepage === 'on',
      allowExpiredTls: req.body.allowExpiredTls === '1'
        || req.body.allowExpiredTls === 'on',
    });
    const homepage = result.homepageUpdated ? '，并已更新为站点主页' : '';
    res.redirect(messageUrl(`/sites/${current.siteId}/generate`, `《${current.title}》原版式重新抓取成功${homepage}`));
  }));
  app.get('/contents/:id/mirror-edit', asyncRoute(async (req, res) => {
    const content = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    const site = requireEntity(await repositories.sites.get(content.siteId), '站点');
    if (content.renderMode !== 'mirror' || !String(content.sourceSnapshotHtml || '').trim()) {
      throw validationError('该内容尚未保存原网站镜像，请先重新抓取原版式', 409);
    }
    const linkLabelRules = await repositories.linkLabelRules.list({ siteId: site.id, limit: 1000 });
    const blocks = mirrorBlocksWithOverrides(content, linkLabelRules);
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https: http:; media-src 'self' https: http:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
    res.render('contents/mirror-edit', {
      sites: [site], site, content, blocks,
      isHomepage: (await repositories.templates.getBySiteId(site.id))?.homeMirrorContentId === content.id,
      linkLabelRules,
      media: await enrichMedia((await repositories.media.list({ siteId: site.id, limit: 1000 }))
        .filter((item) => /^(?:image|video)\//.test(String(item.mimeType || '')))),
    });
  }));
  app.post('/contents/:id/mirror-edit', asyncRoute(async (req, res) => {
    const content = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    if (content.renderMode !== 'mirror' || !String(content.sourceSnapshotHtml || '').trim()) {
      throw validationError('该内容尚未保存原网站镜像', 409);
    }
    const media = await repositories.media.list({ siteId: content.siteId, limit: 1000 });
    const overrides = mirrorEditor.normalizeMirrorOverrides(req.body.overridesJson, {
      snapshotHtml: content.sourceSnapshotHtml,
      siteId: content.siteId,
      media,
    });
    let changedBlockIds = [];
    try {
      const parsed = JSON.parse(req.body.changedBlockIdsJson || '[]');
      if (Array.isArray(parsed)) changedBlockIds = parsed.slice(0, 500).map(String);
    } catch {}
    const blockMap = new Map(mirrorEditor.parseMirrorBlocks(content.sourceSnapshotHtml)
      .map((block) => [block.id, block]));
    const linkChanges = new Map();
    for (const blockId of changedBlockIds) {
      const block = blockMap.get(blockId);
      if (!block?.linkUrl || !block.linkLabelKey || block.type !== 'text') continue;
      const labelText = String(overrides[blockId]?.text ?? block.original)
        .replace(/\s+/g, ' ').trim().slice(0, 500);
      if (!labelText) throw validationError('全站链接标签文字不能为空');
      const previous = linkChanges.get(block.linkLabelKey);
      if (previous && previous.labelText !== labelText) {
        throw validationError(`同名链接“${previous.sourceText}”在本次保存中填写了不同文字，请统一后再保存`);
      }
      linkChanges.set(block.linkLabelKey, {
        sourceKey: block.linkLabelKey,
        sourceText: mirrorEditor.normalizeLinkLabelText(block.original),
        labelText,
      });
    }
    const existingRules = await repositories.linkLabelRules.list({ siteId: content.siteId, limit: 1000 });
    const existingRuleMap = new Map(existingRules.map((rule) => [rule.sourceKey, rule]));
    const ruleKeys = new Set([...existingRuleMap.keys(), ...linkChanges.keys()]);
    for (const [blockId, block] of blockMap) {
      if (block.linkLabelKey && ruleKeys.has(block.linkLabelKey)) delete overrides[blockId];
    }
    await transaction(async () => {
      for (const change of linkChanges.values()) {
        const existing = existingRuleMap.get(change.sourceKey);
        if (existing) {
          await repositories.linkLabelRules.update(existing.id, {
            sourceText: change.sourceText,
            labelText: change.labelText,
            targetContentId: existing.targetContentId,
            isVisible: existing.isVisible,
          });
        } else {
          await repositories.linkLabelRules.create({
            siteId: content.siteId,
            sourceKey: change.sourceKey,
            sourceText: change.sourceText,
            labelText: change.labelText,
            targetContentId: null,
            isVisible: true,
          });
        }
      }
      await repositories.contents.update(content.id, { mirrorOverridesJson: JSON.stringify(overrides) });
      if (linkChanges.size) {
        const siteContents = await repositories.contents.list({ siteId: content.siteId, limit: 1000 });
        for (const item of siteContents) {
          if (item.id === content.id || item.renderMode !== 'mirror') continue;
          const itemOverrides = readMirrorOverrides(item);
          let changed = false;
          for (const block of mirrorEditor.parseMirrorBlocks(item.sourceSnapshotHtml || '')) {
            if (!linkChanges.has(block.linkLabelKey) || !itemOverrides[block.id]) continue;
            delete itemOverrides[block.id];
            changed = true;
          }
          if (changed) {
            await repositories.contents.update(item.id, { mirrorOverridesJson: JSON.stringify(itemOverrides) });
          }
        }
      }
    });
    if (linkChanges.size) {
      await publisher.generateSite(content.siteId);
      return res.redirect(messageUrl(`/contents/${content.id}/mirror-edit`, '链接标签已全站同步并重新生成'));
    }
    return res.redirect(messageUrl(`/contents/${content.id}/mirror-edit`, '镜像可编辑内容已保存'));
  }));
  app.post('/sites/:siteId/link-label/:sourceKey', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const sourceKey = String(req.params.sourceKey || '');
    if (!/^[a-f0-9]{64}$/.test(sourceKey)) throw validationError('统一标签标识无效', 404);
    const contents = (await repositories.contents.list({ siteId: site.id, limit: 1000 }))
      .filter((item) => item.renderMode === 'mirror' && String(item.sourceSnapshotHtml || '').trim());
    const occurrences = [];
    for (const content of contents) {
      for (const block of mirrorEditor.parseMirrorBlocks(content.sourceSnapshotHtml)) {
        if (block.type === 'text' && block.linkUrl && block.linkLabelKey === sourceKey) {
          occurrences.push({ content, block });
        }
      }
    }
    if (!occurrences.length) throw validationError('未找到该全站链接标签，请重新搜索', 404);
    const sourceText = mirrorEditor.normalizeLinkLabelText(occurrences[0].block.original);
    const reset = req.body.reset === '1';
    const labelText = String(req.body.labelText ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!reset && !labelText) throw validationError('统一标签文字不能为空');
    const targetContentId = req.body.targetContentId ? idOf(req.body.targetContentId) : null;
    if (targetContentId) {
      const target = requireEntity(await repositories.contents.get(targetContentId), '目标页面');
      if (target.siteId !== site.id || target.status !== 'published') {
        throw validationError('标签目标必须是当前站点的已发布页面');
      }
    }
    const existingRule = (await repositories.linkLabelRules.list({ siteId: site.id, sourceKey, limit: 1 }))[0] || null;
    await transaction(async () => {
      if (reset) {
        if (existingRule) await repositories.linkLabelRules.remove(existingRule.id);
      } else if (existingRule) {
        await repositories.linkLabelRules.update(existingRule.id, {
          sourceText, labelText, targetContentId,
          isVisible: req.body.isVisible === '1' || req.body.isVisible === 'on',
        });
      } else {
        await repositories.linkLabelRules.create({
          siteId: site.id, sourceKey, sourceText, labelText, targetContentId,
          isVisible: req.body.isVisible === '1' || req.body.isVisible === 'on',
        });
      }
      const contentBlocks = new Map();
      for (const occurrence of occurrences) {
        if (!contentBlocks.has(occurrence.content.id)) contentBlocks.set(occurrence.content.id, []);
        contentBlocks.get(occurrence.content.id).push(occurrence.block.id);
      }
      for (const [contentId, blockIds] of contentBlocks) {
        const content = contents.find((item) => item.id === contentId);
        const overrides = readMirrorOverrides(content);
        let changed = false;
        for (const blockId of blockIds) {
          if (!overrides[blockId]) continue;
          delete overrides[blockId];
          changed = true;
        }
        if (changed) {
          await repositories.contents.update(contentId, { mirrorOverridesJson: JSON.stringify(overrides) });
        }
      }
    });
    await publisher.generateSite(site.id);
    const query = clean(req.body.q).slice(0, 200);
    const returnPath = `/sites/${site.id}/mirror-search${query ? `?q=${encodeURIComponent(query)}` : ''}`;
    const message = reset
      ? `“${sourceText}”已恢复原文字、原链接和显示状态，整站已重新生成`
      : `“${sourceText}”已全站同步并重新生成`;
    res.redirect(`${messageUrl(returnPath, message)}#label-${sourceKey}`);
  }));
  app.post('/contents/:id/mirror-edit/reset', asyncRoute(async (req, res) => {
    const content = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    await repositories.contents.update(content.id, { mirrorOverridesJson: '{}' });
    res.redirect(messageUrl(`/contents/${content.id}/mirror-edit`, '已恢复镜像原始内容'));
  }));

  app.get('/templates/edit', asyncRoute(async (req, res) => {
    const siteId = req.query.siteId ? idOf(req.query.siteId) : (await repositories.sites.list())[0]?.id;
    res.redirect(siteId ? `/sites/${siteId}/templates` : '/sites');
  }));
  app.post('/templates/:siteId', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    await repositories.templates.upsertForSite(site.id, {
      homeTemplate: String(req.body.homeTemplate || homeTemplate),
      contentTemplate: String(req.body.contentTemplate || contentTemplate),
      homeMirrorContentId: null,
    });
    res.redirect(messageUrl(`/templates/edit?siteId=${site.id}`, '模板保存成功'));
  }));

  app.get('/sites/:siteId/templates', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const template = await repositories.templates.getBySiteId(site.id) || { siteId: site.id, homeTemplate, contentTemplate };
    res.render('templates/edit', { sites: [site], site, template });
  }));
  app.post('/sites/:siteId/templates', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    await repositories.templates.upsertForSite(site.id, {
      homeTemplate: String(req.body.homeTemplate || homeTemplate),
      contentTemplate: String(req.body.contentTemplate || contentTemplate),
      homeMirrorContentId: null,
    });
    res.redirect(messageUrl(`/sites/${site.id}/templates`, '模板保存成功'));
  }));

  app.get('/sites/:siteId/media', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    res.render('media/list', { sites: [site], site, items: await enrichMedia(await repositories.media.list({ siteId: site.id })) });
  }));
  app.get('/media', asyncRoute(async (_req, res) => {
    const siteId = filterSitesForUser(await repositories.sites.list(), _req.currentUser)[0]?.id;
    res.redirect(siteId ? `/sites/${siteId}/media` : '/sites');
  }));
  app.post('/media', upload.single('file'), auth.requireCsrf, asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.body.siteId)), '站点');
    if (!req.file) return res.redirect(messageUrl('/media', '请选择允许的图片或视频文件'));
    await mediaService.saveUploadedMedia({ siteId: site.id, originalName: req.file.originalname, mimeType: req.file.mimetype, buffer: req.file.buffer });
    res.redirect(messageUrl('/media', '媒体上传成功'));
  }));
  app.post('/sites/:siteId/media', upload.single('file'), auth.requireCsrf, asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    if (!req.file) return res.redirect(messageUrl(`/sites/${site.id}/media`, '请选择允许的图片或视频文件'));
    await mediaService.saveUploadedMedia({ siteId: site.id, originalName: req.file.originalname, mimeType: req.file.mimetype, buffer: req.file.buffer });
    res.redirect(messageUrl(`/sites/${site.id}/media`, '媒体上传成功'));
  }));
  app.post('/media/:id/delete', asyncRoute(async (req, res) => {
    const item = requireEntity(await repositories.media.get(idOf(req.params.id)), '媒体');
    await mediaService.deleteMedia(item.id);
    res.redirect(messageUrl(`/sites/${item.siteId}/media`, '媒体已删除'));
  }));

  app.get('/import', asyncRoute(async (_req, res) => {
    const sites = filterSitesForUser(await repositories.sites.list(), _req.currentUser);
    const site = sites[0] || null;
    res.render('import/index', {
      sites,
      site,
      categories: site ? await repositories.categories.list({ siteId: site.id }) : [],
    });
  }));

  app.get('/sites/:siteId/import', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    res.render('import/index', { sites: [site], site, categories: await repositories.categories.list({ siteId: site.id }) });
  }));
  app.post('/sites/:siteId/import', asyncRoute(async (req, res) => {
    return importIntoSite(req, res, req.params.siteId);
  }));

  app.post('/import', asyncRoute(async (req, res) => {
    return importIntoSite(req, res, req.body.siteId);
  }));

  app.get('/generate', asyncRoute(async (_req, res) => {
    const siteId = filterSitesForUser(await repositories.sites.list(), _req.currentUser)[0]?.id;
    res.redirect(siteId ? `/sites/${siteId}/generate` : '/sites');
  }));
  app.post('/generate/site', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.body.siteId)), '站点');
    const result = await publisher.generateSite(site.id);
    res.redirect(messageUrl('/generate', `全站生成成功，共生成 ${result.files?.length || result.count || 0} 个文件`));
  }));
  app.post('/generate/content/:id', asyncRoute(async (req, res) => {
    const content = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    if (content.status !== 'published') throw validationError('只有已发布内容才能生成静态页面', 409);
    await publisher.generateContent(content.id);
    res.redirect(messageUrl('/generate', `页面《${content.title}》生成成功`));
  }));

  app.get('/sites/:siteId/generate', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    res.render('generate/index', { sites: [site], site, outputRoot: config.staticOutputRoot, contents: await enrichContents(await repositories.contents.list({ siteId: site.id, status: 'published' })) });
  }));
  app.post('/sites/:siteId/generate/all', asyncRoute(async (req, res) => {
    const site = requireEntity(await repositories.sites.get(idOf(req.params.siteId)), '站点');
    const result = await publisher.generateSite(site.id);
    res.redirect(messageUrl(`/sites/${site.id}/generate`, `全站生成成功，共生成 ${result.files?.length || result.count || 0} 个文件`));
  }));
  app.post('/contents/:id/generate', asyncRoute(async (req, res) => {
    const content = requireEntity(await repositories.contents.get(idOf(req.params.id)), '内容');
    if (content.status !== 'published') throw validationError('只有已发布内容才能生成静态页面', 409);
    await publisher.generateContent(content.id);
    res.redirect(messageUrl(`/sites/${content.siteId}/generate`, `页面《${content.title}》生成成功`));
  }));

  app.use((req, res) => res.status(404).render('error', { status: 404, error: '页面不存在' }));
  app.use((error, req, res, _next) => {
    const constraintCodes = new Set([
      'ER_DUP_ENTRY',
      'ER_NO_REFERENCED_ROW_2',
      'ER_ROW_IS_REFERENCED_2',
    ]);
    const constraint = String(error.code || '').startsWith('SQLITE_CONSTRAINT')
      || constraintCodes.has(error.code);
    const status = error.status || (error.code === 'LIMIT_FILE_SIZE'
      ? 413
      : constraint
        ? 409
        : error instanceof TypeError || error instanceof RangeError
          ? 422
          : 500);
    if (status >= 500) console.error(error);
    const message = status >= 500 && process.env.NODE_ENV === 'production' ? '服务器处理请求时发生错误' : error.message;
    if (req.accepts('html')) return res.status(status).render('error', { status, error: message });
    return res.status(status).json({ error: message });
  });

  return app;
}

module.exports = { createApp, normalizeSiteInput, normalizeCategoryInput, normalizeContentInput };
