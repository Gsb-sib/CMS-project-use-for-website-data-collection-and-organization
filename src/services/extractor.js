const cheerio = require('cheerio');
const sanitizeHtml = require('sanitize-html');
const { markMirrorBlocks, revealStaticMirrorContent } = require('./mirror-editor');
const { assertPublicHttpUrl } = require('../utils/network');

const SANITIZE_OPTIONS = {
  allowedTags: [
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote',
    'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'img',
    'figure', 'figcaption', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
    'pre', 'code', 'video', 'source', 'span', 'div', 'section', 'article',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
    video: ['src', 'controls', 'poster', 'width', 'height', 'preload'],
    source: ['src', 'type'],
    th: ['colspan', 'rowspan', 'scope'],
    td: ['colspan', 'rowspan'],
    '*': ['class'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['http', 'https'], video: ['http', 'https'], source: ['http', 'https'] },
  allowProtocolRelative: false,
  transformTags: {
    a: (tagName, attributes) => ({
      tagName,
      attribs: {
        ...attributes,
        ...(attributes.target === '_blank' ? { rel: 'noopener noreferrer' } : {}),
      },
    }),
    img: (tagName, attributes) => ({
      tagName,
      attribs: { ...attributes, loading: attributes.loading || 'lazy' },
    }),
  },
  exclusiveFilter(frame) {
    return frame.tag === 'span'
      && !frame.text.trim()
      && !Object.keys(frame.attribs || {}).length;
  },
};

function sanitizeContent(html) {
  return sanitizeHtml(String(html || ''), SANITIZE_OPTIONS).trim();
}

function absoluteUrl(value, baseUrl) {
  if (!value || /^\s*(?:data|javascript|file):/i.test(value)) return '';
  try {
    const url = new URL(value, baseUrl);
    return assertPublicHttpUrl(url).href;
  } catch {
    return '';
  }
}

function absoluteNavigationUrl(value, baseUrl) {
  const input = String(value || '').trim();
  if (!input) return '';
  if (input.startsWith('#')) return input;
  if (/^(?:mailto|tel):/i.test(input)) return input;
  return absoluteUrl(input, baseUrl);
}

function rewriteSrcset(value, baseUrl) {
  return String(value || '')
    .split(',')
    .map((candidate) => {
      const parts = candidate.trim().split(/\s+/);
      const url = absoluteUrl(parts.shift(), baseUrl);
      return url ? [url, ...parts].join(' ') : '';
    })
    .filter(Boolean)
    .join(', ');
}

function rewriteCssUrls(css, baseUrl) {
  return String(css || '')
    .replace(/expression\s*\([^)]*\)/gi, 'none')
    .replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (_match, _quote, rawUrl) => {
      const input = String(rawUrl || '').trim();
      if (input.startsWith('#')) return `url("${input.replaceAll('"', '%22')}")`;
      const url = absoluteUrl(input, baseUrl);
      return url ? `url("${url.replaceAll('"', '%22')}")` : 'url("")';
    })
    .replace(/@import\s+(['"])(.*?)\1/gi, (_match, _quote, rawUrl) => {
      const url = absoluteUrl(rawUrl, baseUrl);
      return url ? `@import url("${url.replaceAll('"', '%22')}")` : '';
    });
}

function promoteLazyResources($, baseUrl) {
  $('img,source,video').each((_, element) => {
    const node = $(element);
    const lazySrcAttributes = [
      'data-src', 'data-original', 'data-original-src', 'data-lazy-src', 'lazy-src', 'lazy',
    ];
    const lazySrcsetAttributes = [
      'data-srcset', 'data-lazy-srcset', 'lazy-srcset',
    ];
    let lazySrc = '';
    for (const attribute of lazySrcAttributes) {
      const rawValue = node.attr(attribute);
      if (!rawValue || /^(?:true|lazy)$/i.test(rawValue)) continue;
      const url = absoluteUrl(rawValue, baseUrl);
      if (url) {
        node.attr(attribute, url);
        lazySrc ||= url;
      } else {
        node.removeAttr(attribute);
      }
    }
    let lazySrcset = '';
    for (const attribute of lazySrcsetAttributes) {
      const rawValue = node.attr(attribute);
      if (!rawValue) continue;
      const srcset = rewriteSrcset(rawValue, baseUrl);
      if (srcset) {
        node.attr(attribute, srcset);
        lazySrcset ||= srcset;
      } else {
        node.removeAttr(attribute);
      }
    }
    if (!absoluteUrl(node.attr('src'), baseUrl) && lazySrc) node.attr('src', lazySrc);
    if (!rewriteSrcset(node.attr('srcset'), baseUrl) && lazySrcset) node.attr('srcset', lazySrcset);
  });
}

