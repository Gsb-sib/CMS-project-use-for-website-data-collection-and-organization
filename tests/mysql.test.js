'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const mysql = require('mysql2/promise');

require('dotenv').config({ quiet: true });

const mysqlEnabled = String(process.env.DB_CLIENT || '').trim().toLowerCase() === 'mysql';
const execFileAsync = promisify(execFile);
const testDatabase = `cms_ai_cms_test_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-ai-cms-mysql-test-'));

process.env.NODE_ENV = 'test';
process.env.MYSQL_DATABASE = testDatabase;
process.env.DATA_DIR = path.join(tempRoot, 'data');
process.env.UPLOAD_DIR = path.join(tempRoot, 'uploads');
process.env.STATIC_OUTPUT_ROOT = path.join(tempRoot, 'generated-sites');
process.env.CMS_ADMIN_USER = 'mysql-test-admin';
process.env.CMS_ADMIN_PASSWORD = 'mysql-test-password';
process.env.CMS_SESSION_SECRET = 'mysql-test-session-secret-with-enough-entropy';

let administrator;
let db;
let repositories;
let transaction;

function serverOptions() {
  const sslEnabled = /^(1|true|yes|on)$/i.test(String(process.env.MYSQL_SSL || 'false'));
  return {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    charset: 'utf8mb4',
    ssl: sslEnabled ? {} : undefined,
  };
}

function assertTestDatabaseName(name) {
  assert.match(name, /^cms_ai_cms_test_[a-zA-Z0-9_]+$/);
  assert.notEqual(name, String(process.env.MYSQL_DATABASE_ORIGINAL || 'cms_ai_cms'));
}

async function createSite(slug = 'mysql-test-site') {
  return repositories.sites.create({
    name: '测试站点',
    slug,
    domain: 'https://example.test',
    description: '用于 MySQL 集成测试',
    outputDir: slug,
  });
}

test.before(async () => {
  if (!mysqlEnabled) return;
  assertTestDatabaseName(testDatabase);
  administrator = await mysql.createConnection(serverOptions());
  await administrator.query(
    `CREATE DATABASE \`${testDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  db = require('../src/db-mysql');
  ({ repositories, transaction } = db);
  await db.initDatabase({ seed: false });
});

test.after(async () => {
  if (db) await db.closeDatabase();
  if (administrator) {
    assertTestDatabaseName(testDatabase);
    await administrator.query(`DROP DATABASE IF EXISTS \`${testDatabase}\``);
    await administrator.end();
  }
  await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('MySQL schema initialization is idempotent and contains the database-owned resources', {
  skip: !mysqlEnabled,
}, async () => {
  const first = await db.initDatabase({ seed: false });
  const second = await db.initDatabase({ seed: false });
  assert.equal(first, second);

  const [tables] = await first.query(
    'SELECT table_name AS tableName FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name',
    [testDatabase],
  );
  const names = new Set(tables.map((row) => row.tableName));
  for (const name of [
    'sites', 'categories', 'contents', 'templates', 'media', 'mirror_resources',
    'schema_migrations',
  ]) {
    assert.ok(names.has(name), `missing MySQL table: ${name}`);
  }

  const [binaryColumns] = await first.query(
    `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = ? AND data_type IN ('blob', 'tinyblob', 'mediumblob', 'longblob')`,
    [testDatabase],
  );
  assert.deepEqual(binaryColumns, [], 'resource bytes must remain on disk rather than in MySQL');
});

test('MySQL initialization clears failed pools and serializes close against initialization', {
  skip: !mysqlEnabled,
}, async () => {
  await db.closeDatabase();
  await assert.rejects(
    db.initDatabase({
      seedDatabase: async () => { throw new Error('injected seed failure'); },
    }),
    /injected seed failure/,
  );
  const recovered = await db.initDatabase({ seed: false });
  await recovered.query('SELECT 1');
  await db.closeDatabase();

  let releaseMigration;
  let migrationEnteredResolve;
  const migrationEntered = new Promise((resolve) => { migrationEnteredResolve = resolve; });
  const release = new Promise((resolve) => { releaseMigration = resolve; });
  const firstInitialization = db.initDatabase({
    seed: false,
    migrateSchema: async (connection) => {
      await db.migrateSchema(connection);
      migrationEnteredResolve();
      await release;
    },
  });
  await migrationEntered;
  const close = db.closeDatabase();
  const nextInitialization = db.initDatabase({ seed: false });
  releaseMigration();
  const firstPool = await firstInitialization;
  await close;
  const nextPool = await nextInitialization;
  assert.notEqual(nextPool, firstPool);
  await nextPool.query('SELECT 1');
});

