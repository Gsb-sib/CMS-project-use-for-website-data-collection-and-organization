const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const cheerio = require('cheerio');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-ai-cms-test-'));
const testEnvironment = {
  NODE_ENV: 'test',
  DB_CLIENT: 'sqlite',
  DATA_DIR: path.join(tempRoot, 'data'),
  DATABASE_FILE: path.join(tempRoot, 'data', 'cms.sqlite'),
  UPLOAD_DIR: path.join(tempRoot, 'uploads'),
  STATIC_OUTPUT_ROOT: path.join(tempRoot, 'generated-sites'),
  CMS_ADMIN_USER: 'test-admin',
  CMS_ADMIN_PASSWORD: 'test-password',
  CMS_SESSION_SECRET: 'test-session-secret-with-enough-entropy',
};
const previousEnvironment = Object.fromEntries(
  Object.keys(testEnvironment).map((key) => [key, process.env[key]]),
);
Object.assign(process.env, testEnvironment);

const { config } = require('../src/config');
const {
  initDatabase,
  getDatabase,
  closeDatabase,
  repositories,
} = require('../src/db');
const { extractArticle, sanitizeContent, createMirrorSnapshot } = require('../src/services/extractor');
const {
  parseMirrorBlocks,
  normalizeMirrorOverrides,
  applyMirrorOverrides,
  linkLabelKey,
  rewriteMirrorContentLinks,
} = require('../src/services/mirror-editor');
const {
  generateSite,
  generateContent,
  resolveOutputDir,
  restoreMirrorTopHtml,
} = require('../src/services/publisher');
const { saveUploadedMedia } = require('../src/services/media');
const {
  createMirrorAssetState,
  localizeMirrorHtml,
  mirrorResourceRelativePath,
  localMirrorResourcePath,
} = require('../src/services/mirror-assets');
const { authMiddleware, createSession, readSession } = require('../src/middleware/auth');
const { createApp } = require('../src/app');
const { homeTemplate: defaultHomeTemplate, contentTemplate: defaultContentTemplate } = require('../src/default-templates');
const { collectCategoryContents, decorateContents } = require('../src/services/category-resolution');
const { extractSiteName } = require('../src/services/site-structure');

