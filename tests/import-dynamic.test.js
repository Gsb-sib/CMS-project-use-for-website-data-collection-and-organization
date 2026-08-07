'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-dynamic-import-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_CLIENT: 'sqlite',
  DATA_DIR: path.join(tempRoot, 'data'),
  DATABASE_FILE: path.join(tempRoot, 'data', 'cms.sqlite'),
  UPLOAD_DIR: path.join(tempRoot, 'uploads'),
  STATIC_OUTPUT_ROOT: path.join(tempRoot, 'generated-sites'),
});

const db = require('../src/db');
const fetcher = require('../src/services/fetcher');
const originalFetchHtml = fetcher.fetchHtml;

test.after(async () => {
  fetcher.fetchHtml = originalFetchHtml;
  delete require.cache[require.resolve('../src/services/importer')];
  await db.closeDatabase();
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('structure imports request dynamic rendering for ordinary JS content pages', async () => {
  db.initDatabase({ seed: false });
  const site = db.repositories.sites.create({
    name: '动态采集站点',
    slug: 'dynamic-import-site',
    domain: 'https://dynamic.example.test',
    description: '',
    outputDir: 'dynamic-import-site',
  });

  let renderDynamic;
  fetcher.fetchHtml = async (url, options) => {
    renderDynamic = options.renderDynamic;
    return {
      url,
      finalUrl: url,
      html: '<!doctype html><html><head><title>动态文章</title></head><body><main><article><h1>动态文章</h1><p>浏览器渲染后的正文。</p></article></main></body></html>',
      headers: { 'content-type': 'text/html; charset=utf-8' },
      contentType: 'text/html; charset=utf-8',
      buffer: Buffer.alloc(0),
      status: 200,
    };
  };
  delete require.cache[require.resolve('../src/services/importer')];
  const importer = require('../src/services/importer');

  const result = await importer.importUrl({
    siteId: site.id,
    url: 'https://dynamic.example.test/article/1',
    status: 'published',
    useAI: false,
    downloadMediaFiles: false,
    preserveLayout: false,
    renderDynamic: true,
  });

  assert.equal(renderDynamic, true);
  assert.equal(result.content.title, '动态文章');
  assert.match(result.content.bodyHtml, /浏览器渲染后的正文/);
});

test('empty extracted pages return a diagnosable extraction error', async () => {
  fetcher.fetchHtml = async (url) => ({
    url,
    finalUrl: url,
    html: '<!doctype html><html><body><div id="app"></div></body></html>',
    headers: { 'content-type': 'text/html; charset=utf-8' },
    contentType: 'text/html; charset=utf-8',
    buffer: Buffer.alloc(0),
    status: 200,
  });
  delete require.cache[require.resolve('../src/services/importer')];
  const importer = require('../src/services/importer');
  const site = db.repositories.sites.getBySlug('dynamic-import-site');

  await assert.rejects(
    importer.importUrl({
      siteId: site.id,
      url: 'https://dynamic.example.test/empty',
      status: 'draft',
      useAI: false,
      downloadMediaFiles: false,
    }),
    (error) => error?.code === 'EXTRACTION_EMPTY'
      && /正文为空|未识别到有效标题/.test(error.message),
  );
});
