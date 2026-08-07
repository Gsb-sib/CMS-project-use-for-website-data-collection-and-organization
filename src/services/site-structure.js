const cheerio = require('cheerio');
const slugify = require('slugify');
const { fetchHtml, safeFetch } = require('./fetcher');

const COMMERCE_PRODUCT_CONTENT_KEY = 'commerce-products/product-info';

function clean(value) {
  return String(value || '').trim();
}

function readableText(value) {
  return clean(value).replace(/\s+/g, ' ');
}

function makeSlug(value, fallback = 'item') {
  return slugify(clean(value), { lower: true, strict: true, locale: 'zh' }) || fallback;
}

function sameOriginUrl(baseUrl, href) {
  const text = clean(href).replace(/^\/{3,}/, '/');
  if (!text || (text.startsWith('#') && !text.startsWith('#/'))) return null;
  if (/^(?:javascript|mailto|tel|data):/i.test(text)) return null;
  try {
    let url = new URL(text, baseUrl);
    const base = new URL(baseUrl);
    if (url.origin === base.origin && url.pathname === '/' && /^#\//.test(url.hash)) {
      url = new URL(url.hash.slice(1), base);
    }
    if (url.origin !== base.origin) return null;
    url.pathname = normalizeCrawlPath(url.pathname);
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function normalizeCrawlPath(pathname) {
  const normalized = normalizePathname(pathname);
  const keepTrailingSlash = normalized.length > 1 && normalized.endsWith('/');
  const segments = normalized
    .split('/')
    .filter(Boolean);
  const compacted = [];
  for (const segment of segments) {
    if (compacted.at(-1) === segment) continue;
    compacted.push(segment);
  }
  const result = `/${compacted.join('/')}`;
  return keepTrailingSlash && result !== '/' ? `${result}/` : result;
}

function normalizePathname(pathname) {
  const raw = String(pathname || '/');
  const normalized = raw.startsWith('/') ? raw : `/${raw}`;
  return normalized.replace(/\/{2,}/g, '/');
}

function isCategoryLikePath(pathname) {
  const path = normalizePathname(pathname).toLowerCase();
  return path === '/'
    || path.endsWith('/')
    || /\/index\.(?:html?|php)$/i.test(path);
}

function isDateArchiveDocumentPath(pathname) {
  const segments = pathSegments(pathname).map((segment) => segment.toLowerCase());
  if (segments.length < 3) return false;
  const [year, month, dayOrId] = segments.slice(-3);
  return /^(?:19|20)\d{2}$/.test(year)
    && /^(?:0?[1-9]|1[0-2])$/.test(month)
    && /^[a-z0-9-]{2,}$/.test(dayOrId)
    && !/^page$/i.test(dayOrId);
}

function pathSegments(pathname) {
  const path = normalizePathname(pathname)
    .replace(/\/index\.(?:html?|php)$/i, '/')
    .replace(/\/+$/, '');
  if (!path || path === '/') return [];
  return path.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
}

function categoryKeyFromPath(pathname, { categoryLike = false } = {}) {
  const segments = pathSegments(pathname);
  if (!segments.length) return [];
  if (categoryLike) return segments;
  return segments.slice(0, -1);
}

function humanizeSegment(segment) {
  return clean(segment).replace(/[-_]+/g, ' ').trim() || '栏目';
}

function isBadCategoryLabel(label) {
  const text = readableText(label);
  if (!text) return true;
  if (text.length > 30) return true;
  if (/^(?:首页|主页|home)$/i.test(text)) return true;
  if (/^[\d._-]+$/.test(text)) return true;
  if (/^\d{1,4}\s*(?:年|月|日|\/|-|\.)?\s*\d{0,2}\s*(?:月|日)?$/.test(text)) return true;
  if (/^\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?$/.test(text)) return true;
  if (/[。！？!?]{1,}$/.test(text)) return true;
  return false;
}

function isBadPathSegment(segment) {
  const text = clean(segment);
  if (!text) return true;
  if (/^[\d._-]+$/.test(text)) return true;
  if (/^\d{4}$/.test(text) || /^\d{1,2}$/.test(text)) return true;
  if (/^(?:html?|php|aspx?)$/i.test(text)) return true;
  return false;
}

function isSiteNameCandidate(value) {
  const text = readableText(value);
  if (text.length < 2 || text.length > 80) return false;
  if (/^(?:home|index|default|login|logout|sign\s*in|sign\s*out|register|search|menu|\u9996\u9875|\u767b\u5f55|\u9000\u51fa|\u6ce8\u518c|\u641c\u7d22|\u83dc\u5355|\u65e0\u969c\u788d)$/iu.test(text)) return false;
  return !/^[\s\-_|,.:/]+$/u.test(text);
}

function extractSiteName(html, baseUrl) {
  const $ = cheerio.load(html);
  const logoText = readableText(
    $('[class*="logo"], [id*="logo"], .brand, #brand, header h1').first().text()
    || $('[class*="logo"] img[alt], header img[alt]').first().attr('alt'),
  );
  const hostname = new URL(baseUrl).hostname.replace(/^www\./i, '');
  const candidates = [
    $('meta[property="og:site_name"]').attr('content'),
    $('meta[name="application-name"]').attr('content'),
    $('title').first().text(),
    logoText,
  ].map(readableText).filter(Boolean);
  const rawName = candidates.find(isSiteNameCandidate) || hostname;
  return rawName
    .replace(/\s*[-_|,，].*$/u, '')
    .replace(/\s*(首页|官方网站|官网)$/u, '')
    .trim() || hostname;
}

function extractAnchorText(anchor) {
  return readableText(anchor.text() || anchor.attr('title') || anchor.find('img[alt]').first().attr('alt'));
}

function isPaginationText(value) {
  const text = readableText(value).toLowerCase();
  return /^(?:下一页|下页|后一页|后页|更多|加载更多|next|older|more|›|»|>)$/iu.test(text)
    || /(?:下一页|加载更多|next page|older posts)/iu.test(text);
}

function isPaginationPath(pathname, currentPathname = '') {
  const path = normalizePathname(pathname).toLowerCase();
  const current = normalizePathname(currentPathname || '').toLowerCase().replace(/\/+$/, '');
  if (/\/page\/\d+\/?$/i.test(path)) return !current || path.startsWith(`${current}/page/`);
  if (/\/p\/\d+\/?$/i.test(path)) return !current || path.startsWith(`${current}/p/`);
  return false;
}

function isPaginationUrl(url, currentUrl) {
  try {
    const candidate = new URL(url);
    const current = new URL(currentUrl);
    if (candidate.origin !== current.origin) return false;
    if (isPaginationPath(candidate.pathname, current.pathname)) return true;
    if (normalizePathname(candidate.pathname) !== normalizePathname(current.pathname)) return false;
    return ['page', 'paged', 'pagenum', 'pageNum'].some((key) => {
      const value = candidate.searchParams.get(key);
      return value && /^\d+$/.test(value) && Number(value) > 1;
    });
  } catch {
    return false;
  }
}

function isProductDetailPath(pathname) {
  return /^\/(?:productDetail|goodsDetail|item|product|goods)\/[^/?#]+\/?$/i.test(normalizePathname(pathname));
}

function isProductDetailUrl(url) {
  try {
    const parsed = new URL(url);
    const path = normalizePathname(parsed.pathname);
    if (isProductDetailPath(path)) return true;
    if (!/(?:detail|product|goods|item)/i.test(path)) return false;
    return ['productId', 'goodsId', 'itemId', 'skuId', 'id'].some((key) => {
      const value = parsed.searchParams.get(key);
      return value && /^[\w-]{2,}$/.test(value);
    });
  } catch {
    return false;
  }
}

function isProductListPath(pathname) {
  return /^\/(?:shopProducts|productList|goodsList|searchGoods)\/?$/i.test(normalizePathname(pathname));
}

function productIdFromPath(pathname) {
  const match = /\/(?:productDetail|goodsDetail|item|product|goods)\/([^/?#]+)/i.exec(normalizePathname(pathname));
  return match?.[1] || '';
}

function rjmartCategoryKeyDepth(key) {
  return String(key || '').split('/').filter(Boolean).length;
}

function collectRjmartCategoryIdValues(product) {
  const values = [];
  const seen = new Set();
  const add = (value) => {
    if (Array.isArray(value)) {
      value.forEach(add);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (/category/i.test(key)) add(child);
        else if (/^(?:id|value)$/i.test(key)) add(child);
      }
      return;
    }
    const text = String(value ?? '').trim();
    if (!text || !/^\d+$/.test(text) || seen.has(text)) return;
    seen.add(text);
    values.push(text);
  };

  const preferredKeys = [
    'thirdCategoryId',
    'leafCategoryId',
    'categoryId',
    'category_id',
    'secondCategoryId',
    'firstCategoryId',
    'categoryIds',
    'categoryIdList',
    'categoryPath',
  ];
  for (const key of preferredKeys) add(product?.[key]);

  for (const [key, value] of Object.entries(product || {})) {
    if (/(?:category|cati)(?:_?id|_?ids|_?path)?/i.test(key)) add(value);
  }
  return values;
}

function resolveRjmartProductCategories(product, categoryById, categoryByKey, fallbackCategory = null) {
  const resolved = new Map();
  const addWithParents = (category) => {
    let current = category;
    while (current && !resolved.has(current.key)) {
      resolved.set(current.key, current);
      current = current.parentKey ? categoryByKey.get(current.parentKey) : null;
    }
  };

  for (const id of collectRjmartCategoryIdValues(product)) {
    const category = categoryById.get(id);
    if (category) addWithParents(category);
  }
  if (!resolved.size && fallbackCategory) addWithParents(fallbackCategory);
  return [...resolved.values()].sort(
    (left, right) => right.depth - left.depth || left.key.localeCompare(right.key),
  );
}

function createRjmartCategorySource(categories) {
  const ordered = [...new Map((categories || []).map((category) => [category.key, category])).values()]
    .sort((left, right) => left.depth - right.depth || left.key.localeCompare(right.key));
  return {
    keys: ordered.map((category) => category.key),
    names: ordered.map((category) => category.name).filter(Boolean),
    path: ordered.map((category) => category.name).filter(Boolean).join(' / '),
  };
}

function interleaveRjmartLeafCategories(categories) {
  const groups = new Map();
  for (const category of categories) {
    const groupKey = category.parentKey || 'root';
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(category);
  }
  const queues = [...groups.values()];
  const ordered = [];
  let moved = true;
  while (moved) {
    moved = false;
    for (const queue of queues) {
      const category = queue.shift();
      if (!category) continue;
      ordered.push(category);
      moved = true;
    }
  }
  return ordered;
}

function chunkRjmartCategories(categories, size = 40) {
  const chunks = [];
  for (let index = 0; index < categories.length; index += size) {
    chunks.push(categories.slice(index, index + size));
  }
  return chunks;
}

function deepestRjmartPageCategoryKey(page) {
  const keys = [
    ...(Array.isArray(page?.sourceCategoryKeys) ? page.sourceCategoryKeys : []),
    ...(Array.isArray(page?.categoryKeys) ? page.categoryKeys : []),
    page?.categoryKey,
  ]
    .map((key) => String(key || '').trim())
    .filter((key) => key && key !== 'commerce-products' && key !== COMMERCE_PRODUCT_CONTENT_KEY);
  return [...new Set(keys)].sort(
    (left, right) => rjmartCategoryKeyDepth(right) - rjmartCategoryKeyDepth(left)
      || left.localeCompare(right),
  )[0] || '';
}

function orderRjmartProductPages(pages) {
  const categoryQueues = new Map();
  const uncategorized = [];
  for (const page of pages) {
    const categoryKey = deepestRjmartPageCategoryKey(page);
    if (!categoryKey) {
      uncategorized.push(page);
      continue;
    }
    if (!categoryQueues.has(categoryKey)) categoryQueues.set(categoryKey, []);
    categoryQueues.get(categoryKey).push(page);
  }

  const ordered = [];
  const seen = new Set();
  const queues = [...categoryQueues.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, queue]) => queue);
  let moved = true;
  while (moved) {
    moved = false;
    for (const queue of queues) {
      const page = queue.shift();
      if (!page || seen.has(page.url)) continue;
      seen.add(page.url);
      ordered.push(page);
      moved = true;
    }
  }
  for (const page of uncategorized) {
    if (seen.has(page.url)) continue;
    seen.add(page.url);
    ordered.push(page);
  }
  return ordered;
}

function isShopPath(pathname) {
  return /^\/(?:shop|store|brand|seller|supplier)(?:\/[^/?#]+)?\/?$/i.test(normalizePathname(pathname));
}

function isCommercePlatformPath(pathname) {
  const path = normalizePathname(pathname).toLowerCase();
  return /\/(?:help|helpcenter|helpproblems|about|bidlist|settleapply|merchantsdeal|signup|login|register)\b/i.test(path);
}

function isCommerceTopicPath(pathname) {
  const path = normalizePathname(pathname).toLowerCase();
  return /\/(?:special|promotion|discount|activity|topic|search|academic|tools?)\b/i.test(path);
}

const COMMON_COMMERCE_CATEGORY_NAMES = [
  '实验耗材',
  '生物试剂',
  '化学试剂',
  '科研服务',
  '仪器设备',
  '工业品',
  '元器件',
  '农资类',
  '图书类',
  '办公用品',
  '后勤物资',
  '实验用动物',
];

function detectCommerceSignals(html) {
  const source = String(html || '');
  if (!source) return { score: 0, confidence: 'none', reasons: [] };
  const productLinks = (source.match(/href=["'][^"']*\/(?:productDetail|goodsDetail|item|product|goods)\//gi) || []).length;
  const shopLinks = (source.match(/href=["'][^"']*\/(?:shop|store|brand|seller|supplier)(?:\/|\?|["'])/gi) || []).length;
  const productLists = (source.match(/(?:shopProducts|productList|goodsList|searchGoods|categoryId|catiName|subCatiName)/gi) || []).length;
  const textSignals = (source.match(/(?:购物车|商品|价格|销量|品牌|货号|商家|供应商|协议价|加入购物车|shopProducts|productDetail)/g) || []).length;
  const categorySignals = COMMON_COMMERCE_CATEGORY_NAMES.filter((name) => source.includes(name)).length;
  let score = 0;
  score += Math.min(productLinks, 8) * 3;
  score += Math.min(shopLinks, 8) * 2;
  score += Math.min(productLists, 8) * 2;
  score += Math.min(textSignals, 12);
  score += Math.min(categorySignals, 8) * 3;
  const reasons = [];
  if (productLinks) reasons.push(`product-links:${productLinks}`);
  if (shopLinks) reasons.push(`shop-links:${shopLinks}`);
  if (productLists) reasons.push(`product-lists:${productLists}`);
  if (textSignals) reasons.push(`commerce-text:${textSignals}`);
  if (categorySignals) reasons.push(`known-categories:${categorySignals}`);
  const confidence = score >= 18 ? 'high' : score >= 10 ? 'medium' : score >= 5 ? 'low' : 'none';
  return { score, confidence, reasons };
}

function looksLikeCommerceHtml(html) {
  const source = String(html || '');
  if (!source) return false;
  const productLinks = (source.match(/href=["'][^"']*\/(?:productDetail|goodsDetail|item|product|goods)\//gi) || []).length;
  const shopSignals = (source.match(/(?:shopProducts|购物车|商品|价格|销量|品牌|货号|商家|供应商|协议价|加入购物车)/g) || []).length;
  return productLinks >= 3 || (productLinks >= 1 && shopSignals >= 4);
}

function commerceCategoryKey(parts) {
  return ['commerce-products', ...parts.map((part) => makeSlug(part, 'category')).filter(Boolean)].join('/');
}

function looksLikeCommerceHtml(html) {
  const detection = detectCommerceSignals(html);
  return detection.confidence === 'high'
    || (detection.confidence === 'medium' && detection.score >= 12);
}

function ensureCommerceRootCategories(categoryMap, baseUrl) {
  const roots = [
    ['commerce-products', '商品中心', 'products'],
    ['commerce-shops', '品牌商家', 'shops'],
    ['commerce-platform', '平台服务', 'platform'],
    ['commerce-topics', '专题推荐', 'topics'],
  ];
  for (const [key, name, slug] of roots) {
    if (!categoryMap.has(key)) {
      categoryMap.set(key, {
        key,
        name,
        slug,
        parentKey: null,
        depth: 0,
        url: baseUrl,
      });
    }
  }
}

function ensureCommerceProductContentCategory(categoryMap, baseUrl) {
  if (!categoryMap.has(COMMERCE_PRODUCT_CONTENT_KEY)) {
    categoryMap.set(COMMERCE_PRODUCT_CONTENT_KEY, {
      key: COMMERCE_PRODUCT_CONTENT_KEY,
      name: '商品信息',
      slug: 'product-info',
      parentKey: 'commerce-products',
      depth: 1,
      url: baseUrl,
    });
  }
}

function extractCommerceHomeCategories(html, baseUrl, categoryMap) {
  const source = String(html || '');
  for (const name of COMMON_COMMERCE_CATEGORY_NAMES) {
    if (!source.includes(name)) continue;
    const key = commerceCategoryKey([name]);
    if (!categoryMap.has(key)) {
      categoryMap.set(key, {
        key,
        name,
        slug: makeSlug(name, 'product-category'),
        parentKey: 'commerce-products',
        depth: 1,
        url: baseUrl,
      });
    }
  }
}

function addCommerceCategoriesFromUrl(url, categoryMap) {
  const parsed = new URL(url);
  const catiName = readableText(parsed.searchParams.get('catiName') || '');
  const subCatiName = readableText(parsed.searchParams.get('subCatiName') || '');
  const names = [catiName, subCatiName].filter((item) => !isBadCategoryLabel(item));
  if (!names.length) return 'commerce-products';
  let parentKey = 'commerce-products';
  names.forEach((name, index) => {
    const key = commerceCategoryKey(names.slice(0, index + 1));
    if (!categoryMap.has(key)) {
      categoryMap.set(key, {
        key,
        name,
        slug: makeSlug(name, `product-category-${index + 1}`),
        parentKey,
        depth: index + 1,
        url,
      });
    }
    parentKey = key;
  });
  return parentKey;
}

function extractCommerceBreadcrumbCategories(html, categoryMap) {
  const $ = cheerio.load(html);
  const labels = [];
  const containers = $('[class*="detail-top-nav"], [class*="breadcrumb"], [class*="crumb"], [class*="new-shop-title-nav"]');
  containers.each((_, element) => {
    const text = readableText($(element).text());
    const parts = text.split(/[/>]/).map(readableText).filter(Boolean);
    for (const part of parts) {
      if (/^(?:首页|商品详情|详情|全部商品)$/u.test(part)) continue;
      if (!isBadCategoryLabel(part) && !labels.includes(part)) labels.push(part);
    }
  });
  if (!labels.length) return '';
  let parentKey = 'commerce-products';
  labels.slice(0, 4).forEach((label, index) => {
    const key = commerceCategoryKey(labels.slice(0, index + 1));
    if (!categoryMap.has(key)) {
      categoryMap.set(key, {
        key,
        name: label,
        slug: makeSlug(label, `product-category-${index + 1}`),
        parentKey,
        depth: index + 1,
      });
    }
    parentKey = key;
  });
  return parentKey;
}

function isRjmartCommerceSite(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === 'rjmart.cn' || hostname.endsWith('.rjmart.cn');
  } catch {
    return false;
  }
}

function rjmartSimpleEncode(value) {
  const text = String(value || '');
  if (!text) return 0;
  let result = 0;
  for (let index = 0; index < text.length; index += 1) {
    result = (31 * result + text.charCodeAt(index)) | 0;
  }
  return result;
}

function createRjmartSignature(body, userFlag, webdriver = 1) {
  const now = Date.now();
  const parts = [
    'x231',
    rjmartSimpleEncode(String(now)),
    `0${now}`,
    rjmartSimpleEncode(body),
    0,
    userFlag || '',
    webdriver ? 1 : 0,
  ].map(String);
  const raw = parts.join('.');
  return `${raw}.${raw.length}`;
}

function rjmartCategoryKeyFromItems(items) {
  return [
    'commerce-products',
    ...items.map((item) => `${makeSlug(item.name, 'category')}-${item.id}`),
  ].join('/');
}

function flattenRjmartCategoryTree(nodes, parentItems = [], parentKey = 'commerce-products', rows = []) {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const name = readableText(node?.name || '');
    const id = node?.id;
    if (!name || id === undefined || id === null) continue;
    const currentItem = { id: String(id), name };
    const items = [...parentItems, currentItem];
    const key = rjmartCategoryKeyFromItems(items);
    rows.push({
      id: String(id),
      name,
      names: items.map((item) => item.name),
      key,
      parentKey,
      depth: items.length,
      leaf: !Array.isArray(node.subList) || node.subList.length === 0,
    });
    flattenRjmartCategoryTree(node.subList, items, key, rows);
  }
  return rows;
}

async function fetchRjmartJson(pathname, body, headers = {}) {
  const requestBody = typeof body === 'string' ? body : JSON.stringify(body || {});
  const response = await safeFetch(`https://gateway.rjmart.cn${pathname}`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      origin: 'https://www.rjmart.cn',
      referer: 'https://www.rjmart.cn/',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36',
      ...headers,
    },
    body: requestBody,
    accept: 'application/json, text/plain, */*',
    maxBytes: 8 * 1024 * 1024,
    timeoutMs: 20_000,
  });
  return JSON.parse(response.buffer.toString('utf8'));
}

function findRjmartProducts(value, products = []) {
  if (!value || typeof value !== 'object') return products;
  if (Array.isArray(value)) {
    for (const item of value) findRjmartProducts(item, products);
    return products;
  }
  const keys = Object.keys(value);
  const hasProductId = ['id', 'productId', 'skuId', 'goodsId'].some((key) => /^[1-9]\d{5,}$/.test(String(value[key] || '')));
  const hasProductName = keys.some((key) => /^(?:name|productName|goodsName)$/i.test(key) && readableText(value[key]).length > 1);
  if (hasProductId && hasProductName) products.push(value);
  for (const child of Object.values(value)) findRjmartProducts(child, products);
  return products;
}

function extractRjmartProductHint(product, baseUrl) {
  const hint = {
    title: '',
    brand: '',
    sku: '',
    price: '',
    stock: '',
    sales: '',
    supplier: '',
    unit: '',
    delivery: '',
    payment: '',
    images: [],
    specs: [],
  };
  const imageSeen = new Set();
  const specSeen = new Set();
  const scalar = (value) => readableText(value);
  const addImage = (value) => {
    const raw = scalar(value);
    if (!raw || !/(?:https?:\/\/|\/)/i.test(raw)) return;
    try {
      const url = new URL(raw, baseUrl);
      if (!['http:', 'https:'].includes(url.protocol) || imageSeen.has(url.href)) return;
      imageSeen.add(url.href);
      hint.images.push({ url: url.href, alt: hint.title });
    } catch {}
  };
  const assign = (key, value) => {
    const text = scalar(value);
    if (!text) return;
    if (!hint[key]) hint[key] = text;
  };
  const visit = (value, depth = 0) => {
    if (!value || depth > 5) return;
    if (Array.isArray(value)) {
      value.slice(0, 100).forEach((item) => visit(item, depth + 1));
      return;
    }
    if (typeof value !== 'object') return;
    for (const [rawKey, child] of Object.entries(value)) {
      const key = String(rawKey).toLowerCase();
      if (typeof child === 'string' || typeof child === 'number') {
        if (/(?:^|_)(?:name|productname|goodsname|title)(?:$|_)/i.test(key)) assign('title', child);
        else if (/(?:brand|manufacturer|factory)/i.test(key)) assign('brand', child);
        else if (/(?:sku|goodsno|productno|itemno|materialno|articleno|code)/i.test(key)) assign('sku', child);
        else if (/(?:price|amount|saleprice|marketprice)/i.test(key)) assign('price', child);
        else if (/(?:stock|inventory|store|quantity|remain)/i.test(key)) assign('stock', child);
        else if (/(?:sale|sold|volume|buycount)/i.test(key)) assign('sales', child);
        else if (/(?:supplier|merchant|shopname|company)/i.test(key)) assign('supplier', child);
        else if (/(?:unit|specunit)/i.test(key)) assign('unit', child);
        else if (/(?:delivery|arrival|leadtime)/i.test(key)) assign('delivery', child);
        else if (/(?:payment|paytype)/i.test(key)) assign('payment', child);
        if (/(?:image|img|pic|picture|thumb|cover|fileurl|mainimage)/i.test(key)) addImage(child);
        if (/(?:spec|model|package|pack|concentration|purity|size|description|remark|detail)/i.test(key)) {
          const label = readableText(rawKey);
          const text = scalar(child);
          const specKey = `${label}\0${text}`;
          if (label && text && !specSeen.has(specKey)) {
            specSeen.add(specKey);
            hint.specs.push({ label, value: text });
          }
        }
      }
      visit(child, depth + 1);
    }
  };
  visit(product);
  return hint;
}

async function initRjmartSearchProfile(baseUrl, category, errors) {
  let playwright;
  try {
    const localModule = require.resolve('playwright-core', { paths: [process.cwd()] });
    playwright = require(localModule);
  } catch (error) {
    errors.push({
      url: baseUrl,
      stage: 'commerce-api',
      code: 'PLAYWRIGHT_MISSING',
      message: `Rjmart product API discovery requires playwright-core: ${error.message}`,
    });
    return null;
  }
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.BROWSER_EXECUTABLE_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'],
  });
  const page = await browser.newPage({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36',
  });
  try {
    const target = new URL('/searchProduct', baseUrl);
    target.searchParams.set('catId', category.id);
    target.searchParams.set('key', category.name);
    const responsePromise = page.waitForResponse(
      (response) => response.url().includes('/store/athena/search/main'),
      { timeout: 25_000 },
    );
    let requestHeaders = null;
    let requestBody = null;
    page.on('request', (request) => {
      if (!request.url().includes('/store/athena/search/main')) return;
      requestHeaders = request.headers();
      try {
        requestBody = JSON.parse(request.postData() || '{}');
      } catch {
        requestBody = null;
      }
    });
    await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const response = await responsePromise;
    const firstJson = JSON.parse(await response.text());
    const userFlag = await page.evaluate(() => window.felogApi?.user_flag || '').catch(() => '');
    const pageId = await page.evaluate(() => window.Uts?.currentRefreshId || Date.now()).catch(() => Date.now());
    return {
      firstCategoryId: category.id,
      firstJson,
      requestBody,
      requestHeaders,
      userFlag,
      pageId,
      pageUrl: target.href,
    };
  } catch (error) {
    errors.push({
      url: baseUrl,
      stage: 'commerce-api',
      code: 'RJMART_PROFILE_FAILED',
      message: error.message,
    });
    return null;
  } finally {
    await page.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function enrichRjmartCommerceStructure({ baseUrl, categoryMap, pageMap, maxPages, errors }) {
  let categoryJson;
  try {
    categoryJson = await fetchRjmartJson('/store/gaea/homepage/category/list', { orgId: '', platform: 2 });
  } catch (error) {
    errors.push({
      url: baseUrl,
      stage: 'commerce-api',
      code: String(error?.code || 'RJMART_CATEGORY_FAILED'),
      message: error.message,
    });
    return;
  }
  const categories = flattenRjmartCategoryTree(categoryJson.data);
  const categoryById = new Map(categories.map((category) => [category.id, category]));
  const categoryByKey = new Map(categories.map((category) => [category.key, category]));
  ensureCommerceProductContentCategory(categoryMap, baseUrl);
  for (const category of categories) {
    if (!categoryMap.has(category.key)) {
      categoryMap.set(category.key, {
        key: category.key,
        name: category.name,
        slug: makeSlug(category.name, `rjmart-category-${category.id}`),
        parentKey: category.parentKey,
        depth: category.depth,
        url: baseUrl,
      });
    }
  }
  const leafCategories = categories.filter((category) => category.leaf);
  if (!leafCategories.length) return;

  const profile = await initRjmartSearchProfile(baseUrl, leafCategories[0], errors);
  if (!profile?.requestBody || !profile?.requestHeaders) return;
  const seenProductIds = new Set(
    [...pageMap.keys()].map((item) => productIdFromPath(new URL(item).pathname)).filter(Boolean),
  );
  let added = 0;
  const maxProducts = Math.max(0, Math.min(Number(maxPages) || 0, 1000));
  const discoveryTarget = Math.max(
    maxProducts,
    Math.min(maxProducts * 4, 4000),
  );
  const pageSize = 20;
  let calls = 0;
  const orderedLeafCategories = interleaveRjmartLeafCategories(leafCategories);
  const categoryBatches = chunkRjmartCategories(orderedLeafCategories);
  const maxCalls = Math.max(1, Math.min(categoryBatches.length * 4, 240));

  function addProducts(json, fallbackCategory) {
    const products = findRjmartProducts(json);
    for (const product of products) {
      const id = String(product.id || product.productId || product.skuId || product.goodsId || '');
      if (!/^[1-9]\d{5,}$/.test(id)) continue;
      const productCategories = resolveRjmartProductCategories(
        product,
        categoryById,
        categoryByKey,
        fallbackCategory,
      );
      const productCategory = productCategories[0] || fallbackCategory;
      if (!productCategory) continue;
      const productCategoryKeys = productCategories.map((category) => category.key);
      const productUrl = new URL(`/productDetail/${encodeURIComponent(id)}`, baseUrl).href;
      const productHint = {
        ...extractRjmartProductHint(product, baseUrl),
        categorySource: createRjmartCategorySource(productCategories),
      };
      const existingPage = pageMap.get(productUrl);
      if (existingPage) {
        const mergedCategoryKeys = [
          ...(existingPage.categoryKeys || []),
          COMMERCE_PRODUCT_CONTENT_KEY,
        ];
        existingPage.categoryKeys = [...new Set(mergedCategoryKeys)];
        existingPage.categoryKey = COMMERCE_PRODUCT_CONTENT_KEY;
        existingPage.sourceCategoryKeys = [...new Set([
          ...(existingPage.sourceCategoryKeys || []),
          ...productCategoryKeys,
        ])];
        existingPage.productHint = {
          ...(existingPage.productHint || {}),
          ...productHint,
          images: [...new Map([
            ...((existingPage.productHint?.images || []).map((item) => [item.url, item])),
            ...(productHint.images || []).map((item) => [item.url, item]),
          ]).values()],
          specs: [...new Map([
            ...((existingPage.productHint?.specs || []).map((item) => [`${item.label}\0${item.value}`, item])),
            ...(productHint.specs || []).map((item) => [`${item.label}\0${item.value}`, item]),
          ]).values()],
        };
        continue;
      }
      if (seenProductIds.has(id)) continue;
      seenProductIds.add(id);
      pageMap.set(productUrl, {
        url: productUrl,
        categoryKey: COMMERCE_PRODUCT_CONTENT_KEY,
        categoryKeys: [COMMERCE_PRODUCT_CONTENT_KEY],
        sourceCategoryKeys: productCategoryKeys,
        isCategoryLike: false,
        isDocumentLike: true,
        titleHint: readableText(product.name || product.productName || product.goodsName || ''),
        productHint,
      });
      added += 1;
      if (added >= discoveryTarget) break;
    }
  }

  addProducts(profile.firstJson, leafCategories[0]);
  const batchStates = categoryBatches.map((categoriesInBatch) => ({
    categories: categoriesInBatch,
    pageNo: 1,
    totalPages: null,
  }));
  let progressed = true;
  while (progressed && added < discoveryTarget && calls < maxCalls) {
    progressed = false;
    for (const state of batchStates) {
      if (added >= discoveryTarget || calls >= maxCalls) break;
      if (state.totalPages && state.pageNo > state.totalPages) continue;
      const bodyObject = {
        ...profile.requestBody,
        key: '',
        categoryIds: state.categories.map((category) => category.id),
        pageNo: state.pageNo,
        pageSize,
      };
      const body = JSON.stringify(bodyObject);
      const headers = {
        ...profile.requestHeaders,
        rjk: createRjmartSignature(body, profile.userFlag, 1),
        'x-gateway-data': JSON.stringify({ pageUrl: profile.pageUrl, pageId: profile.pageId }),
        referer: 'https://www.rjmart.cn/',
      };
      try {
        const json = await fetchRjmartJson('/store/athena/search/main', body, headers);
        calls += 1;
        progressed = true;
        const total = Number(json?.total || json?.data?.total || 0);
        if (!state.totalPages && Number.isFinite(total) && total > 0) {
          state.totalPages = Math.max(1, Math.ceil(total / pageSize));
        }
        if (String(json?.code) === '406') {
          errors.push({
            url: baseUrl,
            stage: 'commerce-api',
            code: 'RJMART_BLOCKED',
            message: json.msg || 'Rjmart product API rejected the request.',
          });
          return;
        }
        addProducts(json, state.categories.length === 1 ? state.categories[0] : null);
      } catch (error) {
        calls += 1;
        progressed = true;
        errors.push({
          url: baseUrl,
          stage: 'commerce-api',
          code: String(error?.code || 'RJMART_SEARCH_FAILED'),
          message: error.message,
        });
      } finally {
        state.pageNo += 1;
      }
    }
  }
}

function extractAnchorCandidates(html, baseUrl) {
  const $ = cheerio.load(html);
  const anchors = [];
  const seenSourceUrls = new Set();

  function addCandidate(element, rawUrl, index, source = 'anchor') {
    const url = sameOriginUrl(baseUrl, rawUrl);
    if (!url) return;
    if (seenSourceUrls.has(url.href)) return;
    seenSourceUrls.add(url.href);
    const node = element ? $(element) : $();
    const text = extractAnchorText(node) || readableText(
      node.attr('data-title') || node.attr('aria-label') || node.find('[title], [alt]').first().attr('title')
        || node.find('[title], [alt]').first().attr('alt'),
    );
    const priority = node.closest('nav, [role="navigation"], header, aside, .nav, .navbar, .menu, .navigation').length ? 2 : 1;
    const paginationContext = node.closest('.pagination, .page-numbers, .nav-links, .pager, .pages, [class*="page"], [id*="page"]').length > 0;
    anchors.push({
      url: url.href,
      pathname: normalizePathname(url.pathname),
      text,
      priority,
      isProductDetail: isProductDetailUrl(url.href),
      isProductList: isProductListPath(url.pathname) || url.searchParams.has('categoryId') || url.searchParams.has('catiName'),
      isPagination: (paginationContext && /^\d+$/.test(text))
        || isPaginationText(text)
        || isPaginationUrl(url.href, baseUrl),
      order: index,
      source,
    });
  }

  function addBizdataCandidate(element, index) {
    const node = $(element);
    const raw = node.attr('bizdata');
    if (!raw) return;
    try {
      const data = JSON.parse(raw);
      const productId = data?.skuId || data?.productId || data?.goodsId || data?.itemId;
      const type = String(data?.type || '').trim();
      // 真实站点使用中文“商品”类型；Unicode 转义避免历史文件编码影响匹配。
      if (productId && /^(?:\u5546\u54c1|product|goods|item)$/iu.test(type)) {
        addCandidate(element, `/productDetail/${encodeURIComponent(String(productId))}`, index, 'bizdata');
        return;
      }
      if (!productId || !/^(?:商品|product|goods|item)$/iu.test(String(data?.type || '商品'))) return;
      addCandidate(element, `/productDetail/${encodeURIComponent(String(productId))}`, index, 'bizdata');
    } catch {
      // 非标准 bizdata 不能影响其它链接继续采集。
    }
  }

  $('a[href], [data-href], [data-url], [data-link], [data-product-url], [onclick]').each((index, element) => {
    const node = $(element);
    const raw = node.attr('href') || node.attr('data-href') || node.attr('data-url')
      || node.attr('data-link') || node.attr('data-product-url') || '';
    const onclick = node.attr('onclick') || '';
    const embedded = raw || onclick.match(/(?:location(?:\.href)?|window\.open)\s*\(\s*['"]([^'"]+)['"]/i)?.[1]
      || onclick.match(/['"]((?:#\/|\/)(?:product|goods|item|detail)[^'"]*)['"]/i)?.[1];
    addCandidate(element, embedded, index, raw ? 'dom-attribute' : 'onclick');
    addBizdataCandidate(element, index + 100_000);
  });

  // 部分电商卡片使用 bizdata 保存 SKU，由前端点击逻辑生成详情地址。
  $('[bizdata]').each((index, element) => addBizdataCandidate(element, index + 200_000));

  // 兼容商品链接只存在于 SSR 状态、接口响应或脚本 JSON 中的 SPA。
  // 部分电商卡片使用 bizdata 保存 SKU，由前端点击逻辑生成详情地址。
  $('[bizdata]').each((index, element) => addBizdataCandidate(element, index + 200_000));

  const embeddedPatterns = [
    /["']((?:https?:\/\/[^"'\\]+)?\/(?:productDetail|goodsDetail|product|goods|item)\/[^"'\\?#]+(?:\?[^"'\\]*)?)["']/gi,
    /["']((?:https?:\/\/[^"'\\]+)?\/(?:detail|product|goods)[^"'\\]*(?:\?(?:[^"'\\]*)(?:productId|goodsId|itemId|skuId|id)=\w+)[^"'\\]*)["']/gi,
  ];
  $('[bizdata]').each((index, element) => addBizdataCandidate(element, index + 300_000));
  const source = String(html || '');
  let embeddedIndex = anchors.length;
  for (const pattern of embeddedPatterns) {
    for (const match of source.matchAll(pattern)) {
      addCandidate(null, match[1], embeddedIndex, 'embedded-data');
      embeddedIndex += 1;
    }
  }
  const deduped = new Map();
  for (const anchor of anchors) {
    const existing = deduped.get(anchor.url);
    if (!existing || existing.priority < anchor.priority || (existing.text.length < anchor.text.length && anchor.text.length)) {
      deduped.set(anchor.url, anchor);
    }
  }
  return [...deduped.values()];
}

function isLikelyDocumentPath(pathname) {
  const path = normalizePathname(pathname).toLowerCase();
  if (path === '/') return false;
  if (/\.(?:css|js|json|xml|txt|pdf|zip|rar|7z|jpg|jpeg|png|gif|webp|svg|mp4|mov|avi|webm)$/i.test(path)) {
    return false;
  }
  if (isDateArchiveDocumentPath(path)) return true;
  if (isCategoryLikePath(path)) return false;
  return true;
}

function isNonHtmlAssetPath(pathname) {
  return /\.(?:css|js|json|xml|txt|pdf|zip|rar|7z|docx?|xlsx?|pptx?|jpg|jpeg|png|gif|webp|svg|mp4|mov|avi|webm|mp3|wav)$/i
    .test(normalizePathname(pathname).toLowerCase());
}

function extractNavigationCategories(html, baseUrl) {
  const $ = cheerio.load(html);
  const categories = [];
  const pathToKey = new Map();
  const usedKeys = new Set();
  const preferred = $('nav, [role="navigation"], .nav, .navbar, .menu, .navigation, #nav, #menu, .navview-root-wrapper, [class*="navview"]');
  const containers = preferred.length ? preferred : $('header');

  function addCategory({ name, url, parentKey = null, depth = 0, index = 0 }) {
    const label = readableText(name);
    if (isBadCategoryLabel(label)) return null;
    const path = normalizePathname(new URL(url).pathname);
    const baseKey = parentKey ? `${parentKey}/${makeSlug(label, `nav-${index}`)}` : makeSlug(label, `nav-${index}`);
    let key = baseKey;
    let suffix = 2;
    while (usedKeys.has(key)) {
      key = `${baseKey}-${suffix}`;
      suffix += 1;
    }
    usedKeys.add(key);
    const item = {
      key,
      name: label,
      slug: makeSlug(label, `category-${index + 1}`),
      parentKey,
      depth,
      url,
    };
    categories.push(item);
    if (path !== '/') pathToKey.set(path, key);
    return item;
  }

  containers.each((containerIndex, container) => {
    const root = $(container);
    const topItems = root.find('li').filter((_, li) => $(li).parentsUntil(root, 'li').length === 0);
    topItems.each((topIndex, li) => {
      const item = $(li);
      const topAnchor = item.children('a[href]').first().length
        ? item.children('a[href]').first()
        : item.find('> div a[href], > span a[href], > p a[href]').first();
      const topUrl = sameOriginUrl(baseUrl, topAnchor.attr('href'));
      const childItems = item.children('ul, ol').children('li').length
        ? item.children('ul, ol').children('li')
        : item.find('li').filter((_, child) => $(child).parentsUntil(item, 'li').length === 0);
      const childLinks = childItems.toArray()
        .map((child) => $(child).children('a[href]').first().length
          ? $(child).children('a[href]').first()
          : $(child).find('> div a[href], > span a[href], > p a[href]').first())
        .map((anchor) => ({
          anchor,
          url: sameOriginUrl(baseUrl, anchor.attr('href')),
        }))
        .filter((item) => item.url);
      const virtualTopUrl = topUrl || childLinks[0]?.url || null;
      if (!virtualTopUrl) return;
      const top = addCategory({
        name: extractAnchorText(topAnchor),
        url: virtualTopUrl.href,
        depth: 0,
        index: containerIndex * 100 + topIndex,
      });
      if (!top) return;

      childItems.each((childIndex, child) => {
        const childItem = $(child);
        const childAnchor = childItem.children('a[href]').first().length
          ? childItem.children('a[href]').first()
          : childItem.find('> div a[href], > span a[href], > p a[href]').first();
        const childUrl = sameOriginUrl(baseUrl, childAnchor.attr('href'));
        if (!childUrl) return;
        addCategory({
          name: extractAnchorText(childAnchor),
          url: childUrl.href,
          parentKey: top.key,
          depth: 1,
          index: containerIndex * 1000 + topIndex * 100 + childIndex,
        });
      });

      if (!childItems.length) {
        item.find('a[href]').slice(1).each((childIndex, childLink) => {
          const childAnchor = $(childLink);
          const childUrl = sameOriginUrl(baseUrl, childAnchor.attr('href'));
          if (!childUrl) return;
          addCategory({
            name: extractAnchorText(childAnchor),
            url: childUrl.href,
            parentKey: top.key,
            depth: 1,
            index: containerIndex * 1000 + topIndex * 100 + childIndex,
          });
        });
      }
    });
  });

  const hasVirtualMenu = containers.find('a[href="#"], a[href="javascript:;"]').length > 0;
  const hasReactMenu = preferred.filter('.navview-root-wrapper, [class*="navview"]').length > 0;
  if (categories.length < 2 && (hasVirtualMenu || hasReactMenu)) {
    const flatParents = new Map();
    const flatAnchors = containers.find('a[href]').toArray();
    for (const element of flatAnchors) {
      const anchor = $(element);
      const url = sameOriginUrl(baseUrl, anchor.attr('href'));
      if (!url) continue;
      const label = extractAnchorText(anchor);
      if (isBadCategoryLabel(label)) continue;
      const parentLi = anchor.parents('li').toArray().find((li) => (
        $(li).children('a[href="#"], a[href="javascript:;"]').length > 0
      ));
      if (parentLi) {
        const parentAnchor = $(parentLi).children('a[href="#"], a[href="javascript:;"]').first();
        const parentLabel = extractAnchorText(parentAnchor);
        if (!isBadCategoryLabel(parentLabel)) {
          let parent = flatParents.get(parentLabel);
          if (!parent) {
            parent = addCategory({
              name: parentLabel,
              url: baseUrl,
              depth: 0,
              index: 10_000 + flatParents.size,
            });
            if (parent) flatParents.set(parentLabel, parent);
          }
          if (parent) {
            addCategory({
              name: label,
              url: url.href,
              parentKey: parent.key,
              depth: 1,
              index: 11_000 + flatAnchors.indexOf(element),
            });
            continue;
          }
        }
      }
      addCategory({
        name: label,
        url: url.href,
        depth: 0,
        index: 12_000 + flatAnchors.indexOf(element),
      });
    }
  }

  const deduped = new Map();
  for (const category of categories) {
    const signature = `${category.parentKey || ''}|${category.name}|${category.url}`;
    if (!deduped.has(signature)) deduped.set(signature, category);
  }
  const dedupedCategories = [...deduped.values()];
  const validKeys = new Set(dedupedCategories.map((category) => category.key));
  const validCategories = dedupedCategories
    .filter((category) => !category.parentKey || validKeys.has(category.parentKey));
  const validPathToKey = new Map();
  for (const category of [...validCategories].sort((left, right) => left.depth - right.depth)) {
    const path = normalizePathname(new URL(category.url).pathname);
    if (path !== '/') validPathToKey.set(path, category.key);
  }

  return {
    categories: validCategories,
    pathToKey: validPathToKey,
  };
}

function categoryKeyForPath(pathname, pathToKey) {
  const path = normalizePathname(pathname);
  const matches = [...pathToKey.entries()]
    .filter(([categoryPath]) => path === categoryPath || path.startsWith(categoryPath.replace(/\/$/, '') + '/'))
    .sort((left, right) => right[0].length - left[0].length);
  return matches[0]?.[1] || '';
}

async function crawlSiteStructure({
  url,
  maxPages = 40,
  allowExpiredTls = false,
  crawlMode = 'auto',
  maxDurationMs = 180_000,
}) {
  const firstEntry = { url, categoryKey: '', titleHint: '', discover: true };
  const queue = [firstEntry];
  const queued = new Map([[url, firstEntry]]);
  const visited = new Set();
  const categoryMap = new Map();
  const pageMap = new Map();
  const navPathToKey = new Map();
  const errors = [];
  let hasNavigationCategories = false;
  let isCommerceSite = false;
  let commerceDetection = { score: 0, confidence: 'none', reasons: [] };
  const isRjmartSite = isRjmartCommerceSite(url);
  const requestedCrawlMode = ['auto', 'standard', 'commerce'].includes(String(crawlMode || 'auto'))
    ? String(crawlMode || 'auto')
    : 'auto';
  let siteName = '';

  function registerPathCategory(keySegments, label) {
    const segments = keySegments.filter((segment) => !isBadPathSegment(segment));
    if (!segments.length || isBadCategoryLabel(label || segments.at(-1))) return;
    for (let index = 0; index < segments.length; index += 1) {
      const key = segments.slice(0, index + 1).join('/');
      if (!categoryMap.has(key)) {
        const segment = segments[index];
        categoryMap.set(key, {
          key,
          name: index === segments.length - 1 && clean(label) ? clean(label) : humanizeSegment(segment),
          slug: makeSlug(segment, `category-${index + 1}`),
          parentKey: index > 0 ? segments.slice(0, index).join('/') : null,
          depth: index,
        });
      }
    }
  }

  const crawlBudget = Math.max(1, Math.min(Math.max(maxPages * 4, 160), 4000));
  const crawlStartedAt = Date.now();
  const crawlDeadline = crawlStartedAt + Math.max(30_000, Number(maxDurationMs) || 180_000);
  while (queue.length && visited.size < crawlBudget) {
    if (Date.now() >= crawlDeadline) {
      errors.push({
        url,
        stage: 'crawl',
        code: 'CRAWL_TIME_LIMIT',
        message: `站点结构采集达到时间上限，已保留已发现的 ${visited.size} 个页面。`,
      });
      break;
    }
    const current = queue.shift();
    const nextUrl = current?.url;
    if (!nextUrl || visited.has(nextUrl)) continue;
    queued.delete(nextUrl);
    visited.add(nextUrl);

    const nextPath = normalizePathname(new URL(nextUrl).pathname);
    if (nextUrl !== url && isNonHtmlAssetPath(nextPath)) continue;
    if (nextUrl !== url && isLikelyDocumentPath(nextPath) && current.discover !== true) {
      const categorySegments = categoryKeyFromPath(nextPath);
      pageMap.set(nextUrl, {
        url: nextUrl,
        categoryKey: current.categoryKey || (!hasNavigationCategories ? categorySegments.filter((segment) => !isBadPathSegment(segment)).join('/') : ''),
        categoryKeys: current.categoryKeys?.length
          ? [...new Set(current.categoryKeys)]
          : (current.categoryKey ? [current.categoryKey] : []),
        isCategoryLike: false,
        isDocumentLike: true,
        titleHint: clean(current.titleHint || ''),
      });
      continue;
    }

    let fetched;
    try {
      fetched = await fetchHtml(nextUrl, {
        allowExpiredTls,
        authorizedOrigin: new URL(url).origin,
        timeoutMs: nextUrl === url
          ? Math.min(25_000, Math.max(10_000, Number(process.env.CRAWL_ENTRY_TIMEOUT_MS) || 20_000))
          : Math.min(10_000, Number(process.env.CRAWL_PAGE_TIMEOUT_MS) || 10_000),
        renderDynamic: true,
      });
    } catch (error) {
      errors.push({
        url: nextUrl,
        stage: 'fetch',
        code: String(error?.code || 'FETCH_FAILED'),
        message: String(error?.message || error),
      });
      continue;
    }

    const currentUrl = fetched.url;
    if (!siteName) {
      siteName = extractSiteName(fetched.html, currentUrl);
      const navigation = extractNavigationCategories(fetched.html, currentUrl);
      for (const navCategory of navigation.categories) categoryMap.set(navCategory.key, navCategory);
      for (const [pathname, key] of navigation.pathToKey.entries()) navPathToKey.set(pathname, key);
      hasNavigationCategories = navigation.categories.length > 0;
      commerceDetection = detectCommerceSignals(fetched.html);
      isCommerceSite = requestedCrawlMode === 'commerce'
        || (requestedCrawlMode === 'auto' && looksLikeCommerceHtml(fetched.html));
      if (isCommerceSite && !categoryMap.has('commerce-products')) {
        categoryMap.set('commerce-products', {
          key: 'commerce-products',
          name: '商品展示',
          slug: 'products',
          parentKey: null,
          depth: 0,
          url: currentUrl,
        });
      }
      if (isCommerceSite) {
        ensureCommerceRootCategories(categoryMap, currentUrl);
        ensureCommerceProductContentCategory(categoryMap, currentUrl);
      }
      if (isCommerceSite && !isRjmartSite) {
        extractCommerceHomeCategories(fetched.html, currentUrl, categoryMap);
      }
    }

    const currentPath = normalizePathname(new URL(currentUrl).pathname);
    const currentSegments = pathSegments(currentPath);
    const currentIsCommerceContent = isCommerceSite
      && (isProductDetailUrl(currentUrl) || isShopPath(currentPath)
        || isCommercePlatformPath(currentPath) || isCommerceTopicPath(currentPath));
    const currentLooksLikeCategory = isCategoryLikePath(currentPath)
      || (!currentIsCommerceContent && current.discover === true
        && currentUrl !== url && isLikelyDocumentPath(currentPath));
    const categorySegments = categoryKeyFromPath(currentPath, {
      categoryLike: currentLooksLikeCategory,
    });
    const links = extractAnchorCandidates(fetched.html, currentUrl);
    const navCategoryKey = categoryKeyForPath(currentPath, navPathToKey);
    const pathCategoryKey = !hasNavigationCategories
      ? categorySegments.filter((segment) => !isBadPathSegment(segment)).join('/')
      : '';
    // 普通网站没有可靠导航映射时，优先使用当前 URL 的完整路径，避免
    // 队列从一级栏目继承的 categoryKey 覆盖二级/三级栏目归类。
    let pageCategoryKey = navCategoryKey
      || (current.isPagination ? current.categoryKey : null)
      || (!hasNavigationCategories ? pathCategoryKey : current.categoryKey)
      || current.categoryKey
      || pathCategoryKey;
    if (isCommerceSite && isProductListPath(currentPath)) {
      pageCategoryKey = addCommerceCategoriesFromUrl(currentUrl, categoryMap) || pageCategoryKey;
    }
    if (isCommerceSite && isProductDetailUrl(currentUrl)) {
      pageCategoryKey = extractCommerceBreadcrumbCategories(fetched.html, categoryMap)
        || pageCategoryKey
        || 'commerce-products';
    }
    if (isCommerceSite && isShopPath(currentPath)) pageCategoryKey = 'commerce-shops';
    if (isCommerceSite && isCommercePlatformPath(currentPath)) pageCategoryKey = 'commerce-platform';
    if (isCommerceSite && isCommerceTopicPath(currentPath)) pageCategoryKey = 'commerce-topics';

    if (!hasNavigationCategories && categorySegments.length && current.isPagination !== true) {
      const title = clean(links.find((item) => item.pathname === currentPath)?.text || '')
        || humanizeSegment(categorySegments.at(-1));
      registerPathCategory(categorySegments, title);
    }

    if (currentSegments.length || currentPath === '/') {
      const isCategoryLike = currentLooksLikeCategory;
      const isProductDetailPage = isCommerceSite && isProductDetailUrl(currentUrl);
      const categoryKey = isProductDetailPage ? COMMERCE_PRODUCT_CONTENT_KEY : pageCategoryKey;
      pageMap.set(currentUrl, {
        url: currentUrl,
        categoryKey,
        categoryKeys: isProductDetailPage
          ? [COMMERCE_PRODUCT_CONTENT_KEY]
          : (current.categoryKeys?.length
            ? [...new Set([...current.categoryKeys, categoryKey].filter(Boolean))]
            : (categoryKey ? [categoryKey] : [])),
        sourceCategoryKeys: isProductDetailPage
          ? [...new Set([...(current.sourceCategoryKeys || []), pageCategoryKey].filter(Boolean))]
          : (current.sourceCategoryKeys || []),
        isCategoryLike: isProductDetailPage ? false : isCategoryLike,
        isDocumentLike: isLikelyDocumentPath(currentPath),
        titleHint: clean(links.find((item) => item.pathname === currentPath)?.text || ''),
      });
    }

    const orderedLinks = [...links].sort((left, right) => {
      const leftCategory = isCategoryLikePath(left.pathname) ? 1 : 0;
      const rightCategory = isCategoryLikePath(right.pathname) ? 1 : 0;
      const prioritizeDocuments = currentUrl !== url && Boolean(pageCategoryKey);
      const leftDocument = prioritizeDocuments && isLikelyDocumentPath(left.pathname) ? 1 : 0;
      const rightDocument = prioritizeDocuments && isLikelyDocumentPath(right.pathname) ? 1 : 0;
      const leftProduct = isCommerceSite && left.isProductDetail ? 1 : 0;
      const rightProduct = isCommerceSite && right.isProductDetail ? 1 : 0;
      return rightProduct - leftProduct
        || rightDocument - leftDocument
        || right.priority - left.priority
        || rightCategory - leftCategory
        || left.order - right.order;
    });

    for (const link of orderedLinks) {
      const linkPath = normalizePathname(link.pathname);
      const linkIsDocument = isLikelyDocumentPath(linkPath);
      const linkIsDateDocument = isDateArchiveDocumentPath(linkPath);
      const linkCategorySegments = categoryKeyFromPath(linkPath, {
        categoryLike: isCategoryLikePath(linkPath),
      });
      const linkNavCategoryKey = categoryKeyForPath(linkPath, navPathToKey);
      const linkIsPagination = Boolean(pageCategoryKey && link.isPagination);
      let linkCommerceCategoryKey = '';
      if (isCommerceSite && link.isProductList) {
        linkCommerceCategoryKey = addCommerceCategoriesFromUrl(link.url, categoryMap) || 'commerce-products';
      } else if (isCommerceSite && link.isProductDetail) {
        linkCommerceCategoryKey = pageCategoryKey || 'commerce-products';
      }
      if (isCommerceSite && isShopPath(linkPath)) linkCommerceCategoryKey = 'commerce-shops';
      if (isCommerceSite && isCommercePlatformPath(linkPath)) linkCommerceCategoryKey = 'commerce-platform';
      if (isCommerceSite && isCommerceTopicPath(linkPath)) linkCommerceCategoryKey = 'commerce-topics';
      if (!hasNavigationCategories && linkCategorySegments.length && !linkIsPagination) {
        registerPathCategory(linkCategorySegments, link.text);
      }
      const nextCategoryKey = linkCommerceCategoryKey || linkNavCategoryKey || pageCategoryKey;
      const existingPage = pageMap.get(link.url);
      if (existingPage) {
        if (link.isProductDetail && isCommerceSite) {
          existingPage.categoryKey = COMMERCE_PRODUCT_CONTENT_KEY;
          existingPage.categoryKeys = [COMMERCE_PRODUCT_CONTENT_KEY];
          if (nextCategoryKey && !existingPage.sourceCategoryKeys?.includes(nextCategoryKey)) {
            existingPage.sourceCategoryKeys = [...(existingPage.sourceCategoryKeys || []), nextCategoryKey];
          }
        } else if (!existingPage.categoryKey && nextCategoryKey) existingPage.categoryKey = nextCategoryKey;
        if (!link.isProductDetail && nextCategoryKey && !existingPage.categoryKeys?.includes(nextCategoryKey)) {
          existingPage.categoryKeys = [...(existingPage.categoryKeys || []), nextCategoryKey];
        }
        if (!existingPage.titleHint && link.text) existingPage.titleHint = link.text;
      }
      if (visited.has(link.url)) continue;
      if (queued.has(link.url)) {
        const existing = queued.get(link.url);
        if (link.isProductDetail && isCommerceSite) {
          existing.categoryKey = COMMERCE_PRODUCT_CONTENT_KEY;
          existing.categoryKeys = [COMMERCE_PRODUCT_CONTENT_KEY];
          if (nextCategoryKey && !existing.sourceCategoryKeys?.includes(nextCategoryKey)) {
            existing.sourceCategoryKeys = [...(existing.sourceCategoryKeys || []), nextCategoryKey];
          }
        } else if (!existing.categoryKey && nextCategoryKey) existing.categoryKey = nextCategoryKey;
        if (!link.isProductDetail && nextCategoryKey && !existing.categoryKeys?.includes(nextCategoryKey)) {
          existing.categoryKeys = [...(existing.categoryKeys || []), nextCategoryKey];
        }
        if (!existing.titleHint && link.text) existing.titleHint = link.text;
        continue;
      }
      const nextEntry = {
        url: link.url,
        categoryKey: link.isProductDetail && isCommerceSite ? COMMERCE_PRODUCT_CONTENT_KEY : nextCategoryKey,
        categoryKeys: link.isProductDetail && isCommerceSite
          ? [COMMERCE_PRODUCT_CONTENT_KEY]
          : (nextCategoryKey ? [nextCategoryKey] : []),
        sourceCategoryKeys: link.isProductDetail && isCommerceSite && nextCategoryKey
          ? [nextCategoryKey]
          : [],
        titleHint: link.text || '',
        isPagination: linkIsPagination,
        // 商品详情在结构阶段只登记 URL，详情内容由导入阶段并发提取，
        // 避免逐个打开商品页耗尽结构采集时间预算。
        discover: isCommerceSite
          ? (!link.isProductDetail && (linkIsPagination
            || link.isProductList
            || (!isRjmartSite && isShopPath(linkPath))
            || (!isRjmartSite && isCommercePlatformPath(linkPath))
            || (!isRjmartSite && isCommerceTopicPath(linkPath))
            || (!linkIsDocument && isCategoryLikePath(linkPath))))
          : (linkIsPagination || (!linkIsDateDocument && (
            link.priority >= 2
            || (!linkIsDocument && isCategoryLikePath(linkPath))
            || Boolean(linkNavCategoryKey)
          ))),
      };
      queued.set(link.url, nextEntry);
      queue.push(nextEntry);
    }
  }

  if (isCommerceSite && isRjmartSite) {
    await enrichRjmartCommerceStructure({
      baseUrl: url,
      categoryMap,
      pageMap,
      maxPages,
      errors,
    });
  }

  const allPages = [...pageMap.values()];
  const contentPages = allPages.filter((page) => page.isDocumentLike && !page.isCategoryLike);
  const commerceProductPages = isCommerceSite
    ? contentPages.filter((page) => isProductDetailUrl(page.url))
    : [];
  const commerceShopPages = isCommerceSite
    ? contentPages.filter((page) => isShopPath(new URL(page.url).pathname))
    : [];
  const commerceServicePages = isCommerceSite
    ? contentPages.filter((page) => isCommercePlatformPath(new URL(page.url).pathname))
    : [];
  const orderedCommerceProductPages = isRjmartSite
    ? orderRjmartProductPages(commerceProductPages)
    : commerceProductPages;
  const prioritizedContentPages = isCommerceSite
    ? [
      ...orderedCommerceProductPages.filter((page) => page.categoryKey),
      ...commerceShopPages.filter((page) => page.categoryKey),
      ...commerceServicePages.filter((page) => page.categoryKey),
      ...contentPages.filter((page) => !orderedCommerceProductPages.includes(page)
        && !commerceShopPages.includes(page)
        && !commerceServicePages.includes(page)
        && page.categoryKey),
    ]
    : [
      ...contentPages.filter((page) => page.categoryKey),
      ...contentPages.filter((page) => !page.categoryKey),
    ];
  const fallbackPages = allPages.filter((page) => !contentPages.some((contentPage) => contentPage.url === page.url));
  const pages = (prioritizedContentPages.length ? [...prioritizedContentPages, ...fallbackPages] : fallbackPages)
    .slice(0, maxPages);

  return {
    siteName,
    crawlMode: isCommerceSite ? 'commerce' : 'standard',
    commerceDetection,
    categories: [...categoryMap.values()].sort((a, b) => a.depth - b.depth || a.key.localeCompare(b.key)),
    pages,
    errors,
  };
}

module.exports = {
  crawlSiteStructure,
  extractAnchorCandidates,
  extractNavigationCategories,
  extractSiteName,
  categoryKeyFromPath,
  isCategoryLikePath,
  isDateArchiveDocumentPath,
  isLikelyDocumentPath,
  normalizePathname,
  looksLikeCommerceHtml,
  detectCommerceSignals,
  extractRjmartProductHint,
  resolveRjmartProductCategories,
  orderRjmartProductPages,
  isShopPath,
  isProductDetailUrl,
  isProductDetailPath,
};