const LEGACY_HOME_TEMPLATE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{site.name}}</title><body><h1>{{site.name}}</h1>{{#each contents}}<article><a href="{{url}}">{{title}}</a></article>{{/each}}</body></html>';
const LEGACY_CONTENT_TEMPLATE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{content.title}} - {{site.name}}</title><body><a href="/">{{site.name}}</a><h1>{{content.title}}</h1>{{{content.bodyHtml}}}</body></html>';

const MIRROR_CONTENT_SNAPSHOT = '<!doctype html>\n<!-- cms-mirror-snapshot -->\n<html><body class="mirror-content"><h1>镜像原文 {{content.title}}</h1><p>镜像内容保持原样。</p></body></html>';
const MIRROR_HOME_SNAPSHOT = '<!doctype html>\n<!-- cms-mirror-snapshot -->\n<html><body class="mirror-home"><h1>镜像首页 {{site.name}}</h1><p>首页快照保持原样。</p></body></html>';

test('site name extraction prefers the document title over control text inside logo wrappers', () => {
  const name = extractSiteName(`<!doctype html><html><head>
    <title>Guangdong Public Resources Trading Association</title>
  </head><body>
    <div class="logo"><a href="/logout">Logout</a></div>
  </body></html>`, 'https://example.test/');

  assert.equal(name, 'Guangdong Public Resources Trading Association');
});

function resetDatabase() {
  getDatabase().exec('DELETE FROM sites; DELETE FROM sqlite_sequence;');
}

function createSite(overrides = {}) {
  return repositories.sites.create({
    name: '测试站点',
    slug: 'test-site',
    domain: 'https://example.test',
    description: '用于自动化测试的站点',
    outputDir: 'test-site',
    ...overrides,
  });
}

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test.after(async () => {
  closeDatabase();
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  for (const [key, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('database migration upgrades legacy contents with mirror rendering columns and defaults', () => {
  const legacyFile = path.join(tempRoot, 'legacy', 'cms.sqlite');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  const legacy = new DatabaseSync(legacyFile);
  legacy.exec(`
    CREATE TABLE contents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL,
      category_id INTEGER,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      body_html TEXT NOT NULL DEFAULT '',
      source_url TEXT,
      source_name TEXT NOT NULL DEFAULT '',
      cover_media_id INTEGER,
      status TEXT NOT NULL DEFAULT 'draft',
      published_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (site_id, slug)
    ) STRICT;
    INSERT INTO contents (site_id, title, slug, status) VALUES (1, '旧内容', 'legacy-content', 'draft');
    PRAGMA user_version = 1;
  `);
  legacy.close();

  initDatabase({ filename: legacyFile, seed: false });
  const columns = new Set(
    getDatabase().prepare('PRAGMA table_info(contents)').all().map((column) => column.name),
  );
  assert.equal(columns.has('render_mode'), true);
  assert.equal(columns.has('source_snapshot_html'), true);
  assert.equal(columns.has('mirror_overrides_json'), true);
  assert.equal(columns.has('allow_expired_tls'), true);
  assert.equal(columns.has('content_type'), true);
  assert.equal(columns.has('product_data_json'), true);
  assert.equal(getDatabase().prepare('PRAGMA user_version').get().user_version, 6);
  assert.equal(
    getDatabase().prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'mirror_resources'").get().count,
    1,
  );
  assert.equal(
    new Set(getDatabase().prepare('PRAGMA table_info(templates)').all().map((column) => column.name))
      .has('home_mirror_content_id'),
    true,
  );
  const migrated = repositories.contents.get(1);
  assert.equal(migrated.renderMode, 'template');
  assert.equal(migrated.sourceSnapshotHtml, '');
  assert.equal(migrated.mirrorOverridesJson, '{}');
  assert.equal(migrated.allowExpiredTls, 0);
  assert.equal(migrated.contentType, 'article');
  assert.equal(migrated.productDataJson, '{}');

  closeDatabase();
});

test('failed mirror resource migration rolls back schema, data, and user_version and can be retried', () => {
  const legacyFile = path.join(tempRoot, 'failed-resource-migration', 'cms.sqlite');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  const legacy = new DatabaseSync(legacyFile);
  legacy.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      domain TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      output_dir TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE TABLE mirror_resources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      source_url TEXT NOT NULL,
      final_url TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      size INTEGER NOT NULL CHECK (size >= 0),
      relative_path TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (site_id, source_url)
    ) STRICT;
    INSERT INTO mirror_resources (
      site_id, source_url, final_url, file_name, mime_type, size, relative_path
    ) VALUES (
      999, 'https://assets.example/migration.png', 'https://assets.example/migration.png',
      'migration.png', 'image/png', 4, 'site-999/mirror/migration.png'
    );
    PRAGMA user_version = 3;
  `);
  const originalSchema = legacy.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mirror_resources'",
  ).get().sql;
  legacy.close();

  assert.throws(() => initDatabase({ filename: legacyFile, seed: false }));
  closeDatabase();

  const failed = new DatabaseSync(legacyFile);
  assert.equal(
    failed.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mirror_resources'").get().sql,
    originalSchema,
    'a failed migration must restore the original table definition',
  );
  assert.equal(
    failed.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'mirror_resources_legacy'").get().count,
    0,
  );
  assert.deepEqual(
    failed.prepare('SELECT site_id, source_url, relative_path FROM mirror_resources').all()
      .map((row) => ({ ...row })),
    [{ site_id: 999, source_url: 'https://assets.example/migration.png', relative_path: 'site-999/mirror/migration.png' }],
  );
  assert.equal(failed.prepare('PRAGMA user_version').get().user_version, 3);
  failed.prepare(
    "INSERT INTO sites (id, name, slug, output_dir) VALUES (999, 'Recovered site', 'recovered-site', 'recovered-site')",
  ).run();
  failed.close();

  initDatabase({ filename: legacyFile, seed: false });
  assert.equal(getDatabase().prepare('PRAGMA user_version').get().user_version, 6);
  const migrated = repositories.mirrorResources.getBySiteAndUrl(
    999,
    'https://assets.example/migration.png',
    'asset',
  );
  assert.ok(migrated);
  assert.equal(migrated.contentHash, '');
  closeDatabase();
});

test('database migration replaces only exact legacy default templates', () => {
  const legacyFile = path.join(tempRoot, 'legacy-templates', 'cms.sqlite');
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  const legacy = new DatabaseSync(legacyFile);
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      domain TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      output_dir TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE TABLE templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL UNIQUE REFERENCES sites(id) ON DELETE CASCADE,
      home_template TEXT NOT NULL,
      content_template TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE TABLE contents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      category_id INTEGER,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      body_html TEXT NOT NULL DEFAULT '',
      source_url TEXT,
      source_name TEXT NOT NULL DEFAULT '',
      cover_media_id INTEGER,
      status TEXT NOT NULL DEFAULT 'draft',
      published_at TEXT,
      render_mode TEXT NOT NULL DEFAULT 'template',
      source_snapshot_html TEXT NOT NULL DEFAULT '',
      mirror_overrides_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (site_id, slug)
    ) STRICT;
  `);
  const insertSite = legacy.prepare(
    'INSERT INTO sites (name, slug, output_dir) VALUES (?, ?, ?)',
  );
  const insertTemplate = legacy.prepare(
    'INSERT INTO templates (site_id, home_template, content_template) VALUES (?, ?, ?)',
  );
  const defaultsSiteId = Number(insertSite.run('旧默认模板站点', 'legacy-defaults', 'legacy-defaults').lastInsertRowid);
  const customSiteId = Number(insertSite.run('自定义模板站点', 'custom-templates', 'custom-templates').lastInsertRowid);
  const mirrorSiteId = Number(insertSite.run('镜像主页站点', 'mirror-home', 'mirror-home').lastInsertRowid);
  const ambiguousSiteId = Number(insertSite.run('重复镜像站点', 'ambiguous-home', 'ambiguous-home').lastInsertRowid);
  const customHome = '<!doctype html><html><body><main class="custom-home">自定义主页</main></body></html>';
  const customContent = '<!doctype html><html><body><article class="custom-content">{{content.title}}</article></body></html>';
  insertTemplate.run(defaultsSiteId, LEGACY_HOME_TEMPLATE, LEGACY_CONTENT_TEMPLATE);
  insertTemplate.run(customSiteId, customHome, customContent);
  insertTemplate.run(mirrorSiteId, MIRROR_HOME_SNAPSHOT, customContent);
  insertTemplate.run(ambiguousSiteId, MIRROR_HOME_SNAPSHOT, customContent);
  const insertMirror = legacy.prepare(`
    INSERT INTO contents (
      site_id, title, slug, status, render_mode, source_snapshot_html
    ) VALUES (?, ?, ?, 'published', 'mirror', ?)
  `);
  const uniqueMirrorId = Number(insertMirror.run(
    mirrorSiteId, '唯一主页镜像', 'unique-home', MIRROR_HOME_SNAPSHOT,
  ).lastInsertRowid);
  insertMirror.run(ambiguousSiteId, '重复主页镜像一', 'duplicate-home-1', MIRROR_HOME_SNAPSHOT);
  insertMirror.run(ambiguousSiteId, '重复主页镜像二', 'duplicate-home-2', MIRROR_HOME_SNAPSHOT);
  legacy.exec('PRAGMA user_version = 1');
  legacy.close();

  initDatabase({ filename: legacyFile, seed: false });

  const migratedDefaults = repositories.templates.getBySiteId(defaultsSiteId);
  assert.equal(migratedDefaults.homeTemplate, defaultHomeTemplate);
  assert.equal(migratedDefaults.contentTemplate, defaultContentTemplate);

  const preservedCustom = repositories.templates.getBySiteId(customSiteId);
  assert.equal(preservedCustom.homeTemplate, customHome);
  assert.equal(preservedCustom.contentTemplate, customContent);

  const preservedMirror = repositories.templates.getBySiteId(mirrorSiteId);
  assert.equal(preservedMirror.homeTemplate, MIRROR_HOME_SNAPSHOT);
  assert.equal(preservedMirror.contentTemplate, customContent);
  assert.equal(preservedMirror.homeMirrorContentId, uniqueMirrorId);
  assert.equal(repositories.templates.getBySiteId(ambiguousSiteId).homeMirrorContentId, null);

  closeDatabase();
});

test('database initialization creates the schema and default site in a temporary directory', () => {
  const seededFile = path.join(tempRoot, 'seeded', 'cms.sqlite');
  fs.mkdirSync(path.dirname(seededFile), { recursive: true });
  initDatabase({ filename: seededFile });

  assert.equal(fs.existsSync(seededFile), true);
  assert.equal(getDatabase().prepare('PRAGMA user_version').get().user_version, 6);
  const tableNames = getDatabase().prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all().map((row) => row.name);
  for (const table of ['sites', 'categories', 'contents', 'templates', 'media', 'mirror_resources', 'link_label_rules']) {
    assert.ok(tableNames.includes(table), `missing table: ${table}`);
  }
  const mirrorResourceColumns = getDatabase().prepare('PRAGMA table_info(mirror_resources)').all();
  assert.deepEqual(
    mirrorResourceColumns.map(({ name }) => name),
    ['id', 'site_id', 'source_url', 'resource_type', 'final_url', 'file_name', 'mime_type', 'size', 'content_hash', 'relative_path', 'created_at', 'updated_at'],
  );
  assert.equal(
    mirrorResourceColumns.some(({ type }) => String(type).toUpperCase().includes('BLOB')),
    false,
    'resource bytes must remain on disk rather than in SQLite',
  );
  const demo = repositories.sites.getBySlug('demo');
  assert.equal(demo.name, '示例站点');
  assert.ok(repositories.templates.getBySiteId(demo.id));
  assert.equal(repositories.contents.getPublished(demo.id).length, 1);

  closeDatabase();
});

test('repositories provide isolated CRUD for sites, categories, contents, templates, and media', () => {
  const crudFile = path.join(tempRoot, 'crud', 'cms.sqlite');
  fs.mkdirSync(path.dirname(crudFile), { recursive: true });
  initDatabase({ filename: crudFile, seed: false });

  const site = createSite({ outputDir: 'crud-site' });
  assert.equal(repositories.sites.getBySlug(site.slug).id, site.id);
  assert.equal(repositories.sites.update(site.id, { description: '已更新' }).description, '已更新');

  const category = repositories.categories.create({
    siteId: site.id,
    parentId: null,
    name: '新闻',
    slug: 'news',
    sortOrder: 10,
    isVisible: true,
  });
  assert.equal(repositories.categories.list({ siteId: site.id })[0].id, category.id);
  assert.equal(repositories.categories.update(category.id, { name: '最新新闻' }).name, '最新新闻');

  const media = repositories.media.create({
    siteId: site.id,
    originalName: 'cover.png',
    fileName: 'cover.png',
    mimeType: 'image/png',
    size: 8,
    relativePath: `site-${site.id}/cover.png`,
    sourceUrl: null,
  });
  assert.equal(repositories.media.list({ siteId: site.id, type: 'image' })[0].id, media.id);
  assert.equal(repositories.media.update(media.id, { originalName: 'updated.png' }).originalName, 'updated.png');

  const mirrorResource = repositories.mirrorResources.upsertForSiteUrl(
    site.id,
    'https://legacy.example/site.css',
    {
      finalUrl: 'https://cdn.example/site.css',
      fileName: 'site.css',
      mimeType: 'text/css',
      size: 12,
      relativePath: `site-${site.id}/mirror/site.css`,
    },
  );
  assert.equal(
    repositories.mirrorResources.getBySiteAndUrl(site.id, 'https://legacy.example/site.css').id,
    mirrorResource.id,
  );
  assert.equal(
    repositories.mirrorResources.upsertForSiteUrl(site.id, 'https://legacy.example/site.css', { size: 18 }).size,
    18,
  );

  const content = repositories.contents.create({
    siteId: site.id,
    categoryId: category.id,
    title: '第一篇文章',
    slug: 'first-article',
    summary: '摘要',
    bodyHtml: '<p>正文</p>',
    sourceUrl: null,
    sourceName: '',
    coverMediaId: media.id,
    status: 'published',
    publishedAt: '2026-07-14T00:00:00.000Z',
  });
  assert.equal(repositories.contents.getPublished(site.id)[0].id, content.id);
  assert.equal(repositories.contents.update(content.id, { title: '更新后的文章' }).title, '更新后的文章');

  const template = repositories.templates.upsertForSite(site.id, {
    homeTemplate: '<h1>{{site.name}}</h1>',
    contentTemplate: '<h1>{{content.title}}</h1>',
  });
  assert.equal(repositories.templates.getBySiteId(site.id).id, template.id);
  assert.equal(
    repositories.templates.upsertForSite(site.id, { contentTemplate: '<article>{{content.title}}</article>' }).contentTemplate,
    '<article>{{content.title}}</article>',
  );

  assert.equal(repositories.contents.delete(content.id), true);
  assert.equal(repositories.media.delete(media.id), true);
  assert.equal(repositories.categories.delete(category.id), true);
  assert.equal(repositories.templates.delete(template.id), true);
  assert.equal(repositories.mirrorResources.delete(mirrorResource.id), true);
  assert.equal(repositories.sites.delete(site.id), true);
  assert.equal(repositories.sites.get(site.id), null);
});

test('content category relations aggregate parent categories and keep one shared content record', () => {
  resetDatabase();
  const site = createSite({ slug: 'shared-category-site', outputDir: 'shared-category-site' });
  const parent = repositories.categories.create({
    siteId: site.id,
    name: '实验耗材',
    slug: 'lab',
    sortOrder: 0,
    isVisible: true,
  });
  const first = repositories.categories.create({
    siteId: site.id,
    parentId: parent.id,
    name: '细胞筛网',
    slug: 'cell-filter',
    sortOrder: 0,
    isVisible: true,
  });
  const second = repositories.categories.create({
    siteId: site.id,
    parentId: parent.id,
    name: '培养皿',
    slug: 'culture-dish',
    sortOrder: 1,
    isVisible: true,
  });
  const content = repositories.contents.create({
    siteId: site.id,
    categoryId: first.id,
    title: '共享商品',
    slug: 'shared-product',
    summary: '',
    bodyHtml: '<p>商品内容</p>',
    sourceUrl: 'https://example.test/productDetail/shared',
    sourceName: 'example.test',
    status: 'draft',
  });
  repositories.contentCategories.attachMany(site.id, content.id, [first.id, second.id]);
  const assignments = repositories.contentCategories.listForContent(content.id);
  const decorated = decorateContents([content], [parent, first, second], assignments);

  assert.deepEqual(assignments.map((item) => item.categoryId), [first.id, second.id]);
  assert.deepEqual(decorated[0].categoryIds, [first.id, second.id]);
  assert.equal(collectCategoryContents(parent, [content], [parent, first, second], assignments).length, 1);
  assert.equal(collectCategoryContents(second, [content], [parent, first, second], assignments)[0].id, content.id);
});

test('repeated site imports reuse the existing category hierarchy', async () => {
  resetDatabase();
  const site = createSite({ slug: 'reuse-category-site', outputDir: 'reuse-category-site' });
  const root = repositories.categories.create({
    siteId: site.id,
    name: 'Product Showcase',
    slug: 'products',
    sortOrder: 0,
    isVisible: true,
  });
  const child = repositories.categories.create({
    siteId: site.id,
    parentId: root.id,
    name: 'Lab Supplies',
    slug: 'lab-supplies',
    sortOrder: 0,
    isVisible: true,
  });
  const { createOrReuseImportCategories } = require('../src/services/importer');

  const result = await createOrReuseImportCategories(site.id, [
    { key: 'commerce-products', name: 'Product Showcase', slug: 'products', parentKey: null, depth: 0 },
    { key: 'commerce-products/lab-supplies', name: 'Lab Supplies', slug: 'lab-supplies', parentKey: 'commerce-products', depth: 1 },
  ]);

  assert.equal(result.createdCategories.length, 0);
  assert.equal(result.reusedCategories.length, 2);
  assert.equal(result.categoryIdByKey.get('commerce-products'), root.id);
  assert.equal(result.categoryIdByKey.get('commerce-products/lab-supplies'), child.id);
  assert.equal(repositories.categories.list({ siteId: site.id, limit: 5000 }).length, 2);
});

test('product extraction survives missing detail roots and keeps fields plus images', () => {
  const html = `<!doctype html><html><body><main>
    <h1>Test Product</h1>
    <img src="/productDetail/imgs/main.jpg">
    <table>
      <tr><th>\u54c1\u724c</th><td>Demo Brand</td></tr>
      <tr><th>\u8d27\u53f7</th><td>SKU-1</td></tr>
      <tr><th>\u5e93\u5b58</th><td>999</td></tr>
    </table>
  </main></body></html>`;
  const result = extractArticle(html, 'https://www.rjmart.cn/productDetail/1', {
    productHint: {
      title: 'Hint Product',
      price: '\u767b\u5f55\u53ef\u89c1',
      images: [{ url: 'https://img.example.test/p.jpg' }],
    },
  });

  assert.equal(result.type, 'product');
  assert.equal(result.title, 'Hint Product');
  assert.equal(result.product.brand, 'Demo Brand');
  assert.equal(result.product.sku, 'SKU-1');
  assert.equal(result.product.stock, '999');
  assert.equal(result.product.price, '\u767b\u5f55\u53ef\u89c1');
  assert.equal(result.product.images.length, 2);
  assert.ok(result.bodyHtml.includes('cms-product-gallery'));
});

test('product imports use the unified product category and keep source category trace', async () => {
  resetDatabase();
  const site = createSite({ slug: 'product-bucket-site', outputDir: 'product-bucket-site' });
  const productInfo = repositories.categories.create({
    siteId: site.id,
    name: '商品信息',
    slug: 'product-info',
    sortOrder: 0,
    isVisible: true,
  });
  const oldCategory = repositories.categories.create({
    siteId: site.id,
    name: '免疫组化',
    slug: 'ihc',
    sortOrder: 1,
    isVisible: true,
  });
  const existing = repositories.contents.create({
    siteId: site.id,
    categoryId: oldCategory.id,
    title: '旧商品',
    slug: 'old-product',
    summary: '',
    bodyHtml: '<p>旧商品内容</p>',
    sourceUrl: 'https://www.rjmart.cn/productDetail/200000000001',
    sourceName: 'rjmart',
    status: 'draft',
  });
  repositories.contentCategories.attachMany(site.id, existing.id, [oldCategory.id]);

  const fetcherPath = require.resolve('../src/services/fetcher');
  const importerPath = require.resolve('../src/services/importer');
  const fetcher = require(fetcherPath);
  const originalFetchHtml = fetcher.fetchHtml;
  const originalImporterModule = require.cache[importerPath];
  fetcher.fetchHtml = async () => ({
    url: 'https://www.rjmart.cn/productDetail/200000000001',
    html: `<!doctype html><html><body><main>
      <h1>七色多重荧光显色试剂盒</h1>
      <img src="/images/product.png">
      <table><tr><th>品牌</th><td>达优</td></tr><tr><th>货号</th><td>SKU-1</td></tr></table>
      <section class="ZenEditor"><p>商品详情说明</p></section>
    </main></body></html>`,
  });
  delete require.cache[importerPath];

  try {
    const mockedImporter = require(importerPath);
    const result = await mockedImporter.importUrl({
      siteId: site.id,
      url: 'https://www.rjmart.cn/productDetail/200000000001',
      categoryId: productInfo.id,
      categoryIds: [productInfo.id],
      productHint: {
        categorySource: {
          path: '生物试剂 / 免疫学 / 免疫组化',
          names: ['生物试剂', '免疫学', '免疫组化'],
          keys: ['commerce-products/bio', 'commerce-products/bio/immunology', 'commerce-products/bio/immunology/ihc'],
        },
      },
      useAI: false,
      downloadMediaFiles: false,
      refreshExistingProduct: true,
    });
    const assignments = repositories.contentCategories.listForContent(result.content.id);
    const productData = JSON.parse(result.content.productDataJson || '{}');

    assert.equal(result.content.id, existing.id);
    assert.equal(result.content.contentType, 'product');
    assert.deepEqual(assignments.map((item) => item.categoryId), [productInfo.id]);
    assert.equal(productData.categorySource.path, '生物试剂 / 免疫学 / 免疫组化');
  } finally {
    fetcher.fetchHtml = originalFetchHtml;
    delete require.cache[importerPath];
    if (originalImporterModule) require.cache[importerPath] = originalImporterModule;
  }
});

test('commerce preview renders category products inside the mirrored shop shell', async () => {
  resetDatabase();
  const site = createSite({
    name: '锐竞商品站',
    slug: 'commerce-preview-site',
    outputDir: 'commerce-preview-site',
    domain: 'https://www.rjmart.cn',
  });
  const productsRoot = repositories.categories.create({
    siteId: site.id,
    parentId: null,
    name: '商品展示',
    slug: 'products',
    sortOrder: 1,
    isVisible: 1,
  });
  const labCategory = repositories.categories.create({
    siteId: site.id,
    parentId: productsRoot.id,
    name: '实验耗材',
    slug: 'lab',
    sortOrder: 2,
    isVisible: 1,
  });
  const productInfo = repositories.categories.create({
    siteId: site.id,
    parentId: productsRoot.id,
    name: '商品信息',
    slug: 'product-info',
    sortOrder: 3,
    isVisible: 1,
  });
  const shell = '<!doctype html><html><head><title>原站商品详情</title></head><body class="page-productDetail"><div class="mainHeader">锐竞采购平台</div><div class="rj_r-shop-detail shop_product-detail">旧详情区域</div><div class="footer-root-wrapper">原站页脚</div></body></html>';
  const product = repositories.contents.create({
    siteId: site.id,
    categoryId: productInfo.id,
    title: '七色多重荧光显色试剂盒',
    slug: 'color-kit',
    summary: '',
    bodyHtml: '<p>商品详情</p>',
    sourceUrl: 'https://www.rjmart.cn/productDetail/1001',
    sourceName: 'rjmart',
    coverMediaId: null,
    status: 'published',
    publishedAt: '2026-07-15T00:00:00.000Z',
    renderMode: 'mirror',
    sourceSnapshotHtml: shell,
    mirrorOverridesJson: '{}',
    contentType: 'product',
    productDataJson: JSON.stringify({
      brand: '达优',
      sku: 'SKU-1',
      price: '128',
      categorySource: { path: '实验耗材 / 免疫学', names: ['实验耗材', '免疫学'] },
      images: [],
    }),
  });
  repositories.contentCategories.attachMany(site.id, product.id, [productInfo.id]);

  const result = await generateSite(site.id, {
    previewMode: true,
    previewPath: 'categories/lab/index.html',
  });
  const html = await fsp.readFile(path.join(result.outputDir, 'categories', 'lab', 'index.html'), 'utf8');
  assert.match(html, /锐竞采购平台/);
  assert.match(html, /cms-commerce-preview/);
  assert.match(html, /七色多重荧光显色试剂盒/);
  assert.match(html, /品牌：达优/);
  assert.doesNotMatch(html, /旧详情区域/);
  assert.doesNotMatch(html, /暂无已发布内容/);
});

test('commerce preview keeps the captured homepage mirror on the site homepage', async () => {
  resetDatabase();
  const site = createSite({
    name: 'Commerce Homepage Preview',
    slug: 'commerce-home-preview',
    outputDir: 'commerce-home-preview',
    domain: 'https://www.rjmart.cn',
  });
  const productsRoot = repositories.categories.create({
    siteId: site.id,
    parentId: null,
    name: 'Product Showcase',
    slug: 'products',
    sortOrder: 1,
    isVisible: 1,
  });
  const homepageShell = '<!doctype html><html><head><title>Commerce Home</title></head><body class="home-shell"><header>REAL_HOME_HEADER</header><main class="home-banner">REAL_HOME_CONTENT</main><footer>REAL_HOME_FOOTER</footer></body></html>';
  const homepage = repositories.contents.create({
    siteId: site.id,
    categoryId: null,
    title: 'Commerce Home',
    slug: 'commerce-homepage',
    summary: '',
    bodyHtml: '',
    sourceUrl: 'https://www.rjmart.cn/',
    sourceName: 'rjmart',
    status: 'published',
    publishedAt: '2026-08-04T00:00:00.000Z',
    renderMode: 'mirror',
    sourceSnapshotHtml: homepageShell,
    mirrorOverridesJson: '{}',
    contentType: 'article',
  });
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<!doctype html><html><body>ORDINARY_HOME</body></html>',
    contentTemplate: '<!doctype html><html><body>{{content.title}}</body></html>',
  });
  for (const [index, title] of ['Product A', 'Product B', 'Product C'].entries()) {
    const product = repositories.contents.create({
      siteId: site.id,
      categoryId: productsRoot.id,
      title,
      slug: `product-${index + 1}`,
      summary: '',
      bodyHtml: `<p>${title} details</p>`,
      sourceUrl: `https://www.rjmart.cn/productDetail/${index + 1}`,
      sourceName: 'rjmart',
      status: 'published',
      publishedAt: '2026-08-04T00:00:00.000Z',
      renderMode: 'mirror',
      sourceSnapshotHtml: '<!doctype html><html><body><div class="rj_r-shop-detail shop_product-detail">PRODUCT_DETAIL_SHELL</div></body></html>',
      mirrorOverridesJson: '{}',
      contentType: 'product',
      productDataJson: JSON.stringify({
        brand: 'Brand',
        sku: `SKU-${index + 1}`,
        categorySource: { path: 'Product Showcase', names: ['Product Showcase'] },
        images: [],
      }),
    });
    repositories.contentCategories.attachMany(site.id, product.id, [productsRoot.id]);
  }
  const template = repositories.templates.getBySiteId(site.id);
  repositories.templates.update(template.id, {
    homeMirrorContentId: homepage.id,
    homeTemplate: homepageShell,
  });

  const result = await generateSite(site.id, { previewMode: true });
  const html = await fsp.readFile(path.join(result.outputDir, 'index.html'), 'utf8');
  assert.match(html, /REAL_HOME_HEADER/);
  assert.match(html, /REAL_HOME_CONTENT/);
  assert.match(html, /REAL_HOME_FOOTER/);
  assert.doesNotMatch(html, /cms-commerce-preview/);
  assert.doesNotMatch(html, /PRODUCT_DETAIL_SHELL/);
});

test('commerce homepage preview restores category flyout from the captured category tree', async () => {
  resetDatabase();
  const site = createSite({
    name: 'Commerce Category Flyout',
    slug: 'commerce-category-flyout',
    outputDir: 'commerce-category-flyout',
    domain: 'https://www.rjmart.cn',
  });
  const productsRoot = repositories.categories.create({
    siteId: site.id,
    parentId: null,
    name: '\u5546\u54c1\u5c55\u793a',
    slug: 'products',
    sortOrder: 0,
    isVisible: 1,
  });
  const lab = repositories.categories.create({
    siteId: site.id,
    parentId: productsRoot.id,
    name: '\u5b9e\u9a8c\u8017\u6750',
    slug: 'rjmart-category-1',
    sortOrder: 0,
    isVisible: 1,
  });
  repositories.categories.create({
    siteId: site.id,
    parentId: productsRoot.id,
    name: '\u751f\u7269\u8bd5\u5242',
    slug: 'rjmart-category-518',
    sortOrder: 1,
    isVisible: 1,
  });
  const pcr = repositories.categories.create({
    siteId: site.id,
    parentId: lab.id,
    name: 'PCR/\u7535\u6cf3\u7c7b',
    slug: 'pcr',
    sortOrder: 0,
    isVisible: 1,
  });
  repositories.categories.create({
    siteId: site.id,
    parentId: pcr.id,
    name: 'PCR\u8017\u6750',
    slug: 'pcr-consumables',
    sortOrder: 0,
    isVisible: 1,
  });
  const homepageShell = `<!doctype html><html><head><title>Commerce Home</title></head><body>
    <div id="goodsClassify">
      <div class="nav-view-subtitle">
        <div class="nav-view-subtitle-list">
          <div><div class="nav-view-subtitle-itemWrap"><div class="icon-category-1"></div><p class="nav-view-subtitle-txt">\u5b9e\u9a8c\u8017\u6750</p><span class="nav-view-subtitle-item-goright"></span></div></div>
        </div>
      </div>
    </div>
    <div class="ProductFeeds-wrap">
      <div class="capsule-tabs-wrap">
        <div class="capsule-tabs-scroll">
          <div class="capsule-tabs-item-custom FeedTabs-item item-recommend FeedTabs-item-active" eid="recommend">\u4e25\u9009\u63a8\u8350</div>
          <div class="capsule-tabs-item-custom FeedTabs-item item-category-518" eid="518">\u751f\u7269\u8bd5\u5242</div>
        </div>
        <div class="capsule-tabs-arrow capsule-tabs-arrow-left"></div>
        <div class="capsule-tabs-arrow capsule-tabs-arrow-right"></div>
      </div>
    </div>
  </body></html>`;
  const homepage = repositories.contents.create({
    siteId: site.id,
    categoryId: null,
    title: 'Commerce Home',
    slug: 'commerce-homepage',
    summary: '',
    bodyHtml: '',
    sourceUrl: 'https://www.rjmart.cn/',
    sourceName: 'rjmart',
    status: 'published',
    publishedAt: '2026-08-04T00:00:00.000Z',
    renderMode: 'mirror',
    sourceSnapshotHtml: homepageShell,
    mirrorOverridesJson: '{}',
    contentType: 'article',
  });
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: homepageShell,
    contentTemplate: '<!doctype html><html><body>{{content.title}}</body></html>',
    homeMirrorContentId: homepage.id,
  });

  const result = await generateSite(site.id, { previewMode: true });
  const html = await fsp.readFile(path.join(result.outputDir, 'index.html'), 'utf8');
  assert.match(html, /data-cms-commerce-category-flyout/);
  assert.match(html, /data-cms-flyout-index="0"/);
  assert.match(html, /PCR\/\u7535\u6cf3\u7c7b/);
  assert.match(html, /PCR\u8017\u6750/);
  assert.match(html, /prepareCommerceCategoryFlyout/);
  assert.match(html, /data-cms-preview-href="categories\/rjmart-category-1\/"/);
  assert.match(html, /data-cms-preview-href="categories\/rjmart-category-518\/"/);
  assert.match(html, /data-cms-preview-mode="recommend"/);
  assert.match(html, /prepareCommerceFeedTabs/);
});