function createMirrorSnapshot(html, baseUrl) {
  const $ = cheerio.load(String(html || ''));
  $('script,noscript,iframe,object,embed,base').remove();
  $('meta[http-equiv]').each((_, element) => {
    const directive = String($(element).attr('http-equiv') || '').trim().toLowerCase();
    if (directive === 'refresh' || directive === 'content-security-policy') {
      $(element).remove();
    }
  });

  $('form').each((_, element) => {
    const safeAttributes = {};
    for (const [name, value] of Object.entries(element.attribs || {})) {
      if (/^on/i.test(name) || /^(?:action|method|target|enctype|accept-charset)$/i.test(name)) continue;
      safeAttributes[name] = value;
    }
    const replacement = $('<div></div>')
      .attr(safeAttributes)
      .attr('data-cms-disabled-form', 'true');
    replacement.append($(element).contents());
    $(element).replaceWith(replacement);
  });

  $('*').each((_, element) => {
    for (const name of Object.keys(element.attribs || {})) {
      if (/^on/i.test(name) || /^(?:formaction|formmethod|formenctype|formtarget)$/i.test(name)) {
        $(element).removeAttr(name);
      }
    }
  });
  $('button[type="submit"], button:not([type])').attr('type', 'button');
  $('input[type="submit"], input[type="image"]').attr('type', 'button').removeAttr('src');
  promoteLazyResources($, baseUrl);

  $('link[href]').each((_, element) => {
    const url = absoluteUrl($(element).attr('href'), baseUrl);
    if (url) $(element).attr('href', url);
    else $(element).removeAttr('href');
  });
  $('[href]').not('link').each((_, element) => {
    const url = absoluteNavigationUrl($(element).attr('href'), baseUrl);
    if (url) $(element).attr('href', url);
    else $(element).removeAttr('href');
    if ($(element).attr('target') === '_blank') $(element).attr('rel', 'noopener noreferrer');
  });
  $('[xlink\\:href]').each((_, element) => {
    const url = absoluteNavigationUrl($(element).attr('xlink:href'), baseUrl);
    if (url) $(element).attr('xlink:href', url);
    else $(element).removeAttr('xlink:href');
  });
  $('[src], [poster]').each((_, element) => {
    for (const attribute of ['src', 'poster']) {
      if ($(element).attr(attribute) === undefined) continue;
      const url = absoluteUrl($(element).attr(attribute), baseUrl);
      if (url) $(element).attr(attribute, url);
      else $(element).removeAttr(attribute);
    }
  });
  $('[srcset]').each((_, element) => {
    const srcset = rewriteSrcset($(element).attr('srcset'), baseUrl);
    if (srcset) $(element).attr('srcset', srcset);
    else $(element).removeAttr('srcset');
  });
  $('[style]').each((_, element) => {
    $(element).attr('style', rewriteCssUrls($(element).attr('style'), baseUrl));
  });
  $('style').each((_, element) => {
    $(element).text(rewriteCssUrls($(element).html(), baseUrl));
  });

  const documentHtml = $.html().replace(/^\s*<!doctype[^>]*>\s*/i, '');
  return revealStaticMirrorContent(
    markMirrorBlocks(`<!doctype html>\n<!-- cms-mirror-snapshot -->\n${documentHtml}`),
  );
}

function rewriteUrls($, root, baseUrl) {
  root.find('a[href]').each((_, element) => {
    const value = absoluteUrl($(element).attr('href'), baseUrl);
    if (value) $(element).attr('href', value);
    else $(element).removeAttr('href');
  });
  root.find('img[src], video[src], video[poster], source[src]').each((_, element) => {
    for (const attribute of ['src', 'poster']) {
      const current = $(element).attr(attribute);
      if (current === undefined) continue;
      const value = absoluteUrl(current, baseUrl);
      if (value) $(element).attr(attribute, value);
      else $(element).removeAttr(attribute);
    }
  });
}

