'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  looksLikeClientRenderedHtml,
  isHomepageRenderUrl,
} = require('../src/services/fetcher');
const { extractArticle } = require('../src/services/extractor');
const {
  extractAnchorCandidates,
  extractNavigationCategories,
  isProductDetailPath,
  isProductDetailUrl,
  looksLikeCommerceHtml,
  detectCommerceSignals,
  resolveRjmartProductCategories,
  orderRjmartProductPages,
} = require('../src/services/site-structure');

test('detects a client-rendered React shell without confusing ordinary HTML', () => {
  assert.equal(
    looksLikeClientRenderedHtml('<html><body><div id="reactRoot"></div><script src="/main.js"></script></body></html>'),
    true,
  );
  assert.equal(
    looksLikeClientRenderedHtml('<html><body><nav><a href="/news/">News</a></nav></body></html>'),
    false,
  );
});

test('dynamic homepage rendering keeps the page at the top instead of triggering scroll-only layout changes', () => {
  assert.equal(isHomepageRenderUrl('https://www.rjmart.cn/'), true);
  assert.equal(isHomepageRenderUrl('https://www.rjmart.cn/index.html'), true);
  assert.equal(isHomepageRenderUrl('https://www.rjmart.cn/productDetail/1001'), false);
  assert.equal(isHomepageRenderUrl('not a url'), false);
});

test('navigation parsing keeps hash parent menus and their child levels', () => {
  const html = `
    <nav class="navbar_custom">
      <ul>
        <li><a href="#">Solutions</a><ul>
          <li><a href="/solutions/a.html">Government</a></li>
          <li><a href="/solutions/b.html">Enterprise</a></li>
        </ul></li>
        <li><a href="#">News</a><ul>
          <li><a href="/news/company.html">Company news</a></li>
        </ul></li>
      </ul>
    </nav>`;
  const result = extractNavigationCategories(html, 'https://example.test/');
  const solutions = result.categories.find((item) => item.name === 'Solutions');
  const government = result.categories.find((item) => item.name === 'Government');
  const company = result.categories.find((item) => item.name === 'Company news');
  assert.ok(solutions);
  assert.equal(government.parentKey, solutions.key);
  assert.equal(company.parentKey, result.categories.find((item) => item.name === 'News').key);
});

test('same-origin crawl links clean repeated path separators and adjacent duplicate folders', () => {
  const html = `
    <a href="/////////vinscms/vins/news.html">News</a>
    <a href="/vinscms//vinscms/vins/about.html">About</a>`;
  const links = extractAnchorCandidates(html, 'https://www.vins.com.cn/');
  assert.equal(links[0].url, 'https://www.vins.com.cn/vinscms/vins/news.html');
  assert.equal(links[1].url, 'https://www.vins.com.cn/vinscms/vins/about.html');
});

test('commerce pages are detected and product details get a clean product article', () => {
  const html = `
    <main class="page-productDetail">
      <a href="/productDetail/1001">商品 A</a>
      <a href="/productDetail/1002">商品 B</a>
      <a href="/productDetail/1003">商品 C</a>
      <div class="detail-top-nav">首页 / 生物试剂 / 免疫学</div>
      <img class="main-image" src="/images/a.png" alt="七色多重荧光显色试剂盒图片">
      <div class="detail-top-detail-title">七色多重荧光显色试剂盒</div>
      <div class="detail-product-intro-item">品牌：达优</div>
      <div class="detail-product-intro-item">货号：4090211</div>
      <div class="detail-top-detail-price">价格：登录可见</div>
      <section class="ZenEditor"><p>商品详情说明</p><img src="/images/detail.png"></section>
    </main>`;
  assert.equal(looksLikeCommerceHtml(html), true);
  assert.equal(isProductDetailPath('/productDetail/1001'), true);
  const article = extractArticle(html, 'https://www.rjmart.cn/productDetail/1001');
  assert.equal(article.type, 'product');
  assert.equal(article.title, '七色多重荧光显色试剂盒');
  assert.match(article.bodyHtml, /商品详情说明/);
  assert.match(article.bodyHtml, /品牌/);
  assert.ok(article.mediaUrls.includes('https://www.rjmart.cn/images/a.png'));
});

