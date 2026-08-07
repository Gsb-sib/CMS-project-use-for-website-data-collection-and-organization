'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-mirror-concurrency-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_CLIENT: 'sqlite',
  DATA_DIR: path.join(tempRoot, 'data'),
  DATABASE_FILE: path.join(tempRoot, 'data', 'cms.sqlite'),
  UPLOAD_DIR: path.join(tempRoot, 'uploads'),
  STATIC_OUTPUT_ROOT: path.join(tempRoot, 'generated-sites'),
});

const fetcher = require('../src/services/fetcher');
const originalSafeFetch = fetcher.safeFetch;

function loadMirrorAssetsWith(fetchImplementation) {
  fetcher.safeFetch = fetchImplementation;
  delete require.cache[require.resolve('../src/services/mirror-assets')];
  return require('../src/services/mirror-assets');
}

function imageResponse(url, bytes = Buffer.from('image-bytes')) {
  return {
    status: 200,
    headers: { 'content-type': 'image/png' },
    buffer: bytes,
    url,
    finalUrl: url,
  };
}

test.after(async () => {
  fetcher.safeFetch = originalSafeFetch;
  delete require.cache[require.resolve('../src/services/mirror-assets')];
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('mirror DOM resource downloads respect configured bounded concurrency', async () => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const mirrorAssets = loadMirrorAssetsWith(async (url) => {
    calls += 1;
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return imageResponse(url);
  });
  const outputDir = path.join(tempRoot, 'bounded-output');
  const images = Array.from(
    { length: 12 },
    (_, index) => `<img src="https://assets.example/image-${index}.png">`,
  ).join('');

  const localized = await mirrorAssets.localizeMirrorHtml(
    `<!doctype html><html><body>${images}</body></html>`,
    {
      outputDir,
      baseUrl: 'https://assets.example/page',
      concurrency: 3,
    },
  );

  assert.equal(calls, 12);
  assert.ok(peak > 1, `expected actual parallelism, observed peak ${peak}`);
  assert.ok(peak <= 3, `configured concurrency 3 was exceeded by peak ${peak}`);
  assert.equal(localized.state.warnings.length, 0);
  assert.equal((localized.html.match(/assets\/mirror\//g) || []).length, 12);
});

test('concurrent duplicate mirror URLs still share one download promise', async () => {
  let calls = 0;
  const mirrorAssets = loadMirrorAssetsWith(async (url) => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return imageResponse(url);
  });
  const outputDir = path.join(tempRoot, 'deduplicated-output');
  const repeated = Array.from(
    { length: 10 },
    () => '<img src="https://assets.example/shared.png">',
  ).join('');

  const localized = await mirrorAssets.localizeMirrorHtml(
    `<!doctype html><html><body>${repeated}</body></html>`,
    {
      outputDir,
      baseUrl: 'https://assets.example/page',
      concurrency: 8,
    },
  );

  assert.equal(calls, 1);
  assert.equal(localized.state.assetCount, 1);
  assert.equal(localized.state.warnings.length, 0);
  assert.equal((localized.html.match(/assets\/mirror\//g) || []).length, 10);
});

test('third-party mirror asset failures stay remote without user-facing warnings', async () => {
  const mirrorAssets = loadMirrorAssetsWith(async (url) => {
    throw new Error(`download failed: ${url}`);
  });
  const outputDir = path.join(tempRoot, 'third-party-warning-output');
  const state = mirrorAssets.createMirrorAssetState(outputDir, {
    authorizedOrigin: 'https://source.example',
  });
  const localized = await mirrorAssets.localizeMirrorHtml(
    `<!doctype html><html><body>
      <img class="same-origin" src="/local.png">
      <img class="third-party" src="https://cdn.example/remote.png">
    </body></html>`,
    {
      outputDir,
      baseUrl: 'https://source.example/page',
      state,
    },
  );

  assert.equal(state.warnings.length, 1);
  assert.equal(state.warnings[0].url, 'https://source.example/local.png');
  assert.match(localized.html, /src="https:\/\/cdn\.example\/remote\.png"/);
});

test('same-origin asset URLs returning HTML are left remote without download warnings', async () => {
  const mirrorAssets = loadMirrorAssetsWith(async (url) => ({
    status: 200,
    headers: { 'content-type': 'text/html' },
    buffer: Buffer.from('<!doctype html><div id="app"></div>'),
    url,
    finalUrl: url,
  }));
  const outputDir = path.join(tempRoot, 'html-fallback-output');
  const state = mirrorAssets.createMirrorAssetState(outputDir, {
    authorizedOrigin: 'https://source.example',
  });
  const localized = await mirrorAssets.localizeMirrorHtml(
    '<!doctype html><html><body><img src="/missing-icon.svg"></body></html>',
    {
      outputDir,
      baseUrl: 'https://source.example/page',
      state,
    },
  );

  assert.equal(state.warnings.length, 0);
  assert.match(localized.html, /src="\/missing-icon\.svg"/);
});

test('missing CSS relative assets are removed instead of becoming local 404s', async () => {
  const mirrorAssets = loadMirrorAssetsWith(async (url) => {
    if (url.endsWith('/styles/site.css')) {
      const css = '.tab{background:url(../images/missing-tab.jpg) center no-repeat}';
      return {
        status: 200,
        headers: { 'content-type': 'text/css' },
        buffer: Buffer.from(css),
        url,
        finalUrl: url,
      };
    }
    const error = new Error(`HTTP 404 Not Found: ${url}`);
    error.code = 'HTTP_NOT_FOUND';
    throw error;
  });
  const outputDir = path.join(tempRoot, 'css-relative-fallback-output');
  const localized = await mirrorAssets.localizeMirrorHtml(
    '<!doctype html><html><head><link rel="stylesheet" href="https://source.example/styles/site.css"></head></html>',
    {
      outputDir,
      baseUrl: 'https://source.example/',
    },
  );

  assert.match(localized.html, /assets\/mirror\/[a-f0-9]{64}\.css/);
  const cssPath = path.join(outputDir, 'assets', 'mirror', localized.html.match(/assets\/mirror\/([^"]+\.css)/)[1]);
  const savedCss = await fsp.readFile(cssPath, 'utf8');
  assert.match(savedCss, /url\(""\)/);
  assert.doesNotMatch(savedCss, /\.\.\/images\/missing-tab\.jpg/);
});

test('failed stylesheet downloads are removed from static mirror output', async () => {
  const mirrorAssets = loadMirrorAssetsWith(async (url) => {
    throw new Error(`Remote service returned HTTP 404 for ${url}`);
  });
  const outputDir = path.join(tempRoot, 'failed-css-output');

  const localized = await mirrorAssets.localizeMirrorHtml(
    '<!doctype html><html><head><link rel="stylesheet" href="/css/missing.css"></head><body><p>ok</p></body></html>',
    {
      outputDir,
      baseUrl: 'https://example.test/page/',
    },
  );

  assert.doesNotMatch(localized.html, /missing\.css/);
  assert.match(localized.html, /<p>ok<\/p>/);
  assert.equal(localized.state.warnings.length, 1);
});

test('empty mirror image placeholders are removed before preview output', async () => {
  const mirrorAssets = loadMirrorAssetsWith(async (url) => imageResponse(url));
  const outputDir = path.join(tempRoot, 'empty-image-output');

  const localized = await mirrorAssets.localizeMirrorHtml(
    '<!doctype html><html><body><img alt=""><img src="https://example.test/ok.png" alt="ok"></body></html>',
    {
      outputDir,
      baseUrl: 'https://example.test/page/',
    },
  );

  assert.doesNotMatch(localized.html, /<img alt="">/);
  assert.equal((localized.html.match(/<img\b/g) || []).length, 1);
  assert.match(localized.html, /assets\/mirror\//);
});

test('maxAssets warnings and limits remain stable under concurrent localization', async () => {
  let calls = 0;
  const mirrorAssets = loadMirrorAssetsWith(async (url) => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return imageResponse(url);
  });
  const outputDir = path.join(tempRoot, 'asset-limit-output');
  const state = mirrorAssets.createMirrorAssetState(outputDir, { maxAssets: 2 });
  const images = Array.from(
    { length: 5 },
    (_, index) => `<img src="https://assets.example/limited-${index}.png">`,
  ).join('');

  const localized = await mirrorAssets.localizeMirrorHtml(
    `<!doctype html><html><body>${images}</body></html>`,
    {
      outputDir,
      baseUrl: 'https://assets.example/page',
      concurrency: 8,
      state,
    },
  );

  assert.equal(calls, 2);
  assert.equal(state.assetCount, 2);
  assert.equal(state.warnings.length, 3);
  assert.ok(state.warnings.every((item) => /Mirror asset limit of 2 reached/.test(item.message)));
  assert.equal((localized.html.match(/assets\/mirror\//g) || []).length, 2);
});

test('maxTotalBytes remains enforced when responses complete concurrently', async () => {
  let calls = 0;
  const mirrorAssets = loadMirrorAssetsWith(async (url) => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return imageResponse(url, Buffer.from('1234'));
  });
  const outputDir = path.join(tempRoot, 'byte-limit-output');
  const state = mirrorAssets.createMirrorAssetState(outputDir, {
    maxAssets: 10,
    maxTotalBytes: 5,
  });
  const images = Array.from(
    { length: 3 },
    (_, index) => `<img src="https://assets.example/bytes-${index}.png">`,
  ).join('');

  const localized = await mirrorAssets.localizeMirrorHtml(
    `<!doctype html><html><body>${images}</body></html>`,
    {
      outputDir,
      baseUrl: 'https://assets.example/page',
      concurrency: 3,
      state,
    },
  );

  assert.equal(calls, 3);
  assert.ok(state.totalBytes <= 5, `stored ${state.totalBytes} bytes despite a 5-byte limit`);
  assert.equal(state.totalBytes, 4);
  assert.equal(state.warnings.length, 2);
  assert.ok(state.warnings.every((item) => /total size limit reached/i.test(item.message)));
  assert.equal((localized.html.match(/assets\/mirror\//g) || []).length, 1);
});

test('link-only media is tracked separately from download failures', async () => {
  const mirrorAssets = loadMirrorAssetsWith(async (url, options = {}) => {
    if (options.method === 'HEAD') {
      return {
        status: 200,
        headers: { 'content-length': String(3 * 1024 * 1024) },
        buffer: Buffer.alloc(0),
        url,
        finalUrl: url,
      };
    }
    throw new Error(`unexpected media download: ${url}`);
  });
  const state = mirrorAssets.createMirrorAssetState(
    path.join(tempRoot, 'link-only-output'),
    { authorizedOrigin: 'https://source.example' },
  );
  const localized = await mirrorAssets.localizeMirrorHtml(
    '<!doctype html><html><body><video src="https://source.example/large.mp4"></video></body></html>',
    {
      baseUrl: 'https://source.example/page',
      state,
    },
  );

  assert.equal(state.warnings.length, 0);
  assert.equal(state.linkOnlyResources.size, 1);
  assert.match(localized.html, /src="https:\/\/source\.example\/large\.mp4"/);
  assert.match(localized.html, /<video[^>]+preload="none"/);
});
