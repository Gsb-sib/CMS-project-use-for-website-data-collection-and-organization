const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const Handlebars = require('handlebars');
const cheerio = require('cheerio');
const { config, ensureDirectories } = require('../config');
const { repositories } = require('../db');
const { localMediaPath } = require('./media');
const {
  createMirrorAssetState,
  localizeMirrorHtml,
  DEFAULT_MAX_ASSETS,
} = require('./mirror-assets');
const {
  annotateMirrorLinkLabels,
  applyLinkLabelRules,
  applyMirrorOverrides,
  revealStaticMirrorContent,
  rewriteMirrorContentLinks,
} = require('./mirror-editor');
const { assertPathInside, safeSegment } = require('../utils/files');
const categoryResolution = require('./category-resolution');

const FALLBACK_HOME_TEMPLATE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{site.name}}</title><body><a href="{{homeUrl}}"><h1>{{site.name}}</h1></a>{{#each contents}}<article><h2><a href="{{url}}">{{title}}</a></h2><p>{{summary}}</p></article>{{/each}}</body></html>';
const FALLBACK_CONTENT_TEMPLATE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{content.title}} - {{site.name}}</title><body><a href="{{homeUrl}}">{{site.name}}</a><article><h1>{{content.title}}</h1>{{{content.bodyHtml}}}</article></body></html>';
const FALLBACK_CATEGORY_TEMPLATE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{category.name}} - {{site.name}}</title><body><a href="{{homeUrl}}">{{site.name}}</a><h1>{{category.name}}</h1>{{#each contents}}<article><a href="{{url}}">{{title}}</a></article>{{/each}}</body></html>';
const MIRROR_SNAPSHOT_MARKER = '<!-- cms-mirror-snapshot -->';
const PAGE_SIZE = 5000;
const COMMERCE_PREVIEW_MAX_ASSETS = 600;
const MAX_MIRROR_TOP_FALLBACKS = 24;

Handlebars.registerHelper('formatDate', (value, locale = 'zh-CN') => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(locale);
});
Handlebars.registerHelper('eq', (left, right) => left === right);
Handlebars.registerHelper('safeHtml', (value) => new Handlebars.SafeString(String(value || '')));

function loadDefaultTemplates() {
  try {
    return require('../default-templates');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return {};
  }
}

function resolveOutputDir(siteOrPath) {
  ensureDirectories();
  const configured = typeof siteOrPath === 'object'
    ? (siteOrPath.outputDir || siteOrPath.slug)
    : siteOrPath;
  if (!configured) throw new TypeError('站点未配置静态输出目录');
  const candidate = path.isAbsolute(configured)
    ? path.resolve(configured)
    : path.resolve(config.staticOutputRoot, configured);
  return assertPathInside(config.staticOutputRoot, candidate);
}

function contentUrl(content, prefix = '') {
  return `${prefix}contents/${safeSegment(content.slug, `content-${content.id}`)}.html`;
}

function contentFileName(content) {
  return `${safeSegment(content.slug, `content-${content.id}`)}.html`;
}

function categoryUrl(category, prefix = '') {
  return `${prefix}categories/${safeSegment(category.slug, `category-${category.id}`)}/`;
}

function mediaUrl(media, prefix = '') {
  return `${prefix}assets/media/${media.fileName}`;
}

function replaceMediaUrls(bodyHtml, mediaItems, prefix = '') {
  let html = String(bodyHtml || '');
  for (const media of mediaItems) {
    const target = mediaUrl(media, prefix);
    for (const source of [`/media/${media.id}`, `/uploads/${media.relativePath}`, media.sourceUrl]) {
      if (source) html = html.split(source).join(target);
    }
  }
  return html;
}

function parseProductData(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function loadSiteData(site, options = {}) {
  const listAll = async (repository, filters = {}) => {
    const items = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await repository.list({ ...filters, limit: PAGE_SIZE, offset });
      items.push(...page);
      if (page.length < PAGE_SIZE) return items;
    }
  };
  return {
    categories: await listAll(repositories.categories, { siteId: site.id, isVisible: 1 }),
    contents: await listAll(
      repositories.contents,
      options.includeDrafts ? { siteId: site.id } : { siteId: site.id, status: 'published' },
    ),
    assignments: await listAll(repositories.contentCategories, { siteId: site.id }),
    mediaItems: await listAll(repositories.media, { siteId: site.id }),
    linkLabelRules: await listAll(repositories.linkLabelRules, { siteId: site.id }),
  };
}

async function createContext(site, options = {}) {
  const prefix = options.prefix || '';
  const {
    categories, contents, assignments = [], mediaItems, linkLabelRules = [],
  } = options.data || await loadSiteData(site);
  const categoryMap = new Map(categories.map((category) => [Number(category.id), category]));
  const mediaMap = new Map(mediaItems.map((media) => [Number(media.id), media]));
  const decoratedCategories = categories.map((category) => ({
    ...category,
    url: categoryUrl(category, prefix),
  }));
  const decorateContent = (content) => {
    const resolved = categoryResolution.decorateContents([content], categories, assignments)[0];
    const cover = mediaMap.get(Number(content.coverMediaId));
    return {
      ...resolved,
      url: contentUrl(resolved, prefix),
      categoryName: resolved.resolvedCategoryName || categoryMap.get(Number(content.categoryId))?.name || '',
      coverUrl: cover ? mediaUrl(cover, prefix) : '',
      bodyHtml: replaceMediaUrls(content.bodyHtml, mediaItems, prefix),
      contentType: content.contentType || content.content_type || 'article',
      productData: parseProductData(content.productDataJson || content.product_data_json),
    };
  };
  const decoratedContents = contents.map(decorateContent);
  const content = options.content
    ? decoratedContents.find((item) => item.id === options.content.id)
      || decorateContent(options.content)
    : null;
  const category = options.category
    ? decoratedCategories.find((item) => item.id === options.category.id) || options.category
    : null;
  return {
    site,
      categories: decoratedCategories,
      contents: decoratedContents,
    assignments,
    content,
    category,
    homeUrl: `${prefix}index.html`,
    pathPrefix: prefix,
    generatedAt: new Date().toISOString(),
    mediaItems,
    linkLabelRules,
  };
}

function compile(template, fallback) {
  return Handlebars.compile(template || fallback, { noEscape: false });
}

function renderHomePage(template, context) {
  if (String(template || '').includes(MIRROR_SNAPSHOT_MARKER)) return String(template);
  return compile(template, FALLBACK_HOME_TEMPLATE)(context);
}

function renderContentPage(content, template, context) {
  if (content?.renderMode === 'mirror' && String(content.sourceSnapshotHtml || '').trim()) {
    return String(content.sourceSnapshotHtml);
  }
  return compile(template, FALLBACK_CONTENT_TEMPLATE)(context);
}

function isMirrorTopElement($, element) {
  const tagName = String(element?.name || '').toLowerCase();
  if (tagName === 'header' || tagName === 'nav') return true;
  const id = String($(element).attr('id') || '');
  const className = String($(element).attr('class') || '');
  return /(?:^|[\s_-])(?:header|top|topbar|top-nav|nav|navbar|navigation|banner)(?:$|[\s_-])/i
    .test(`${id} ${className}`);
}

function isUsableMirrorTopElement($, element) {
  const node = $(element);
  if (node.find('[data-cms-block-id],[data-cms-block-type]').length) return false;
  const links = node.find('a').length;
  const hasBrandAsset = node.find('img,svg').length > 0;
  const tagName = String(element?.name || '').toLowerCase();
  return tagName !== 'nav' || links >= 2 || hasBrandAsset;
}

function mirrorTopCandidates($) {
  const body = $('body').first();
  if (!body.length) return [];
  const bodyChildren = body.children().toArray();
  const directChildren = bodyChildren.filter((element) => (
    isMirrorTopElement($, element) && isUsableMirrorTopElement($, element)
  ));
  if (directChildren.length) return directChildren;
  const structuralChildren = bodyChildren.filter((element, index) => {
    if (index > 2) return false;
    const node = $(element);
    if (node.is('main,article,section')) return false;
    const links = node.find('a').length;
    const hasBrandAsset = node.find('img,svg').length > 0;
    const textLength = node.text().replace(/\s+/g, ' ').trim().length;
    return hasBrandAsset && links >= 2 && textLength < 1200;
  });
  if (structuralChildren.length) return structuralChildren;
  return body.find('header,nav,[role="banner"],[role="navigation"],[id],[class]')
    .filter((_, element) => isMirrorTopElement($, element) && isUsableMirrorTopElement($, element))
    .filter((_, element) => $(element).parentsUntil('body').filter((__, parent) => isMirrorTopElement($, parent)).length === 0)
    .toArray();
}

function hasVisibleMirrorTopMarkup($, element) {
  const node = $(element).clone();
  node.find('script,style,link,meta,noscript').remove();
  return Boolean(
    node.text().replace(/\s+/g, '').trim()
      || node.find('img,svg,video,a,button,input,select,textarea,ul,ol').length,
  );
}

function mirrorTopIdentity($, element) {
  const id = String($(element).attr('id') || '').trim();
  if (id) return `id:${id.toLowerCase()}`;
  const tagName = String(element?.name || '').toLowerCase();
  const className = String($(element).attr('class') || '')
    .split(/\s+/)
    .filter(Boolean)
    .join('.');
  if (className) return `class:${className.toLowerCase()}`;
  const links = $(element).find('a[href]')
    .toArray()
    .map((link) => String($(link).attr('href') || '').trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .slice(0, 8)
    .join('|');
  const assets = $(element).find('img[src],svg')
    .toArray()
    .map((asset) => String($(asset).attr('src') || '').trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .slice(0, 3)
    .join('|');
  return `anonymous:${tagName}:${links}:${assets}`;
}

function copyMissingMirrorHeadStyles($target, $source) {
  const targetHead = $target('head').first();
  const sourceHead = $source('head').first();
  if (!targetHead.length || !sourceHead.length) return false;
  const existing = new Set(targetHead.find('link[rel~="stylesheet"][href]').toArray()
    .map((element) => String($target(element).attr('href') || '').trim())
    .filter(Boolean));
  let changed = false;
  sourceHead.find('link[rel~="stylesheet"][href]').each((_, element) => {
    const href = String($source(element).attr('href') || '').trim();
    if (!href || existing.has(href)) return;
    targetHead.append($source(element).clone());
    existing.add(href);
    changed = true;
  });
  return changed;
}

function mirrorTopFallbackHtmls(homepageHtml, contents = []) {
  const fallbacks = [];
  const add = (value) => {
    const html = String(value || '').trim();
    if (!html || fallbacks.includes(html)) return;
    fallbacks.push(html);
  };
  add(homepageHtml);
  for (const content of contents) {
    add(content?.sourceSnapshotHtml);
    if (fallbacks.length >= MAX_MIRROR_TOP_FALLBACKS) break;
  }
  return fallbacks;
}

function restoreMirrorTopHtml(html, homepageHtml) {
  const targetHtml = String(html || '');
  const sourceHtmls = (Array.isArray(homepageHtml) ? homepageHtml : [homepageHtml])
    .map((source) => String(source || '').trim())
    .filter(Boolean);
  if (!sourceHtmls.length || !targetHtml) return targetHtml;

  const $target = cheerio.load(targetHtml);
  const targetBody = $target('body').first();
  if (!targetBody.length) return targetHtml;

  const targetCandidates = mirrorTopCandidates($target);
  const targetHasVisibleTop = targetCandidates.some((element) => hasVisibleMirrorTopMarkup($target, element));
  const parseSourceDocument = (sourceHtml) => ({
    document: cheerio.load(sourceHtml),
    html: sourceHtml,
  });
  const primarySource = parseSourceDocument(sourceHtmls[0]);
  const sourceDocumentsToUse = [primarySource];
  const primaryCandidates = mirrorTopCandidates(primarySource.document);
  const primaryHasVisibleTop = primaryCandidates.some((element) => (
    hasVisibleMirrorTopMarkup(primarySource.document, element)
  ));
  if (!primaryHasVisibleTop && !targetHasVisibleTop) {
    for (const sourceHtml of sourceHtmls.slice(1, MAX_MIRROR_TOP_FALLBACKS)) {
      const fallbackSource = parseSourceDocument(sourceHtml);
      const hasVisibleTop = mirrorTopCandidates(fallbackSource.document)
        .some((element) => hasVisibleMirrorTopMarkup(fallbackSource.document, element));
      if (!hasVisibleTop) continue;
      sourceDocumentsToUse.push(fallbackSource);
      break;
    }
  }
  const sourceCandidateIdentities = new Set();
  const sourceCandidates = sourceDocumentsToUse.flatMap(({ document }) => (
    mirrorTopCandidates(document)
      .map((element) => ({ document, element, identity: mirrorTopIdentity(document, element) }))
      .filter(({ identity }) => {
        if (sourceCandidateIdentities.has(identity)) return false;
        sourceCandidateIdentities.add(identity);
        return true;
      })
  ));
  if (!sourceCandidates.length) return targetHtml;

  const targetByIdentity = new Map();
  for (const element of targetCandidates) {
    const identity = mirrorTopIdentity($target, element);
    if (!targetByIdentity.has(identity)) targetByIdentity.set(identity, element);
  }

  let changed = false;
  const insertionAnchor = () => {
    const currentTop = mirrorTopCandidates($target)[0];
    return currentTop ? $target(currentTop) : targetBody.children().first();
  };

  for (const { document, element: sourceElement, identity } of sourceCandidates) {
    const targetElement = targetByIdentity.get(identity);
    if (targetElement) {
      if (!hasVisibleMirrorTopMarkup($target, targetElement)
        && hasVisibleMirrorTopMarkup(document, sourceElement)) {
        $target(targetElement).html(document(sourceElement).html() || '');
        changed = true;
      }
      continue;
    }
    if (!hasVisibleMirrorTopMarkup(document, sourceElement)) continue;
    const clone = document(sourceElement).clone();
    const anchor = insertionAnchor();
    if (anchor.length) anchor.before(clone);
    else targetBody.append(clone);
    targetByIdentity.set(identity, clone[0]);
    changed = true;
  }

  if (changed) {
    for (const { document } of sourceDocumentsToUse) {
      changed = copyMissingMirrorHeadStyles($target, document) || changed;
    }
  }
  if (!changed) return targetHtml;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(targetHtml)?.[0] || '<!doctype html>';
  return `${doctype}\n${$target.html().replace(/^\s*<!doctype[^>]*>\s*/i, '')}`;
}

function removeUnresolvedMirrorImages(html) {
  const $ = cheerio.load(String(html || ''));
  let changed = false;
  $('img').each((_, element) => {
    const src = String($(element).attr('src') || '').trim();
    const srcset = String($(element).attr('srcset') || '').trim();
    if (src || srcset) return;
    $(element).remove();
    changed = true;
  });
  if (!changed) return String(html || '');
  const doctype = /^\s*<!doctype[^>]*>/i.exec(String(html || ''))?.[0] || '<!doctype html>';
  return `${doctype}\n${$.html().replace(/^\s*<!doctype[^>]*>\s*/i, '')}`;
}

function injectCommerceCategoryFlyout(html, categories = [], prefix = '') {
  if (!Array.isArray(categories) || categories.length === 0) return String(html || '');
  const $ = cheerio.load(String(html || ''));
  const menu = $('#goodsClassify .nav-view-subtitle-list').first();
  if (!menu.length || $('.cms-commerce-category-flyout').length) return String(html || '');

  const menuItems = menu.find('.nav-view-subtitle-itemWrap').toArray().map((element) => {
    const label = $(element).find('.nav-view-subtitle-txt').first().text().trim();
    return { element, label };
  }).filter((item) => item.label);
  if (!menuItems.length) return String(html || '');

  const byParent = new Map();
  for (const category of categories) {
    const parentId = category.parentId == null ? null : Number(category.parentId);
    if (!byParent.has(parentId)) byParent.set(parentId, []);
    byParent.get(parentId).push(category);
  }
  for (const list of byParent.values()) {
    list.sort((left, right) => Number(left.sortOrder || 0) - Number(right.sortOrder || 0)
      || String(left.name || '').localeCompare(String(right.name || ''), 'zh-Hans-CN'));
  }

  const topByName = new Map();
  for (const category of categories) {
    topByName.set(String(category.name || '').trim(), category);
  }
  const productRoot = categories.find((category) => ['商品展示', '产品展示', '商品分类', '产品分类'].includes(String(category.name || '').trim()));
  for (const child of byParent.get(Number(productRoot?.id)) || []) {
    topByName.set(String(child.name || '').trim(), child);
  }

  const panels = [];
  menuItems.forEach((item, index) => {
    const matched = topByName.get(item.label);
    if (!matched) return;
    const children = byParent.get(Number(matched.id)) || [];
    if (!children.length) return;
    $(item.element).attr('data-cms-flyout-index', String(panels.length));
    const groups = children.slice(0, 18).map((child) => {
      const grandchildren = (byParent.get(Number(child.id)) || []).slice(0, 12);
      const childHref = categoryUrl(child, prefix);
      const links = grandchildren.length
        ? grandchildren.map((grandchild) => `<a class="cms-commerce-category-flyout__leaf" href="${Handlebars.escapeExpression(categoryUrl(grandchild, prefix))}">${Handlebars.escapeExpression(grandchild.name || '')}</a>`).join('')
        : '';
      return `<section class="cms-commerce-category-flyout__group">
        <a class="cms-commerce-category-flyout__title" href="${Handlebars.escapeExpression(childHref)}">${Handlebars.escapeExpression(child.name || '')}<span></span></a>
        ${links ? `<div class="cms-commerce-category-flyout__leaves">${links}</div>` : ''}
      </section>`;
    }).join('');
    panels.push(`<div class="cms-commerce-category-flyout__panel${index === 0 ? ' is-active' : ''}" data-cms-flyout-panel="${panels.length}">
      <div class="cms-commerce-category-flyout__head">${Handlebars.escapeExpression(item.label)}</div>
      <div class="cms-commerce-category-flyout__grid">${groups}</div>
    </div>`);
  });
  if (!panels.length) return String(html || '');

  const flyout = `<div class="cms-commerce-category-flyout" data-cms-commerce-category-flyout>
    ${panels.join('')}
  </div>`;
  $('#goodsClassify .nav-view-subtitle').first().after(flyout);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(String(html || ''))?.[0] || '<!doctype html>';
  return `${doctype}\n${$.html().replace(/^\s*<!doctype[^>]*>\s*/i, '')}`;
}

function commerceCategoryRemoteId(category) {
  const explicitValues = [
    category?.remoteId,
    category?.remote_id,
    category?.sourceId,
    category?.source_id,
    category?.externalId,
    category?.external_id,
  ];
  for (const value of explicitValues) {
    const number = Number(value);
    if (Number.isInteger(number) && number > 0) return number;
  }

  const slug = String(category?.slug || '');
  const slugMatch = /(?:^|[-_])(?:category|cat)[-_](\d+)$/i.exec(slug)
    || /(?:^|[-_])(\d+)$/i.exec(slug);
  if (slugMatch) return Number(slugMatch[1]);
  return null;
}

function findCommerceCategory(categories, remoteId, label = '') {
  const id = Number(remoteId);
  if (Number.isInteger(id) && id > 0) {
    const byRemoteId = categories.find((category) => commerceCategoryRemoteId(category) === id);
    if (byRemoteId) return byRemoteId;
    const byDatabaseId = categories.find((category) => Number(category.id) === id);
    if (byDatabaseId) return byDatabaseId;
  }

  const normalizedLabel = String(label || '').replace(/\s+/g, ' ').trim();
  if (!normalizedLabel) return null;
  return categories.find((category) => (
    String(category.name || '').replace(/\s+/g, ' ').trim() === normalizedLabel
  )) || null;
}

function annotateCommercePreviewTargets(html, categories = [], prefix = '') {
  if (!Array.isArray(categories) || categories.length === 0) return String(html || '');
  const $ = cheerio.load(String(html || ''));
  const commerceTabs = $('.capsule-tabs-item-custom.FeedTabs-item');
  const commerceMenuItems = $('#goodsClassify .nav-view-subtitle-itemWrap');
  if (!commerceTabs.length && !commerceMenuItems.length) return String(html || '');

  let changed = false;
  const setAttribute = (node, name, value) => {
    if (node.attr(name) === String(value)) return;
    node.attr(name, String(value));
    changed = true;
  };
  const setCategoryTarget = (node, category, label) => {
    if (!category) return;
    setAttribute(node, 'data-cms-preview-href', categoryUrl(category, prefix));
    setAttribute(node, 'data-cms-preview-category-id', category.id);
    setAttribute(node, 'role', 'link');
    setAttribute(node, 'tabindex', '0');
    if (label) setAttribute(node, 'aria-label', label);
  };

  commerceTabs.each((_, element) => {
    const node = $(element);
    const className = String(node.attr('class') || '');
    const remoteId = node.attr('eid') || className.match(/\bitem-category-(\d+)\b/)?.[1] || '';
    const label = node.text().replace(/\s+/g, ' ').trim();
    const mode = /\bitem-recommend\b/.test(className)
      ? 'recommend'
      : /\bitem-discounted\b/.test(className) ? 'discounted' : '';
    if (mode) {
      setAttribute(node, 'data-cms-preview-mode', mode);
      setAttribute(node, 'role', 'button');
      setAttribute(node, 'tabindex', '0');
      setAttribute(
        node,
        'aria-pressed',
        /\b(?:FeedTabs-item-active|capsule-tabs-item-active)\b/.test(className),
      );
      if (label) setAttribute(node, 'aria-label', label);
      return;
    }
    setCategoryTarget(node, findCommerceCategory(categories, remoteId, label), label);
  });

  commerceMenuItems.each((_, element) => {
    const node = $(element);
    const iconClass = String(node.find('[class*="icon-category-"]').first().attr('class') || '');
    const remoteId = iconClass.match(/\bicon-category-(\d+)\b/)?.[1] || '';
    const label = node.find('.nav-view-subtitle-txt').first().text().replace(/\s+/g, ' ').trim();
    setCategoryTarget(node, findCommerceCategory(categories, remoteId, label), label);
  });

  if (!changed) return String(html || '');
  const doctype = /^\s*<!doctype[^>]*>/i.exec(String(html || ''))?.[0] || '<!doctype html>';
  return `${doctype}\n${$.html().replace(/^\s*<!doctype[^>]*>\s*/i, '')}`;
}

async function prepareMirrorHtml(html, options) {
  const overrides = options.content?.mirrorOverridesJson || '{}';
  let result = annotateMirrorLinkLabels(html);
  result = applyMirrorOverrides(result, overrides, { phase: 'remote' });
  result = (await localizeMirrorHtml(result, {
    outputDir: options.outputDir,
    baseUrl: options.content?.sourceUrl || '',
    prefix: options.prefix,
    state: options.state,
  })).html;
  const mediaMap = new Map((options.mediaItems || []).map((item) => [item.id, item]));
  result = applyMirrorOverrides(result, overrides, {
    phase: 'media',
    resolveMediaUrl(mediaId, type) {
      const media = mediaMap.get(mediaId);
      return media && String(media.mimeType || '').startsWith(`${type}/`)
        ? mediaUrl(media, options.prefix)
        : '';
    },
  });
  result = rewriteMirrorContentLinks(result, {
    baseUrl: options.content?.sourceUrl || '',
    prefix: options.prefix,
    homeContentId: options.homeContentId,
    contents: (options.contents || []).map((item) => ({
      ...item,
      slug: safeSegment(item.slug, `content-${item.id}`),
    })),
  });
  const contentMap = new Map((options.contents || []).map((item) => [Number(item.id), item]));
  result = applyLinkLabelRules(result, options.linkLabelRules || [], {
    resolveContentUrl(contentId) {
      const target = contentMap.get(Number(contentId));
      if (!target || target.status !== 'published') return '';
      return target.id === options.homeContentId
        ? `${options.prefix}index.html`
        : contentUrl(target, options.prefix);
    },
  });
  result = removeUnresolvedMirrorImages(result);
  result = injectCommerceCategoryFlyout(result, options.categories || [], options.prefix || '');
  result = annotateCommercePreviewTargets(result, options.categories || [], options.prefix || '');
  return revealStaticMirrorContent(result);
}

async function writeHtml(outputDir, relativePath, html) {
  const destination = assertPathInside(outputDir, path.join(outputDir, relativePath));
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, html, 'utf8');
  return destination;
}

async function copyMedia(outputDir, mediaItems) {
  const copied = [];
  for (const media of mediaItems) {
    const destination = assertPathInside(outputDir, path.join(outputDir, 'assets', 'media', media.fileName));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    try {
      await fs.copyFile(localMediaPath(media), destination);
      copied.push(destination);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return copied;
}

async function copyReferencedMedia(outputDir, mediaItems, htmlPieces) {
  const html = htmlPieces.join('\n');
  const referenced = mediaItems.filter((media) => {
    const fileName = String(media.fileName || '');
    return fileName && (
      html.includes(`assets/media/${fileName}`)
      || html.includes(`assets/media/${encodeURI(fileName)}`)
    );
  });
  return copyMedia(outputDir, referenced);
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

function wait(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function renameWithRetry(source, destination, attempts = 8) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fs.rename(source, destination);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code) || attempt === attempts - 1) break;
      await wait(40 * (attempt + 1));
    }
  }
  throw lastError;
}

async function replaceGeneratedDirectory(temporaryDir, outputDir) {
  const backupDir = `${outputDir}.backup-${crypto.randomUUID()}`;
  const hadPrevious = await pathExists(outputDir);
  let previousMoved = false;
  try {
    if (hadPrevious) {
      await renameWithRetry(outputDir, backupDir);
      previousMoved = true;
    }
    await renameWithRetry(temporaryDir, outputDir);
  } catch (error) {
    if (previousMoved && !(await pathExists(outputDir))) {
      try {
        await renameWithRetry(backupDir, outputDir);
      } catch (restoreError) {
        error.restoreError = restoreError;
      }
    }
    throw error;
  }
  if (previousMoved) await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
}

async function mergeGeneratedDirectory(temporaryDir, outputDir) {
  async function mergeDirectory(sourceDir, targetDir) {
    await fs.mkdir(targetDir, { recursive: true });
    const entries = await fs.readdir(sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      const sourcePath = path.join(sourceDir, entry.name);
      const targetPath = path.join(targetDir, entry.name);
      if (entry.isDirectory()) {
        await mergeDirectory(sourcePath, targetPath);
      } else if (entry.isFile()) {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.copyFile(sourcePath, targetPath);
      }
    }
  }
  await mergeDirectory(temporaryDir, outputDir);
}

function moveResultPaths(paths, temporaryDir, outputDir) {
  return paths.map((file) => path.join(outputDir, path.relative(temporaryDir, file)));
}

async function getSiteAndTemplates(siteId) {
  const site = await repositories.sites.get(siteId);
  if (!site) throw new TypeError('站点不存在');
  const defaults = loadDefaultTemplates();
  const templates = await repositories.templates.getBySiteId(siteId) || {};
  return {
    site,
    homeTemplate: templates.homeTemplate || defaults.homeTemplate || FALLBACK_HOME_TEMPLATE,
    homeMirrorContentId: templates.homeMirrorContentId || null,
    contentTemplate: templates.contentTemplate || defaults.contentTemplate || FALLBACK_CONTENT_TEMPLATE,
    categoryTemplate: defaults.categoryTemplate || FALLBACK_CATEGORY_TEMPLATE,
  };
}

function findHomepageMirrorContent(contents) {
  return contents.find((content) => {
    if (content.renderMode !== 'mirror' || !String(content.sourceSnapshotHtml || '').trim()) return false;
    try {
      const pathname = new URL(content.sourceUrl || '').pathname.replace(/\/+$/, '') || '/';
      return pathname === '/' || /\/index\.html?$/i.test(pathname);
    } catch {
      return false;
    }
  }) || null;
}

function findCategoryMirrorContent(category, contents, assignments, categories) {
  const categoryId = Number(category.id);
  const directAssignedIds = new Set(assignments
    .filter((assignment) => Number(assignment.categoryId) === categoryId)
    .map((assignment) => Number(assignment.contentId)));
  const direct = contents.find((content) => (
    Number(content.categoryId) === categoryId || directAssignedIds.has(Number(content.id))
  ) && content.renderMode === 'mirror' && String(content.sourceSnapshotHtml || '').trim());
  if (direct) return direct;

  const descendantIds = new Set(categories
    .filter((item) => Number(item.parentId) === categoryId)
    .map((item) => Number(item.id)));
  if (!descendantIds.size) return null;
  const descendantAssignedIds = new Set(assignments
    .filter((assignment) => descendantIds.has(Number(assignment.categoryId)))
    .map((assignment) => Number(assignment.contentId)));
  return contents.find((content) => (
    descendantIds.has(Number(content.categoryId)) || descendantAssignedIds.has(Number(content.id))
  ) && content.renderMode === 'mirror' && String(content.sourceSnapshotHtml || '').trim()) || null;
}

function isProductContent(content) {
  return (content.contentType || content.content_type) === 'product';
}

function isCommercePreviewSite(data) {
  const contents = data.contents || [];
  if (!contents.length) return false;
  const productCount = contents.filter(isProductContent).length;
  return productCount > 0 && productCount / contents.length >= 0.6;
}

function findCommerceShellContent(contents) {
  return contents.find((content) => (
    isProductContent(content)
    && content.renderMode === 'mirror'
    && String(content.sourceSnapshotHtml || '').trim()
  )) || null;
}

function categoryDescendantIds(categories, categoryId) {
  const byParent = new Map();
  for (const category of categories) {
    const key = Number(category.parentId || 0);
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(category);
  }
  const collected = new Set();
  const stack = [Number(categoryId)];
  while (stack.length) {
    const current = stack.pop();
    if (!current || collected.has(current)) continue;
    collected.add(current);
    for (const child of byParent.get(current) || []) stack.push(Number(child.id));
  }
  return collected;
}

function productCategorySourceNames(content) {
  const productData = parseProductData(content.productDataJson || content.product_data_json);
  const source = productData.categorySource || {};
  const names = Array.isArray(source.names) ? source.names : [];
  return new Set([
    ...names.map((name) => String(name || '').trim()).filter(Boolean),
    ...String(source.path || '').split('/').map((name) => name.trim()).filter(Boolean),
  ]);
}

function commerceProductsForCategory(category, data) {
  const products = (data.contents || []).filter(isProductContent);
  if (!category) return products;
  const slug = String(category.slug || '').toLowerCase();
  const name = String(category.name || '').trim();
  if (slug === 'products' || slug === 'product-info' || name === '商品展示' || name === '商品信息') {
    return products;
  }

  const relatedIds = categoryDescendantIds(data.categories || [], category.id);
  const relatedNames = new Set((data.categories || [])
    .filter((item) => relatedIds.has(Number(item.id)))
    .map((item) => String(item.name || '').trim())
    .filter(Boolean));
  const assignedContentIds = new Set((data.assignments || [])
    .filter((assignment) => relatedIds.has(Number(assignment.categoryId)))
    .map((assignment) => Number(assignment.contentId)));

  return products.filter((product) => {
    if (relatedIds.has(Number(product.categoryId)) || assignedContentIds.has(Number(product.id))) return true;
    const sourceNames = productCategorySourceNames(product);
    for (const relatedName of relatedNames) {
      if (sourceNames.has(relatedName)) return true;
    }
    return false;
  });
}

function productImageUrl(product, prefix, mediaItems = []) {
  if (product.coverUrl) return product.coverUrl;
  const productData = parseProductData(product.productDataJson || product.product_data_json);
  const image = Array.isArray(productData.images) ? productData.images[0] : null;
  const sourceUrl = image?.url || '';
  if (!sourceUrl) return '';
  const downloaded = mediaItems.find((media) => media.sourceUrl === sourceUrl);
  return downloaded ? mediaUrl(downloaded, prefix) : sourceUrl;
}

function productMetaText(product) {
  const productData = parseProductData(product.productDataJson || product.product_data_json);
  return [
    productData.brand ? `品牌：${productData.brand}` : '',
    productData.sku ? `货号：${productData.sku}` : '',
    productData.price ? `价格：${productData.price}` : '',
    productData.stock ? `库存：${productData.stock}` : '',
  ].filter(Boolean).join('　');
}

function restoreCommerceMediaUrls(html, mediaItems, prefix) {
  let result = String(html || '');
  for (const media of mediaItems || []) {
    const fileName = String(media.fileName || '');
    if (!fileName) continue;
    const localUrl = `${prefix}assets/media/${fileName}`;
    const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(
      new RegExp(`https?:\\/\\/[^"'\\s<>]+\\/assets\\/media\\/${escaped}`, 'g'),
      localUrl,
    );
  }
  return result;
}

function categoryTrail(category, categories) {
  if (!category) return [];
  const byId = new Map((categories || []).map((item) => [Number(item.id), item]));
  const trail = [];
  let current = category;
  const seen = new Set();
  while (current && !seen.has(Number(current.id))) {
    seen.add(Number(current.id));
    trail.unshift(current);
    current = current.parentId ? byId.get(Number(current.parentId)) : null;
  }
  return trail;
}

function commercePreviewStyle() {
  return `<style id="cms-commerce-preview-style">
    .cms-commerce-preview{background:#f5f7fa;padding:18px 0 48px;font-family:Arial,"Microsoft YaHei",sans-serif;color:#262626}
    .cms-commerce-preview *{box-sizing:border-box}
    .cms-commerce-preview a{color:inherit;text-decoration:none}
    .cms-commerce-preview__inner{width:1208px;max-width:calc(100% - 32px);margin:0 auto}
    .cms-commerce-preview__crumb{height:42px;display:flex;align-items:center;gap:8px;color:#666;font-size:13px}
    .cms-commerce-preview__crumb a{color:#666}
    .cms-commerce-preview__layout{display:grid;grid-template-columns:230px minmax(0,1fr);gap:16px}
    .cms-commerce-preview__side,.cms-commerce-preview__main{background:#fff;border:1px solid #eee}
    .cms-commerce-preview__side{padding:14px 0;align-self:start}
    .cms-commerce-preview__side-title{padding:0 16px 12px;font-size:16px;font-weight:700;border-bottom:1px solid #eee}
    .cms-commerce-preview__cat{display:block;padding:9px 16px;font-size:14px;color:#333;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .cms-commerce-preview__cat:hover,.cms-commerce-preview__cat.is-active{color:#e1251b;background:#fff5f5}
    .cms-commerce-preview__main-head{display:flex;align-items:end;justify-content:space-between;gap:16px;padding:18px 20px;border-bottom:1px solid #eee}
    .cms-commerce-preview__title{margin:0;font-size:22px;line-height:1.35;font-weight:700}
    .cms-commerce-preview__count{font-size:13px;color:#888}
    .cms-commerce-preview__grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;padding:18px}
    .cms-commerce-preview__card{border:1px solid #eee;background:#fff;min-width:0;transition:border-color .15s,box-shadow .15s}
    .cms-commerce-preview__card:hover{border-color:#e1251b;box-shadow:0 8px 22px rgba(0,0,0,.08)}
    .cms-commerce-preview__img{width:100%;aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;background:#fafafa;overflow:hidden}
    .cms-commerce-preview__img img{max-width:100%;max-height:100%;object-fit:contain}
    .cms-commerce-preview__body{padding:10px 12px 12px}
    .cms-commerce-preview__name{height:42px;line-height:21px;font-size:14px;color:#333;overflow:hidden}
    .cms-commerce-preview__price{margin-top:8px;color:#e1251b;font-size:18px;font-weight:700}
    .cms-commerce-preview__meta{margin-top:6px;color:#777;font-size:12px;line-height:1.5;min-height:18px}
    .cms-commerce-preview__empty{padding:52px 20px;text-align:center;color:#888}
    @media(max-width:900px){.cms-commerce-preview__layout{grid-template-columns:1fr}.cms-commerce-preview__grid{grid-template-columns:repeat(2,minmax(0,1fr))}.cms-commerce-preview__side{display:none}}
  </style>`;
}

function renderCommercePreviewPage(shellHtml, context, products) {
  const $ = cheerio.load(String(shellHtml || ''));
  const category = context.category || null;
  const title = category?.name || context.site.name;
  $('title').text(`${title} | ${context.site.name}`);
  $('body').removeClass('page-productDetail').addClass('page-commerce-preview');
  if (!$('#cms-commerce-preview-style').length) $('head').append(commercePreviewStyle());

  const trail = categoryTrail(category, context.categories);
  const categoryLinks = (context.categories || [])
    .filter((item) => !item.parentId || Number(item.parentId) === Number(category?.id || 0))
    .slice(0, 80)
    .map((item) => {
      const active = category && Number(item.id) === Number(category.id) ? ' is-active' : '';
      return `<a class="cms-commerce-preview__cat${active}" href="${categoryUrl(item, context.pathPrefix)}">${Handlebars.escapeExpression(item.name)}</a>`;
    })
    .join('');
  const cards = products.map((product) => {
    const imageUrl = productImageUrl(product, context.pathPrefix, context.mediaItems);
    const meta = productMetaText(product);
    const productData = parseProductData(product.productDataJson || product.product_data_json);
    const price = productData.price ? `¥${Handlebars.escapeExpression(productData.price)}` : '登录可见';
    return `<a class="cms-commerce-preview__card" href="${contentUrl(product, context.pathPrefix)}">
      <div class="cms-commerce-preview__img">${imageUrl ? `<img src="${Handlebars.escapeExpression(imageUrl)}" alt="${Handlebars.escapeExpression(product.title)}">` : ''}</div>
      <div class="cms-commerce-preview__body">
        <div class="cms-commerce-preview__name">${Handlebars.escapeExpression(product.title)}</div>
        <div class="cms-commerce-preview__price">${price}</div>
        <div class="cms-commerce-preview__meta">${Handlebars.escapeExpression(meta)}</div>
      </div>
    </a>`;
  }).join('');
  const breadcrumb = [
    `<a href="${context.homeUrl}">首页</a>`,
    ...trail.map((item) => `<a href="${categoryUrl(item, context.pathPrefix)}">${Handlebars.escapeExpression(item.name)}</a>`),
  ].join('<span>/</span>');
  const html = `<section class="cms-commerce-preview">
    <div class="cms-commerce-preview__inner">
      <div class="cms-commerce-preview__crumb">${breadcrumb}</div>
      <div class="cms-commerce-preview__layout">
        <aside class="cms-commerce-preview__side">
          <div class="cms-commerce-preview__side-title">商品分类</div>
          ${categoryLinks}
        </aside>
        <main class="cms-commerce-preview__main">
          <div class="cms-commerce-preview__main-head">
            <h1 class="cms-commerce-preview__title">${Handlebars.escapeExpression(title)}</h1>
            <div class="cms-commerce-preview__count">共 ${products.length} 个商品</div>
          </div>
          ${cards ? `<div class="cms-commerce-preview__grid">${cards}</div>` : '<div class="cms-commerce-preview__empty">当前栏目暂无已采集商品</div>'}
        </main>
      </div>
    </div>
  </section>`;

  const target = $('.rj_r-shop-detail.shop_product-detail').first();
  if (target.length) target.replaceWith(html);
  else $('#reactRoot').length ? $('#reactRoot').append(html) : $('body').append(html);
  return $.html();
}

async function generateSite(siteId, options = {}) {
  const templateSet = await getSiteAndTemplates(siteId);
  const outputDir = resolveOutputDir(templateSet.site);
  const previewPath = options.previewPath
    ? path.posix.normalize(String(options.previewPath).replace(/\\/g, '/').replace(/^\/+/, ''))
    : '';
  const temporaryDir = path.join(
    path.dirname(outputDir),
    `.${path.basename(outputDir)}.tmp-${crypto.randomUUID()}`,
  );
  const data = await loadSiteData(templateSet.site, { includeDrafts: options.previewMode === true });
  const allSiteContents = data.contents;
  const commercePreview = options.previewMode === true && isCommercePreviewSite(data);
  const commerceShellContent = commercePreview ? findCommerceShellContent(allSiteContents) : null;
  const homepageMirrorContent = findHomepageMirrorContent(allSiteContents)
    || allSiteContents.find((content) => (
      Number(content.id) === Number(templateSet.homeMirrorContentId)
      && content.renderMode === 'mirror'
      && String(content.sourceSnapshotHtml || '').trim()
    ))
    || null;
  const mirrorTopFallbacks = mirrorTopFallbackHtmls(homepageMirrorContent?.sourceSnapshotHtml, allSiteContents);
  const homeContext = await createContext(templateSet.site, { data, prefix: '' });
  await fs.mkdir(path.dirname(outputDir), { recursive: true });
  await fs.mkdir(temporaryDir, { recursive: false });

  try {
    const temporaryFiles = [];
    const temporaryHtml = [];
    const mirrorStates = new Map();
    const mirrorStateFor = (content) => {
      const allowExpiredTls = content?.allowExpiredTls === true || content?.allowExpiredTls === 1;
      const authorizedOrigin = content?.sourceUrl ? new URL(content.sourceUrl).origin : '';
      const key = allowExpiredTls ? `expired:${authorizedOrigin}` : 'secure';
      if (!mirrorStates.has(key)) {
        mirrorStates.set(key, createMirrorAssetState(temporaryDir, {
          siteId: templateSet.site.id,
          legacyOutputDir: outputDir,
          allowExpiredTls,
          authorizedOrigin,
          maxAssets: commercePreview ? COMMERCE_PREVIEW_MAX_ASSETS : DEFAULT_MAX_ASSETS,
        }));
      }
      return mirrorStates.get(key);
    };
    const previewHomepageContent = options.previewMode === true
      ? homepageMirrorContent
      : null;
    let homeHtml = previewHomepageContent
      ? renderContentPage(previewHomepageContent, templateSet.contentTemplate, homeContext)
      : commerceShellContent
        ? renderCommercePreviewPage(
          commerceShellContent.sourceSnapshotHtml,
          homeContext,
          commerceProductsForCategory(null, data).map((content) => homeContext.contents.find((item) => Number(item.id) === Number(content.id)) || content),
        )
      : renderHomePage(templateSet.homeTemplate, homeContext);
    if (previewHomepageContent) {
      homeHtml = restoreMirrorTopHtml(homeHtml, mirrorTopFallbacks);
      homeHtml = await prepareMirrorHtml(homeHtml, {
        outputDir: temporaryDir,
        content: previewHomepageContent,
        prefix: '',
        state: mirrorStateFor(previewHomepageContent),
        mediaItems: data.mediaItems,
        categories: data.categories,
        contents: data.contents,
        linkLabelRules: data.linkLabelRules,
        homeContentId: previewHomepageContent.id,
      });
    } else if (commerceShellContent) {
      homeHtml = restoreMirrorTopHtml(homeHtml, mirrorTopFallbacks);
      homeHtml = await prepareMirrorHtml(homeHtml, {
        outputDir: temporaryDir,
        content: commerceShellContent,
        prefix: '',
        state: mirrorStateFor(commerceShellContent),
        mediaItems: data.mediaItems,
        categories: data.categories,
        contents: data.contents,
        linkLabelRules: data.linkLabelRules,
        homeContentId: commerceShellContent.id,
      });
      homeHtml = restoreCommerceMediaUrls(homeHtml, data.mediaItems, '');
    }
    if (!previewHomepageContent
      && !commerceShellContent
      && String(templateSet.homeTemplate || '').includes(MIRROR_SNAPSHOT_MARKER)) {
      homeHtml = restoreMirrorTopHtml(homeHtml, mirrorTopFallbacks);
      const sourceContent = allSiteContents.find((item) => item.id === templateSet.homeMirrorContentId);
      homeHtml = await prepareMirrorHtml(homeHtml, {
        outputDir: temporaryDir,
        content: sourceContent,
        prefix: '',
        state: mirrorStateFor(sourceContent),
        mediaItems: data.mediaItems,
        categories: data.categories,
        contents: data.contents,
        linkLabelRules: data.linkLabelRules,
        homeContentId: sourceContent?.id,
      });
    }
    temporaryFiles.push(await writeHtml(
      temporaryDir,
      'index.html',
      homeHtml,
    ));
    temporaryHtml.push(homeHtml);

    for (const category of data.categories) {
      const categoryRelativePath = path.posix.join(
        'categories',
        safeSegment(category.slug, `category-${category.id}`),
        'index.html',
      );
      if (previewPath && categoryRelativePath !== previewPath) continue;
      const categoryContext = await createContext(templateSet.site, {
        data,
        category,
        prefix: '../../',
      });
      categoryContext.contents = categoryResolution.collectCategoryContents(category, data.contents, data.categories, data.assignments)
        .map((content) => categoryContext.contents.find((item) => Number(item.id) === Number(content.id)) || content);
      const categoryMirrorContent = options.previewMode === true
        ? findCategoryMirrorContent(category, data.contents, data.assignments, data.categories) || previewHomepageContent
        : null;
      if (commerceShellContent) {
        const products = commerceProductsForCategory(category, data)
          .map((content) => categoryContext.contents.find((item) => Number(item.id) === Number(content.id)) || content);
        const commerceCategoryHtml = renderCommercePreviewPage(
          commerceShellContent.sourceSnapshotHtml,
          categoryContext,
          products,
        );
        const preparedCommerceCategoryHtml = await prepareMirrorHtml(commerceCategoryHtml, {
          outputDir: temporaryDir,
          content: commerceShellContent,
          prefix: '../../',
          state: mirrorStateFor(commerceShellContent),
          mediaItems: data.mediaItems,
          categories: data.categories,
          contents: data.contents,
          linkLabelRules: data.linkLabelRules,
          homeContentId: commerceShellContent.id,
        });
        const localizedCommerceCategoryHtml = restoreCommerceMediaUrls(
          preparedCommerceCategoryHtml,
          data.mediaItems,
          '../../',
        );
        temporaryFiles.push(await writeHtml(
          temporaryDir,
          categoryRelativePath,
          localizedCommerceCategoryHtml,
        ));
        temporaryHtml.push(localizedCommerceCategoryHtml);
        continue;
      }
      const rawCategoryHtml = categoryMirrorContent
        ? restoreMirrorTopHtml(
          renderContentPage(categoryMirrorContent, templateSet.contentTemplate, categoryContext),
          mirrorTopFallbacks,
        )
        : '';
      const categoryHtml = categoryMirrorContent
        ? await prepareMirrorHtml(rawCategoryHtml, {
          outputDir: temporaryDir,
          content: categoryMirrorContent,
          prefix: '../../',
          state: mirrorStateFor(categoryMirrorContent),
          mediaItems: data.mediaItems,
          categories: data.categories,
          contents: data.contents,
          linkLabelRules: data.linkLabelRules,
          homeContentId: previewHomepageContent?.id || templateSet.homeMirrorContentId,
        })
        : compile(templateSet.categoryTemplate, FALLBACK_CATEGORY_TEMPLATE)(categoryContext);
      temporaryFiles.push(await writeHtml(
        temporaryDir,
        categoryRelativePath,
        categoryHtml,
      ));
      temporaryHtml.push(categoryHtml);
    }
    if (!previewPath) {
      for (const content of data.contents) {
        const contentContext = await createContext(templateSet.site, { data, content, prefix: '../' });
        let contentHtml = renderContentPage(contentContext.content, templateSet.contentTemplate, contentContext);
        if (contentContext.content?.renderMode === 'mirror'
          && String(contentContext.content.sourceSnapshotHtml || '').trim()) {
          contentHtml = restoreMirrorTopHtml(
            contentHtml,
            mirrorTopFallbacks,
          );
          contentHtml = await prepareMirrorHtml(contentHtml, {
            outputDir: temporaryDir,
            content: contentContext.content,
            prefix: '../',
            state: mirrorStateFor(contentContext.content),
            mediaItems: data.mediaItems,
            categories: data.categories,
            contents: data.contents,
            linkLabelRules: data.linkLabelRules,
            homeContentId: templateSet.homeMirrorContentId,
          });
        }
        temporaryFiles.push(await writeHtml(
          temporaryDir,
          path.join('contents', `${safeSegment(content.slug, `content-${content.id}`)}.html`),
          contentHtml,
        ));
        temporaryHtml.push(contentHtml);
      }
    }
    const temporaryMediaFiles = previewPath
      ? await copyReferencedMedia(temporaryDir, data.mediaItems, temporaryHtml)
      : await copyMedia(temporaryDir, data.mediaItems);
    if (previewPath) await mergeGeneratedDirectory(temporaryDir, outputDir);
    else await replaceGeneratedDirectory(temporaryDir, outputDir);
    return {
      siteId,
      outputDir,
      files: moveResultPaths(temporaryFiles, temporaryDir, outputDir),
      mediaFiles: moveResultPaths(temporaryMediaFiles, temporaryDir, outputDir),
      mirrorWarnings: [...mirrorStates.values()].flatMap((state) => state.warnings),
      generatedAt: homeContext.generatedAt,
    };
  } catch (error) {
    await fs.rm(temporaryDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function buildContentPage(contentId, { allowDraft = false } = {}) {
  const content = await repositories.contents.get(contentId);
  if (!content) throw new TypeError('内容不存在');
  if (!allowDraft && content.status !== 'published') throw new TypeError('仅已发布内容可生成静态页');
  const templateSet = await getSiteAndTemplates(content.siteId);
  const outputDir = resolveOutputDir(templateSet.site);
  const context = await createContext(templateSet.site, { content, prefix: '../' });
  const mirrorState = createMirrorAssetState(outputDir, {
    siteId: templateSet.site.id,
    legacyOutputDir: outputDir,
    allowExpiredTls: content.allowExpiredTls === true || content.allowExpiredTls === 1,
    authorizedOrigin: content.sourceUrl ? new URL(content.sourceUrl).origin : '',
  });
  let html = renderContentPage(context.content, templateSet.contentTemplate, context);
  if (context.content?.renderMode === 'mirror' && String(context.content.sourceSnapshotHtml || '').trim()) {
    const homepageMirrorContent = findHomepageMirrorContent(context.contents)
      || context.contents.find((item) => (
        Number(item.id) === Number(templateSet.homeMirrorContentId)
        && item.renderMode === 'mirror'
        && String(item.sourceSnapshotHtml || '').trim()
      ))
      || null;
    const mirrorTopFallbacks = mirrorTopFallbackHtmls(
      homepageMirrorContent?.sourceSnapshotHtml,
      context.contents,
    );
    html = restoreMirrorTopHtml(html, mirrorTopFallbacks);
    html = await prepareMirrorHtml(html, {
      outputDir,
      content: context.content,
      prefix: '../',
      state: mirrorState,
      mediaItems: context.mediaItems,
      categories: context.categories,
      contents: context.contents,
      linkLabelRules: context.linkLabelRules,
      homeContentId: templateSet.homeMirrorContentId,
    });
  }
  const file = await writeHtml(
    outputDir,
    path.join('contents', contentFileName(content)),
    html,
  );
  const mediaFiles = await copyMedia(outputDir, context.mediaItems);
  return {
    siteId: content.siteId,
    contentId,
    outputDir,
    file,
    mediaFiles,
    mirrorWarnings: mirrorState.warnings,
    generatedAt: context.generatedAt,
  };
}

async function generateContent(contentId) {
  return buildContentPage(contentId, { allowDraft: false });
}

async function generateContentPreview(contentId) {
  return buildContentPage(contentId, { allowDraft: true });
}

module.exports = {
  generateSite,
  generateContent,
  generateContentPreview,
  resolveOutputDir,
  contentFileName,
  createContext,
  FALLBACK_HOME_TEMPLATE,
  FALLBACK_CONTENT_TEMPLATE,
  FALLBACK_CATEGORY_TEMPLATE,
  MIRROR_SNAPSHOT_MARKER,
  renderHomePage,
  renderContentPage,
  restoreMirrorTopHtml,
  injectCommerceCategoryFlyout,
  annotateCommercePreviewTargets,
};