test('migration safety rejects system schemas and restores foreign key checks after rollback', {
  skip: !mysqlEnabled,
}, async () => {
  const migration = require('../scripts/migrate-sqlite-to-mysql');
  for (const unsafe of ['', 'mysql', 'information_schema', 'performance_schema', 'sys', 'bad-name']) {
    assert.throws(() => migration.assertSafeTargetDatabase(unsafe));
  }

  const failureDatabase = `${testDatabase}_failure`;
  assertTestDatabaseName(failureDatabase);
  await administrator.query(
    `CREATE DATABASE \`${failureDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  const connection = await mysql.createConnection({ ...serverOptions(), database: failureDatabase, dateStrings: true });
  try {
    await db.migrateSchema(connection);
    const sourceRows = Object.fromEntries(migration.TABLES.map(([table]) => [table, []]));
    sourceRows.sites.push({
      id: 91,
      name: 'rollback',
      slug: 'rollback',
      domain: '',
      description: '',
      output_dir: 'rollback',
      created_at: '2026-07-16 00:00:00',
      updated_at: '2026-07-16 00:00:00',
    });
    await assert.rejects(
      migration.importRows(connection, sourceRows, {
        afterTable: async (table) => {
          if (table === 'sites') throw new Error('injected migration failure');
        },
      }),
      /injected migration failure/,
    );
    const [[foreignKeys]] = await connection.query('SELECT @@FOREIGN_KEY_CHECKS AS enabled');
    assert.equal(Number(foreignKeys.enabled), 1);
    const [[sites]] = await connection.query('SELECT COUNT(*) AS count FROM sites');
    assert.equal(Number(sites.count), 0);
  } finally {
    await connection.end();
    await administrator.query(`DROP DATABASE IF EXISTS \`${failureDatabase}\``);
  }
});

test('MySQL repositories provide CRUD, upsert, relative paths, and transaction rollback', {
  skip: !mysqlEnabled,
}, async () => {
  const site = await createSite();
  const category = await repositories.categories.create({
    siteId: site.id,
    parentId: null,
    name: '新闻',
    slug: 'news',
    sortOrder: 10,
    isVisible: true,
  });
  const media = await repositories.media.create({
    siteId: site.id,
    originalName: 'cover.png',
    fileName: 'cover.png',
    mimeType: 'image/png',
    size: 8,
    relativePath: `site-${site.id}/cover.png`,
    sourceUrl: null,
  });
  const content = await repositories.contents.create({
    siteId: site.id,
    categoryId: category.id,
    title: '第一篇文章',
    slug: 'first-article',
    summary: '摘要',
    bodyHtml: '<p>正文</p>',
    coverMediaId: media.id,
    status: 'published',
    publishedAt: '2026-07-16T00:00:00.000Z',
    allowExpiredTls: true,
  });
  const template = await repositories.templates.upsertForSite(site.id, {
    homeTemplate: '<h1>{{site.name}}</h1>',
    contentTemplate: '<h1>{{content.title}}</h1>',
  });
  const resource = await repositories.mirrorResources.upsertForSiteUrl(
    site.id,
    'https://assets.example/site.css',
    {
      resourceType: 'css',
      finalUrl: 'https://cdn.example/site.css',
      fileName: 'site.css',
      mimeType: 'text/css',
      size: 12,
      contentHash: 'abc123',
      relativePath: `site-${site.id}/mirror/site.css`,
    },
  );

  assert.equal((await repositories.sites.getBySlug(site.slug)).id, site.id);
  assert.equal((await repositories.categories.list({ siteId: site.id }))[0].isVisible, 1);
  assert.equal((await repositories.contents.getPublished(site.id))[0].id, content.id);
  assert.equal((await repositories.contents.get(content.id)).allowExpiredTls, 1);
  assert.equal((await repositories.templates.getBySiteId(site.id)).id, template.id);
  assert.equal(resource.relativePath, `site-${site.id}/mirror/site.css`);
  assert.equal(
    (await repositories.mirrorResources.upsertForSiteUrl(
      site.id,
      'https://assets.example/site.css',
      { resourceType: 'css', size: 18 },
    )).size,
    18,
  );

  await assert.rejects(
    transaction(async () => {
      await createSite('rolled-back-site');
      throw new Error('force rollback');
    }),
    /force rollback/,
  );
  assert.equal(await repositories.sites.getBySlug('rolled-back-site'), null);
});

