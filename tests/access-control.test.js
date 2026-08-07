'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-access-control-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_CLIENT: 'sqlite',
  DATA_DIR: path.join(tempRoot, 'data'),
  DATABASE_FILE: path.join(tempRoot, 'data', 'cms.sqlite'),
  UPLOAD_DIR: path.join(tempRoot, 'uploads'),
  STATIC_OUTPUT_ROOT: path.join(tempRoot, 'generated-sites'),
  CMS_ADMIN_USER: 'access-test-admin',
  CMS_ADMIN_PASSWORD: 'access-test-password',
  CMS_SESSION_SECRET: 'access-test-session-secret-with-enough-entropy',
});

const db = require('../src/db');
const { createApp } = require('../src/app');

let server;
let baseUrl;
let siteA;
let siteB;
let contentB;

async function login(username, password) {
  const response = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password, next: '/' }),
    redirect: 'manual',
  });
  assert.equal(response.status, 302);
  const cookie = (response.headers.get('set-cookie') || '').match(/cms_session=[^;]+/)?.[0];
  assert.ok(cookie);
  return cookie;
}

async function csrf(cookie) {
  const response = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } });
  assert.equal(response.status, 200);
  return (await response.json()).csrfToken;
}

test.before(async () => {
  const app = await createApp();
  siteA = db.repositories.sites.create({
    name: '权限站点 A',
    slug: 'access-site-a',
    domain: 'https://a.example.test',
    description: '',
    outputDir: 'access-site-a',
  });
  siteB = db.repositories.sites.create({
    name: '权限站点 B',
    slug: 'access-site-b',
    domain: 'https://b.example.test',
    description: '',
    outputDir: 'access-site-b',
  });
  const siteAdmin = db.repositories.users.getByUsername('siteadmin');
  const editor = db.repositories.users.getByUsername('editor');
  db.repositories.users.update(siteAdmin.id, { siteId: siteA.id });
  db.repositories.users.update(editor.id, { siteId: siteA.id });
  contentB = db.repositories.contents.create({
    siteId: siteB.id,
    categoryId: null,
    title: '站点 B 内容',
    slug: 'site-b-content',
    summary: '',
    bodyHtml: '<p>站点 B 正文</p>',
    sourceUrl: 'https://b.example.test/content',
    sourceName: 'b.example.test',
    status: 'published',
    publishedAt: new Date().toISOString(),
  });

  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server?.listening) {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  await db.closeDatabase();
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('site-scoped accounts cannot read or write another site through pages and APIs', async () => {
  const cookie = await login('siteadmin', 'SiteAdmin@2026');
  const token = await csrf(cookie);

  const sitesResponse = await fetch(`${baseUrl}/api/sites`, { headers: { cookie } });
  assert.equal(sitesResponse.status, 200);
  assert.deepEqual((await sitesResponse.json()).map((item) => item.id), [siteA.id]);

  const dashboardResponse = await fetch(`${baseUrl}/api/dashboard`, { headers: { cookie } });
  assert.equal(dashboardResponse.status, 200);
  assert.equal((await dashboardResponse.json()).stats.sites, 1);

  const foreignContents = await fetch(`${baseUrl}/api/sites/${siteB.id}/contents`, { headers: { cookie } });
  assert.equal(foreignContents.status, 403);

  const foreignEditor = await fetch(`${baseUrl}/contents/${contentB.id}/edit`, {
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(foreignEditor.status, 403);

  const foreignPreview = await fetch(`${baseUrl}/preview/${siteB.id}/`, {
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(foreignPreview.status, 403);

  const foreignImport = await fetch(`${baseUrl}/api/import-jobs`, {
    method: 'POST',
    headers: {
      cookie,
      'x-csrf-token': token,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ siteId: String(siteB.id), url: 'https://b.example.test/' }),
  });
  assert.equal(foreignImport.status, 403);
});

test('editor keeps content and media access but cannot enter site-structure management', async () => {
  const cookie = await login('editor', 'Editor@2026');
  const ownContents = await fetch(`${baseUrl}/sites/${siteA.id}/contents`, {
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(ownContents.status, 200);

  const categories = await fetch(`${baseUrl}/sites/${siteA.id}/categories`, {
    headers: { cookie },
    redirect: 'manual',
  });
  assert.equal(categories.status, 403);
});