test('commerce site imports save and bind the homepage mirror before product details', async () => {
  resetDatabase();
  const site = createSite({
    name: '商品采集站',
    slug: 'commerce-home-import',
    outputDir: 'commerce-home-import',
    domain: 'https://shop.example.test',
  });
  const fetcherPath = require.resolve('../src/services/fetcher');
  const structurePath = require.resolve('../src/services/site-structure');
  const importerPath = require.resolve('../src/services/importer');
  const fetcher = require(fetcherPath);
  const originalFetchHtml = fetcher.fetchHtml;
  const originalStructureModule = require.cache[structurePath];
  const originalImporterModule = require.cache[importerPath];
  const fixtures = new Map([
    ['https://shop.example.test/', `<!doctype html><html><head><title>商品商城首页</title></head><body class="home-shell">
      <header>真实商城首页头部</header>
      <nav><a href="/productDetail/1001">七色多重荧光显色试剂盒</a><a href="/productDetail/1002">商品 B</a><a href="/productDetail/1003">商品 C</a></nav>
      <main>购物车 商品 价格 品牌 货号 商家 协议价 加入购物车</main>
    </body></html>`],
    ['https://shop.example.test/productDetail/1001', `<!doctype html><html><body><main class="page-productDetail">
      <h1>七色多重荧光显色试剂盒</h1>
      <img src="/images/product.png">
      <table><tr><th>品牌</th><td>达优</td></tr><tr><th>货号</th><td>SKU-1</td></tr></table>
      <section class="ZenEditor"><p>商品详情说明</p></section>
    </main></body></html>`],
    ['https://shop.example.test/productDetail/1002', `<!doctype html><html><body><main class="page-productDetail">
      <h1>商品 B</h1><table><tr><th>品牌</th><td>品牌 B</td></tr><tr><th>货号</th><td>SKU-2</td></tr></table><section class="ZenEditor"><p>商品 B 详情说明</p></section>
    </main></body></html>`],
    ['https://shop.example.test/productDetail/1003', `<!doctype html><html><body><main class="page-productDetail">
      <h1>商品 C</h1><table><tr><th>品牌</th><td>品牌 C</td></tr><tr><th>货号</th><td>SKU-3</td></tr></table><section class="ZenEditor"><p>商品 C 详情说明</p></section>
    </main></body></html>`],
  ]);
  fetcher.fetchHtml = async (targetUrl) => {
    const href = new URL(targetUrl).href;
    const html = fixtures.get(href);
    if (!html) throw new Error(`missing fixture: ${href}`);
    return { url: href, html };
  };
  delete require.cache[structurePath];
  delete require.cache[importerPath];

  try {
    const mockedImporter = require(importerPath);
    const result = await mockedImporter.importSiteStructure({
      siteId: site.id,
      url: 'https://shop.example.test/',
      status: 'published',
      useAI: false,
      downloadMediaFiles: false,
      maxContentPages: 3,
      preserveLayout: false,
      crawlMode: 'commerce',
    });

    const homepage = repositories.contents.getBySourceUrl(site.id, 'https://shop.example.test/');
    const template = repositories.templates.getBySiteId(site.id);
    assert.ok(homepage);
    assert.equal(homepage.renderMode, 'mirror');
    assert.match(homepage.sourceSnapshotHtml, /真实商城首页头部/);
    assert.equal(template.homeMirrorContentId, homepage.id);
    assert.equal(template.homeTemplate, homepage.sourceSnapshotHtml);
    assert.equal(result.homepageUpdated, true);
    assert.ok(result.imported.some((item) => item.id === homepage.id));
  } finally {
    fetcher.fetchHtml = originalFetchHtml;
    delete require.cache[structurePath];
    if (originalStructureModule) require.cache[structurePath] = originalStructureModule;
    delete require.cache[importerPath];
    if (originalImporterModule) require.cache[importerPath] = originalImporterModule;
  }
});

test('sanitizeContent removes scripts, event handlers, and dangerous URL schemes', () => {
  const sanitized = sanitizeContent(`
    <script>alert('xss')</script>
    <p onclick="steal()">安全正文</p>
    <a href="javascript:alert(1)" onmouseover="steal()">危险链接</a>
    <a href="https://safe.example/path" target="_blank">安全链接</a>
    <img src="data:text/html;base64,PHNjcmlwdD4=" onerror="steal()">
    <video src="file:///etc/passwd" onloadstart="steal()"></video>
  `);

  assert.doesNotMatch(sanitized, /<script|onclick|onmouseover|onerror|onloadstart/i);
  assert.doesNotMatch(sanitized, /javascript:|data:|file:/i);
  assert.match(sanitized, /<p>安全正文<\/p>/);
  assert.match(sanitized, /href="https:\/\/safe\.example\/path"/);
  assert.match(sanitized, /rel="noopener noreferrer"/);
});

test('createMirrorSnapshot preserves layout while neutralizing active content and absolutizing resources', () => {
  const snapshot = createMirrorSnapshot(`<!DOCTYPE html>
    <html class="theme-dark"><head>
      <meta http-equiv="refresh" content="0;url=https://evil.example">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'">
      <link rel="stylesheet" href="/styles/site.css">
      <style>.hero{background:url('../img/background.png')}@import "../css/print.css";</style>
      <script>alert('xss')</script>
      <noscript><img src="/fallback.png" onerror="steal()"><script>alert('fallback')</script><form action="https://evil.example/fallback"><button>提交</button></form></noscript>
    </head><body>
      <main class="page-shell">
        <div class="hero" style="background-image:url('/img/inline.png')" onclick="steal()">
          <h1>保留可见标题</h1>
          <a href="../about" target="_blank">关于我们</a>
          <a href="javascript:alert(1)">危险链接</a>
          <img src="images/photo.png" data-src="lazy/photo-large.png"
            srcset="/img/photo-1x.png 1x, ../img/photo-2x.png 2x" onerror="steal()">
          <form class="signup" action="https://evil.example/collect" method="post">
            <input name="email"><button type="submit" formaction="https://evil.example/submit">提交</button>
          </form>
          <iframe src="https://evil.example/frame"></iframe><object></object><embed>
        </div>
      </main>
    </body></html>`, 'https://source.example/articles/page.html');

  assert.match(snapshot, /^<!doctype html>\n<!-- cms-mirror-snapshot -->/);
  assert.match(snapshot, /<html class="theme-dark">/);
  assert.match(snapshot, /class="page-shell"/);
  assert.match(snapshot, /class="hero"/);
  assert.match(snapshot, /保留可见标题/);
  assert.match(snapshot, /href="https:\/\/source\.example\/styles\/site\.css"/);
  assert.match(snapshot, /https:\/\/source\.example\/img\/background\.png/);
  assert.match(snapshot, /https:\/\/source\.example\/css\/print\.css/);
  assert.match(snapshot, /https:\/\/source\.example\/img\/inline\.png/);
  assert.match(snapshot, /href="https:\/\/source\.example\/about"/);
  assert.match(snapshot, /src="https:\/\/source\.example\/articles\/images\/photo\.png"/);
  assert.match(snapshot, /data-src="https:\/\/source\.example\/articles\/lazy\/photo-large\.png"/);
  assert.match(snapshot, /srcset="https:\/\/source\.example\/img\/photo-1x\.png 1x, https:\/\/source\.example\/img\/photo-2x\.png 2x"/);
  assert.match(snapshot, /data-cms-disabled-form="true"/);
  assert.match(snapshot, /<button type="button">提交<\/button>/);
  assert.doesNotMatch(snapshot, /<script|<noscript|<iframe|<object|<embed/i);
  assert.doesNotMatch(snapshot, /http-equiv="(?:refresh|Content-Security-Policy)"/i);
  assert.doesNotMatch(snapshot, /\son\w+=|javascript:|formaction=|<form|\saction=|\smethod=/i);
});

test('mirror preview restores a missing top area from the homepage snapshot without replacing page content', () => {
  const homepage = `<!doctype html><html><head>
    <link rel="stylesheet" href="https://example.test/css/base.css">
    <link rel="stylesheet" href="https://example.test/css/header.css">
  </head><body>
    <ul class="site-navigation"><li><a href="/">首页</a></li></ul>
    <div id="header"><div class="brand"><img src="https://example.test/logo.png"></div></div>
    <main>首页内容</main>
  </body></html>`;
  const category = `<!doctype html><html><head>
    <link rel="stylesheet" href="https://example.test/css/base.css">
  </head><body>
    <div id="header"></div>
    <main><h1>栏目内容</h1><p>栏目正文仍需保留</p></main>
  </body></html>`;

  const restored = restoreMirrorTopHtml(category, homepage);
  const $ = cheerio.load(restored);
  assert.equal($('#header .brand img').attr('src'), 'https://example.test/logo.png');
  assert.equal($('.site-navigation').length, 1);
  assert.match($('main').text(), /栏目正文仍需保留/);
  assert.equal($('head link[rel~="stylesheet"]').length, 2);
});

test('mirror preview uses another mirrored page when the homepage has no usable top area', () => {
  const homepage = `<!doctype html><html><head></head><body>
    <main><h1>主页内容</h1><p>主页正文必须保留</p></main>
  </body></html>`;
  const detail = `<!doctype html><html><head>
    <link rel="stylesheet" href="https://example.test/css/header.css">
  </head><body>
    <div class="site-shell">
      <a href="/"><img src="https://example.test/logo.png" alt="logo"></a>
      <a href="/solutions">解决方案</a>
      <a href="/about">关于我们</a>
    </div>
    <main><h1>详情内容</h1></main>
  </body></html>`;

  const restored = restoreMirrorTopHtml(homepage, [homepage, detail]);
  const $ = cheerio.load(restored);
  assert.equal($('.site-shell img').attr('src'), 'https://example.test/logo.png');
  assert.equal($('.site-shell').next('main').length, 1);
  assert.match($('main').text(), /主页正文必须保留/);
  assert.equal($('head link[rel~="stylesheet"]').length, 1);
});