test('MySQL enforces foreign keys and site-scoped uniqueness', { skip: !mysqlEnabled }, async () => {
  const site = await createSite('constraint-site');
  await assert.rejects(
    createSite('constraint-site'),
    (error) => error?.code === 'ER_DUP_ENTRY',
  );
  await assert.rejects(
    repositories.categories.create({
      siteId: 999999999,
      name: '无效栏目',
      slug: 'invalid-parent-site',
      sortOrder: 0,
      isVisible: true,
    }),
    (error) => error?.code === 'ER_NO_REFERENCED_ROW_2',
  );

  const relativePath = `site-${site.id}/same-relative-path.png`;
  await repositories.media.create({
    siteId: site.id,
    originalName: 'one.png',
    fileName: 'one.png',
    mimeType: 'image/png',
    size: 1,
    relativePath,
  });
  await assert.rejects(
    repositories.media.create({
      siteId: site.id,
      originalName: 'two.png',
      fileName: 'two.png',
      mimeType: 'image/png',
      size: 2,
      relativePath,
    }),
    (error) => error?.code === 'ER_DUP_ENTRY',
  );

  for (const unsafePath of ['../escape.png', '/absolute/path.png', 'C:\\absolute\\path.png']) {
    await assert.rejects(
      repositories.media.create({
        siteId: site.id,
        originalName: 'unsafe.png',
        fileName: 'unsafe.png',
        mimeType: 'image/png',
        size: 1,
        relativePath: unsafePath,
      }),
      /relative path|相对路径|路径/i,
    );
  }
});

test('SQLite migration preserves row counts and critical content in an isolated MySQL database', {
  skip: !mysqlEnabled,
}, async () => {
  const migrationDatabase = `${testDatabase}_migration`;
  const sqliteFile = path.join(tempRoot, 'migration-source.sqlite');
  assertTestDatabaseName(migrationDatabase);
  await administrator.query(
    `CREATE DATABASE \`${migrationDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );

  const sqlite = require('../src/db-sqlite');
  try {
    sqlite.initDatabase({ filename: sqliteFile, seed: true });
    const demo = sqlite.repositories.sites.getBySlug('demo');
    const media = sqlite.repositories.media.create({
      siteId: demo.id,
      originalName: '迁移图片.png',
      fileName: 'migration.png',
      mimeType: 'image/png',
      size: 128,
      relativePath: `site-${demo.id}/migration.png`,
      sourceUrl: 'https://assets.example/migration.png',
    });
    const sourceHtml = '<!doctype html><html><body><h1>迁移保留中文</h1><p>'
      + 'long-content-'.repeat(1000) + '</p></body></html>';
    sqlite.repositories.contents.create({
      siteId: demo.id,
      title: '迁移内容',
      slug: 'migration-content',
      summary: '保留 NULL、Unicode 和长 HTML',
      bodyHtml: '<p>正文</p>',
      sourceUrl: null,
      sourceName: '',
      coverMediaId: media.id,
      status: 'published',
      publishedAt: '2026-07-16T00:00:00.000Z',
      renderMode: 'mirror',
      sourceSnapshotHtml: sourceHtml,
      mirrorOverridesJson: JSON.stringify({ title: '中文覆盖' }),
      allowExpiredTls: true,
    });
    sqlite.closeDatabase();

    const childEnvironment = {
      ...process.env,
      DB_CLIENT: 'mysql',
      MYSQL_DATABASE: migrationDatabase,
    };
    await execFileAsync(
      process.execPath,
      [path.join(process.cwd(), 'scripts', 'migrate-sqlite-to-mysql.js'), '--source', sqliteFile],
      { cwd: process.cwd(), env: childEnvironment, windowsHide: true },
    );

    const [counts] = await administrator.query(
      `SELECT
        (SELECT COUNT(*) FROM \`${migrationDatabase}\`.sites) AS sites,
        (SELECT COUNT(*) FROM \`${migrationDatabase}\`.categories) AS categories,
        (SELECT COUNT(*) FROM \`${migrationDatabase}\`.contents) AS contents,
        (SELECT COUNT(*) FROM \`${migrationDatabase}\`.templates) AS templates,
        (SELECT COUNT(*) FROM \`${migrationDatabase}\`.media) AS media,
        (SELECT COUNT(*) FROM \`${migrationDatabase}\`.mirror_resources) AS mirrorResources`,
    );
    assert.deepEqual(
      Object.fromEntries(Object.entries(counts[0]).map(([key, value]) => [key, Number(value)])),
      { sites: 1, categories: 1, contents: 2, templates: 1, media: 1, mirrorResources: 0 },
    );

    const [[migrated]] = await administrator.query(
      `SELECT title, source_url AS sourceUrl, source_snapshot_html AS sourceSnapshotHtml,
              mirror_overrides_json AS mirrorOverridesJson, cover_media_id AS coverMediaId,
              DATE_FORMAT(published_at, '%Y-%m-%d %H:%i:%s.%f') AS publishedAt,
              allow_expired_tls AS allowExpiredTls
         FROM \`${migrationDatabase}\`.contents WHERE slug = 'migration-content'`,
    );
    assert.equal(migrated.title, '迁移内容');
    assert.equal(migrated.sourceUrl, null);
    assert.match(migrated.sourceSnapshotHtml, /迁移保留中文/);
    assert.ok(migrated.sourceSnapshotHtml.length > 10_000);
    assert.deepEqual(JSON.parse(migrated.mirrorOverridesJson), { title: '中文覆盖' });
    assert.equal(Number(migrated.coverMediaId), media.id);
    assert.equal(migrated.publishedAt, '2026-07-16 00:00:00.000000');
    assert.equal(Number(migrated.allowExpiredTls), 1);

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [path.join(process.cwd(), 'scripts', 'migrate-sqlite-to-mysql.js'), '--source', sqliteFile],
        { cwd: process.cwd(), env: childEnvironment, windowsHide: true },
      ),
    );
    const [[afterRetry]] = await administrator.query(
      `SELECT COUNT(*) AS count FROM \`${migrationDatabase}\`.contents`,
    );
    assert.equal(Number(afterRetry.count), 2);
  } finally {
    sqlite.closeDatabase();
    assertTestDatabaseName(migrationDatabase);
    await administrator.query(`DROP DATABASE IF EXISTS \`${migrationDatabase}\``);
  }
});