test('commerce detection exposes a confidence score for automatic or manual strategy selection', () => {
  const detection = detectCommerceSignals(`
    <a href="/productDetail/1">商品 A</a>
    <a href="/productDetail/2">商品 B</a>
    <a href="/productDetail/3">商品 C</a>
    <a href="/shop/1">品牌商家</a>
    <span>购物车 价格 品牌 货号</span>
  `);
  assert.ok(detection.score >= 10);
  assert.ok(['medium', 'high'].includes(detection.confidence));
  assert.ok(detection.reasons.some((reason) => reason.startsWith('product-links:')));
});

test('commerce discovery accepts query-style and data-attribute product links', () => {
  const links = extractAnchorCandidates(`
    <div data-product-url="/detail?goodsId=ABC123" data-title="商品一"></div>
    <button onclick="location.href='/product?id=SKU999'">商品二</button>
    <script>window.__DATA__ = {"url":"/productDetail/3001","name":"商品三"}</script>
  `, 'https://example.test/');
  assert.equal(isProductDetailUrl('https://example.test/detail?goodsId=ABC123'), true);
  assert.equal(links.filter((item) => item.isProductDetail).length, 3);
});

test('commerce discovery converts bizdata SKU cards into product detail links', () => {
  const links = extractAnchorCandidates(`
    <div class="SafeLink-link" bizdata='{"type":"商品","skuId":200684882191}'><span>商品 A</span></div>
    <div class="SafeLink-link" bizdata='{"type":"旗舰店","skuId":200533307441}'><span>旗舰店</span></div>
    <div class="SafeLink-link" bizdata='{"type":"商品","skuId":200143866983}'><span>商品 B</span></div>
  `, 'https://www.rjmart.cn/');
  assert.deepEqual(
    links.filter((item) => item.isProductDetail).map((item) => item.url),
    [
      'https://www.rjmart.cn/productDetail/200684882191',
      'https://www.rjmart.cn/productDetail/200143866983',
    ],
  );
});

test('rjmart products keep leaf and parent category relations and pages are balanced by category', () => {
  const root = {
    id: '1',
    key: 'commerce-products/category-1',
    parentKey: 'commerce-products',
    depth: 1,
  };
  const middle = {
    id: '101',
    key: 'commerce-products/category-1/category-101',
    parentKey: root.key,
    depth: 2,
  };
  const leaf = {
    id: '570',
    key: 'commerce-products/category-1/category-101/category-570',
    parentKey: middle.key,
    depth: 3,
  };
  const categories = resolveRjmartProductCategories(
    { categoryId: 570, secondCategoryId: 101, firstCategoryId: 1 },
    new Map([['1', root], ['101', middle], ['570', leaf]]),
    new Map([[root.key, root], [middle.key, middle], [leaf.key, leaf]]),
  );
  assert.deepEqual(categories.map((category) => category.key), [leaf.key, middle.key, root.key]);

  const pages = orderRjmartProductPages([
    { url: 'a', categoryKey: 'commerce-products/category-a', categoryKeys: ['commerce-products/category-a'] },
    { url: 'b', categoryKey: 'commerce-products/category-a', categoryKeys: ['commerce-products/category-a'] },
    { url: 'c', categoryKey: 'commerce-products/category-b', categoryKeys: ['commerce-products/category-b'] },
    { url: 'd', categoryKey: 'commerce-products/category-c', categoryKeys: ['commerce-products/category-c'] },
  ]);
  assert.deepEqual(pages.map((page) => page.url), ['a', 'c', 'd', 'b']);
});