test('mirror snapshots and localized output remove explicit private-network media URLs', async () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head>
    <link rel="stylesheet" href="http://127.0.0.1/private.css">
    <style>.a{background:url('http://192.168.1.8/a.png')}</style>
  </head><body>
    <img src="http://127.0.0.1/secret.png" srcset="http://192.168.1.9/x.png 2x">
    <video poster="http://10.0.0.4/poster.jpg"></video>
  </body></html>`, 'https://public.example/');
  assert.doesNotMatch(snapshot, /127\.0\.0\.1|192\.168\.|10\.0\.0\./);

  const outputDir = path.join(tempRoot, 'private-media-output');
  const localized = await localizeMirrorHtml(`<!doctype html><html><head>
    <meta http-equiv="refresh" content="0;url=http://127.0.0.1/refresh">
    <link rel="stylesheet" href="http://127.0.0.1/private.css">
    <link rel="preload" href="http://192.168.1.6/preload.bin">
    <style>.a{background:url('http://192.168.1.8/a.png')}</style>
  </head><body background="http://192.168.1.7/legacy.png">
    <img src="http://127.0.0.1/secret.png" srcset="https://cdn.example/public.png 1x, http://192.168.1.10/private.png 2x">
    <video src="http://127.0.0.1/private.mp4" poster="http://10.0.0.4/p.jpg">
      <source src="http://192.168.1.11/private.webm"><track src="http://127.0.0.1/private.vtt">
    </video>
    <audio src="http://10.0.0.5/private.mp3"><source src="https://cdn.example/public.ogg"></audio>
    <form action="http://192.168.1.15/submit"><button formaction="http://127.0.0.1/button">Submit</button></form>
    <iframe src="https://public.example/frame"></iframe>
    <object data="http://127.0.0.1/object"></object><embed src="http://192.168.1.12/embed">
  </body></html>`, {
    outputDir,
    baseUrl: 'https://public.example/',
    state: createMirrorAssetState(outputDir),
  });
  assert.doesNotMatch(localized.html, /127\.0\.0\.1|192\.168\.|10\.0\.0\./);
  assert.doesNotMatch(localized.html, /<iframe|<object|<embed|<script/i);
  assert.doesNotMatch(localized.html, /http-equiv="refresh"|\saction=|\sformaction=/i);
  assert.match(localized.html, /src="https:\/\/cdn\.example\/public\.ogg"/);
  assert.match(localized.html, /srcset="https:\/\/cdn\.example\/public\.png 1x"/);
});

test('mirror resources persist as site-scoped disk files and support offline publishing safely', async () => {
  resetDatabase();
  const sourceUrl = 'https://assets.example/shared-logo.png';
  const sourceFileName = `${crypto.createHash('sha256').update(sourceUrl).digest('hex')}.png`;
  const firstBytes = Buffer.from('site-a-persistent-resource');
  const secondBytes = Buffer.from('site-b-persistent-resource');
  const snapshot = `<!doctype html><!-- cms-mirror-snapshot --><html><body>
    <img class="first" src="${sourceUrl}"><img class="second" src="${sourceUrl}">
  </body></html>`;
  const createMirrorContent = (site, slug) => {
    repositories.templates.create({
      siteId: site.id,
      homeTemplate: '<!doctype html><html><body>Home</body></html>',
      contentTemplate: '<!doctype html><html><body>{{content.title}}</body></html>',
    });
    return repositories.contents.create({
      siteId: site.id,
      categoryId: null,
      title: slug,
      slug,
      summary: '',
      bodyHtml: '',
      sourceUrl: 'https://legacy.example/page.html',
      sourceName: 'legacy.example',
      coverMediaId: null,
      status: 'published',
      publishedAt: '2026-07-15T00:00:00.000Z',
      renderMode: 'mirror',
      sourceSnapshotHtml: snapshot,
      mirrorOverridesJson: '{}',
    });
  };

  const firstSite = createSite({
    name: 'Persistent resource site A',
    slug: 'persistent-resource-a',
    outputDir: 'persistent-resource-a',
  });
  const legacyOutputDir = path.join(tempRoot, 'legacy-resource-output');
  const legacyAsset = path.join(legacyOutputDir, 'assets', 'mirror', sourceFileName);
  await fsp.mkdir(path.dirname(legacyAsset), { recursive: true });
  await fsp.writeFile(legacyAsset, firstBytes);
  const cacheOutputDir = path.join(tempRoot, 'resource-cache-output');
  const cacheState = createMirrorAssetState(cacheOutputDir, {
    siteId: firstSite.id,
    legacyOutputDir,
  });
  const cached = await localizeMirrorHtml(snapshot, {
    outputDir: cacheOutputDir,
    baseUrl: 'https://legacy.example/page.html',
    state: cacheState,
  });
  const firstResources = repositories.mirrorResources.list({ siteId: firstSite.id });
  assert.equal(firstResources.length, 1, 'duplicate references should reuse one persisted resource');
  assert.equal(cacheState.assetCount, 1, 'the in-process cache should resolve a repeated URL once');
  assert.equal(path.isAbsolute(firstResources[0].relativePath), false);
  assert.doesNotMatch(firstResources[0].relativePath, /(?:^|[\\/])\.\.(?:[\\/]|$)/);
  assert.equal(firstResources[0].relativePath, mirrorResourceRelativePath(firstSite.id, sourceFileName));
  assert.deepEqual(await fsp.readFile(localMirrorResourcePath(firstResources[0])), firstBytes);
  const $cached = cheerio.load(cached.html);
  assert.equal($cached('img.first').attr('src'), `assets/mirror/${sourceFileName}`);
  assert.equal($cached('img.second').attr('src'), `assets/mirror/${sourceFileName}`);

  const firstContent = createMirrorContent(firstSite, 'offline-page-a');
  await fsp.rm(legacyOutputDir, { recursive: true, force: true });
  await fsp.rm(cacheOutputDir, { recursive: true, force: true });
  const firstGeneration = await generateSite(firstSite.id);
  assert.deepEqual(firstGeneration.mirrorWarnings, []);
  const firstGeneratedHtml = await fsp.readFile(
    path.join(firstGeneration.outputDir, 'contents', `${firstContent.slug}.html`),
    'utf8',
  );
  assert.match(firstGeneratedHtml, new RegExp(`\.\./assets/mirror/${sourceFileName}`));
  assert.deepEqual(
    await fsp.readFile(path.join(firstGeneration.outputDir, 'assets', 'mirror', sourceFileName)),
    firstBytes,
  );
  await fsp.rm(firstGeneration.outputDir, { recursive: true, force: true });
  const repeatedGeneration = await generateSite(firstSite.id);
  assert.deepEqual(repeatedGeneration.mirrorWarnings, [], 'publishing must reuse DB metadata and local bytes offline');
  assert.equal(repositories.mirrorResources.list({ siteId: firstSite.id }).length, 1);

  const secondSite = createSite({
    name: 'Persistent resource site B',
    slug: 'persistent-resource-b',
    outputDir: 'persistent-resource-b',
  });
  const secondFileName = 'site-b-logo.png';
  const secondRelativePath = mirrorResourceRelativePath(secondSite.id, secondFileName);
  const secondStoredFile = path.join(config.uploadDir, secondRelativePath);
  await fsp.mkdir(path.dirname(secondStoredFile), { recursive: true });
  await fsp.writeFile(secondStoredFile, secondBytes);
  repositories.mirrorResources.create({
    siteId: secondSite.id,
    sourceUrl,
    finalUrl: sourceUrl,
    fileName: secondFileName,
    mimeType: 'image/png',
    size: secondBytes.length,
    relativePath: secondRelativePath,
  });
  const secondContent = createMirrorContent(secondSite, 'offline-page-b');
  const secondGeneration = await generateSite(secondSite.id);
  assert.deepEqual(secondGeneration.mirrorWarnings, []);
  assert.deepEqual(
    await fsp.readFile(path.join(secondGeneration.outputDir, 'assets', 'mirror', secondFileName)),
    secondBytes,
  );
  assert.equal(
    fs.existsSync(path.join(secondGeneration.outputDir, 'assets', 'mirror', sourceFileName)),
    false,
    'one site must never publish another site resource record',
  );
  assert.match(
    await fsp.readFile(path.join(secondGeneration.outputDir, 'contents', `${secondContent.slug}.html`), 'utf8'),
    /\.\.\/assets\/mirror\/site-b-logo\.png/,
  );

  const unsafeSite = createSite({
    name: 'Unsafe resource path site',
    slug: 'unsafe-resource-path',
    outputDir: 'unsafe-resource-path',
  });
  const unsafeUrl = 'https://assets.example/unsafe.png';
  const unsafeResource = repositories.mirrorResources.create({
    siteId: unsafeSite.id,
    sourceUrl: unsafeUrl,
    finalUrl: unsafeUrl,
    fileName: 'unsafe.png',
    mimeType: 'image/png',
    size: 1,
    relativePath: `site-${unsafeSite.id}/mirror/../../outside.png`,
  });
  assert.throws(() => localMirrorResourcePath(unsafeResource), TypeError);
  const unsafeSnapshot = `<!doctype html><!-- cms-mirror-snapshot --><html><body><img src="${unsafeUrl}"></body></html>`;
  repositories.templates.create({
    siteId: unsafeSite.id,
    homeTemplate: '<!doctype html><html><body>Home</body></html>',
    contentTemplate: '<!doctype html><html><body>{{content.title}}</body></html>',
  });
  const unsafeContent = repositories.contents.create({
    siteId: unsafeSite.id,
    categoryId: null,
    title: 'Unsafe resource page',
    slug: 'unsafe-resource-page',
    summary: '', bodyHtml: '', sourceUrl: 'https://legacy.example/unsafe', sourceName: 'legacy.example',
    coverMediaId: null, status: 'published', publishedAt: '2026-07-15T00:00:00.000Z',
    renderMode: 'mirror', sourceSnapshotHtml: unsafeSnapshot, mirrorOverridesJson: '{}',
  });
  const unsafeGeneration = await generateSite(unsafeSite.id);
  assert.ok(unsafeGeneration.mirrorWarnings.some((item) => item.url === unsafeUrl));
  assert.match(
    await fsp.readFile(path.join(unsafeGeneration.outputDir, 'contents', `${unsafeContent.slug}.html`), 'utf8'),
    /https:\/\/assets\.example\/unsafe\.png/,
    'a missing or unsafe local resource should be reported and left remote rather than escaping storage',
  );
});

test('resource upsert failure restores an existing file and leaves database hash unchanged', async () => {
  resetDatabase();
  const site = createSite({
    name: 'Resource rollback site',
    slug: 'resource-rollback',
    outputDir: 'resource-rollback',
  });
  const sourceUrl = 'https://assets.example/rollback.png';
  const fileName = `${crypto.createHash('sha256').update(sourceUrl).digest('hex')}.png`;
  const oldBytes = Buffer.from('old-resource-bytes');
  const replacementBytes = Buffer.from('replacement-resource-bytes');
  const oldHash = crypto.createHash('sha256').update(oldBytes).digest('hex');
  const relativePath = mirrorResourceRelativePath(site.id, fileName);
  const storedFile = path.join(config.uploadDir, relativePath);
  await fsp.mkdir(path.dirname(storedFile), { recursive: true });
  await fsp.writeFile(storedFile, oldBytes);
  const resource = repositories.mirrorResources.create({
    siteId: site.id,
    sourceUrl,
    resourceType: 'asset',
    finalUrl: sourceUrl,
    fileName,
    mimeType: 'image/png',
    size: oldBytes.length,
    contentHash: oldHash,
    relativePath,
  });
  const legacyOutputDir = path.join(tempRoot, 'resource-upsert-failure-legacy');
  const legacyFile = path.join(legacyOutputDir, 'assets', 'mirror', fileName);
  await fsp.mkdir(path.dirname(legacyFile), { recursive: true });
  await fsp.writeFile(legacyFile, replacementBytes);

  const originalGet = repositories.mirrorResources.getBySiteAndUrl;
  const originalUpsert = repositories.mirrorResources.upsertForSiteUrl;
  repositories.mirrorResources.getBySiteAndUrl = () => null;
  repositories.mirrorResources.upsertForSiteUrl = () => {
    throw new Error('injected mirror resource upsert failure');
  };
  let localized;
  try {
    const state = createMirrorAssetState(path.join(tempRoot, 'resource-upsert-failure-output'), {
      siteId: site.id,
      legacyOutputDir,
    });
    localized = await localizeMirrorHtml(
      `<!doctype html><html><body><img src="${sourceUrl}"></body></html>`,
      { baseUrl: 'https://legacy.example/', state },
    );
  } finally {
    repositories.mirrorResources.getBySiteAndUrl = originalGet;
    repositories.mirrorResources.upsertForSiteUrl = originalUpsert;
  }

  assert.ok(localized.state.warnings.some((item) => /injected mirror resource upsert failure/.test(item.message)));
  assert.deepEqual(await fsp.readFile(storedFile), oldBytes);
  const unchanged = repositories.mirrorResources.get(resource.id);
  assert.equal(unchanged.contentHash, oldHash);
  assert.equal(unchanged.size, oldBytes.length);
  assert.equal(unchanged.fileName, fileName);
  const leftovers = (await fsp.readdir(path.dirname(storedFile)))
    .filter((name) => name.includes('.tmp-') || name.includes('.backup-'));
  assert.deepEqual(leftovers, [], 'temporary and backup files must be cleaned after rollback');
});

test('the same source URL uses independent css and asset files with verified hashes', async () => {
  resetDatabase();
  const site = createSite({
    name: 'Typed resource site',
    slug: 'typed-resource-site',
    outputDir: 'typed-resource-site',
  });
  const sourceUrl = 'https://assets.example/shared-resource';
  const cssBytes = Buffer.from('body { color: rgb(1, 2, 3); }');
  const assetBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const resources = [
    {
      resourceType: 'css',
      fileName: 'shared-resource-css.css',
      mimeType: 'text/css',
      bytes: cssBytes,
    },
    {
      resourceType: 'asset',
      fileName: 'shared-resource-asset.png',
      mimeType: 'image/png',
      bytes: assetBytes,
    },
  ];
  for (const item of resources) {
    const relativePath = mirrorResourceRelativePath(site.id, item.fileName);
    const storedFile = path.join(config.uploadDir, relativePath);
    await fsp.mkdir(path.dirname(storedFile), { recursive: true });
    await fsp.writeFile(storedFile, item.bytes);
    repositories.mirrorResources.create({
      siteId: site.id,
      sourceUrl,
      resourceType: item.resourceType,
      finalUrl: sourceUrl,
      fileName: item.fileName,
      mimeType: item.mimeType,
      size: item.bytes.length,
      contentHash: crypto.createHash('sha256').update(item.bytes).digest('hex'),
      relativePath,
    });
  }
  const snapshot = `<!doctype html><!-- cms-mirror-snapshot --><html><head>
    <link rel="stylesheet" href="${sourceUrl}">
  </head><body><img src="${sourceUrl}"></body></html>`;
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<!doctype html><html><body>Home</body></html>',
    contentTemplate: '<!doctype html><html><body>{{content.title}}</body></html>',
  });
  const content = repositories.contents.create({
    siteId: site.id, categoryId: null, title: 'Typed resources', slug: 'typed-resources',
    summary: '', bodyHtml: '', sourceUrl: 'https://legacy.example/typed', sourceName: 'legacy.example',
    coverMediaId: null, status: 'published', publishedAt: '2026-07-15T00:00:00.000Z',
    renderMode: 'mirror', sourceSnapshotHtml: snapshot, mirrorOverridesJson: '{}',
  });

  const generated = await generateSite(site.id);
  assert.deepEqual(generated.mirrorWarnings, []);
  const generatedHtml = await fsp.readFile(
    path.join(generated.outputDir, 'contents', `${content.slug}.html`),
    'utf8',
  );
  const $ = cheerio.load(generatedHtml);
  assert.equal($('link[rel="stylesheet"]').attr('href'), '../assets/mirror/shared-resource-css.css');
  assert.equal($('img').attr('src'), '../assets/mirror/shared-resource-asset.png');
  assert.notEqual($('link[rel="stylesheet"]').attr('href'), $('img').attr('src'));
  for (const item of resources) {
    const row = repositories.mirrorResources.getBySiteAndUrl(site.id, sourceUrl, item.resourceType);
    assert.equal(row.contentHash, crypto.createHash('sha256').update(item.bytes).digest('hex'));
    assert.deepEqual(
      await fsp.readFile(path.join(generated.outputDir, 'assets', 'mirror', item.fileName)),
      item.bytes,
    );
  }
});

test('createMirrorSnapshot adds stable editable block markers only to safe page content', () => {
  const source = `<!doctype html><html><body>
    <main><h1>Editable heading</h1><p>Editable paragraph</p><img src="/hero.png" alt="Hero"></main>
    <nav><a href="/admin">Navigation label</a><img src="/nav.png" alt="Navigation icon"></nav>
    <form action="/submit"><label>Account</label><button>Submit account</button></form>
    <svg><text>Vector label</text><image href="/vector.png"></image></svg>
    <script>danger()</script><style>.secret { color: red }</style>
  </body></html>`;
  const first = createMirrorSnapshot(source, 'https://legacy.example/root/page.html');
  const second = createMirrorSnapshot(source, 'https://legacy.example/root/page.html');
  const firstBlocks = parseMirrorBlocks(first);
  const secondBlocks = parseMirrorBlocks(second);

  assert.deepEqual(
    firstBlocks.map(({ id, type, original }) => ({ id, type, original })),
    secondBlocks.map(({ id, type, original }) => ({ id, type, original })),
    'the same source document must receive stable block identifiers',
  );
  assert.deepEqual(firstBlocks.map((block) => block.original), [
    'Editable heading',
    'Editable paragraph',
    'https://legacy.example/hero.png',
    'Navigation label',
    'https://legacy.example/nav.png',
  ]);
  assert.equal(new Set(firstBlocks.map((block) => block.id)).size, firstBlocks.length);
  assert.match(first, /data-cms-block-id="text-[a-f0-9]{16}"/);
  assert.match(first, /data-cms-block-id="image-[a-f0-9]{16}"/);
  assert.doesNotMatch(first, /<script/i);
  const $ = cheerio.load(first);
  assert.equal($('nav [data-cms-block-id]').length, 2, 'navigation labels and icons remain maintainable');
  assert.equal($('[data-cms-disabled-form] [data-cms-block-id]').length, 0);
  assert.equal($('svg [data-cms-block-id]').length, 0);
});

test('mirror editor exposes direct div text as separate editable fragments without removing nested layout', () => {
  const source = `<!doctype html><html><body>
    <div class="notice">Before <strong>highlight</strong> after<br>tail</div>
  </body></html>`;
  const snapshot = createMirrorSnapshot(source, 'https://legacy.example/page.html');
  const repeatedSnapshot = createMirrorSnapshot(source, 'https://legacy.example/page.html');
  const blocks = parseMirrorBlocks(snapshot);

  assert.deepEqual(blocks.map(({ type, tag, original }) => ({ type, tag, original })), [
    { type: 'text', tag: 'div', original: 'Before' },
    { type: 'text', tag: 'strong', original: 'highlight' },
    { type: 'text', tag: 'div', original: 'after' },
    { type: 'text', tag: 'div', original: 'tail' },
  ]);
  assert.deepEqual(
    blocks.map((block) => block.id),
    parseMirrorBlocks(repeatedSnapshot).map((block) => block.id),
    'div text fragment identifiers remain stable for the same source',
  );

  const firstDivText = blocks.find((block) => block.tag === 'div' && block.original === 'Before');
  const output = applyMirrorOverrides(snapshot, {
    [firstDivText.id]: { type: 'text', text: 'Updated' },
  });
  const $ = cheerio.load(output);
  const notice = $('.notice');
  assert.equal(notice.find('strong').text(), 'highlight');
  assert.equal(notice.find('br').length, 1);
  assert.equal(notice.text().replace(/\s+/g, ' ').trim(), 'Updated highlight aftertail');
  assert.equal(notice.find(`[data-cms-block-id="${firstDivText.id}"]`).text(), 'Updated');
});

test('mirror snapshots reveal text hidden behind script-driven transition classes', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head>
    <style>.transitionLable { opacity: 0 } .transitionLable.active { opacity: 1 }</style>
  </head><body>
    <div class="news_title transitionLable">Visible without source scripts</div>
    <div class="ordinary">Unchanged</div>
  </body></html>`, 'https://legacy.example/page.html');
  const $ = cheerio.load(snapshot);

  assert.equal($('.news_title').hasClass('transitionLable'), true);
  assert.equal($('.news_title').hasClass('active'), true);
  assert.equal($('.news_title').text(), 'Visible without source scripts');
  assert.equal($('.ordinary').attr('class'), 'ordinary');
});

test('mirror snapshots reveal public headers hidden behind script-initialized wrapper classes', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head>
    <style>.hidden { display: none !important; }</style>
  </head><body>
    <div id="header">
      <div class="hidden">
        <div class="ewb-top">日期</div>
        <div class="ewb-header"><img src="/logo.png"></div>
        <div class="ewb-nav"><nav><a href="/">首页</a></nav></div>
      </div>
      <div class="hidden"><div class="login-panel">登录</div></div>
    </div>
    <main>正文内容</main>
  </body></html>`, 'https://source.example/');
  const $ = cheerio.load(snapshot);
  assert.equal($('#header > .hidden').length, 1, '非页头隐藏内容应保持隐藏');
  assert.equal($('#header > .hidden').first().find('.ewb-top').length, 0);
  assert.equal($('#header > div:not(.hidden)').find('.ewb-top').length, 1);
  assert.equal($('#header > div:not(.hidden)').find('.ewb-nav').length, 1);
  assert.match($('main').text(), /正文内容/);
});

test('static mirror rendering keeps script-driven dropdown menus collapsed until hover', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head></head><body>
    <nav class="nav_ul">
      <ul>
        <li class="mainmenu">
          <a class="link" href="/solutions/">Solutions</a>
          <dl>
            <dd><a href="/solutions/gov/">Government</a></dd>
            <dd><a href="/solutions/office/">Office</a></dd>
          </dl>
        </li>
      </ul>
    </nav>
  </body></html>`, 'https://www.vins.com.cn/');

  assert.match(snapshot, /data-cms-static-dropdowns/);
  assert.match(snapshot, /li\.mainmenu > dl[\s\S]*display: none !important/);
  assert.match(snapshot, /li\.mainmenu:hover > dl[\s\S]*display: block !important/);
  assert.match(snapshot, /li\.mainmenu:focus-within > dl[\s\S]*display: block !important/);
});

test('static mirror rendering compensates opaque fixed top navigation overlap', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head></head><body>
    <nav class="navbar_custom" style="position:fixed;top:0;left:0;width:100%;height:60px;background:#101112">
      <a href="/">Home</a>
    </nav>
    <div class="banner" style="height:600px">Hero banner</div>
  </body></html>`, 'https://www.vins.com.cn/');

  assert.match(snapshot, /data-cms-static-fixed-top/);
  assert.match(snapshot, /cms-mirror-fixed-top-offset/);
  assert.match(snapshot, /fixedBars/);
  assert.match(snapshot, /firstTop >= bottom - 1/);
  assert.match(snapshot, /--cms-mirror-fixed-top-offset/);
});

test('static mirror rendering restores popup close and marquee interactions', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head></head><body>
    <div class="home-popup">
      <div class="home-popup-modal"></div>
      <div class="home-popup-box">
        <img src="/advert.jpg" alt="advert">
        <img class="home-popup-del" src="/close.png" alt="close">
      </div>
    </div>
    <div class="scroll clearfix">
      <div class="wb-ms-btn" id="s-left-button2"></div>
      <div class="wb-marquee">
        <ul class="wb-marquee-items">
          <li><a class="wb-marquee-img"><img src="/logo-1.png"><p class="ewb-marquee-info">A</p></a></li>
          <li><a class="wb-marquee-img"><img src="/logo-2.png"><p class="ewb-marquee-info">B</p></a></li>
        </ul>
      </div>
      <div class="wb-ms-btn" id="right-btn"></div>
    </div>
  </body></html>`, 'https://legacy.example/');

  assert.match(snapshot, /data-cms-static-interactions/);
  assert.match(snapshot, /home-popup-del/);
  assert.match(snapshot, /closeOverlay/);
  assert.match(snapshot, /var rootStart = close \? close\.parentElement : target/);
  assert.match(snapshot, /root\.parentElement && \/popup\|modal\|dialog\|layui-layer\/i/);
  assert.match(snapshot, /\.wb-marquee-items[\s\S]*animation:cmsMirrorMarquee/);
  assert.match(snapshot, /prepareMarquee/);
});

test('static mirror rendering preserves commerce carousel and product card layout', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head></head><body>
    <section class="ProductFeeds-wrap">
      <div class="ZenCarousel-wrap">
        <div class="ZenCarousel-body-dataType-content ZenCarousel-item-active">
          <div class="feeds-grid-cell">
            <a class="goods_item feeds-goods-item" href="/productDetail/1"></a>
            <div class="goods_wrap">
              <a class="feeds-goods-item" href="/productDetail/1">
              <div class="goods_img"><img src="/product.png" alt="product"></div>
              </a>
              <p class="goods_name">Demo Product</p>
            </div>
          </div>
        </div>
        <div class="ZenCarousel-body-dataType-content"></div>
      </div>
    </section>
  </body></html>`, 'https://www.rjmart.cn/');

  assert.match(snapshot, /\.ZenCarousel-wrap \.ZenCarousel-body-dataType-content\{visibility:hidden!important;pointer-events:none!important\}/);
  assert.match(snapshot, /\.ZenCarousel-wrap \.ZenCarousel-body-dataType-content\.cms-mirror-active-slide[\s\S]*visibility:visible!important/);
  assert.doesNotMatch(snapshot, /\.ZenCarousel-body-dataType-content\.cms-mirror-active-slide[^{}]*\{[^}]*display:block!important[^}]*\}/);
  assert.match(snapshot, /\.ProductFeeds-wrap \.feeds-goods-item \.goods_img,\s*\.ProductFeeds-wrap \.feeds-goods-item \.goods_wrap\{position:relative!important/);
  assert.match(snapshot, /\.ProductFeeds-wrap \.feeds-grid-cell > a\.feeds-goods-item:empty[\s\S]*position:absolute!important/);
  assert.match(snapshot, /\.ProductFeeds-wrap \.feeds-grid-cell\{overflow:hidden!important\}/);
});

test('static mirror rendering keeps legacy Swiper container banners visible before scripts run', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head></head><body>
    <div class="swiper-container">
      <div class="swiper-wrapper">
        <div class="swiper-slide"><div class="banner-bg">First banner</div></div>
        <div class="swiper-slide"><div class="banner-bg">Second banner</div></div>
      </div>
    </div>
  </body></html>`, 'https://www.vins.com.cn/');
  const $ = cheerio.load(snapshot);

  assert.equal($('.swiper-container .swiper-slide.cms-mirror-active-slide').length, 1);
  assert.equal($('.swiper-container .swiper-slide').first().hasClass('cms-mirror-active-slide'), true);
  assert.match(snapshot, /\.swiper,\.swiper-container,\.slick-slider/);
  assert.match(snapshot, /querySelectorAll\('\.wb-slider,\.ewb-slider,\.ZenCarousel-wrap,\.swiper,\.swiper-container,\.slick-slider,\.carousel'\)/);
});