function extractMediaUrls(html, baseUrl) {
  const $ = cheerio.load(String(html || ''));
  const urls = [];
  $('img[src], video[src], video[poster], source[src]').each((_, element) => {
    for (const attribute of ['src', 'poster']) {
      const value = absoluteUrl($(element).attr(attribute), baseUrl);
      if (value && !urls.includes(value)) urls.push(value);
    }
  });
  return urls;
}

function isProductDetailUrl(url) {
  try {
    const parsed = new URL(url);
    if (/\/(?:productDetail|goodsDetail|item|product|goods)\/[^/?#]+\/?$/i.test(parsed.pathname)) return true;
    if (!/(?:detail|product|goods|item)/i.test(parsed.pathname)) return false;
    return ['productId', 'goodsId', 'itemId', 'skuId', 'id'].some((key) => {
      const value = parsed.searchParams.get(key);
      return value && /^[\w-]{2,}$/.test(value);
    });
  } catch {
    return false;
  }
}

function pickText($, selectors) {
  for (const selector of selectors) {
    const text = normalizeTitleText($(selector).first().text());
    if (text) return text;
  }
  return '';
}

function productFieldText($, label) {
  const candidates = [];
  $('body *').each((_, element) => {
    const text = normalizeTitleText($(element).text());
    if (!text || text.length > 120) return;
    const match = new RegExp(`${label}\\s*[：:]\\s*(.+)$`).exec(text);
    if (match?.[1]) candidates.push(match[1].trim());
  });
  return candidates.find(Boolean) || '';
}

function extractProductStructuredData($) {
  const result = {};
  $('script[type="application/ld+json"]').each((_, element) => {
    const raw = $(element).html();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const values = Array.isArray(parsed) ? parsed : [parsed];
      const product = values.find((item) => item?.['@type'] === 'Product')
        || values.find((item) => Array.isArray(item?.['@graph'])
          && item['@graph'].some((entry) => entry?.['@type'] === 'Product'))?.['@graph']
          ?.find((entry) => entry?.['@type'] === 'Product');
      if (!product) return;
      result.name ||= normalizeTitleText(product.name);
      result.description ||= normalizeTitleText(product.description);
      result.sku ||= normalizeTitleText(product.sku || product.mpn);
      result.brand ||= normalizeTitleText(typeof product.brand === 'string' ? product.brand : product.brand?.name);
      result.image ||= Array.isArray(product.image) ? product.image : product.image ? [product.image] : [];
      const offer = Array.isArray(product.offers) ? product.offers[0] : product.offers;
      result.price ||= offer?.price !== undefined
        ? `${offer.price}${offer.priceCurrency ? ` ${offer.priceCurrency}` : ''}`
        : '';
    } catch {
      // JSON-LD 不是所有网站都严格符合 JSON，继续使用 DOM 规则提取。
    }
  });
  return result;
}

function extractProductImages($, baseUrl, title) {
  const seen = new Set();
  const images = [];
  $('img').each((_, element) => {
    const node = $(element);
    const srcset = node.attr('srcset') || node.attr('data-srcset') || '';
    const srcsetUrl = srcset.split(',')[0]?.trim().split(/\s+/)[0] || '';
    const src = absoluteUrl(
      node.attr('src') || node.attr('data-src') || node.attr('data-original') || srcsetUrl,
      baseUrl,
    );
    if (!src || seen.has(src)) return;
    if (/\/(?:logo|icon|avatar|license|bottomup)\b|wechatCode|qrcode|data:image/i.test(src)) return;
    const alt = normalizeTitleText(node.attr('alt'));
    const klass = String(node.attr('class') || '');
    const score = (/main-image|product|goods|ZenEditor|upproedit|addgood|goodimp/i.test(`${klass} ${src}`) ? 10 : 0)
      + (alt && title && title.includes(alt.replace(/图片$/u, '')) ? 5 : 0)
      + (/x-oss-process=image\/resize/i.test(src) ? -2 : 0);
    images.push({ src, alt, score });
    seen.add(src);
  });
  $('source[src], source[srcset]').each((_, element) => {
    const node = $(element);
    const srcsetUrl = String(node.attr('srcset') || '').split(',')[0]?.trim().split(/\s+/)[0] || '';
    const src = absoluteUrl(node.attr('src') || srcsetUrl, baseUrl);
    if (!src || seen.has(src)) return;
    images.push({ src, alt: '', score: 4 });
    seen.add(src);
  });
  return images
    .sort((left, right) => right.score - left.score)
    .slice(0, 24);
}

function normalizeProductHint(value = {}) {
  const hint = value && typeof value === 'object' ? value : {};
  const normalize = (item) => normalizeTitleText(item);
  const images = Array.isArray(hint.images)
    ? hint.images.map((item) => (typeof item === 'string' ? item : item?.url)).filter(Boolean)
    : [];
  const specs = Array.isArray(hint.specs)
    ? hint.specs
      .map((item) => ({ label: normalize(item?.label), value: normalize(item?.value) }))
      .filter((item) => item.label && item.value)
    : [];
  return {
    title: normalize(hint.title),
    brand: normalize(hint.brand),
    sku: normalize(hint.sku),
    price: normalize(hint.price),
    stock: normalize(hint.stock),
    sales: normalize(hint.sales),
    supplier: normalize(hint.supplier),
    unit: normalize(hint.unit),
    delivery: normalize(hint.delivery),
    payment: normalize(hint.payment),
    description: normalize(hint.description),
    categorySource: hint.categorySource && typeof hint.categorySource === 'object'
      ? {
        path: normalize(hint.categorySource.path),
        names: Array.isArray(hint.categorySource.names)
          ? hint.categorySource.names.map(normalize).filter(Boolean)
          : [],
        keys: Array.isArray(hint.categorySource.keys)
          ? hint.categorySource.keys.map(normalize).filter(Boolean)
          : [],
      }
      : { path: '', names: [], keys: [] },
    images,
    specs,
  };
}

function extractProductSpecs($) {
  const rows = [];
  const seen = new Set();
  const add = (label, value) => {
    const normalizedLabel = normalizeTitleText(label).replace(/[：:]+$/u, '');
    const normalizedValue = normalizeTitleText(value);
    if (!normalizedLabel || !normalizedValue || normalizedLabel.length > 40 || normalizedValue.length > 300) return;
    const key = `${normalizedLabel}\0${normalizedValue}`;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({ label: normalizedLabel, value: normalizedValue });
  };

  $('tr').each((_, element) => {
    const cells = $(element).find('th,td').map((__, cell) => normalizeTitleText($(cell).text())).get();
    if (cells.length >= 2) add(cells[0], cells.slice(1).join(' '));
  });
  $('dt').each((_, element) => add($(element).text(), $(element).next('dd').first().text()));
  $('body *').each((_, element) => {
    const node = $(element);
    const text = normalizeTitleText(node.text());
    if (!text || text.length > 180 || node.children().length > 3) return;
    const match = /^(.{1,40}?)[：:]\s*(.{1,140})$/u.exec(text);
    if (match) add(match[1], match[2]);
  });
  return rows.slice(0, 80);
}

function findProductSpec(specs, aliases = []) {
  const normalizedAliases = aliases.map((item) => normalizeTitleText(item)).filter(Boolean);
  return specs.find((item) => normalizedAliases.some((alias) => item.label === alias || item.label.includes(alias)))?.value || '';
}

function mergeProductImages(hintImages, domImages, baseUrl) {
  const result = [];
  const seen = new Set();
  const add = (rawUrl, alt = '', score = 6) => {
    const url = absoluteUrl(rawUrl, baseUrl);
    if (!url || seen.has(url) || /\/(?:logo|icon|avatar|license|bottomup)\b|wechatCode|qrcode|data:image/i.test(url)) return;
    seen.add(url);
    result.push({ src: url, alt: normalizeTitleText(alt), score });
  };
  for (const image of hintImages || []) add(typeof image === 'string' ? image : image?.url, image?.alt, 12);
  for (const image of domImages || []) add(image.src, image.alt, image.score);
  return result
    .sort((left, right) => right.score - left.score)
    .slice(0, 24)
    .map(({ src, alt }) => ({ src, alt }));
}

function cleanProductTitle(value) {
  const normalized = normalizeTitleText(value)
    .replace(/\s*[-|]\s*品牌[:：].*$/u, '')
    .replace(/\s*\|\s*.*$/u, '')
    .trim();
  const cleaned = normalized
    .replace(/(?:分类|货号|产品规格|包装规格|点击查看厂家官网介绍|库存|销量|供应商)\s*[:：]?.*$/u, '')
    .trim();
  return cleaned.length >= 2 ? cleaned : normalized;
}

function extractProductArticle(html, baseUrl, rules = {}) {
  const $ = cheerio.load(String(html || ''));
  promoteLazyResources($, baseUrl);
  const structured = extractProductStructuredData($);
  const hint = normalizeProductHint(rules.productHint);
  $('script,style,noscript,iframe,object,embed,form,nav,aside,footer').remove();
  const sourceName = extractSourceName(baseUrl);
  const titleHint = normalizeTitleText(rules.titleHint);
  const specs = [...hint.specs, ...extractProductSpecs($)];
  const rawTitle = pickBestTitle([
    { value: hint.title, weight: 112 },
    { value: pickText($, ['[class*="detail-top-detail-title"]', '[class*="product-title"]', '[class*="goods-title"]']), weight: 100 },
    { value: productFieldText($, '名称'), weight: 96 },
    { value: structured.name, weight: 108 },
    { value: $('title').text(), weight: 80 },
    { value: titleHint, weight: 70 },
  ], { sourceName, titleHint });
  const title = cleanProductTitle(rawTitle) || cleanProductTitle(hint.title) || titleHint || '商品详情';
  const fieldDefinitions = [
    ['品牌', ['品牌'], hint.brand || structured.brand || findProductSpec(specs, ['品牌'])],
    ['货号', ['货号', '商品编号', '物料编号'], hint.sku || structured.sku || findProductSpec(specs, ['货号', '商品编号', '物料编号'])],
    ['规格', ['产品规格', '规格', '包装规格'], findProductSpec(specs, ['产品规格', '规格', '包装规格'])],
    ['价格', ['价格', '销售价'], hint.price || structured.price || findProductSpec(specs, ['价格', '销售价']) || pickText($, ['[class*="detail-top-detail-price"]', '[class*="productItem_price"]'])],
    ['销量', ['销量'], hint.sales || findProductSpec(specs, ['销量'])],
    ['库存', ['库存', '库存量'], hint.stock || findProductSpec(specs, ['库存', '库存量'])],
    ['供应商', ['供应商', '商家'], hint.supplier || findProductSpec(specs, ['供应商', '商家']) || pickText($, ['[class*="shop_product-detail"] [class*="company"]', '[class*="shop"] [class*="title"]'])],
    ['销售单位', ['销售单位', '单位'], hint.unit || findProductSpec(specs, ['销售单位', '单位'])],
    ['货期', ['货期'], hint.delivery || findProductSpec(specs, ['货期'])],
    ['支付方式', ['支付方式'], hint.payment || findProductSpec(specs, ['支付方式'])],
  ];
  const fields = [
    ...fieldDefinitions.map(([label, , value]) => [label, value]),
  ].filter(([, value]) => normalizeTitleText(value));
  const images = mergeProductImages(hint.images, extractProductImages($, baseUrl, title), baseUrl);
  const detailCandidates = $('[class*="ZenEditor"], [class*="product-detail"], [class*="detail-content"], [class*="goods-detail"], [class*="shop_product-detail"], [class*="description"], [class*="intro"], [id*="detail"], [id*="description"]');
  const detailRoot = detailCandidates.filter((_, element) => {
    const node = $(element);
    return node.find('img').length || normalizeTitleText(node.text()).length > 120;
  }).toArray()
    .map((element) => $(element))
    .sort((left, right) => (right.text().length + right.find('img').length * 300)
      - (left.text().length + left.find('img').length * 300))[0] || null;
  const fallbackRoot = $('main, [role="main"], [class*="main-content"], [class*="content-wrap"], body').filter((_, element) => {
    const node = $(element);
    return node.find('img').length || normalizeTitleText(node.text()).length > 80;
  }).first();
  const detailClone = detailRoot?.length ? detailRoot.clone() : fallbackRoot.clone();
  detailClone.find('[class*="header"], [class*="search"], [class*="cart"], [class*="menu"], [class*="recommend"], [class*="footer"]').remove();
  rewriteUrls($, detailClone, baseUrl);

  let bodyHtml = '<section class="cms-product-detail">';
  if (images.length) {
    bodyHtml += '<div class="cms-product-gallery">';
    for (const image of images) {
      bodyHtml += `<figure><img src="${image.src}" alt="${sanitizeHtml(image.alt || title, { allowedTags: [], allowedAttributes: {} })}"></figure>`;
    }
    bodyHtml += '</div>';
  }
  bodyHtml += `<h2>${sanitizeHtml(title, { allowedTags: [], allowedAttributes: {} })}</h2>`;
  if (hint.categorySource.path) {
    bodyHtml += `<p><strong>来源分类：</strong>${sanitizeHtml(hint.categorySource.path, { allowedTags: [], allowedAttributes: {} })}</p>`;
  }
  if (fields.length) {
    bodyHtml += '<table><tbody>';
    for (const [name, value] of fields) {
      bodyHtml += `<tr><th>${sanitizeHtml(name, { allowedTags: [], allowedAttributes: {} })}</th><td>${sanitizeHtml(normalizeTitleText(value), { allowedTags: [], allowedAttributes: {} })}</td></tr>`;
    }
    bodyHtml += '</tbody></table>';
  }
  const cleanDetail = sanitizeContent(detailClone.html() || '')
    || sanitizeHtml(hint.description || structured.description || '', { allowedTags: [], allowedAttributes: {} });
  if (cleanDetail) bodyHtml += `<section class="cms-product-description">${cleanDetail}</section>`;
  bodyHtml += '</section>';

  const summaryParts = fields.slice(0, 6).map(([name, value]) => `${name}: ${normalizeTitleText(value)}`);
  const product = {
    brand: fields.find(([name]) => name === '品牌')?.[1] || '',
    sku: fields.find(([name]) => name === '货号')?.[1] || '',
    price: fields.find(([name]) => name === '价格')?.[1] || '',
    sales: fields.find(([name]) => name === '销量')?.[1] || '',
    stock: fields.find(([name]) => name === '库存')?.[1] || '',
    supplier: fields.find(([name]) => name === '供应商')?.[1] || '',
    unit: fields.find(([name]) => name === '销售单位')?.[1] || '',
    delivery: fields.find(([name]) => name === '货期')?.[1] || '',
    payment: fields.find(([name]) => name === '支付方式')?.[1] || '',
    categorySource: hint.categorySource.path ? hint.categorySource : { path: '', names: [], keys: [] },
    specs: [...new Map([...hint.specs, ...specs].map((item) => [`${item.label}\0${item.value}`, item])).values()].slice(0, 80),
    images: images.map(({ src, alt }) => ({ url: src, alt: alt || title })),
  };
  return {
    title: title.slice(0, 300),
    summary: summaryParts.join(' | ').slice(0, 500),
    bodyHtml: sanitizeContent(bodyHtml),
    sourceUrl: String(baseUrl || ''),
    sourceName,
    mediaUrls: extractMediaUrls(bodyHtml, baseUrl),
    type: 'product',
    product,
  };
}

function chooseContentRoot($, selector) {
  if (selector) {
    const selected = $(selector).first();
    if (selected.length) return selected;
  }
  for (const candidate of ['article', 'main', '[role="main"]', '.article-content', '.post-content', '.entry-content']) {
    const selected = $(candidate).first();
    if (selected.length && selected.text().trim().length >= 80) return selected;
  }
  let best = $('body');
  let bestScore = 0;
  $('body div, body section').each((_, element) => {
    const node = $(element);
    const score = node.find('p').text().trim().length + node.find('img,video').length * 80;
    if (score > bestScore) {
      best = node;
      bestScore = score;
    }
  });
  return best;
}

function normalizeTitleText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function extractSourceName(baseUrl) {
  try {
    return new URL(baseUrl).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function stripSourceSuffix(title, context = {}) {
  let text = normalizeTitleText(title);
  const sourceName = normalizeTitleText(context.sourceName);
  const titleHint = normalizeTitleText(context.titleHint);
  for (const suffix of [sourceName, titleHint].filter(Boolean)) {
    for (const separator of [' - ', ' | ', ' ? ', ' ? ', ' / ', ' ? ', ' ? ', '_']) {
      const trailing = `${separator}${suffix}`;
      const leading = `${suffix}${separator}`;
      if (text.endsWith(trailing)) text = text.slice(0, -trailing.length).trim();
      if (text.startsWith(leading)) text = text.slice(leading.length).trim();
    }
  }
  return text;
}

function isLikelyGenericTitle(value, { sourceName = '', titleHint = '' } = {}) {
  const text = normalizeTitleText(value);
  if (!text) return true;
  if (text.length < 2) return true;
  const normalized = text.toLocaleLowerCase();
  const source = normalizeTitleText(sourceName).toLocaleLowerCase();
  const hint = normalizeTitleText(titleHint).toLocaleLowerCase();
  if (source && normalized === source) return true;
  if (hint && normalized === hint) return true;
  return /^(?:\u9996\u9875|\u4e3b\u9875|\u7f51\u7ad9\u9996\u9875|\u65b0\u95fb\u52a8\u6001|\u65b0\u95fb\u4e2d\u5fc3|\u8d44\u8baf\u4e2d\u5fc3|\u901a\u77e5\u516c\u544a|\u516c\u544a|\u8be6\u60c5|\u5217\u8868|\u680f\u76ee|\u5185\u5bb9|\u6587\u7ae0|\u4e13\u9898|\u66f4\u591a)$/u.test(text)
    || /^(?:home|index|news|article|detail|content|list)$/i.test(text);
}

function scoreTitleCandidate(value, weight, context = {}) {
  const text = stripSourceSuffix(value, context);
  if (!text) return null;
  let score = Number(weight) || 0;
  if (isLikelyGenericTitle(text, context)) score -= 80;
  if (text.length >= 4 && text.length <= 80) score += 12;
  if (text.length > 80) score -= 20;
  if (/[\u3002\uFF01\uFF1F!?]$/.test(text)) score -= 8;
  if (/[|?/\>]/.test(text)) score += 4;
  return { text, score };
}

function pickBestTitle(candidates, context = {}) {
  let best = null;
  for (const candidate of candidates) {
    const scored = scoreTitleCandidate(candidate.value, candidate.weight, context);
    if (!scored) continue;
    if (!best || scored.score > best.score) best = scored;
  }
  return best?.text || '';
}

function extractArticle(html, baseUrl, rules = {}) {
  if (isProductDetailUrl(baseUrl) || rules.contentType === 'product') {
    return extractProductArticle(html, baseUrl, rules);
  }
  const $ = cheerio.load(String(html || ''));
  $('script,style,noscript,iframe,object,embed,form,nav,aside,footer,.advertisement,.ads,.social-share').remove();

  const titleHint = normalizeTitleText(rules.titleHint);
  const sourceName = extractSourceName(baseUrl);
  const title = pickBestTitle([
    { value: rules.titleSelector ? $(rules.titleSelector).first().text() : '', weight: 100 },
    { value: $('meta[property="og:title"]').attr('content'), weight: 95 },
    { value: $('meta[name="twitter:title"]').attr('content'), weight: 90 },
    { value: $('article h1').first().text(), weight: 88 },
    { value: $('main h1').first().text(), weight: 86 },
    { value: $('.article-title').first().text(), weight: 84 },
    { value: $('.post-title').first().text(), weight: 83 },
    { value: $('.entry-title').first().text(), weight: 82 },
    { value: $('.content-title').first().text(), weight: 81 },
    { value: $('h1').first().text(), weight: 80 },
    { value: $('title').text(), weight: 65 },
    { value: titleHint, weight: 70 },
  ], { sourceName, titleHint });
  const root = chooseContentRoot($, rules.contentSelector);
  rewriteUrls($, root, baseUrl);
  const rawBody = root.html() || '';
  const bodyHtml = sanitizeContent(rawBody);
  const summary = ((rules.summarySelector ? $(rules.summarySelector).first().text() : '')
    || $('meta[name="description"]').attr('content')
    || $('meta[property="og:description"]').attr('content')
    || root.find('p').first().text()
    || '').replace(/\s+/g, ' ').trim().slice(0, 500);

  return {
    title: String(title || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    summary,
    bodyHtml,
    sourceUrl: String(baseUrl || ''),
    sourceName,
    mediaUrls: extractMediaUrls(bodyHtml, baseUrl),
  };
}

module.exports = {
  extractArticle,
  extractProductArticle,
  cleanProductTitle,
  isProductDetailUrl,
  sanitizeContent,
  extractMediaUrls,
  absoluteUrl,
  createMirrorSnapshot,
  rewriteCssUrls,
  promoteLazyResources,
};
