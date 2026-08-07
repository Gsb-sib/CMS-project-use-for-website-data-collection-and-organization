const slugify = require('slugify');
const { repositories, transaction } = require('../db');
const { config } = require('../config');
const { fetchHtml } = require('./fetcher');
const {
  extractArticle,
  extractMediaUrls,
  isProductDetailUrl,
  cleanProductTitle,
  sanitizeContent,
  createMirrorSnapshot,
} = require('./extractor');
const { cleanArticle } = require('./ai');
const { downloadMedia, deleteMedia } = require('./media');
const { cacheMirrorResources, createMirrorAssetState } = require('./mirror-assets');
const { crawlSiteStructure } = require('./site-structure');

const RESOURCE_TIMEOUT_MS = Math.min(config.remoteTimeoutMs, 6_000);
const SITE_IMPORT_CONCURRENCY = String(process.env.DB_CLIENT || 'mysql').toLowerCase().startsWith('sqlite') ? 1 : 3;

async function retryTransient(task, attempts = 2) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      const message = String(error?.message || '');
      if (!/超时|timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(message)) break;
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function mapWithConcurrency(items, concurrency, handler) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await handler(items[index], index);
    }
  }));
  return results;
}

async function uniqueSlug(siteId, title, requestedSlug) {
  const base = slugify(requestedSlug || title || '', { lower: true, strict: true, trim: true })
    || `content-${Date.now()}`;
  const existing = new Set((await repositories.contents.list({ siteId, limit: 1000 }))
    .map((item) => item.slug));
  if (!existing.has(base)) return base;
  let suffix = 2;
  while (existing.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

async function uniqueCategorySlug(siteId, requestedSlug, usedSlugs = new Set()) {
  const base = slugify(requestedSlug || '', { lower: true, strict: true, trim: true })
    || `category-${Date.now()}`;
  const existing = new Set((await repositories.categories.list({ siteId, limit: 5000 }))
    .map((item) => item.slug));
  let slug = base;
  let suffix = 2;
  while (existing.has(slug) || usedSlugs.has(slug)) {
    slug = `${base}-${suffix}`;
    suffix += 1;
  }
  usedSlugs.add(slug);
  return slug;
}

function enabled(value) {
  return value === true || /^(?:1|true|yes|on)$/i.test(String(value || ''));
}

function normalizeCategoryMatchText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[()（）[\]【】{}「」『』"'`]/g, '');
}

function categoryMatchKey(parentId, value) {
  return `${Number(parentId) || 0}\0${normalizeCategoryMatchText(value)}`;
}

function buildExistingCategoryIndexes(categories = []) {
  const byName = new Map();
  const bySlug = new Map();
  for (const category of categories) {
    const nameKey = categoryMatchKey(category.parentId, category.name);
    const slugKey = categoryMatchKey(category.parentId, category.slug);
    if (!byName.has(nameKey)) byName.set(nameKey, []);
    if (!bySlug.has(slugKey)) bySlug.set(slugKey, []);
    byName.get(nameKey).push(category);
    bySlug.get(slugKey).push(category);
  }
  return { byName, bySlug };
}

function takeReusableCategory(index, key, usedIds) {
  return (index.get(key) || []).find((category) => !usedIds.has(Number(category.id))) || null;
}

async function createOrReuseImportCategories(siteId, structureCategories = []) {
  const existingCategories = await repositories.categories.list({ siteId, limit: 5000 });
  const indexes = buildExistingCategoryIndexes(existingCategories);
  const categoryIdByKey = new Map();
  const usedCategoryIds = new Set();
  const usedCategorySlugs = new Set();
  const createdCategories = [];
  const reusedCategories = [];
  const sortedCategories = [...structureCategories]
    .sort((left, right) => left.depth - right.depth || left.key.localeCompare(right.key));

  for (const category of sortedCategories) {
    const parentId = category.parentKey ? categoryIdByKey.get(category.parentKey) || null : null;
    const reusable = takeReusableCategory(
      indexes.bySlug,
      categoryMatchKey(parentId, category.slug),
      usedCategoryIds,
    ) || takeReusableCategory(
      indexes.byName,
      categoryMatchKey(parentId, category.name),
      usedCategoryIds,
    );
    const current = reusable || await repositories.categories.create({
      siteId,
      parentId,
      name: category.name,
      slug: await uniqueCategorySlug(siteId, category.slug, usedCategorySlugs),
      sortOrder: 0,
      isVisible: true,
    });

    categoryIdByKey.set(category.key, current.id);
    usedCategoryIds.add(Number(current.id));
    if (reusable) reusedCategories.push(current);
    else createdCategories.push(current);
  }

  return {
    categoryIdByKey,
    createdCategories,
    reusedCategories,
  };
}

async function bindHomepageMirror(siteId, contentId, sourceSnapshotHtml) {
  const current = await repositories.templates.getBySiteId(siteId);
  if (current) {
    await repositories.templates.update(current.id, {
      homeTemplate: sourceSnapshotHtml,
      homeMirrorContentId: contentId,
    });
    return;
  }
  let defaultContentTemplate = '<!doctype html><html><body><h1>{{content.title}}</h1>{{{content.bodyHtml}}}</body></html>';
  try {
    defaultContentTemplate = require('../default-templates').contentTemplate || defaultContentTemplate;
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  await repositories.templates.create({
    siteId,
    homeTemplate: sourceSnapshotHtml,
    contentTemplate: defaultContentTemplate,
    homeMirrorContentId: contentId,
  });
}

async function replaceContentCategories(siteId, contentId, categoryIds = []) {
  const nextIds = new Set(
    categoryIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0),
  );
  const existing = await repositories.contentCategories.listForContent(contentId);
  for (const assignment of existing) {
    if (Number(assignment.siteId || assignment.site_id) !== Number(siteId)) continue;
    const currentCategoryId = Number(assignment.categoryId || assignment.category_id);
    if (!nextIds.has(currentCategoryId)) {
      await repositories.contentCategories.remove(assignment.id);
    }
  }
  return repositories.contentCategories.attachMany(siteId, contentId, [...nextIds]);
}

function isHomepageUrl(value) {
  try {
    const url = new URL(value);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    return pathname === '/' || /\/index\.html?$/i.test(pathname);
  } catch {
    return false;
  }
}

async function importHomepageMirror({
  siteId,
  url,
  status = 'published',
  allowExpiredTls = false,
  mirrorAssetState = null,
  titleHint = '',
}) {
  const shouldAllowExpiredTls = enabled(allowExpiredTls);
  const authorizedOrigin = new URL(url).origin;
  const site = await repositories.sites.get(siteId);
  if (!site) throw new TypeError('站点不存在');
  const fetched = await fetchHtml(url, {
    allowExpiredTls: shouldAllowExpiredTls,
    authorizedOrigin,
    timeoutMs: config.remoteTimeoutMs,
    renderDynamic: true,
  });
  const sourceSnapshotHtml = createMirrorSnapshot(fetched.html, fetched.url);
  const warnings = [];
  const cached = await cacheMirrorResources(sourceSnapshotHtml, {
    siteId,
    baseUrl: fetched.url,
    state: mirrorAssetState || undefined,
    allowExpiredTls: shouldAllowExpiredTls,
    authorizedOrigin: new URL(fetched.url).origin,
  });
  warnings.push(...cached.warnings);
  const title = titleHint || site.name || new URL(fetched.url).hostname;
  let homepageUpdated = false;
  const content = await transaction(async () => {
    const existing = await repositories.contents.getBySourceUrl(siteId, fetched.url);
    if (existing) {
      const updated = await repositories.contents.update(existing.id, {
        title: existing.title || title,
        summary: existing.summary || '网站首页镜像',
        bodyHtml: existing.bodyHtml || `<p>${title}</p>`,
        sourceName: existing.sourceName || new URL(fetched.url).hostname,
        status: existing.status || status,
        publishedAt: existing.publishedAt || (status === 'published' ? new Date().toISOString() : null),
        renderMode: 'mirror',
        sourceSnapshotHtml,
        mirrorOverridesJson: existing.mirrorOverridesJson || '{}',
        allowExpiredTls: shouldAllowExpiredTls,
      });
      await bindHomepageMirror(siteId, updated.id, sourceSnapshotHtml);
      homepageUpdated = true;
      return updated;
    }
    const created = await repositories.contents.create({
      siteId,
      categoryId: null,
      title,
      slug: await uniqueSlug(siteId, title, 'homepage'),
      summary: '网站首页镜像',
      bodyHtml: `<p>${title}</p>`,
      sourceUrl: fetched.url,
      sourceName: new URL(fetched.url).hostname,
      coverMediaId: null,
      contentType: 'article',
      productDataJson: '{}',
      status,
      publishedAt: status === 'published' ? new Date().toISOString() : null,
      renderMode: 'mirror',
      sourceSnapshotHtml,
      mirrorOverridesJson: '{}',
      allowExpiredTls: shouldAllowExpiredTls,
    });
    await bindHomepageMirror(siteId, created.id, sourceSnapshotHtml);
    homepageUpdated = true;
    return created;
  });
  return {
    content,
    homepageUpdated,
    fetchedUrl: fetched.url,
    warnings,
  };
}

async function importUrl({
  siteId,
  url,
  categoryId = null,
  categoryIds = [],
  titleHint = '',
  productHint = null,
  status = 'draft',
  slug,
  rules = {},
  useAI = true,
  downloadMediaFiles = true,
  maxMediaItems = 20,
  aiOptions = {},
  preserveLayout = false,
  useAsHomepage = false,
  allowExpiredTls = false,
  mirrorAssetState = null,
  refreshExistingProduct = false,
  refreshExistingContent = false,
  renderDynamic = false,
}) {
  const shouldPreserveLayout = enabled(preserveLayout);
  const shouldUseAsHomepage = shouldPreserveLayout && enabled(useAsHomepage);
  const shouldAllowExpiredTls = enabled(allowExpiredTls);
  const authorizedOrigin = new URL(url).origin;
  const site = await repositories.sites.get(siteId);
  if (!site) throw new TypeError('站点不存在');
  if (!['draft', 'published'].includes(status)) throw new TypeError('内容状态无效');
  if (categoryId) {
    const category = await repositories.categories.get(categoryId);
    if (!category || category.siteId !== siteId) throw new TypeError('栏目不属于目标站点');
  }
  const relatedCategoryIds = [...new Set([
    categoryId,
    ...categoryIds,
  ].map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  for (const relatedCategoryId of relatedCategoryIds) {
    const category = await repositories.categories.get(relatedCategoryId);
    if (!category || category.siteId !== siteId) throw new TypeError('栏目不属于目标站点');
  }

  const fetched = await fetchHtml(url, {
    allowExpiredTls: shouldAllowExpiredTls,
    authorizedOrigin,
    timeoutMs: isProductDetailUrl(url) ? Math.max(config.remoteTimeoutMs, 30_000) : config.remoteTimeoutMs,
    renderDynamic: enabled(renderDynamic) || isProductDetailUrl(url),
  });
  const sourceSnapshotHtml = shouldPreserveLayout
    ? createMirrorSnapshot(fetched.html, fetched.url)
    : '';
  const extracted = extractArticle(fetched.html, fetched.url, { ...rules, titleHint, productHint });
  if (!extracted.title || !extracted.bodyHtml) {
    const error = new Error(
      `未能从目标页面提取有效正文：${!extracted.title ? '未识别到有效标题' : '正文为空'}，可能是登录限制、反爬拦截或页面仍依赖浏览器脚本`,
    );
    error.code = 'EXTRACTION_EMPTY';
    error.url = fetched.url;
    throw error;
  }
  const article = await cleanArticle(extracted, { ...aiOptions, useAI });
  const media = [];
  const warnings = [];
  let bodyHtml = article.bodyHtml;

  if (shouldPreserveLayout) {
    const cached = await cacheMirrorResources(sourceSnapshotHtml, {
      siteId,
      baseUrl: fetched.url,
      state: mirrorAssetState || undefined,
      allowExpiredTls: shouldAllowExpiredTls,
      authorizedOrigin: new URL(fetched.url).origin,
    });
    warnings.push(...cached.warnings);
  }

  if (downloadMediaFiles) {
    const mediaUrls = extractMediaUrls(bodyHtml, fetched.url).slice(0, Math.max(0, Math.min(maxMediaItems, 120)));
    for (const mediaUrl of mediaUrls) {
      try {
        const item = await retryTransient(() => downloadMedia({
          siteId,
          url: mediaUrl,
          allowExpiredTls: shouldAllowExpiredTls,
          authorizedOrigin: new URL(fetched.url).origin,
          timeoutMs: RESOURCE_TIMEOUT_MS,
        }));
        if (!item) continue;
        media.push(item);
        bodyHtml = bodyHtml.split(mediaUrl).join(item.url);
      } catch (error) {
        warnings.push({ url: mediaUrl, message: error.message, kind: 'download-failed' });
      }
    }
  }

  try {
    const cover = media.find((item) => item.mimeType.startsWith('image/'));
    let homepageUpdated = false;
    const content = await transaction(async () => {
      const existing = await repositories.contents.getBySourceUrl(siteId, fetched.url);
      if (existing) {
        if (extracted.type === 'product') {
          await replaceContentCategories(siteId, existing.id, relatedCategoryIds);
        } else {
          await repositories.contentCategories.attachMany(siteId, existing.id, relatedCategoryIds);
        }
        const productDataJson = extracted.product ? JSON.stringify(extracted.product) : '{}';
        const shouldUpdateProduct = extracted.type === 'product'
          && (refreshExistingProduct
            || existing.contentType !== 'product'
            || !String(existing.productDataJson || '').trim()
            || String(existing.productDataJson).trim() === '{}');
        if (shouldUpdateProduct) {
          const updates = {
            contentType: 'product',
            productDataJson,
          };
          if (!String(existing.bodyHtml || '').trim() || existing.contentType !== 'product') {
            updates.bodyHtml = sanitizeContent(bodyHtml);
            updates.summary = article.summary;
          }
          if (!existing.coverMediaId && cover?.id) updates.coverMediaId = cover.id;
          return repositories.contents.update(existing.id, updates);
        }
        if (refreshExistingContent) {
          const updates = {
            title: article.title || existing.title,
            summary: article.summary || existing.summary,
            bodyHtml: sanitizeContent(bodyHtml),
            sourceName: article.sourceName || existing.sourceName,
            contentType: extracted.type === 'product' ? 'product' : (existing.contentType || 'article'),
            productDataJson: extracted.product ? productDataJson : (existing.productDataJson || '{}'),
          };
          if (!existing.coverMediaId && cover?.id) updates.coverMediaId = cover.id;
          if (!existing.categoryId && relatedCategoryIds[0]) updates.categoryId = relatedCategoryIds[0];
          return repositories.contents.update(existing.id, updates);
        }
        if (!existing.categoryId && relatedCategoryIds[0]) {
          return repositories.contents.update(existing.id, { categoryId: relatedCategoryIds[0] });
        }
        return existing;
      }
      const created = await repositories.contents.create({
        siteId,
        categoryId: relatedCategoryIds[0] || null,
        title: article.title,
        slug: await uniqueSlug(siteId, article.title, slug),
        summary: article.summary,
        bodyHtml: sanitizeContent(bodyHtml),
        sourceUrl: fetched.url,
        sourceName: article.sourceName,
        coverMediaId: cover?.id ?? null,
        contentType: article.type === 'product' ? 'product' : 'article',
        productDataJson: article.product ? JSON.stringify(article.product) : '{}',
        status,
        publishedAt: status === 'published' ? new Date().toISOString() : null,
        renderMode: shouldPreserveLayout ? 'mirror' : 'template',
        sourceSnapshotHtml,
        mirrorOverridesJson: '{}',
        allowExpiredTls: shouldAllowExpiredTls,
      });
      await repositories.contentCategories.attachMany(siteId, created.id, relatedCategoryIds);
      if (shouldUseAsHomepage) {
        await bindHomepageMirror(siteId, created.id, sourceSnapshotHtml);
        homepageUpdated = true;
      }
      return created;
    });
    return {
      content,
      article: { ...article, bodyHtml: content.bodyHtml },
      media,
      warnings,
      fetchedUrl: fetched.url,
      aiUsed: article.aiUsed,
      aiError: article.aiError,
      homepageUpdated,
      downloadFailures: warnings.filter((item) => !item.kind || item.kind === 'download-failed').length,
      linkOnlyCount: mirrorAssetState?.linkOnlyResources?.size || 0,
    };
  } catch (error) {
    await Promise.allSettled(media.map((item) => deleteMedia(item.id)));
    throw error;
  }
}

async function refreshMirror(contentId, { useAsHomepage = false, allowExpiredTls } = {}) {
  const content = await repositories.contents.get(contentId);
  if (!content) throw new TypeError('内容不存在');
  if (!String(content.sourceUrl || '').trim()) throw new TypeError('内容未配置来源地址');

  const shouldAllowExpiredTls = allowExpiredTls === undefined
    ? enabled(content.allowExpiredTls)
    : enabled(allowExpiredTls);
  const authorizedOrigin = new URL(content.sourceUrl).origin;
  const fetched = await fetchHtml(content.sourceUrl, {
    allowExpiredTls: shouldAllowExpiredTls,
    authorizedOrigin,
    renderDynamic: true,
  });
  const sourceSnapshotHtml = createMirrorSnapshot(fetched.html, fetched.url);
  const cached = await cacheMirrorResources(sourceSnapshotHtml, {
    siteId: content.siteId,
    baseUrl: fetched.url,
    allowExpiredTls: shouldAllowExpiredTls,
    authorizedOrigin,
  });
  let homepageUpdated = false;
  const updatedContent = await transaction(async () => {
    const updated = await repositories.contents.update(content.id, {
      renderMode: 'mirror',
      sourceSnapshotHtml,
      mirrorOverridesJson: '{}',
      allowExpiredTls: shouldAllowExpiredTls,
      title: content.title,
    });

    const currentTemplate = await repositories.templates.getBySiteId(content.siteId);
    const isBoundHomepage = currentTemplate?.homeMirrorContentId === content.id;
    if (enabled(useAsHomepage) || isBoundHomepage) {
      await bindHomepageMirror(content.siteId, content.id, sourceSnapshotHtml);
      homepageUpdated = true;
    }

    return updated;
  });

  return {
    content: updatedContent,
    homepageUpdated,
    fetchedUrl: fetched.url,
    warnings: cached.warnings,
  };
}

async function importSiteStructure({
  siteId,
  url,
  status = 'draft',
  useAI = true,
  downloadMediaFiles = true,
  maxContentPages = 200,
  aiOptions = {},
  preserveLayout = false,
  useAsHomepage = false,
  allowExpiredTls = false,
  crawlMode = 'auto',
  onProgress = null,
}) {
  const site = await repositories.sites.get(siteId);
  if (!site) throw new TypeError('站点不存在');
  if (!['draft', 'published'].includes(status)) throw new TypeError('内容状态无效');

  const shouldAllowExpiredTls = enabled(allowExpiredTls);
  const maxPages = Math.max(1, Math.min(Number(maxContentPages) || 200, 1000));
  if (typeof onProgress === 'function') onProgress({ progress: 18, message: '正在识别站点和栏目结构。' });
  const structure = await crawlSiteStructure({
    url,
    maxPages,
    allowExpiredTls: shouldAllowExpiredTls,
    crawlMode,
  });
  if (typeof onProgress === 'function') onProgress({ progress: 30, message: `已发现 ${structure.categories.length} 个栏目，准备写入栏目结构。` });
  const mirrorAssetState = enabled(preserveLayout)
    ? createMirrorAssetState(null, {
      siteId,
      maxAssets: 5000,
      maxTotalBytes: Math.max(config.maxRemoteMediaBytes * Math.min(maxPages, 80), 200 * 1024 * 1024),
      allowExpiredTls: shouldAllowExpiredTls,
      authorizedOrigin: new URL(url).origin,
    })
    : null;

  const imported = [];
  const warnings = [];
  const seenWarnings = new Set();
  let homepageUpdated = false;
  let homepageClaimed = false;

  function addWarning(warning) {
    const item = {
      ...warning,
      url: String(warning?.url || ''),
      message: String(warning?.message || ''),
    };
    const key = `${item.url}\0${item.message}`;
    if (seenWarnings.has(key)) return;
    seenWarnings.add(key);
    warnings.push(item);
  }

  if (structure.crawlMode === 'commerce' && isHomepageUrl(url)) {
    if (typeof onProgress === 'function') onProgress({ progress: 34, message: '已识别为商品类网站，正在保存首页镜像。' });
    try {
      const homepage = await importHomepageMirror({
        siteId,
        url,
        status: 'published',
        allowExpiredTls: shouldAllowExpiredTls,
        mirrorAssetState,
        titleHint: structure.siteName || site.name,
      });
      imported.push(homepage.content);
      homepageUpdated = homepageUpdated || homepage.homepageUpdated;
      homepageClaimed = homepageClaimed || homepage.homepageUpdated;
      homepage.warnings.forEach(addWarning);
    } catch (error) {
      addWarning({
        url,
        stage: 'homepage-mirror',
        message: error instanceof Error ? error.message : String(error),
        kind: 'homepage-mirror-failed',
      });
    }
  }

  const categoryImport = await createOrReuseImportCategories(siteId, structure.categories);
  const { categoryIdByKey, createdCategories, reusedCategories } = categoryImport;
  const structureCategoryByKey = new Map((structure.categories || []).map((category) => [category.key, category]));
  if (typeof onProgress === 'function') {
    onProgress({
      progress: 42,
      message: `栏目结构已准备：新建 ${createdCategories.length} 个，复用 ${reusedCategories.length} 个。`,
    });
  }

  function resolveCategoryId(categoryKey) {
    const parts = String(categoryKey || '').split('/').filter(Boolean);
    while (parts.length) {
      const id = categoryIdByKey.get(parts.join('/'));
      if (id) return id;
      parts.pop();
    }
    return null;
  }

  function resolveCategoryIds(categoryKeys = [], fallbackKey = '') {
    const keys = [fallbackKey, ...categoryKeys].filter(Boolean);
    return [...new Set(keys.map((key) => resolveCategoryId(key)).filter(Boolean))];
  }

  function createSourceCategoryHint(categoryKeys = []) {
    const items = [...new Set(categoryKeys.filter(Boolean))]
      .map((key) => structureCategoryByKey.get(key))
      .filter(Boolean)
      .sort((left, right) => left.depth - right.depth || left.key.localeCompare(right.key));
    const names = items.map((item) => item.name).filter(Boolean);
    return {
      keys: items.map((item) => item.key),
      names,
      path: names.join(' / '),
    };
  }

  function productHintForPage(page) {
    const categorySource = createSourceCategoryHint(page.sourceCategoryKeys || []);
    return {
      ...(page.productHint || {}),
      ...(categorySource.path ? { categorySource } : {}),
    };
  }

  const importAiOptions = {
    timeoutMs: 15_000,
    maxInputChars: 50_000,
    ...aiOptions,
  };

  const pagesToImport = structure.pages.slice(0, maxPages);
  for (const error of structure.errors || []) addWarning({
    url: error.url,
    stage: error.stage,
    code: error.code,
    message: error.message,
    kind: 'crawl-failed',
  });
  let completedPages = 0;
  await mapWithConcurrency(pagesToImport, SITE_IMPORT_CONCURRENCY, async (page) => {
    const categoryId = page.categoryKey ? resolveCategoryId(page.categoryKey) : null;
    const categoryIds = resolveCategoryIds(page.categoryKeys || [], page.categoryKey || '');
    const isProductPage = isProductDetailUrl(page.url);
    const currentProductHint = productHintForPage(page);
    const shouldUseAsHomepage = useAsHomepage && !homepageClaimed;
    if (shouldUseAsHomepage) homepageClaimed = true;
    try {
      const existing = await repositories.contents.getBySourceUrl(siteId, page.url);
      if (existing) {
        if (isProductPage) {
          await replaceContentCategories(siteId, existing.id, categoryIds);
        } else {
          await repositories.contentCategories.attachMany(siteId, existing.id, categoryIds);
        }
        const hasProductData = existing.contentType === 'product'
          && String(existing.productDataJson || '').trim()
          && String(existing.productDataJson).trim() !== '{}';
        let existingProductData = {};
        try {
          existingProductData = JSON.parse(existing.productDataJson || '{}') || {};
        } catch {
          existingProductData = {};
        }
        const hasProductCategorySource = Boolean(String(existingProductData.categorySource?.path || '').trim());
        const hasNoisyProductTitle = existing.contentType === 'product'
          && cleanProductTitle(existing.title) !== String(existing.title || '').trim();
        if (isProductPage && (!hasProductData || hasNoisyProductTitle
          || (!hasProductCategorySource && currentProductHint.categorySource?.path))) {
          const result = await importUrl({
            siteId,
            url: page.url,
            categoryId,
            categoryIds,
            status: existing.status || status,
            useAI: false,
            downloadMediaFiles,
            maxMediaItems: 80,
            preserveLayout: false,
            allowExpiredTls: shouldAllowExpiredTls,
            productHint: currentProductHint,
            titleHint: page.titleHint || '',
            refreshExistingProduct: true,
            renderDynamic: true,
          });
          imported.push(result.content);
          result.warnings.forEach(addWarning);
          return;
        }
        if (!String(existing.bodyHtml || '').trim()) {
          const result = await importUrl({
            siteId,
            url: page.url,
            categoryId,
            categoryIds,
            status: existing.status || status,
            useAI,
            downloadMediaFiles,
            maxMediaItems: 80,
            aiOptions: importAiOptions,
            preserveLayout: false,
            allowExpiredTls: shouldAllowExpiredTls,
            titleHint: page.titleHint || '',
            productHint: currentProductHint,
            refreshExistingContent: true,
            renderDynamic: true,
          });
          imported.push(result.content);
          result.warnings.forEach(addWarning);
          return;
        }
        imported.push(existing);
        return;
      }
      const result = await importUrl({
        siteId,
        url: page.url,
        categoryId,
        categoryIds,
        status,
        useAI,
        downloadMediaFiles,
        maxMediaItems: 80,
        aiOptions: importAiOptions,
        preserveLayout,
        useAsHomepage: shouldUseAsHomepage,
        allowExpiredTls: shouldAllowExpiredTls,
        mirrorAssetState,
        titleHint: page.titleHint || '',
        productHint: currentProductHint,
        renderDynamic: true,
      });
      imported.push(result.content);
      result.warnings.forEach(addWarning);
      homepageUpdated = homepageUpdated || result.homepageUpdated;
    } catch (error) {
      addWarning({
        url: page.url,
        categoryKey: page.categoryKey || '',
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      completedPages += 1;
      if (typeof onProgress === 'function') {
        onProgress({
          progress: 42 + Math.round((completedPages / Math.max(pagesToImport.length, 1)) * 54),
          message: `正在入库内容和资源：${completedPages}/${pagesToImport.length}`,
        });
      }
    }
  });

  if (!imported.length) {
    const reason = warnings[0]?.message ? `：${warnings[0].message}` : '';
    throw new Error(`未能从目标网站采集到有效内容${reason}`);
  }

  return {
    siteId,
    categoriesCreated: createdCategories.length,
    categoriesReused: reusedCategories.length,
    contentsCreated: imported.length,
    homepageUpdated,
    imported,
    warnings,
    downloadFailures: warnings.filter((item) => !item.kind || item.kind === 'download-failed').length,
    crawlFailures: warnings.filter((item) => item.kind === 'crawl-failed').length,
    crawlErrors: warnings.filter((item) => item.kind === 'crawl-failed').slice(0, 3),
    linkOnlyCount: mirrorAssetState?.linkOnlyResources?.size || 0,
  };
}

module.exports = {
  importUrl,
  collectUrl: importUrl,
  importSiteStructure,
  refreshMirror,
  uniqueSlug,
  uniqueCategorySlug,
  normalizeCategoryMatchText,
  buildExistingCategoryIndexes,
  createOrReuseImportCategories,
  enabled,
};