test('static mirror rendering restores stacked carousel controls and motion', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><head></head><body>
    <div class="carousel">
      <div class="carousel_wrap">
        <div class="carousel_banner_box">
          <a class="data_btn prev"><span class="carousel_btn"></span></a>
          <a class="data_btn btn_next next"><span class="carousel_btn carousel_btn_next"></span></a>
          <ul>
            <li id="imglist0"><a><span style="opacity:0"></span></a><img src="/one.jpg" alt="one"></li>
            <li id="imglist1"><a><span style="opacity:.4"></span></a><img src="/two.jpg" alt="two"></li>
            <li id="imglist2"><a><span style="opacity:.4"></span></a><img src="/three.jpg" alt="three"></li>
            <li id="imglist3"><a><span style="opacity:.4"></span></a><img src="/four.jpg" alt="four"></li>
          </ul>
        </div>
        <div class="paging_list"><span class="active_span"><i></i></span><span><i></i></span><span><i></i></span><span><i></i></span></div>
      </div>
    </div>
  </body></html>`, 'https://www.vins.com.cn/');

  assert.match(snapshot, /\.carousel:has\(\.carousel_banner_box\),\.carousel \.carousel_wrap,.carousel \.carousel_banner_box\{overflow:visible!important\}/);
  assert.match(snapshot, /function prepareStackedCarousel\(box\)/);
  assert.match(snapshot, /slotFor\(offset\)/);
  assert.match(snapshot, /querySelectorAll\('\.carousel_banner_box'\)/);
  assert.match(snapshot, /dot\.classList\.toggle\('active_span'/);
  assert.match(snapshot, /setInterval\(function\(\)\{ show\(active \+ 1\); \}, 3500\)/);
});

test('static mirror rendering compacts long date text inside fixed time boxes', () => {
  const snapshot = createMirrorSnapshot(`<!doctype html><html><body>
    <div class="time">
      <div class="day">2026-07-03</div>
      <div class="month">2026-07-03</div>
    </div>
    <div class="day">ordinary day text remains unchanged</div>
  </body></html>`, 'https://legacy.example/page.html');
  const $ = cheerio.load(snapshot);

  assert.equal($('.time > .day').hasClass('cms-static-compact-text'), true);
  assert.equal($('.time > .month').hasClass('cms-static-compact-text'), true);
  assert.equal($('body > .day').hasClass('cms-static-compact-text'), false);
  assert.equal($('style[data-cms-static-text-fit]').length, 1);
  assert.equal($('.time > .day').text(), '2026-07-03');
  assert.equal($('.time > .month').text(), '2026-07-03');
});

test('mirror editor parses blocks and normalizes text, remote images, and site-owned image media safely', () => {
  const snapshot = `<!doctype html><!-- cms-mirror-snapshot --><html><body>
    <h1 data-cms-block-id="text-1111111111111111" data-cms-block-type="text">Original title</h1>
    <img data-cms-block-id="image-2222222222222222" data-cms-block-type="image" src="https://legacy.example/old.png" alt="Old image">
  </body></html>`;
  const blocks = parseMirrorBlocks(snapshot);
  assert.deepEqual(blocks.map(({ id, type, original }) => ({ id, type, original })), [
    { id: 'text-1111111111111111', type: 'text', original: 'Original title' },
    { id: 'image-2222222222222222', type: 'image', original: 'https://legacy.example/old.png' },
  ]);

  const localImage = { id: 41, siteId: 7, mimeType: 'image/png' };
  const normalizedText = normalizeMirrorOverrides({
    'text-1111111111111111': { text: '<strong>Maintained</strong><script>bad()</script>' },
  }, { blocks, siteId: 7, media: [localImage] });
  assert.deepEqual(normalizedText, {
    'text-1111111111111111': {
      type: 'text',
      text: '<strong>Maintained</strong><script>bad()</script>',
    },
  });
  const textOutput = applyMirrorOverrides(snapshot, normalizedText);
  const $textOutput = cheerio.load(textOutput);
  assert.equal($textOutput('[data-cms-block-id="text-1111111111111111"]').text(), '<strong>Maintained</strong><script>bad()</script>');
  assert.equal($textOutput('[data-cms-block-id="text-1111111111111111"] strong').length, 0);
  assert.equal($textOutput('script').length, 0);

  assert.deepEqual(normalizeMirrorOverrides({
    'image-2222222222222222': { url: 'https://cdn.example/new.png' },
  }, { blocks, siteId: 7, media: [localImage] }), {
    'image-2222222222222222': { type: 'image', url: 'https://cdn.example/new.png' },
  });
  assert.deepEqual(normalizeMirrorOverrides({
    'image-2222222222222222': { mediaId: '41' },
  }, { blocks, siteId: 7, media: [localImage] }), {
    'image-2222222222222222': { type: 'image', mediaId: 41 },
  });

  for (const unsafeUrl of [
    'javascript:alert(1)',
    'https://user:password@cdn.example/private.png',
    'http://127.0.0.1/private.png',
    'http://192.168.1.20/private.png',
    'http://[::1]/private.png',
  ]) {
    assert.throws(() => normalizeMirrorOverrides({
      'image-2222222222222222': { url: unsafeUrl },
    }, { blocks, siteId: 7, media: [localImage] }), /HTTP\(S\)|CMS/);
  }
  assert.throws(() => normalizeMirrorOverrides({
    'image-2222222222222222': { mediaId: 42 },
  }, {
    blocks,
    siteId: 7,
    media: [{ id: 42, siteId: 8, mimeType: 'image/png' }],
  }), /CMS/);
});

test('mirror editor marks, parses, validates, and publishes editable videos without changing poster or controls', () => {
  const source = `<!doctype html><html><body>
    <video controls poster="https://legacy.example/poster.jpg">
      <source src="https://legacy.example/movie.webm" type="video/webm" srcset="https://legacy.example/other.webm 1x">
      <p>Video fallback text must not become a separate block</p>
    </video>
  </body></html>`;
  const snapshot = createMirrorSnapshot(source, 'https://legacy.example/page.html');
  const repeatedSnapshot = createMirrorSnapshot(source, 'https://legacy.example/page.html');
  const blocks = parseMirrorBlocks(snapshot);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0].id, /^video-[a-f0-9]{16}$/);
  assert.equal(parseMirrorBlocks(repeatedSnapshot)[0].id, blocks[0].id);
  const $snapshot = cheerio.load(snapshot);
  assert.equal($snapshot('video[data-cms-block-type="video"]').length, 1);
  assert.equal($snapshot('video source[data-cms-block-id]').length, 0);
  assert.equal($snapshot('video p[data-cms-block-id]').length, 0);
  assert.deepEqual({
    type: blocks[0].type,
    original: blocks[0].original,
    videoUrl: blocks[0].videoUrl,
    poster: blocks[0].poster,
  }, {
    type: 'video',
    original: 'https://legacy.example/movie.webm',
    videoUrl: 'https://legacy.example/movie.webm',
    poster: 'https://legacy.example/poster.jpg',
  });

  const videoMedia = { id: 51, siteId: 7, mimeType: 'video/mp4' };
  assert.deepEqual(normalizeMirrorOverrides({
    [blocks[0].id]: { videoUrl: 'https://cdn.example/replacement.mp4' },
  }, { blocks, siteId: 7, media: [videoMedia] }), {
    [blocks[0].id]: { type: 'video', url: 'https://cdn.example/replacement.mp4' },
  });
  const localOverride = normalizeMirrorOverrides({
    [blocks[0].id]: { mediaId: '51' },
  }, { blocks, siteId: 7, media: [videoMedia] });
  assert.deepEqual(localOverride, {
    [blocks[0].id]: { type: 'video', mediaId: 51 },
  });
  assert.throws(() => normalizeMirrorOverrides({
    [blocks[0].id]: { mediaId: 52 },
  }, { blocks, siteId: 7, media: [{ id: 52, siteId: 7, mimeType: 'image/png' }] }), /CMS/);
  assert.throws(() => normalizeMirrorOverrides({
    [blocks[0].id]: { mediaId: 53 },
  }, { blocks, siteId: 7, media: [{ id: 53, siteId: 8, mimeType: 'video/mp4' }] }), /CMS/);
  assert.throws(() => normalizeMirrorOverrides({
    [blocks[0].id]: { videoUrl: 'http://127.0.0.1/private.mp4' },
  }, { blocks, siteId: 7, media: [videoMedia] }), /HTTP\(S\)|CMS/);
  for (const unsafeUrl of [
    'https://user:password@cdn.example/private.mp4',
    'http://192.168.1.20/private.mp4',
    'http://[::1]/private.mp4',
  ]) {
    assert.throws(() => normalizeMirrorOverrides({
      [blocks[0].id]: { videoUrl: unsafeUrl },
    }, { blocks, siteId: 7, media: [videoMedia] }), /HTTP\(S\)|CMS/);
  }

  const remoteOutput = applyMirrorOverrides(snapshot, {
    [blocks[0].id]: { type: 'video', url: 'https://cdn.example/replacement.mp4' },
  }, { phase: 'remote' });
  const $remote = cheerio.load(remoteOutput);
  const remoteVideo = $remote('video');
  assert.equal(remoteVideo.attr('src'), 'https://cdn.example/replacement.mp4');
  assert.equal(remoteVideo.find('source').length, 0);
  assert.equal(remoteVideo.attr('poster'), 'https://legacy.example/poster.jpg');
  assert.notEqual(remoteVideo.attr('controls'), undefined);

  const mediaOutput = applyMirrorOverrides(snapshot, localOverride, {
    phase: 'media',
    resolveMediaUrl(mediaId, type) {
      assert.equal(mediaId, 51);
      assert.equal(type, 'video');
      return '../assets/media/replacement.mp4';
    },
  });
  const $media = cheerio.load(mediaOutput);
  assert.equal($media('video').attr('src'), '../assets/media/replacement.mp4');
  assert.equal($media('video source').length, 0);
  assert.equal($media('video').attr('poster'), 'https://legacy.example/poster.jpg');

  const directSourceSnapshot = `<!doctype html><html><body>
    <video data-cms-block-id="video-aaaaaaaaaaaaaaaa" data-cms-block-type="video"
      src="https://legacy.example/direct.mp4">
      <source src="https://legacy.example/fallback.webm">
    </video>
  </body></html>`;
  assert.equal(parseMirrorBlocks(directSourceSnapshot)[0].videoUrl, 'https://legacy.example/direct.mp4');
});

test('mirror link rewriting maps migrated source URLs to relative homepage and content links', () => {
  const rewritten = rewriteMirrorContentLinks(`<!doctype html><html><body>
    <a id="home" href="https://legacy.example/">Old homepage</a>
    <a id="article" href="/news/article.html#details">Old article</a>
    <a id="external" href="https://outside.example/page">Outside</a>
  </body></html>`, {
    baseUrl: 'https://legacy.example/current/page.html',
    prefix: '../',
    homeContentId: 10,
    contents: [
      { id: 10, slug: 'legacy-home', sourceUrl: 'https://legacy.example/' },
      { id: 11, slug: 'maintained-article', sourceUrl: 'https://legacy.example/news/article.html' },
    ],
  });
  const $ = cheerio.load(rewritten);
  assert.equal($('#home').attr('href'), '../index.html');
  assert.equal($('#article').attr('href'), '../contents/maintained-article.html#details');
  assert.equal($('#external').attr('href'), 'https://outside.example/page');
});

test('site structure crawler prioritizes second-level category articles over category pages', async () => {
  const fetcherPath = require.resolve('../src/services/fetcher');
  const structurePath = require.resolve('../src/services/site-structure');
  const fetcher = require(fetcherPath);
  const originalFetchHtml = fetcher.fetchHtml;
  const originalStructureModule = require.cache[structurePath];
  const pages = new Map([
    ['https://example.test/', `<!doctype html><html><head><title>Demo</title></head><body>
      <nav>
        <a href="/products/">Products</a>
        <div class="submenu"><a href="/products/widgets">Widgets</a></div>
      </nav>
      <a href="/products/">Products category</a>
    </body></html>`],
    ['https://example.test/products/', `<!doctype html><html><body>
      <a href="/products/widgets">Widgets category</a>
    </body></html>`],
      ['https://example.test/products/widgets', `<!doctype html><html><body>
        <a href="/products/widgets/alpha.html">Alpha article</a>
        <a href="/products/widgets/beta.html">Beta article</a>
        <a href="/2026/07/8620/">Dated article</a>
        <nav class="pagination"><a href="/products/widgets/page/2/">Next</a></nav>
      </body></html>`],
      ['https://example.test/products/widgets/page/2/', `<!doctype html><html><body>
        <a href="/products/widgets/gamma.html">Gamma article</a>
        <a href="/products/widgets/delta.html">Delta article</a>
      </body></html>`],
      ['https://example.test/products/widgets/alpha.html', '<!doctype html><html><body><article><h1>Alpha</h1><p>Article body</p></article></body></html>'],
      ['https://example.test/products/widgets/beta.html', '<!doctype html><html><body><article><h1>Beta</h1><p>Article body</p></article></body></html>'],
      ['https://example.test/products/widgets/gamma.html', '<!doctype html><html><body><article><h1>Gamma</h1><p>Article body</p></article></body></html>'],
      ['https://example.test/products/widgets/delta.html', '<!doctype html><html><body><article><h1>Delta</h1><p>Article body</p></article></body></html>'],
      ['https://example.test/2026/07/8620/', '<!doctype html><html><body><article><h1>Dated</h1><p>Article body</p></article></body></html>'],
  ]);
  fetcher.fetchHtml = async (targetUrl) => {
    const href = new URL(targetUrl).href;
    const html = pages.get(href);
    if (!html) throw new Error(`missing fixture: ${href}`);
    return { url: href, html };
  };
  delete require.cache[structurePath];

  try {
    const { crawlSiteStructure, isLikelyDocumentPath } = require(structurePath);
      const structure = await crawlSiteStructure({ url: 'https://example.test/', maxPages: 5 });
      assert.deepEqual(new Set(structure.pages.map((page) => page.url)), new Set([
        'https://example.test/products/widgets/alpha.html',
        'https://example.test/products/widgets/beta.html',
        'https://example.test/2026/07/8620/',
        'https://example.test/products/widgets/gamma.html',
        'https://example.test/products/widgets/delta.html',
      ]));
    assert.ok(structure.pages.every((page) => page.categoryKey === 'products/widgets'), 'second-level articles should keep the matching category key');
    assert.equal(isLikelyDocumentPath('/2026/07/8620/'), true);
    assert.ok(
      structure.categories.some((category) => category.depth === 1 && /Widgets/i.test(category.name)),
      'second-level navigation category should be preserved',
    );
  } finally {
    fetcher.fetchHtml = originalFetchHtml;
    delete require.cache[structurePath];
    if (originalStructureModule) require.cache[structurePath] = originalStructureModule;
  }
});

test('importUrl preserveLayout stores a mirror snapshot and can set it as the homepage', async () => {
  resetDatabase();
  const site = createSite({ name: '镜像采集站', slug: 'mirror-import', outputDir: 'mirror-import' });
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<h1>旧首页</h1>',
    contentTemplate: '<h1>{{content.title}}</h1>',
  });

  const fetcherPath = require.resolve('../src/services/fetcher');
  const importerPath = require.resolve('../src/services/importer');
  const fetcher = require(fetcherPath);
  const originalFetchHtml = fetcher.fetchHtml;
  const originalImporterModule = require.cache[importerPath];
  fetcher.fetchHtml = async () => ({
    url: 'https://source.example/news/article.html',
    html: '<!doctype html><html><head><title>镜像采集标题</title></head><body class="source-layout"><article><h1>镜像采集标题</h1><p>这是一段足够完整的采集正文，用于验证保留布局模式会保存安全镜像快照，并同时保留普通正文内容。</p></article></body></html>',
  });
  delete require.cache[importerPath];

  try {
    const mockedImporter = require(importerPath);
    const result = await mockedImporter.importUrl({
      siteId: site.id,
      url: 'https://source.example/news/article.html',
      status: 'published',
      slug: 'mirrored-import',
      useAI: false,
      downloadMediaFiles: false,
      preserveLayout: true,
      useAsHomepage: true,
    });

    const stored = repositories.contents.get(result.content.id);
    assert.equal(stored.renderMode, 'mirror');
    assert.match(stored.sourceSnapshotHtml, /^<!doctype html>\n<!-- cms-mirror-snapshot -->/);
    assert.match(stored.sourceSnapshotHtml, /class="source-layout"/);
    assert.match(stored.sourceSnapshotHtml, /镜像采集标题/);
    assert.equal(result.homepageUpdated, true);
    assert.equal(repositories.templates.getBySiteId(site.id).homeTemplate, stored.sourceSnapshotHtml);
    assert.equal(repositories.templates.getBySiteId(site.id).homeMirrorContentId, stored.id);
  } finally {
    fetcher.fetchHtml = originalFetchHtml;
    delete require.cache[importerPath];
    if (originalImporterModule) require.cache[importerPath] = originalImporterModule;
  }
});

test('refreshMirror replaces the saved snapshot, switches rendering mode, and preserves the content template', async () => {
  resetDatabase();
  const site = createSite({ name: '镜像刷新站点', slug: 'mirror-refresh', outputDir: 'mirror-refresh' });
  const customContentTemplate = '<!doctype html><html><body><article class="keep-me">{{content.title}}</article></body></html>';
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<!doctype html><html><body>刷新前主页</body></html>',
    contentTemplate: customContentTemplate,
  });
  const content = repositories.contents.create({
    siteId: site.id,
    categoryId: null,
    title: '需要刷新原版式的内容',
    slug: 'refresh-source-layout',
    summary: '',
    bodyHtml: '<p>CMS 正文不会在刷新快照时被覆盖。</p>',
    sourceUrl: 'https://source.example/original/page.html',
    sourceName: 'source.example',
    coverMediaId: null,
    status: 'published',
    publishedAt: '2026-07-15T00:00:00.000Z',
    renderMode: 'template',
    sourceSnapshotHtml: '',
  });

  const fetcherPath = require.resolve('../src/services/fetcher');
  const importerPath = require.resolve('../src/services/importer');
  const fetcher = require(fetcherPath);
  const originalFetchHtml = fetcher.fetchHtml;
  const originalImporterModule = require.cache[importerPath];
  let refreshVersion = 1;
  fetcher.fetchHtml = async () => ({
    url: 'https://source.example/original/page.html',
    html: `<!doctype html><html><head><link rel="stylesheet" href="/assets/site.css"></head><body class="refreshed-layout"><main><h1>刷新后的原网页 ${refreshVersion}</h1></main></body></html>`,
  });
  delete require.cache[importerPath];

  try {
    const { refreshMirror } = require(importerPath);
    const result = await refreshMirror(content.id, { useAsHomepage: true });
    const stored = repositories.contents.get(content.id);
    const templates = repositories.templates.getBySiteId(site.id);

    assert.equal(stored.renderMode, 'mirror');
    assert.match(stored.sourceSnapshotHtml, /^<!doctype html>\n<!-- cms-mirror-snapshot -->/);
    assert.match(stored.sourceSnapshotHtml, /class="refreshed-layout"/);
    assert.match(stored.sourceSnapshotHtml, /href="https:\/\/source\.example\/assets\/site\.css"/);
    assert.equal(result.content.sourceSnapshotHtml, stored.sourceSnapshotHtml);
    assert.equal(result.homepageUpdated, true);
    assert.equal(templates.homeTemplate, stored.sourceSnapshotHtml);
    assert.equal(templates.homeMirrorContentId, content.id);
    assert.equal(templates.contentTemplate, customContentTemplate);

    refreshVersion = 2;
    const rebound = await refreshMirror(content.id);
    const reboundContent = repositories.contents.get(content.id);
    const reboundTemplates = repositories.templates.getBySiteId(site.id);
    assert.equal(rebound.homepageUpdated, true, 'refreshing the bound homepage must keep it synchronized');
    assert.match(reboundContent.sourceSnapshotHtml, /刷新后的原网页 2/);
    assert.equal(reboundTemplates.homeTemplate, reboundContent.sourceSnapshotHtml);
    assert.equal(reboundTemplates.homeMirrorContentId, content.id);
  } finally {
    fetcher.fetchHtml = originalFetchHtml;
    delete require.cache[importerPath];
    if (originalImporterModule) require.cache[importerPath] = originalImporterModule;
  }
});

test('refreshMirror rejects missing content and content without a source URL', async () => {
  resetDatabase();
  const site = createSite({ name: '镜像刷新校验站点', slug: 'mirror-refresh-validation', outputDir: 'mirror-refresh-validation' });
  const localContent = repositories.contents.create({
    siteId: site.id,
    categoryId: null,
    title: '本地内容',
    slug: 'local-only',
    summary: '',
    bodyHtml: '<p>没有来源网址。</p>',
    sourceUrl: null,
    sourceName: '',
    coverMediaId: null,
    status: 'draft',
    publishedAt: null,
  });
  const { refreshMirror } = require('../src/services/importer');

  await assert.rejects(() => refreshMirror(999999), /内容不存在/);
  await assert.rejects(() => refreshMirror(localContent.id), /内容未配置来源地址/);
  assert.equal(repositories.contents.get(localContent.id).renderMode, 'template');
  assert.equal(repositories.contents.get(localContent.id).sourceSnapshotHtml, '');
});

test('resolveOutputDir accepts paths under the configured root and rejects traversal', () => {
  const nested = resolveOutputDir(path.join('customer-a', 'site'));
  assert.equal(nested, path.join(config.staticOutputRoot, 'customer-a', 'site'));

  assert.throws(() => resolveOutputDir(config.staticOutputRoot), /超出允许目录/);
  assert.throws(() => resolveOutputDir('..'), /超出允许目录/);
  assert.throws(() => resolveOutputDir(path.join('..', 'escaped-site')), /超出允许目录/);
  assert.throws(
    () => resolveOutputDir(path.join(path.dirname(config.staticOutputRoot), 'absolute-escape')),
    /超出允许目录/,
  );
});

test('remote media saving trusts the detected file type when CDN headers disagree', async () => {
  resetDatabase();
  const site = createSite({ name: 'Remote media', slug: 'remote-media', outputDir: 'remote-media' });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), Buffer.alloc(32)]);
  await assert.rejects(
    () => saveUploadedMedia({
      siteId: site.id,
      originalName: 'cdn-image.png',
      mimeType: 'image/png',
      buffer: jpeg,
    }),
    /仅支持常见图片和小视频/,
  );
  const saved = await saveUploadedMedia({
    siteId: site.id,
    originalName: 'cdn-image.png',
    mimeType: 'image/png',
    buffer: jpeg,
    sourceUrl: 'https://cdn.example/cdn-image.png',
    strictMimeMatch: false,
  });
  assert.equal(saved.mimeType, 'image/jpeg');
  assert.match(saved.fileName, /\.jpg$/);
});

test('stored CSS resources repair relative background references during offline mirror rendering', async () => {
  resetDatabase();
  const site = createSite({
    name: 'Stored CSS repair site',
    slug: 'stored-css-repair',
    outputDir: 'stored-css-repair',
  });
  const cssUrl = 'https://offline.example/css/site.css';
  const imageUrl = 'https://offline.example/images/hero.png';
  const localizedImageUrl = 'https://offline.example/images/localized.png';
  const cssFileName = 'stored-css.css';
  const imageFileName = 'hero.png';
  const localizedImageFileName = `${'a'.repeat(64)}.png`;
  const staleCss = `body{background:url(../images/hero.png)} .icon{background:url("${localizedImageFileName}")}`;
  const imageBytes = Buffer.from('cached-hero');
  const localizedImageBytes = Buffer.from('cached-localized');
  const cssPath = path.join(config.uploadDir, mirrorResourceRelativePath(site.id, cssFileName));
  const imagePath = path.join(config.uploadDir, mirrorResourceRelativePath(site.id, imageFileName));
  const localizedImagePath = path.join(
    config.uploadDir,
    mirrorResourceRelativePath(site.id, localizedImageFileName),
  );
  await fsp.mkdir(path.dirname(cssPath), { recursive: true });
  await fsp.writeFile(cssPath, staleCss, 'utf8');
  await fsp.writeFile(imagePath, imageBytes);
  await fsp.writeFile(localizedImagePath, localizedImageBytes);
  repositories.mirrorResources.create({
    siteId: site.id,
    sourceUrl: cssUrl,
    finalUrl: cssUrl,
    resourceType: 'css',
    fileName: cssFileName,
    mimeType: 'text/css',
    size: Buffer.byteLength(staleCss),
    contentHash: crypto.createHash('sha256').update(staleCss).digest('hex'),
    relativePath: mirrorResourceRelativePath(site.id, cssFileName),
  });
  repositories.mirrorResources.create({
    siteId: site.id,
    sourceUrl: imageUrl,
    finalUrl: imageUrl,
    resourceType: 'asset',
    fileName: imageFileName,
    mimeType: 'image/png',
    size: imageBytes.length,
    contentHash: crypto.createHash('sha256').update(imageBytes).digest('hex'),
    relativePath: mirrorResourceRelativePath(site.id, imageFileName),
  });
  repositories.mirrorResources.create({
    siteId: site.id,
    sourceUrl: localizedImageUrl,
    finalUrl: localizedImageUrl,
    resourceType: 'asset',
    fileName: localizedImageFileName,
    mimeType: 'image/png',
    size: localizedImageBytes.length,
    contentHash: crypto.createHash('sha256').update(localizedImageBytes).digest('hex'),
    relativePath: mirrorResourceRelativePath(site.id, localizedImageFileName),
  });

  const outputDir = path.join(config.staticOutputRoot, 'stored-css-repair-output');
  const localized = await localizeMirrorHtml(
    `<!doctype html><html><head><link rel="stylesheet" href="${cssUrl}"></head><body></body></html>`,
    {
      outputDir,
      baseUrl: 'https://offline.example/',
      state: createMirrorAssetState(outputDir, { siteId: site.id }),
    },
  );

  assert.match(localized.html, new RegExp(`href="assets/mirror/${cssFileName}"`));
  const repairedCss = await fsp.readFile(path.join(outputDir, 'assets', 'mirror', cssFileName), 'utf8');
  assert.match(repairedCss, /url\("hero\.png"\)/);
  assert.match(repairedCss, new RegExp(`url\\("${localizedImageFileName}"\\)`));
  assert.doesNotMatch(repairedCss, /\.\.\/images\/hero\.png/);
  assert.equal(localized.state.warnings.length, 0);
});

test('mirror resources reuse uploads offline and migrate legacy generated assets into the database', async () => {
  resetDatabase();
  const site = createSite({
    name: '镜像资源持久化站点',
    slug: 'mirror-resource-cache',
    outputDir: 'mirror-resource-cache',
  });
  const stylesheetUrl = 'https://offline.example/assets/site.css';
  const imageUrl = 'https://offline.example/assets/hero.png';
  const stylesheetName = `${crypto.createHash('sha256').update(stylesheetUrl).digest('hex')}.css`;
  const imageName = `${crypto.createHash('sha256').update(imageUrl).digest('hex')}.png`;
  const stylesheetRelativePath = path.posix.join(`site-${site.id}`, 'mirror', stylesheetName);
  const stylesheetUploadPath = path.join(config.uploadDir, stylesheetRelativePath);
  await fsp.mkdir(path.dirname(stylesheetUploadPath), { recursive: true });
  await fsp.writeFile(stylesheetUploadPath, 'body{color:#123}', 'utf8');
  repositories.mirrorResources.create({
    siteId: site.id,
    sourceUrl: stylesheetUrl,
    resourceType: 'css',
    finalUrl: stylesheetUrl,
    fileName: stylesheetName,
    mimeType: 'text/css',
    size: 16,
    contentHash: crypto.createHash('sha256').update('body{color:#123}').digest('hex'),
    relativePath: stylesheetRelativePath,
  });

  const legacyOutputDir = path.join(config.staticOutputRoot, 'legacy-resource-output');
  const legacyImagePath = path.join(legacyOutputDir, 'assets', 'mirror', imageName);
  const legacyFontName = `${'a'.repeat(64)}.woff2`;
  const legacyFontPath = path.join(legacyOutputDir, 'assets', 'mirror', legacyFontName);
  const legacyImage = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(16),
  ]);
  await fsp.mkdir(path.dirname(legacyImagePath), { recursive: true });
  await fsp.writeFile(legacyImagePath, legacyImage);
  await fsp.writeFile(legacyFontPath, Buffer.from('legacy-font-data'));

  const outputDir = path.join(config.staticOutputRoot, 'offline-resource-output');
  const localized = await localizeMirrorHtml(`<!doctype html><html><head>
    <link rel="stylesheet" href="${stylesheetUrl}">
  </head><body><img src="${imageUrl}"></body></html>`, {
    outputDir,
    baseUrl: 'https://offline.example/',
    state: createMirrorAssetState(outputDir, { siteId: site.id, legacyOutputDir }),
  });

  assert.match(localized.html, new RegExp(`href="assets/mirror/${stylesheetName}"`));
  assert.match(localized.html, new RegExp(`src="assets/mirror/${imageName}"`));
  assert.equal(localized.state.warnings.length, 0, 'offline resources should not attempt a failed network repair');
  assert.equal(fs.existsSync(path.join(outputDir, 'assets', 'mirror', stylesheetName)), true);
  assert.deepEqual(await fsp.readFile(path.join(outputDir, 'assets', 'mirror', imageName)), legacyImage);
  assert.equal(fs.existsSync(path.join(outputDir, 'assets', 'mirror', legacyFontName)), true);
  const migratedImage = repositories.mirrorResources.getBySiteAndUrl(site.id, imageUrl);
  assert.ok(migratedImage);
  assert.equal(migratedImage.relativePath, path.posix.join(`site-${site.id}`, 'mirror', imageName));
  assert.deepEqual(await fsp.readFile(path.join(config.uploadDir, migratedImage.relativePath)), legacyImage);
  const migratedLegacyFont = repositories.mirrorResources.getBySiteAndUrl(
    site.id,
    `legacy-generated://site-${site.id}/${legacyFontName}`,
    'legacy',
  );
  assert.ok(migratedLegacyFont);
  assert.equal(fs.existsSync(path.join(config.uploadDir, migratedLegacyFont.relativePath)), true);
});

