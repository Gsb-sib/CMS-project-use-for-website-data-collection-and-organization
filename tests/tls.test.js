'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {
  createExpiredSelfSignedCertificate,
  createExpiredTrustedCertificate,
  createInvalidNonCaIntermediateChain,
  createExpiredCertificateWithoutServerAuth,
} = require('./helpers/tls-fixture');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-ai-cms-tls-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_CLIENT: 'sqlite',
  DATA_DIR: path.join(tempRoot, 'data'),
  DATABASE_FILE: path.join(tempRoot, 'data', 'cms.sqlite'),
  UPLOAD_DIR: path.join(tempRoot, 'uploads'),
  STATIC_OUTPUT_ROOT: path.join(tempRoot, 'generated-sites'),
});

const { requestOnce, safeFetch } = require('../src/services/fetcher');
const db = require('../src/db');

function requestOptions(overrides = {}) {
  return {
    maxBytes: 1024 * 1024,
    timeoutMs: 5_000,
    resolveAddress: async () => ({ address: '127.0.0.1', family: 4 }),
    ...overrides,
  };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test.after(async () => {
  await db.closeDatabase();
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('expired HTTPS certificates fail by default and succeed only when explicitly allowed', async () => {
  const fixture = createExpiredTrustedCertificate();
  const server = https.createServer({ key: fixture.key, cert: fixture.cert }, (_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<h1>expired certificate fixture</h1>');
  });
  const port = await listen(server);
  const url = new URL(`https://tls-fixture.example:${port}/`);
  try {
    await assert.rejects(
      requestOnce(url, requestOptions({ ca: fixture.ca })),
      (error) => error?.code === 'CERT_HAS_EXPIRED',
    );
    const response = await requestOnce(url, requestOptions({
      ca: fixture.ca,
      allowExpiredTls: true,
    }));
    assert.equal(response.status, 200);
    assert.match(response.buffer.toString('utf8'), /expired certificate fixture/);
  } finally {
    await close(server);
  }
});

test('allowExpiredTls does not allow self-signed, unknown-CA, or hostname-invalid certificates', async () => {
  const selfSigned = createExpiredSelfSignedCertificate();
  const selfSignedServer = https.createServer(selfSigned, (_request, response) => response.end('no'));
  const selfSignedPort = await listen(selfSignedServer);
  try {
    await assert.rejects(
      requestOnce(
        new URL(`https://tls-fixture.example:${selfSignedPort}/`),
        requestOptions({ allowExpiredTls: true }),
      ),
    );
  } finally {
    await close(selfSignedServer);
  }

  const expired = createExpiredTrustedCertificate();
  const unknownAuthorityServer = https.createServer(expired, (_request, response) => response.end('no'));
  const unknownAuthorityPort = await listen(unknownAuthorityServer);
  try {
    await assert.rejects(
      requestOnce(
        new URL(`https://tls-fixture.example:${unknownAuthorityPort}/`),
        requestOptions({ allowExpiredTls: true }),
      ),
    );
  } finally {
    await close(unknownAuthorityServer);
  }

  const wrongHostServer = https.createServer(expired, (_request, response) => response.end('no'));
  const wrongHostPort = await listen(wrongHostServer);
  try {
    await assert.rejects(
      requestOnce(
        new URL(`https://wrong-host.example:${wrongHostPort}/`),
        requestOptions({ ca: expired.ca, allowExpiredTls: true }),
      ),
      (error) => error?.code === 'ERR_TLS_CERT_ALTNAME_INVALID',
    );
  } finally {
    await close(wrongHostServer);
  }
});

test('allowExpiredTls rejects a chain that uses a CA:false end certificate as an issuer', async () => {
  const fixture = createInvalidNonCaIntermediateChain();
  const server = https.createServer(fixture, (_request, response) => response.end('must reject'));
  const port = await listen(server);
  try {
    await assert.rejects(
      requestOnce(
        new URL(`https://tls-fixture.example:${port}/`),
        requestOptions({ ca: fixture.ca, allowExpiredTls: true }),
      ),
    );
  } finally {
    await close(server);
  }
});

test('allowExpiredTls rejects a leaf certificate whose EKU excludes serverAuth', async () => {
  const fixture = createExpiredCertificateWithoutServerAuth();
  const server = https.createServer(fixture, (_request, response) => response.end('must reject'));
  const port = await listen(server);
  try {
    await assert.rejects(
      requestOnce(
        new URL(`https://tls-fixture.example:${port}/`),
        requestOptions({ ca: fixture.ca, allowExpiredTls: true }),
      ),
    );
  } finally {
    await close(server);
  }
});

test('allowExpiredTls does not alter ordinary HTTP requests', async () => {
  const server = http.createServer((_request, response) => response.end('plain-http-ok'));
  const port = await listen(server);
  try {
    const response = await requestOnce(
      new URL(`http://tls-fixture.example:${port}/`),
      requestOptions({ allowExpiredTls: true }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.buffer.toString('utf8'), 'plain-http-ok');
  } finally {
    await close(server);
  }
});

test('private-network and redirect SSRF checks remain strict', async () => {
  let requests = 0;
  await assert.rejects(
    safeFetch('http://127.0.0.1/private', {
      allowExpiredTls: true,
      authorizedOrigin: 'http://127.0.0.1',
      requestOnce: async () => {
        requests += 1;
        throw new Error('must not execute');
      },
    }),
    (error) => error?.code === 'ERR_PRIVATE_NETWORK_URL',
  );
  assert.equal(requests, 0);

  await assert.rejects(
    safeFetch('https://public.example/start', {
      allowExpiredTls: true,
      authorizedOrigin: 'https://public.example',
      requestOnce: async () => {
        requests += 1;
        return {
          status: 302,
          headers: { location: 'http://192.168.1.2/admin' },
          buffer: Buffer.alloc(0),
        };
      },
    }),
    (error) => error?.code === 'ERR_PRIVATE_NETWORK_URL',
  );
  assert.equal(requests, 1);
});

test('expired-certificate authorization is limited to the exact origin across redirects', async () => {
  const calls = [];
  const response = await safeFetch('https://source.example/start', {
    allowExpiredTls: true,
    authorizedOrigin: 'https://source.example',
    requestOnce: async (url, options) => {
      calls.push({ origin: url.origin, allowExpiredTls: options.allowExpiredTls });
      if (calls.length === 1) {
        return {
          status: 302,
          headers: { location: 'https://cdn.example/final' },
          buffer: Buffer.alloc(0),
        };
      }
      return { status: 200, headers: {}, buffer: Buffer.from('redirect-ok') };
    },
  });
  assert.equal(response.buffer.toString(), 'redirect-ok');
  assert.deepEqual(calls, [
    { origin: 'https://source.example', allowExpiredTls: true },
    { origin: 'https://cdn.example', allowExpiredTls: false },
  ]);
});

test('imports persist allowExpiredTls and refreshes reuse the saved policy', async () => {
  db.initDatabase({ seed: false });
  const site = db.repositories.sites.create({
    name: 'TLS 采集站点',
    slug: 'tls-import-site',
    domain: '',
    description: '',
    outputDir: 'tls-import-site',
  });
  db.repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<h1>{{site.name}}</h1>',
    contentTemplate: '<h1>{{content.title}}</h1>',
  });

  const fetcher = require('../src/services/fetcher');
  const originalFetchHtml = fetcher.fetchHtml;
  const fetchCalls = [];
  fetcher.fetchHtml = async (url, options) => {
    fetchCalls.push({ url, options });
    return {
      url,
      finalUrl: url,
      html: '<!doctype html><html><head><title>TLS legacy page</title></head><body><article><h1>TLS legacy page</h1><p>maintainable content</p></article></body></html>',
      headers: { 'content-type': 'text/html; charset=utf-8' },
      contentType: 'text/html; charset=utf-8',
      buffer: Buffer.alloc(0),
      status: 200,
    };
  };
  delete require.cache[require.resolve('../src/services/importer')];
  const importer = require('../src/services/importer');
  try {
    const imported = await importer.importUrl({
      siteId: site.id,
      url: 'https://legacy.example/page',
      slug: 'tls-legacy-page',
      status: 'published',
      useAI: false,
      downloadMediaFiles: false,
      allowExpiredTls: true,
    });
    assert.equal(imported.content.allowExpiredTls, 1);
    assert.equal(db.repositories.contents.get(imported.content.id).allowExpiredTls, 1);
    assert.equal(fetchCalls[0].options.allowExpiredTls, true);
    assert.equal(fetchCalls[0].options.authorizedOrigin, 'https://legacy.example');

    await importer.refreshMirror(imported.content.id);
    assert.equal(fetchCalls[1].options.allowExpiredTls, true);
    assert.equal(fetchCalls[1].options.authorizedOrigin, 'https://legacy.example');
  } finally {
    fetcher.fetchHtml = originalFetchHtml;
    delete require.cache[require.resolve('../src/services/importer')];
  }
});

test('mirror resource download and static publishing reuse the content TLS policy safely', async () => {
  db.initDatabase({ seed: false });
  const site = db.repositories.sites.create({
    name: 'TLS 资源站点',
    slug: 'tls-resource-site',
    domain: '',
    description: '',
    outputDir: 'tls-resource-site',
  });
  db.repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<!doctype html><html><body><h1>{{site.name}}</h1></body></html>',
    contentTemplate: '<!doctype html><html><body>{{{content.bodyHtml}}}</body></html>',
  });
  const sourceUrl = 'https://legacy-assets.example/page';
  const imageUrl = 'https://legacy-assets.example/logo.png';
  const content = db.repositories.contents.create({
    siteId: site.id,
    title: 'TLS resource mirror',
    slug: 'tls-resource-mirror',
    summary: '',
    bodyHtml: '',
    sourceUrl,
    sourceName: 'legacy-assets.example',
    status: 'published',
    publishedAt: '2026-07-16T00:00:00.000Z',
    renderMode: 'mirror',
    sourceSnapshotHtml: `<!doctype html><!-- cms-mirror-snapshot --><html><body><img src="${imageUrl}"></body></html>`,
    mirrorOverridesJson: '{}',
    allowExpiredTls: true,
  });

  const fetcher = require('../src/services/fetcher');
  const originalSafeFetch = fetcher.safeFetch;
  const resourceCalls = [];
  fetcher.safeFetch = async (url, options) => {
    resourceCalls.push({ url, options });
    return {
      status: 200,
      headers: { 'content-type': 'image/png' },
      buffer: Buffer.from('fake-png-resource'),
      url,
      finalUrl: url,
    };
  };
  delete require.cache[require.resolve('../src/services/mirror-assets')];
  delete require.cache[require.resolve('../src/services/publisher')];
  const publisher = require('../src/services/publisher');
  try {
    const generated = await publisher.generateContent(content.id);
    assert.equal(resourceCalls.length, 1);
    assert.equal(resourceCalls[0].url, imageUrl);
    assert.equal(resourceCalls[0].options.allowExpiredTls, true);
    assert.equal(resourceCalls[0].options.authorizedOrigin, 'https://legacy-assets.example');
    const html = await fsp.readFile(generated.file, 'utf8');
    assert.match(html, /assets\/mirror\/[a-f0-9]{64}\.png/);
    assert.equal(db.repositories.mirrorResources.list({ siteId: site.id }).length, 1);

    fetcher.safeFetch = async () => {
      throw new Error('published resources must be reused from the persistent local cache');
    };
    const regenerated = await publisher.generateContent(content.id);
    assert.match(await fsp.readFile(regenerated.file, 'utf8'), /assets\/mirror\//);
  } finally {
    fetcher.safeFetch = originalSafeFetch;
    delete require.cache[require.resolve('../src/services/mirror-assets')];
    delete require.cache[require.resolve('../src/services/publisher')];
  }
});