test('static publishing reads MySQL records and renders templates', { skip: !mysqlEnabled }, async () => {
  const { generateSite, generateContent } = require('../src/services/publisher');
  const site = await createSite('mysql-publish-site');
  await repositories.templates.create({
    siteId: site.id,
    homeTemplate: '<!doctype html><html><body><h1>{{site.name}}</h1>{{#each contents}}<a href="{{url}}">{{title}}</a>{{/each}}</body></html>',
    contentTemplate: '<!doctype html><html><body><article>{{content.title}} {{{content.bodyHtml}}}</article></body></html>',
  });
  const content = await repositories.contents.create({
    siteId: site.id,
    title: 'MySQL 发布内容',
    slug: 'mysql-published-content',
    summary: '',
    bodyHtml: '<p>数据库渲染正文</p>',
    status: 'published',
    publishedAt: '2026-07-16T00:00:00.000Z',
  });

  const full = await generateSite(site.id);
  const homepage = await fsp.readFile(path.join(full.outputDir, 'index.html'), 'utf8');
  const page = await fsp.readFile(
    path.join(full.outputDir, 'contents', 'mysql-published-content.html'),
    'utf8',
  );
  assert.match(homepage, /MySQL 发布内容/);
  assert.match(page, /数据库渲染正文/);

  await repositories.contents.update(content.id, { title: '单页重新生成' });
  await generateContent(content.id);
  assert.match(
    await fsp.readFile(path.join(full.outputDir, 'contents', 'mysql-published-content.html'), 'utf8'),
    /单页重新生成/,
  );
});

test('login and protected management routes operate with MySQL repositories', {
  skip: !mysqlEnabled,
}, async () => {
  const { createApp } = require('../src/app');
  const app = await createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const anonymous = await fetch(`${baseUrl}/sites`, { redirect: 'manual' });
    assert.equal(anonymous.status, 302);

    const login = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        username: process.env.CMS_ADMIN_USER,
        password: process.env.CMS_ADMIN_PASSWORD,
        next: '/sites',
      }),
      redirect: 'manual',
    });
    assert.equal(login.status, 302);
    const cookie = (login.headers.get('set-cookie') || '').match(/cms_session=[^;]+/)?.[0];
    assert.ok(cookie);

    const sites = await fetch(`${baseUrl}/sites`, { headers: { cookie } });
    assert.equal(sites.status, 200);
    assert.match(await sites.text(), /mysql-test-site/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