test('publisher uses relative links, rejects drafts, cleans stale full-site files, and scopes single-page generation', async () => {
  resetDatabase();
  const site = createSite({ name: '发布测试站', slug: 'publish-test', outputDir: 'publish-test' });
  const category = repositories.categories.create({
    siteId: site.id,
    parentId: null,
    name: '产品动态',
    slug: 'updates',
    sortOrder: 1,
    isVisible: true,
  });
  repositories.categories.create({
    siteId: site.id,
    parentId: null,
    name: '隐藏栏目',
    slug: 'hidden',
    sortOrder: 2,
    isVisible: false,
  });
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<!doctype html><h1>HOME {{site.name}}</h1>{{#each categories}}<a class="category" href="{{url}}">{{name}}</a>{{/each}}{{#each contents}}<a class="content" href="{{url}}">{{title}}</a>{{#if coverUrl}}<img src="{{coverUrl}}">{{/if}}{{/each}}',
    contentTemplate: '<!doctype html><a class="home" href="{{homeUrl}}">HOME</a>{{#each categories}}<a class="category" href="{{url}}">{{name}}</a>{{/each}}<h1>CONTENT {{content.title}}</h1>{{#if content.coverUrl}}<img class="cover" src="{{content.coverUrl}}">{{/if}}<div>{{{content.bodyHtml}}}</div>',
  });

  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  await assert.rejects(
    () => saveUploadedMedia({
      siteId: site.id,
      originalName: 'truncated.png',
      mimeType: 'image/png',
      buffer: pngHeader,
    }),
    /仅支持常见图片和小视频/,
  );
  const validPng = Buffer.concat([pngHeader, Buffer.alloc(16)]);
  const media = await saveUploadedMedia({
    siteId: site.id,
    originalName: 'cover.png',
    mimeType: 'image/png',
    buffer: validPng,
  });
  const primary = repositories.contents.create({
    siteId: site.id,
    categoryId: category.id,
    title: '发布文章',
    slug: 'published-article',
    summary: '发布摘要',
    bodyHtml: `<p>第一版正文</p><img src="${media.url}">`,
    sourceUrl: null,
    sourceName: '',
    coverMediaId: media.id,
    status: 'published',
    publishedAt: '2026-07-14T01:00:00.000Z',
  });
  const secondary = repositories.contents.create({
    siteId: site.id,
    categoryId: category.id,
    title: '保持不变的文章',
    slug: 'untouched-article',
    summary: '',
    bodyHtml: '<p>不应被单页生成改写</p>',
    sourceUrl: null,
    sourceName: '',
    coverMediaId: null,
    status: 'published',
    publishedAt: '2026-07-14T00:30:00.000Z',
  });
  const mirror = repositories.contents.create({
    siteId: site.id,
    categoryId: category.id,
    title: '镜像文章',
    slug: 'mirror-article',
    summary: '镜像摘要',
    bodyHtml: '<p>模板模式不应使用这段正文</p>',
    sourceUrl: 'https://source.example/mirror-article',
    sourceName: 'source.example',
    coverMediaId: null,
    status: 'published',
    publishedAt: '2026-07-14T00:45:00.000Z',
    renderMode: 'mirror',
    sourceSnapshotHtml: MIRROR_CONTENT_SNAPSHOT,
  });
  const draft = repositories.contents.create({
    siteId: site.id,
    categoryId: category.id,
    title: '草稿文章',
    slug: 'draft-article',
    summary: '',
    bodyHtml: '<p>草稿</p>',
    sourceUrl: null,
    sourceName: '',
    coverMediaId: null,
    status: 'draft',
    publishedAt: null,
  });

  const fullResult = await generateSite(site.id);
  const indexFile = path.join(fullResult.outputDir, 'index.html');
  const categoryFile = path.join(fullResult.outputDir, 'categories', 'updates', 'index.html');
  const primaryFile = path.join(fullResult.outputDir, 'contents', 'published-article.html');
  const secondaryFile = path.join(fullResult.outputDir, 'contents', 'untouched-article.html');
  const mirrorFile = path.join(fullResult.outputDir, 'contents', 'mirror-article.html');
  const copiedMedia = path.join(fullResult.outputDir, 'assets', 'media', media.fileName);

  assert.equal(fullResult.files.length, 5);
  const indexHtml = await fsp.readFile(indexFile, 'utf8');
  const categoryHtml = await fsp.readFile(categoryFile, 'utf8');
  const primaryHtml = await fsp.readFile(primaryFile, 'utf8');
  assert.match(indexHtml, /HOME 发布测试站/);
  assert.match(indexHtml, /发布文章/);
  assert.doesNotMatch(indexHtml, /草稿文章/);
  assert.match(indexHtml, /href="categories\/updates\/"/);
  assert.match(indexHtml, /href="contents\/published-article\.html"/);
  assert.match(indexHtml, new RegExp(`src="assets/media/${media.fileName}"`));
  assert.match(categoryHtml, /产品动态/);
  assert.match(categoryHtml, /href="\.\.\/\.\.\/index\.html"/);
  assert.match(categoryHtml, /href="\.\.\/\.\.\/contents\/published-article\.html"/);
  assert.match(primaryHtml, /CONTENT 发布文章/);
  assert.match(primaryHtml, /href="\.\.\/index\.html"/);
  assert.match(primaryHtml, /href="\.\.\/categories\/updates\/"/);
  assert.match(primaryHtml, new RegExp(`src="../assets/media/${media.fileName}"`));
  assert.equal(await fsp.readFile(mirrorFile, 'utf8'), MIRROR_CONTENT_SNAPSHOT);
  assert.deepEqual(await fsp.readFile(copiedMedia), validPng);

  await assert.rejects(() => generateContent(draft.id), /仅已发布内容可生成静态页/);
  assert.equal(fs.existsSync(path.join(fullResult.outputDir, 'contents', 'draft-article.html')), false);

  await fsp.writeFile(mirrorFile, 'MIRROR SENTINEL', 'utf8');
  const mirrorResult = await generateContent(mirror.id);
  assert.equal(mirrorResult.file, mirrorFile);
  assert.equal(await fsp.readFile(mirrorFile, 'utf8'), MIRROR_CONTENT_SNAPSHOT);

  const untouchedBefore = await fsp.readFile(secondaryFile, 'utf8');
  await fsp.writeFile(indexFile, 'INDEX SENTINEL', 'utf8');
  repositories.contents.update(primary.id, {
    title: '单页更新后的文章',
    bodyHtml: '<p>第二版正文</p>',
  });
  const singleResult = await generateContent(primary.id);

  assert.equal(singleResult.file, primaryFile);
  assert.equal(await fsp.readFile(indexFile, 'utf8'), 'INDEX SENTINEL');
  assert.equal(await fsp.readFile(secondaryFile, 'utf8'), untouchedBefore);
  assert.match(await fsp.readFile(primaryFile, 'utf8'), /CONTENT 单页更新后的文章/);
  assert.match(await fsp.readFile(primaryFile, 'utf8'), /第二版正文/);
  assert.ok(repositories.contents.get(secondary.id));

  repositories.contents.update(primary.id, { slug: 'renamed-article' });
  repositories.contents.update(secondary.id, { status: 'draft', publishedAt: null });
  const regenerated = await generateSite(site.id);
  const renamedFile = path.join(regenerated.outputDir, 'contents', 'renamed-article.html');
  assert.equal(fs.existsSync(primaryFile), false, 'old slug file should be removed by full generation');
  assert.equal(fs.existsSync(secondaryFile), false, 'withdrawn content file should be removed by full generation');
  assert.equal(fs.existsSync(renamedFile), true);
  assert.match(await fsp.readFile(renamedFile, 'utf8'), /单页更新后的文章/);
  assert.equal(await fsp.readFile(mirrorFile, 'utf8'), MIRROR_CONTENT_SNAPSHOT);

  const previewKeepFile = path.join(regenerated.outputDir, 'contents', 'preview-keep.html');
  await fsp.writeFile(previewKeepFile, 'PREVIEW_KEEP', 'utf8');
  const singlePreview = await generateSite(site.id, {
    previewMode: true,
    previewPath: 'categories/updates/index.html',
  });
  assert.equal(fs.existsSync(path.join(singlePreview.outputDir, 'index.html')), true);
  assert.equal(fs.existsSync(path.join(singlePreview.outputDir, 'categories', 'updates', 'index.html')), true);
  assert.equal(await fsp.readFile(previewKeepFile, 'utf8'), 'PREVIEW_KEEP');

  repositories.templates.upsertForSite(site.id, { homeTemplate: MIRROR_HOME_SNAPSHOT });
  const mirrorHomepageResult = await generateSite(site.id);
  assert.equal(
    await fsp.readFile(path.join(mirrorHomepageResult.outputDir, 'index.html'), 'utf8'),
    MIRROR_HOME_SNAPSHOT,
  );
  assert.match(await fsp.readFile(renamedFile, 'utf8'), /CONTENT 单页更新后的文章/);
});

test('publisher applies mirror text, image, remote video, and CMS video overrides without affecting ordinary templates', async () => {
  const site = createSite({
    name: 'Maintainable legacy site',
    slug: 'maintainable-mirror',
    outputDir: 'maintainable-mirror',
  });
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<!doctype html><html><body><h1>ORDINARY HOME {{site.name}}</h1></body></html>',
    contentTemplate: '<!doctype html><html><body><h1>ORDINARY CONTENT {{content.title}}</h1></body></html>',
  });
  const validPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(16),
  ]);
  const replacementImage = await saveUploadedMedia({
    siteId: site.id,
    originalName: 'replacement.png',
    mimeType: 'image/png',
    buffer: validPng,
  });
  const validMp4 = Buffer.alloc(24);
  validMp4.write('ftyp', 4, 'ascii');
  validMp4.write('isom', 8, 'ascii');
  const replacementVideo = await saveUploadedMedia({
    siteId: site.id,
    originalName: 'replacement.mp4',
    mimeType: 'video/mp4',
    buffer: validMp4,
  });
  const snapshot = `<!doctype html>
<!-- cms-mirror-snapshot -->
<html><body>
  <h1 data-cms-block-id="text-aaaaaaaaaaaaaaaa" data-cms-block-type="text">Legacy heading</h1>
  <img data-cms-block-id="image-bbbbbbbbbbbbbbbb" data-cms-block-type="image" alt="Replaceable hero">
  <video data-cms-block-id="video-cccccccccccccccc" data-cms-block-type="video" controls poster="https://cdn.example/poster.jpg">
    <source src="https://legacy.example/old-remote.webm" type="video/webm">
  </video>
  <video data-cms-block-id="video-dddddddddddddddd" data-cms-block-type="video" controls poster="https://cdn.example/poster.jpg">
    <source src="https://legacy.example/old-cms.webm" type="video/webm">
  </video>
</body></html>`;
  const mirrorContent = repositories.contents.create({
    siteId: site.id,
    categoryId: null,
    title: 'Mirror page',
    slug: 'mirror-page',
    summary: '',
    bodyHtml: '<p>This body is not used for mirror rendering.</p>',
    sourceUrl: 'https://legacy.example/mirror-page',
    sourceName: 'legacy.example',
    coverMediaId: null,
    status: 'published',
    publishedAt: '2026-07-15T00:00:00.000Z',
    renderMode: 'mirror',
    sourceSnapshotHtml: snapshot,
    mirrorOverridesJson: JSON.stringify({
      'text-aaaaaaaaaaaaaaaa': { type: 'text', text: '<em>Maintained heading</em>' },
      'image-bbbbbbbbbbbbbbbb': { type: 'image', mediaId: replacementImage.id },
      'video-cccccccccccccccc': { type: 'video', url: 'https://cdn.example/replacement.mp4' },
      'video-dddddddddddddddd': { type: 'video', mediaId: replacementVideo.id },
    }),
  });
  const templateContent = repositories.contents.create({
    siteId: site.id,
    categoryId: null,
    title: 'Template page',
    slug: 'template-page',
    summary: '',
    bodyHtml: '<p>Template body</p>',
    sourceUrl: null,
    sourceName: '',
    coverMediaId: null,
    status: 'published',
    publishedAt: '2026-07-15T00:00:00.000Z',
  });

  const generated = await generateSite(site.id);
  const homeHtml = await fsp.readFile(path.join(generated.outputDir, 'index.html'), 'utf8');
  const mirrorHtml = await fsp.readFile(
    path.join(generated.outputDir, 'contents', `${mirrorContent.slug}.html`),
    'utf8',
  );
  const templateHtml = await fsp.readFile(
    path.join(generated.outputDir, 'contents', `${templateContent.slug}.html`),
    'utf8',
  );
  const $mirror = cheerio.load(mirrorHtml);

  assert.match(homeHtml, /ORDINARY HOME Maintainable legacy site/);
  assert.equal(
    $mirror('[data-cms-block-id="text-aaaaaaaaaaaaaaaa"]').text(),
    '<em>Maintained heading</em>',
  );
  assert.equal($mirror('[data-cms-block-id="text-aaaaaaaaaaaaaaaa"] em').length, 0);
  assert.equal(
    $mirror('[data-cms-block-id="image-bbbbbbbbbbbbbbbb"]').attr('src'),
    `../assets/media/${replacementImage.fileName}`,
  );
  const remoteVideo = $mirror('[data-cms-block-id="video-cccccccccccccccc"]');
  assert.equal(remoteVideo.attr('src'), 'https://cdn.example/replacement.mp4');
  assert.equal(remoteVideo.find('source').length, 0);
  assert.equal(remoteVideo.attr('poster'), 'https://cdn.example/poster.jpg');
  assert.notEqual(remoteVideo.attr('controls'), undefined);
  const cmsVideo = $mirror('[data-cms-block-id="video-dddddddddddddddd"]');
  assert.equal(cmsVideo.attr('src'), `../assets/media/${replacementVideo.fileName}`);
  assert.equal(cmsVideo.find('source').length, 0);
  assert.equal(cmsVideo.attr('poster'), 'https://cdn.example/poster.jpg');
  assert.notEqual(cmsVideo.attr('controls'), undefined);
  assert.equal(
    fs.existsSync(path.join(generated.outputDir, 'assets', 'media', replacementVideo.fileName)),
    true,
  );
  assert.match(templateHtml, /ORDINARY CONTENT Template page/);
});

test('homepage mirror binding keeps identical snapshots isolated by content ID', async () => {
  const site = createSite({
    name: 'Duplicate snapshot site',
    slug: 'duplicate-snapshot',
    outputDir: 'duplicate-snapshot',
  });
  const snapshot = '<!doctype html>\n<!-- cms-mirror-snapshot -->\n<html><body><h1 data-cms-block-id="text-aaaaaaaaaaaaaaaa" data-cms-block-type="text">Original</h1></body></html>';
  const createMirror = (slug, text) => repositories.contents.create({
    siteId: site.id,
    categoryId: null,
    title: slug,
    slug,
    summary: '',
    bodyHtml: '',
    sourceUrl: `https://legacy.example/${slug}`,
    sourceName: 'legacy.example',
    coverMediaId: null,
    status: 'published',
    publishedAt: '2026-07-15T00:00:00.000Z',
    renderMode: 'mirror',
    sourceSnapshotHtml: snapshot,
    mirrorOverridesJson: JSON.stringify({
      'text-aaaaaaaaaaaaaaaa': { type: 'text', text },
    }),
  });
  const first = createMirror('first-copy', 'First maintained homepage');
  const second = createMirror('second-copy', 'Second maintained homepage');
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: snapshot,
    contentTemplate: '<!doctype html><h1>{{content.title}}</h1>',
    homeMirrorContentId: second.id,
  });

  const result = await generateSite(site.id);
  const homepage = await fsp.readFile(path.join(result.outputDir, 'index.html'), 'utf8');
  const firstPage = await fsp.readFile(path.join(result.outputDir, 'contents', 'first-copy.html'), 'utf8');
  const secondPage = await fsp.readFile(path.join(result.outputDir, 'contents', 'second-copy.html'), 'utf8');
  assert.match(homepage, /Second maintained homepage/);
  assert.doesNotMatch(homepage, /First maintained homepage/);
  assert.match(firstPage, /First maintained homepage/);
  assert.match(secondPage, /Second maintained homepage/);

  repositories.contents.remove(second.id);
  assert.equal(repositories.templates.getBySiteId(site.id).homeMirrorContentId, null);
  assert.ok(repositories.contents.get(first.id));
});

test('signed sessions reject tampering and expiration', () => {
  const secret = 'unit-test-secret';
  const session = createSession('admin', secret, 60_000);
  assert.equal(readSession(session, secret).user, 'admin');
  assert.equal(readSession(session, 'wrong-secret'), null);

  const finalCharacter = session.at(-1);
  const tampered = `${session.slice(0, -1)}${finalCharacter === 'A' ? 'B' : 'A'}`;
  assert.equal(readSession(tampered, secret), null);
  assert.equal(readSession(createSession('admin', secret, -1), secret), null);

  const configuredAuth = authMiddleware({
    adminUser: 'configured-user',
    adminPassword: 'configured-password',
    sessionSecret: secret,
  });
  assert.equal(configuredAuth.readSession(createSession('configured-user', secret)).user, 'configured-user');
});

test('createApp exposes health, redirects anonymous users, and serves management pages after login', async () => {
  const app = await createApp();
  const { server, baseUrl } = await listen(app);

  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const anonymous = await fetch(`${baseUrl}/sites`, { redirect: 'manual' });
    assert.equal(anonymous.status, 302);
    assert.equal(anonymous.headers.get('location'), '/login?next=%2Fsites');

    const failedLogin = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'test-admin', password: 'wrong-password' }),
      redirect: 'manual',
    });
    assert.equal(failedLogin.status, 401);
    assert.match(await failedLogin.text(), /用户名或密码错误/);

    const login = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        username: testEnvironment.CMS_ADMIN_USER,
        password: testEnvironment.CMS_ADMIN_PASSWORD,
        next: '/',
      }),
      redirect: 'manual',
    });
    assert.equal(login.status, 302);
    assert.equal(login.headers.get('location'), '/');
    const setCookie = login.headers.get('set-cookie') || '';
    const cookie = setCookie.match(/cms_session=[^;]+/)?.[0];
    assert.ok(cookie, 'login should set the cms_session cookie');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);

    const site = repositories.sites.getBySlug('publish-test');
    const authenticatedPage = await fetch(`${baseUrl}/sites`, {
      headers: { cookie },
      redirect: 'manual',
    });
    assert.equal(authenticatedPage.status, 200);
    const authenticatedHtml = await authenticatedPage.text();
    const csrfToken = authenticatedHtml.match(
      /<meta\s+name="csrf-token"\s+content="([^"]+)"/i,
    )?.[1];
    assert.ok(csrfToken, 'an authenticated page should expose a CSRF meta token');

    const editorVideo = repositories.media.create({
      siteId: site.id,
      originalName: 'editor-video.mp4',
      fileName: 'editor-video.mp4',
      mimeType: 'video/mp4',
      size: 24,
      relativePath: `site-${site.id}/editor-video.mp4`,
      sourceUrl: null,
    });
    const editableSnapshot = `<!doctype html><!-- cms-mirror-snapshot --><html><body>
      <h1 data-cms-block-id="text-cccccccccccccccc" data-cms-block-type="text">Editable legacy title</h1>
      <video data-cms-block-id="video-eeeeeeeeeeeeeeee" data-cms-block-type="video" controls poster="https://cdn.example/poster.jpg">
        <source src="https://cdn.example/original.webm" type="video/webm">
        <p>Fallback text</p>
      </video>
    </body></html>`;
    const editableMirror = repositories.contents.create({
      siteId: site.id,
      categoryId: null,
      title: 'Editable mirror route',
      slug: 'editable-mirror-route',
      summary: '',
      bodyHtml: '',
      sourceUrl: 'https://legacy.example/editable',
      sourceName: 'legacy.example',
      coverMediaId: null,
      status: 'published',
      publishedAt: '2026-07-15T00:00:00.000Z',
      renderMode: 'mirror',
      sourceSnapshotHtml: editableSnapshot,
      mirrorOverridesJson: '{}',
    });
    const globalSearchMirror = repositories.contents.create({
      siteId: site.id,
      categoryId: null,
      title: 'Searchable child page',
      slug: 'searchable-child-page',
      summary: '',
      bodyHtml: '',
      sourceUrl: 'https://legacy.example/child-page',
      sourceName: 'legacy.example',
      coverMediaId: null,
      status: 'published',
      publishedAt: '2026-07-15T00:00:00.000Z',
      renderMode: 'mirror',
      sourceSnapshotHtml: '<!doctype html><!-- cms-mirror-snapshot --><html><body><a href="https://legacy.example/original-child"><span data-cms-block-id="text-dddddddddddddddd" data-cms-block-type="text">Subpage searchable heading</span></a></body></html>',
      mirrorOverridesJson: '{}',
    });
    const globalSearchParent = repositories.contents.create({
      siteId: site.id,
      categoryId: null,
      title: 'Searchable parent page',
      slug: 'searchable-parent-page',
      summary: '',
      bodyHtml: '',
      sourceUrl: 'https://legacy.example/parent-page',
      sourceName: 'legacy.example',
      coverMediaId: null,
      status: 'published',
      publishedAt: '2026-07-15T00:00:00.000Z',
      renderMode: 'mirror',
      sourceSnapshotHtml: '<!doctype html><!-- cms-mirror-snapshot --><html><body><nav><a href="https://legacy.example/different-child"><strong data-cms-block-id="text-bbbbbbbbbbbbbbbb" data-cms-block-type="text">Subpage searchable heading</strong></a></nav></body></html>',
      mirrorOverridesJson: JSON.stringify({
        'text-bbbbbbbbbbbbbbbb': { type: 'text', text: 'Old independent text that must be cleared' },
      }),
    });
    const oldUnmarkedMirror = repositories.contents.create({
      siteId: site.id,
      categoryId: null,
      title: 'Old unmarked mirror route',
      slug: 'old-unmarked-mirror-route',
      summary: '',
      bodyHtml: '',
      sourceUrl: 'https://legacy.example/old-unmarked',
      sourceName: 'legacy.example',
      coverMediaId: null,
      status: 'published',
      publishedAt: '2026-07-15T00:00:00.000Z',
      renderMode: 'mirror',
      sourceSnapshotHtml: '<!doctype html><!-- cms-mirror-snapshot --><html><body><h1>Old snapshot</h1></body></html>',
      mirrorOverridesJson: '{}',
    });

    const anonymousMirrorEditor = await fetch(
      `${baseUrl}/contents/${editableMirror.id}/mirror-edit`,
      { redirect: 'manual' },
    );
    assert.equal(anonymousMirrorEditor.status, 302);
    assert.match(
      anonymousMirrorEditor.headers.get('location') || '',
      /^\/login\?next=%2Fcontents%2F\d+%2Fmirror-edit$/,
    );

    const mirrorEditorPage = await fetch(
      `${baseUrl}/contents/${editableMirror.id}/mirror-edit`,
      { headers: { cookie }, redirect: 'manual' },
    );
    assert.equal(mirrorEditorPage.status, 200);
    const mirrorEditorHtml = await mirrorEditorPage.text();
    const $mirrorEditor = cheerio.load(mirrorEditorHtml);
    assert.equal($mirrorEditor('[data-mirror-editor-form]').length, 1);
    assert.equal($mirrorEditor('[data-mirror-block][data-block-type="text"]').length, 1);
    assert.equal($mirrorEditor('[data-mirror-block][data-block-type="video"]').length, 1);
    assert.equal($mirrorEditor('[data-mirror-filter="video"] span').text().trim(), '1');
    assert.equal($mirrorEditor('.mirror-editor-stats dd').last().text().trim(), '1');
    assert.equal(
      $mirrorEditor('[data-block-type="video"] [data-mirror-media] option')
        .filter((_, option) => $mirrorEditor(option).attr('value') === String(editorVideo.id)).length,
      1,
    );
    assert.equal(
      $mirrorEditor('[data-block-type="video"] [data-mirror-video-url]').attr('value'),
      'https://cdn.example/original.webm',
    );
    assert.equal(
      $mirrorEditor(`form[action="/contents/${editableMirror.id}/mirror-edit/reset"]`).length,
      1,
    );

    const oldMirrorEditorPage = await fetch(
      `${baseUrl}/contents/${oldUnmarkedMirror.id}/mirror-edit`,
      { headers: { cookie }, redirect: 'manual' },
    );
    assert.equal(oldMirrorEditorPage.status, 200);
    const $oldMirrorEditor = cheerio.load(await oldMirrorEditorPage.text());
    assert.equal($oldMirrorEditor('[data-mirror-editor-form]').length, 0);
    assert.equal($oldMirrorEditor('.empty-state').length, 1, 'old snapshots should show the refresh guidance');

    const previewHome = await fetch(`${baseUrl}/preview/${site.id}/`, { headers: { cookie } });
    assert.equal(previewHome.status, 200);
    assert.match(previewHome.headers.get('content-security-policy') || '', /script-src 'self' 'unsafe-inline'/);
    assert.match(previewHome.headers.get('content-security-policy') || '', /object-src 'none'/);
    assert.match(previewHome.headers.get('content-security-policy') || '', /form-action 'none'/);
    assert.equal(await previewHome.text(), MIRROR_HOME_SNAPSHOT);

    const previewMirrorContent = await fetch(
      `${baseUrl}/preview/${site.id}/contents/mirror-article.html`,
      { headers: { cookie } },
    );
    assert.equal(previewMirrorContent.status, 200);
    assert.equal(await previewMirrorContent.text(), MIRROR_CONTENT_SNAPSHOT);

    const previewTemplateContent = await fetch(
      `${baseUrl}/preview/${site.id}/contents/renamed-article.html`,
      { headers: { cookie } },
    );
    assert.equal(previewTemplateContent.status, 200);
    assert.match(await previewTemplateContent.text(), /CONTENT 单页更新后的文章/);

    const traversalPreview = await fetch(
      `${baseUrl}/preview/${site.id}/..%2f..%2fpackage.json`,
      { headers: { cookie }, redirect: 'manual' },
    );
    assert.ok(
      traversalPreview.status >= 400 && traversalPreview.status < 500,
      `encoded preview traversal should return 4xx, received ${traversalPreview.status}`,
    );
    assert.doesNotMatch(await traversalPreview.text(), /"name"\s*:\s*"cms-ai-cms"/);

    async function postForm(route, values, token) {
      const body = new URLSearchParams(values);
      if (token !== undefined) body.set('_csrf', token);
      return fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body,
        redirect: 'manual',
      });
    }

    const globalSearchPage = await fetch(
      `${baseUrl}/sites/${site.id}/mirror-search?q=${encodeURIComponent('Subpage searchable')}`,
      { headers: { cookie }, redirect: 'manual' },
    );
    assert.equal(globalSearchPage.status, 200);
    const $globalSearch = cheerio.load(await globalSearchPage.text());
    const globalSourceKey = linkLabelKey('Subpage searchable heading');
    const globalResult = $globalSearch(`#label-${globalSourceKey}`);
    assert.equal(globalResult.length, 1);
    assert.equal(globalResult.find('h2').first().text().trim(), 'Subpage searchable heading');
    assert.match(globalResult.text(), /Searchable child page/);
    assert.match(globalResult.text(), /Searchable parent page/);
    assert.match(globalResult.text(), /legacy\.example\/child-page/);
    assert.equal(globalResult.find('input[name="labelText"]').val(), 'Subpage searchable heading');
    assert.equal(globalResult.find('.mirror-label-occurrence').length, 2);
    assert.equal(
      globalResult.find(`form[action="/sites/${site.id}/link-label/${globalSourceKey}"]`).length,
      1,
    );

    const missingGlobalSearchCsrf = await postForm(
      `/sites/${site.id}/link-label/${globalSourceKey}`,
      { q: 'Subpage searchable', labelText: 'Rejected unified edit', targetContentId: String(globalSearchMirror.id), isVisible: '1' },
    );
    assert.equal(missingGlobalSearchCsrf.status, 403);
    assert.equal(repositories.linkLabelRules.list({ siteId: site.id }).length, 0);

    const savedGlobalSearchEdit = await postForm(
      `/sites/${site.id}/link-label/${globalSourceKey}`,
      { q: 'Subpage searchable', labelText: 'Unified maintained heading', targetContentId: String(globalSearchMirror.id), isVisible: '1' },
      csrfToken,
    );
    assert.equal(savedGlobalSearchEdit.status, 302);
    assert.match(
      savedGlobalSearchEdit.headers.get('location') || '',
      new RegExp(`^/sites/${site.id}/mirror-search\\?q=Subpage%20searchable&message=.*#label-${globalSourceKey}$`),
    );
    assert.deepEqual(repositories.linkLabelRules.list({ siteId: site.id }).map((rule) => ({
      sourceKey: rule.sourceKey,
      sourceText: rule.sourceText,
      labelText: rule.labelText,
      targetContentId: rule.targetContentId,
      isVisible: rule.isVisible,
    })), [{
      sourceKey: globalSourceKey,
      sourceText: 'Subpage searchable heading',
      labelText: 'Unified maintained heading',
      targetContentId: globalSearchMirror.id,
      isVisible: 1,
    }]);
    assert.deepEqual(JSON.parse(repositories.contents.get(globalSearchParent.id).mirrorOverridesJson), {},
      'saving a unified label must remove stale per-block text overrides');
    const globalSearchOutput = await fsp.readFile(
      path.join(resolveOutputDir(site), 'contents', 'searchable-child-page.html'),
      'utf8',
    );
    const globalParentOutput = await fsp.readFile(
      path.join(resolveOutputDir(site), 'contents', 'searchable-parent-page.html'),
      'utf8',
    );
    for (const output of [globalSearchOutput, globalParentOutput]) {
      const $output = cheerio.load(output);
      const label = $output(`[data-cms-link-label-key="${globalSourceKey}"]`);
      assert.equal(label.text(), 'Unified maintained heading');
      assert.equal(label.closest('a').attr('href'), '../contents/searchable-child-page.html');
      assert.equal(label.closest('a').is('[data-cms-link-label-hidden]'), false);
    }

    const hiddenGlobalLabel = await postForm(
      `/sites/${site.id}/link-label/${globalSourceKey}`,
      { q: 'Subpage searchable', labelText: 'Unified maintained heading', targetContentId: String(globalSearchMirror.id) },
      csrfToken,
    );
    assert.equal(hiddenGlobalLabel.status, 302);
    const hiddenOutput = await fsp.readFile(
      path.join(resolveOutputDir(site), 'contents', 'searchable-parent-page.html'),
      'utf8',
    );
    assert.equal(
      cheerio.load(hiddenOutput)(`[data-cms-link-label-key="${globalSourceKey}"]`).closest('a').is('[data-cms-link-label-hidden]'),
      true,
    );

    const resetGlobalLabel = await postForm(
      `/sites/${site.id}/link-label/${globalSourceKey}`,
      { q: 'Subpage searchable', reset: '1' },
      csrfToken,
    );
    assert.equal(resetGlobalLabel.status, 302);
    assert.deepEqual(repositories.linkLabelRules.list({ siteId: site.id }), []);
    const resetOutput = await fsp.readFile(
      path.join(resolveOutputDir(site), 'contents', 'searchable-parent-page.html'),
      'utf8',
    );
    const $resetOutput = cheerio.load(resetOutput);
    assert.equal($resetOutput('[data-cms-block-id="text-bbbbbbbbbbbbbbbb"]').text(), 'Subpage searchable heading');
    assert.equal($resetOutput('[data-cms-block-id="text-bbbbbbbbbbbbbbbb"]').closest('a').attr('href'), 'https://legacy.example/different-child');
    assert.equal($resetOutput('[data-cms-link-label-hidden]').length, 0);

    const syncedFromContentEditor = await postForm(`/contents/${globalSearchParent.id}/mirror-edit`, {
      overridesJson: JSON.stringify({
        'text-bbbbbbbbbbbbbbbb': { text: 'Synced from ordinary content editor' },
      }),
      changedBlockIdsJson: JSON.stringify(['text-bbbbbbbbbbbbbbbb']),
    }, csrfToken);
    assert.equal(syncedFromContentEditor.status, 302);
    assert.match(
      decodeURIComponent(syncedFromContentEditor.headers.get('location') || ''),
      /链接标签已全站同步并重新生成/,
    );
    assert.equal(
      repositories.linkLabelRules.list({ siteId: site.id, sourceKey: globalSourceKey })[0].labelText,
      'Synced from ordinary content editor',
    );
    for (const slug of ['searchable-child-page', 'searchable-parent-page']) {
      const output = await fsp.readFile(
        path.join(resolveOutputDir(site), 'contents', `${slug}.html`),
        'utf8',
      );
      assert.match(output, /Synced from ordinary content editor/);
    }
    const finalResetGlobalLabel = await postForm(
      `/sites/${site.id}/link-label/${globalSourceKey}`,
      { q: 'Subpage searchable', reset: '1' },
      csrfToken,
    );
    assert.equal(finalResetGlobalLabel.status, 302);

    const missingMirrorCsrf = await postForm(`/contents/${editableMirror.id}/mirror-edit`, {
      overridesJson: JSON.stringify({
        'text-cccccccccccccccc': { text: 'Rejected without CSRF' },
        'video-eeeeeeeeeeeeeeee': { mediaId: editorVideo.id },
      }),
    });
    assert.equal(missingMirrorCsrf.status, 403);
    assert.equal(repositories.contents.get(editableMirror.id).mirrorOverridesJson, '{}');

    const savedMirrorEdit = await postForm(`/contents/${editableMirror.id}/mirror-edit`, {
      overridesJson: JSON.stringify({
        'text-cccccccccccccccc': { text: '<strong>Saved as text</strong>' },
        'video-eeeeeeeeeeeeeeee': { mediaId: editorVideo.id },
        'text-ffffffffffffffff': { text: 'Unknown blocks are ignored' },
      }),
    }, csrfToken);
    assert.equal(savedMirrorEdit.status, 302);
    assert.match(
      savedMirrorEdit.headers.get('location') || '',
      new RegExp(`^/contents/${editableMirror.id}/mirror-edit\\?message=`),
    );
    assert.deepEqual(JSON.parse(repositories.contents.get(editableMirror.id).mirrorOverridesJson), {
      'text-cccccccccccccccc': { type: 'text', text: '<strong>Saved as text</strong>' },
      'video-eeeeeeeeeeeeeeee': { type: 'video', mediaId: editorVideo.id },
    });

    const persistedMirrorEditor = await fetch(
      `${baseUrl}/contents/${editableMirror.id}/mirror-edit`,
      { headers: { cookie }, redirect: 'manual' },
    );
    assert.equal(persistedMirrorEditor.status, 200);
    const $persistedMirrorEditor = cheerio.load(await persistedMirrorEditor.text());
    assert.equal(
      $persistedMirrorEditor('[data-block-type="video"] [data-mirror-media] option:selected').attr('value'),
      String(editorVideo.id),
    );
    assert.equal(
      $persistedMirrorEditor('[data-block-type="video"] [data-mirror-video-url]').attr('value'),
      '',
    );
    assert.equal(
      $persistedMirrorEditor('[data-block-type="video"] [data-mirror-video-preview]').attr('src'),
      `/uploads/site-${site.id}/editor-video.mp4`,
    );

    const missingResetCsrf = await postForm(`/contents/${editableMirror.id}/mirror-edit/reset`, {});
    assert.equal(missingResetCsrf.status, 403);
    assert.notEqual(repositories.contents.get(editableMirror.id).mirrorOverridesJson, '{}');

    const resetMirrorEdit = await postForm(
      `/contents/${editableMirror.id}/mirror-edit/reset`,
      {},
      csrfToken,
    );
    assert.equal(resetMirrorEdit.status, 302);
    assert.match(
      resetMirrorEdit.headers.get('location') || '',
      new RegExp(`^/contents/${editableMirror.id}/mirror-edit\\?message=`),
    );
    assert.equal(repositories.contents.get(editableMirror.id).mirrorOverridesJson, '{}');

    const missingCsrf = await postForm(`/sites/${site.id}/categories`, {
      name: '无令牌栏目',
      slug: 'missing-csrf',
      isVisible: '1',
    });
    assert.equal(missingCsrf.status, 403);

    const incorrectCsrf = await postForm(`/sites/${site.id}/categories`, {
      name: '错误令牌栏目',
      slug: 'incorrect-csrf',
      isVisible: '1',
    }, 'incorrect-token');
    assert.equal(incorrectCsrf.status, 403);

    const validCsrf = await postForm(`/sites/${site.id}/categories`, {
      name: '合法令牌栏目',
      slug: 'valid-csrf',
      isVisible: '1',
    }, csrfToken);
    assert.equal(validCsrf.status, 302);
    assert.equal(
      repositories.categories.list({ siteId: site.id }).some((item) => item.slug === 'valid-csrf'),
      true,
    );

    const mirrorContent = repositories.contents.list({ siteId: site.id })
      .find((item) => item.slug === 'mirror-article');
    assert.ok(mirrorContent, 'the HTTP refresh test requires mirrored source content');
    const importerService = require('../src/services/importer');
    const originalRefreshMirror = importerService.refreshMirror;
    const refreshCalls = [];
    importerService.refreshMirror = async (contentId, options) => {
      refreshCalls.push({ contentId, options });
      return {
        content: repositories.contents.get(contentId),
        homepageUpdated: options.useAsHomepage,
        fetchedUrl: mirrorContent.sourceUrl,
      };
    };
    try {
      const refreshWithoutCsrf = await postForm(`/contents/${mirrorContent.id}/refresh-mirror`, {
        useAsHomepage: '1',
      });
      assert.equal(refreshWithoutCsrf.status, 403);
      assert.equal(refreshCalls.length, 0, 'CSRF rejection must happen before refreshing the remote page');

      const refreshWithCsrf = await postForm(`/contents/${mirrorContent.id}/refresh-mirror`, {
        useAsHomepage: '1',
      }, csrfToken);
      assert.equal(refreshWithCsrf.status, 302);
      assert.deepEqual(refreshCalls, [{
        contentId: mirrorContent.id,
        options: { useAsHomepage: true, allowExpiredTls: false },
      }]);
      const refreshLocation = refreshWithCsrf.headers.get('location') || '';
      assert.match(refreshLocation, new RegExp(`^/sites/${site.id}/generate\\?message=`));
      assert.match(decodeURIComponent(refreshLocation), /原版式重新抓取成功，并已更新为站点主页/);
    } finally {
      importerService.refreshMirror = originalRefreshMirror;
    }

    const generatePage = await fetch(`${baseUrl}/sites/${site.id}/generate`, {
      headers: { cookie },
      redirect: 'manual',
    });
    assert.equal(generatePage.status, 200);
    const generateHtml = await generatePage.text();
    assert.match(generateHtml, /静态文件保存位置/);
    assert.match(generateHtml, /重新抓取原版式/);
    assert.match(generateHtml, /原站镜像/);
    assert.match(generateHtml, /已保存/);
    assert.match(generateHtml, new RegExp(`/contents/${mirrorContent.id}/refresh-mirror`));
    assert.match(generateHtml, new RegExp(site.outputDir));
    const $generate = cheerio.load(generateHtml);
    assert.equal($generate('form form').length, 0, 'the generate page must not contain nested forms');
    assert.equal(
      $generate(`form[action="/contents/${mirrorContent.id}/refresh-mirror"]`).length,
      1,
      'source content should expose exactly one mirror refresh form',
    );

    const foreignSite = createSite({
      name: '外部站点',
      slug: 'foreign-site',
      outputDir: 'foreign-site',
    });
    const ungeneratedPreview = await fetch(
      `${baseUrl}/preview/${foreignSite.id}/`,
      { headers: { cookie }, redirect: 'manual' },
    );
    assert.equal(ungeneratedPreview.status, 200);
    assert.match(await ungeneratedPreview.text(), /外部站点/);
    const foreignCategory = repositories.categories.create({
      siteId: foreignSite.id,
      parentId: null,
      name: '外部栏目',
      slug: 'foreign-category',
      sortOrder: 0,
      isVisible: true,
    });
    const foreignMedia = repositories.media.create({
      siteId: foreignSite.id,
      originalName: 'foreign.png',
      fileName: 'foreign.png',
      mimeType: 'image/png',
      size: 24,
      relativePath: `site-${foreignSite.id}/foreign.png`,
      sourceUrl: null,
    });

    const crossSiteParent = await postForm(`/sites/${site.id}/categories`, {
      name: '错误父栏目',
      slug: 'cross-site-parent',
      parentId: String(foreignCategory.id),
      isVisible: '1',
    }, csrfToken);
    assert.equal(crossSiteParent.status, 422);

    const crossSiteCategory = await postForm(`/sites/${site.id}/contents`, {
      title: '错误栏目内容',
      slug: 'cross-site-category',
      categoryId: String(foreignCategory.id),
      bodyHtml: '<p>正文</p>',
      status: 'draft',
    }, csrfToken);
    assert.equal(crossSiteCategory.status, 422);

    const localCategory = repositories.categories.list({ siteId: site.id })
      .find((item) => item.slug === 'updates');
    const crossSiteCover = await postForm(`/sites/${site.id}/contents`, {
      title: '错误封面内容',
      slug: 'cross-site-cover',
      categoryId: String(localCategory.id),
      coverMediaId: String(foreignMedia.id),
      bodyHtml: '<p>正文</p>',
      status: 'draft',
    }, csrfToken);
    assert.equal(crossSiteCover.status, 422);

    repositories.templates.update(repositories.templates.getBySiteId(site.id).id, {
      homeMirrorContentId: editableMirror.id,
    });
    const manualTemplateSave = await postForm(`/sites/${site.id}/templates`, {
      homeTemplate: '<!doctype html><html><body><h1>Manual homepage</h1></body></html>',
      contentTemplate: '<!doctype html><html><body><h1>{{content.title}}</h1></body></html>',
    }, csrfToken);
    assert.equal(manualTemplateSave.status, 302);
    assert.equal(repositories.templates.getBySiteId(site.id).homeMirrorContentId, null);

    const pages = [
      '/',
      '/sites',
      `/sites/${site.id}/categories`,
      `/sites/${site.id}/contents`,
      `/sites/${site.id}/mirror-search`,
      `/sites/${site.id}/templates`,
      `/sites/${site.id}/media`,
      `/sites/${site.id}/import`,
      `/sites/${site.id}/generate`,
    ];
    for (const page of pages) {
      const response = await fetch(`${baseUrl}${page}`, { headers: { cookie }, redirect: 'manual' });
      assert.equal(response.status, 200, `${page} should be available after login`);
      assert.match(response.headers.get('content-type') || '', /text\/html/);
      assert.match(await response.text(), /<html/i);
    }
  } finally {
    await closeServer(server);
  }
});
