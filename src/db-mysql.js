'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { config, ensureDirectories } = require('./config');
const { hashPassword } = require('./services/passwords');
const { DEMO_ACCOUNTS, normalizeRole } = require('./services/users');

let pool;
let initializing;
let closing;
const transactionContext = new AsyncLocalStorage();
const DATE_FIELDS = new Set(['publishedAt', 'createdAt', 'updatedAt', 'appliedAt']);
const DEFAULT_SITE_ASSIGNED_USERNAMES = DEMO_ACCOUNTS
  .filter((account) => account.role === 'site_admin' || account.role === 'editor')
  .map((account) => account.username);

const TABLES = {
  sites: {
    table: 'sites',
    fields: { id: 'id', name: 'name', slug: 'slug', domain: 'domain', description: 'description', outputDir: 'output_dir', createdAt: 'created_at', updatedAt: 'updated_at' },
    create: ['name', 'slug', 'domain', 'description', 'outputDir'],
    update: ['name', 'slug', 'domain', 'description', 'outputDir'],
  },
  users: {
    table: 'users',
    fields: {
      id: 'id', username: 'username', displayName: 'display_name', passwordHash: 'password_hash',
      passwordSalt: 'password_salt', role: 'role', siteId: 'site_id', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    create: ['username', 'displayName', 'passwordHash', 'passwordSalt', 'role', 'siteId'],
    update: ['username', 'displayName', 'passwordHash', 'passwordSalt', 'role', 'siteId'],
    filters: ['username', 'role', 'siteId'],
    order: 'id ASC',
  },
  categories: {
    table: 'categories',
    fields: { id: 'id', siteId: 'site_id', parentId: 'parent_id', name: 'name', slug: 'slug', sortOrder: 'sort_order', isVisible: 'is_visible', createdAt: 'created_at', updatedAt: 'updated_at' },
    create: ['siteId', 'parentId', 'name', 'slug', 'sortOrder', 'isVisible'],
    update: ['siteId', 'parentId', 'name', 'slug', 'sortOrder', 'isVisible'],
    filters: ['siteId', 'parentId', 'isVisible'],
    order: 'sort_order ASC, id ASC',
  },
  contents: {
    table: 'contents',
    fields: { id: 'id', siteId: 'site_id', categoryId: 'category_id', title: 'title', slug: 'slug', summary: 'summary', bodyHtml: 'body_html', sourceUrl: 'source_url', sourceName: 'source_name', coverMediaId: 'cover_media_id', status: 'status', publishedAt: 'published_at', contentType: 'content_type', productDataJson: 'product_data_json', renderMode: 'render_mode', sourceSnapshotHtml: 'source_snapshot_html', mirrorOverridesJson: 'mirror_overrides_json', allowExpiredTls: 'allow_expired_tls', createdAt: 'created_at', updatedAt: 'updated_at' },
    create: ['siteId', 'categoryId', 'title', 'slug', 'summary', 'bodyHtml', 'sourceUrl', 'sourceName', 'coverMediaId', 'status', 'publishedAt', 'contentType', 'productDataJson', 'renderMode', 'sourceSnapshotHtml', 'mirrorOverridesJson', 'allowExpiredTls'],
    update: ['siteId', 'categoryId', 'title', 'slug', 'summary', 'bodyHtml', 'sourceUrl', 'sourceName', 'coverMediaId', 'status', 'publishedAt', 'contentType', 'productDataJson', 'renderMode', 'sourceSnapshotHtml', 'mirrorOverridesJson', 'allowExpiredTls'],
    filters: ['siteId', 'categoryId', 'status'],
    order: 'COALESCE(published_at, created_at) DESC, id DESC',
  },
  contentCategories: {
    table: 'content_categories',
    fields: { id: 'id', siteId: 'site_id', contentId: 'content_id', categoryId: 'category_id', createdAt: 'created_at' },
    create: ['siteId', 'contentId', 'categoryId'],
    update: ['siteId', 'contentId', 'categoryId'],
    filters: ['siteId', 'contentId', 'categoryId'],
    order: 'id ASC',
  },
  templates: {
    table: 'templates',
    fields: { id: 'id', siteId: 'site_id', homeTemplate: 'home_template', homeMirrorContentId: 'home_mirror_content_id', contentTemplate: 'content_template', createdAt: 'created_at', updatedAt: 'updated_at' },
    create: ['siteId', 'homeTemplate', 'contentTemplate', 'homeMirrorContentId'],
    update: ['siteId', 'homeTemplate', 'contentTemplate', 'homeMirrorContentId'],
    filters: ['siteId'],
  },
  media: {
    table: 'media',
    fields: { id: 'id', siteId: 'site_id', originalName: 'original_name', fileName: 'file_name', mimeType: 'mime_type', size: 'size', relativePath: 'relative_path', sourceUrl: 'source_url', createdAt: 'created_at' },
    create: ['siteId', 'originalName', 'fileName', 'mimeType', 'size', 'relativePath', 'sourceUrl'],
    update: ['siteId', 'originalName', 'fileName', 'mimeType', 'size', 'relativePath', 'sourceUrl'],
    filters: ['siteId', 'mimeType'],
    order: 'created_at DESC, id DESC',
  },
  mirrorResources: {
    table: 'mirror_resources',
    fields: { id: 'id', siteId: 'site_id', sourceUrl: 'source_url', resourceType: 'resource_type', finalUrl: 'final_url', fileName: 'file_name', mimeType: 'mime_type', size: 'size', contentHash: 'content_hash', relativePath: 'relative_path', createdAt: 'created_at', updatedAt: 'updated_at' },
    create: ['siteId', 'sourceUrl', 'resourceType', 'finalUrl', 'fileName', 'mimeType', 'size', 'contentHash', 'relativePath'],
    update: ['resourceType', 'finalUrl', 'fileName', 'mimeType', 'size', 'contentHash', 'relativePath'],
    filters: ['siteId', 'sourceUrl', 'resourceType'],
    order: 'updated_at DESC, id DESC',
  },
  linkLabelRules: {
    table: 'link_label_rules',
    fields: { id: 'id', siteId: 'site_id', sourceKey: 'source_key', sourceText: 'source_text', labelText: 'label_text', targetContentId: 'target_content_id', isVisible: 'is_visible', createdAt: 'created_at', updatedAt: 'updated_at' },
    create: ['siteId', 'sourceKey', 'sourceText', 'labelText', 'targetContentId', 'isVisible'],
    update: ['sourceText', 'labelText', 'targetContentId', 'isVisible'],
    filters: ['siteId', 'sourceKey', 'targetContentId', 'isVisible'],
    order: 'updated_at DESC, id DESC',
  },
};

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INT UNSIGNED NOT NULL PRIMARY KEY,
    applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS sites (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL, slug VARCHAR(191) COLLATE utf8mb4_bin NOT NULL UNIQUE,
    domain VARCHAR(2048) NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT (''),
    output_dir VARCHAR(1024) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(191) COLLATE utf8mb4_bin NOT NULL UNIQUE,
    display_name VARCHAR(255) NOT NULL DEFAULT '',
    password_hash VARCHAR(255) NOT NULL,
    password_salt VARCHAR(255) NOT NULL,
    role ENUM('superadmin','site_admin','editor') NOT NULL DEFAULT 'editor',
    site_id BIGINT UNSIGNED NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    KEY idx_users_role (role),
    KEY idx_users_site (site_id),
    CONSTRAINT fk_users_site FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS categories (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    site_id BIGINT UNSIGNED NOT NULL, parent_id BIGINT UNSIGNED NULL,
    name VARCHAR(255) NOT NULL, slug VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    sort_order INT NOT NULL DEFAULT 0, is_visible TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_categories_site_slug (site_id, slug), KEY idx_categories_site (site_id, sort_order),
    CONSTRAINT fk_categories_site FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
    CONSTRAINT fk_categories_parent FOREIGN KEY (parent_id) REFERENCES categories(id) ON DELETE SET NULL,
    CONSTRAINT chk_categories_visible CHECK (is_visible IN (0, 1))
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS media (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    site_id BIGINT UNSIGNED NOT NULL, original_name VARCHAR(1024) NOT NULL,
    file_name VARCHAR(1024) NOT NULL, mime_type VARCHAR(255) NOT NULL,
    size BIGINT UNSIGNED NOT NULL, relative_path VARCHAR(1024) COLLATE utf8mb4_bin NOT NULL,
    relative_path_hash BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(relative_path, 256))) STORED,
    source_url TEXT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_media_relative_path (relative_path_hash), KEY idx_media_site (site_id, created_at),
    CONSTRAINT fk_media_site FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS contents (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    site_id BIGINT UNSIGNED NOT NULL, category_id BIGINT UNSIGNED NULL,
    title VARCHAR(1024) NOT NULL, slug VARCHAR(191) COLLATE utf8mb4_bin NOT NULL,
    summary TEXT NOT NULL DEFAULT (''), body_html LONGTEXT NOT NULL DEFAULT (''), source_url TEXT NULL,
    source_name VARCHAR(1024) NOT NULL DEFAULT '', cover_media_id BIGINT UNSIGNED NULL,
    content_type VARCHAR(32) NOT NULL DEFAULT 'article',
    product_data_json LONGTEXT NOT NULL DEFAULT ('{}'),
    status ENUM('draft','published') NOT NULL DEFAULT 'draft', published_at DATETIME(3) NULL,
    render_mode ENUM('template','mirror') NOT NULL DEFAULT 'template',
    source_snapshot_html LONGTEXT NOT NULL DEFAULT (''), mirror_overrides_json LONGTEXT NOT NULL DEFAULT ('{}'),
    allow_expired_tls TINYINT(1) NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_contents_site_slug (site_id, slug), KEY idx_contents_site_status (site_id, status, published_at),
    KEY idx_contents_category (category_id),
    CONSTRAINT fk_contents_site FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
    CONSTRAINT fk_contents_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
    CONSTRAINT fk_contents_cover FOREIGN KEY (cover_media_id) REFERENCES media(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS content_categories (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    site_id BIGINT UNSIGNED NOT NULL,
    content_id BIGINT UNSIGNED NOT NULL,
    category_id BIGINT UNSIGNED NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_content_categories_content_category (content_id, category_id),
    KEY idx_content_categories_site_category (site_id, category_id),
    CONSTRAINT fk_content_categories_site FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
    CONSTRAINT fk_content_categories_content FOREIGN KEY (content_id) REFERENCES contents(id) ON DELETE CASCADE,
    CONSTRAINT fk_content_categories_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS templates (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    site_id BIGINT UNSIGNED NOT NULL, home_template LONGTEXT NOT NULL,
    content_template LONGTEXT NOT NULL, home_mirror_content_id BIGINT UNSIGNED NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_templates_site (site_id),
    CONSTRAINT fk_templates_site FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
    CONSTRAINT fk_templates_home_content FOREIGN KEY (home_mirror_content_id) REFERENCES contents(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS mirror_resources (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    site_id BIGINT UNSIGNED NOT NULL, source_url TEXT COLLATE utf8mb4_bin NOT NULL,
    source_url_hash BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(source_url, 256))) STORED,
    resource_type VARCHAR(64) NOT NULL DEFAULT 'asset', final_url TEXT NOT NULL DEFAULT (''),
    file_name VARCHAR(1024) NOT NULL, mime_type VARCHAR(255) NOT NULL DEFAULT '',
    size BIGINT UNSIGNED NOT NULL, content_hash VARCHAR(128) NOT NULL DEFAULT '',
    relative_path VARCHAR(1024) COLLATE utf8mb4_bin NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_mirror_resource (site_id, source_url_hash, resource_type),
    KEY idx_mirror_resources_site (site_id, updated_at),
    CONSTRAINT fk_mirror_resources_site FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS link_label_rules (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    site_id BIGINT UNSIGNED NOT NULL, source_key CHAR(64) COLLATE ascii_bin NOT NULL,
    source_text TEXT NOT NULL, label_text TEXT NOT NULL, target_content_id BIGINT UNSIGNED NULL,
    is_visible TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uq_link_label_rules_site_key (site_id, source_key),
    KEY idx_link_label_rules_target (target_content_id),
    CONSTRAINT fk_link_label_rules_site FOREIGN KEY (site_id) REFERENCES sites(id) ON DELETE CASCADE,
    CONSTRAINT fk_link_label_rules_target FOREIGN KEY (target_content_id) REFERENCES contents(id) ON DELETE SET NULL,
    CONSTRAINT chk_link_label_rules_visible CHECK (is_visible IN (0, 1))
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

function quoteIdentifier(identifier) {
  return `\`${String(identifier).replaceAll('`', '``')}\``;
}

function selectColumns(definition) {
  return Object.entries(definition.fields)
    .map(([camel, column]) => `${quoteIdentifier(column)} AS ${quoteIdentifier(camel)}`)
    .join(', ');
}

function normalizeValue(field, value) {
  if (field === 'isVisible' || field === 'allowExpiredTls') {
    return value === false || value === 0 || value === '0' ? 0 : 1;
  }
  if (field === 'publishedAt' && typeof value === 'string' && value) return new Date(value);
  if (field === 'relativePath') {
    const candidate = String(value || '').replaceAll('\\', '/');
    if (!candidate || candidate.startsWith('/') || /^[A-Za-z]:/.test(candidate)
      || candidate.split('/').includes('..') || path.posix.normalize(candidate) === '.') {
      throw new TypeError('资源路径必须是项目内的安全相对路径');
    }
    return candidate;
  }
  return value === undefined ? null : value;
}

function normalizeRow(definition, row) {
  if (!row) return row;
  const normalized = { ...row };
  for (const field of Object.keys(definition.fields)) {
    const value = normalized[field];
    if (!DATE_FIELDS.has(field) || typeof value !== 'string' || !value) continue;
    normalized[field] = value.includes('T')
      ? value
      : `${value.replace(' ', 'T')}Z`;
  }
  return normalized;
}

function mysqlOptions() {
  const sslEnabled = /^(1|true|yes|on)$/i.test(String(process.env.MYSQL_SSL || 'false'));
  return {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'cms_ai_cms',
    waitForConnections: true,
    connectionLimit: Math.max(1, Number(process.env.MYSQL_CONNECTION_LIMIT) || 10),
    queueLimit: 0,
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    ssl: sslEnabled ? {} : undefined,
  };
}

async function executor() {
  const connection = transactionContext.getStore();
  if (connection) return connection;
  if (!pool) await initDatabase();
  return pool;
}

function makeRepository(definition) {
  const select = selectColumns(definition);
  const filters = definition.filters || [];
  return {
    async list(filterValues = {}) {
      const where = [];
      const parameters = [];
      for (const field of filters) {
        if (filterValues[field] === undefined || filterValues[field] === '') continue;
        where.push(`${quoteIdentifier(definition.fields[field])} = ?`);
        parameters.push(normalizeValue(field, filterValues[field]));
      }
      const limit = Math.min(Math.max(Number(filterValues.limit) || 500, 1), 5000);
      const offset = Math.max(Number(filterValues.offset) || 0, 0);
      const sql = `SELECT ${select} FROM ${quoteIdentifier(definition.table)}`
        + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
        + ` ORDER BY ${definition.order || 'id DESC'} LIMIT ? OFFSET ?`;
      const [rows] = await (await executor()).query(sql, [...parameters, limit, offset]);
      return rows.map((row) => normalizeRow(definition, row));
    },
    async get(id) {
      const [rows] = await (await executor()).execute(
        `SELECT ${select} FROM ${quoteIdentifier(definition.table)} WHERE id = ?`, [id],
      );
      return normalizeRow(definition, rows[0] || null);
    },
    async create(data = {}) {
      const fields = definition.create.filter((field) => data[field] !== undefined);
      if (!fields.length) throw new TypeError(`No fields supplied for ${definition.table}`);
      const columns = fields.map((field) => quoteIdentifier(definition.fields[field])).join(', ');
      const values = fields.map((field) => normalizeValue(field, data[field]));
      const [result] = await (await executor()).execute(
        `INSERT INTO ${quoteIdentifier(definition.table)} (${columns}) VALUES (${fields.map(() => '?').join(', ')})`, values,
      );
      return this.get(result.insertId);
    },
    async update(id, data = {}) {
      const fields = definition.update.filter((field) => data[field] !== undefined);
      if (!fields.length) return this.get(id);
      const assignments = fields.map((field) => `${quoteIdentifier(definition.fields[field])} = ?`).join(', ');
      const values = fields.map((field) => normalizeValue(field, data[field]));
      const [result] = await (await executor()).execute(
        `UPDATE ${quoteIdentifier(definition.table)} SET ${assignments} WHERE id = ?`, [...values, id],
      );
      return result.affectedRows ? this.get(id) : null;
    },
    async remove(id) {
      const [result] = await (await executor()).execute(
        `DELETE FROM ${quoteIdentifier(definition.table)} WHERE id = ?`, [id],
      );
      return result.affectedRows > 0;
    },
  };
}

const repositories = Object.fromEntries(Object.entries(TABLES).map(([name, definition]) => [name, makeRepository(definition)]));
for (const repository of Object.values(repositories)) repository.delete = repository.remove;

repositories.users.getByUsername = async function getByUsername(username) {
  const [rows] = await (await executor()).execute(
    `SELECT ${selectColumns(TABLES.users)} FROM users WHERE username = ?`,
    [username],
  );
  return rows[0] || null;
};
repositories.sites.getBySlug = async function getBySlug(slug) {
  const [rows] = await (await executor()).execute(`SELECT ${selectColumns(TABLES.sites)} FROM sites WHERE slug = ?`, [slug]);
  return rows[0] || null;
};
repositories.templates.getBySiteId = async function getBySiteId(siteId) {
  const [rows] = await (await executor()).execute(`SELECT ${selectColumns(TABLES.templates)} FROM templates WHERE site_id = ?`, [siteId]);
  return rows[0] || null;
};
repositories.templates.upsertForSite = async function upsertForSite(siteId, data = {}) {
  const existing = await this.getBySiteId(siteId);
  return existing ? this.update(existing.id, data) : this.create({ siteId, ...data });
};
repositories.contents.getPublished = function getPublished(siteId) {
  return this.list({ siteId, status: 'published', limit: 1000 });
};

repositories.contents.getBySourceUrl = async function getBySourceUrl(siteId, sourceUrl) {
  const [rows] = await (await executor()).execute(
    `SELECT ${selectColumns(TABLES.contents)} FROM contents WHERE site_id = ? AND source_url = ? ORDER BY id ASC LIMIT 1`,
    [siteId, sourceUrl],
  );
  return normalizeRow(TABLES.contents, rows[0]) || null;
};

repositories.contentCategories.attach = async function attach(data = {}) {
  const existing = (await this.list({
    contentId: data.contentId,
    categoryId: data.categoryId,
    limit: 1,
  }))[0];
  return existing || this.create(data);
};

repositories.contentCategories.attachMany = async function attachMany(siteId, contentId, categoryIds = []) {
  const ids = [...new Set(categoryIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  const result = [];
  for (const categoryId of ids) result.push(await this.attach({ siteId, contentId, categoryId }));
  return result;
};

repositories.contentCategories.listForContent = function listForContent(contentId) {
  return this.list({ contentId, limit: 1000 });
};
repositories.mirrorResources.getBySiteAndUrl = async function getBySiteAndUrl(siteId, sourceUrl, resourceType = 'asset') {
  const [rows] = await (await executor()).execute(
    `SELECT ${selectColumns(TABLES.mirrorResources)} FROM mirror_resources WHERE site_id = ? AND source_url = ? AND resource_type = ?`,
    [siteId, sourceUrl, resourceType],
  );
  return rows[0] || null;
};
repositories.mirrorResources.getReusableByUrl = async function getReusableByUrl(sourceUrl, resourceType = 'asset') {
  const [rows] = await (await executor()).execute(
    `SELECT ${selectColumns(TABLES.mirrorResources)} FROM mirror_resources WHERE source_url = ? AND resource_type = ? AND relative_path <> '' ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [sourceUrl, resourceType],
  );
  return rows[0] || null;
};
repositories.mirrorResources.upsertForSiteUrl = async function upsertForSiteUrl(siteId, sourceUrl, data = {}) {
  const resourceType = data.resourceType || 'asset';
  const existing = await this.getBySiteAndUrl(siteId, sourceUrl, resourceType);
  const merged = {
    finalUrl: data.finalUrl ?? existing?.finalUrl ?? '', fileName: data.fileName ?? existing?.fileName,
    mimeType: data.mimeType ?? existing?.mimeType ?? '', size: data.size ?? existing?.size,
    contentHash: data.contentHash ?? existing?.contentHash ?? '', relativePath: data.relativePath ?? existing?.relativePath,
  };
  if (!merged.fileName || merged.size === undefined || !merged.relativePath) {
    throw new TypeError('镜像资源缺少文件名、大小或相对路径');
  }
  const sql = `INSERT INTO mirror_resources
    (site_id, source_url, resource_type, final_url, file_name, mime_type, size, content_hash, relative_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE final_url=VALUES(final_url), file_name=VALUES(file_name),
      mime_type=VALUES(mime_type), size=VALUES(size), content_hash=VALUES(content_hash),
      relative_path=VALUES(relative_path), updated_at=CURRENT_TIMESTAMP(3)`;
  await (await executor()).execute(sql, [siteId, sourceUrl, resourceType, merged.finalUrl, merged.fileName, merged.mimeType, merged.size, merged.contentHash, merged.relativePath]);
  return this.getBySiteAndUrl(siteId, sourceUrl, resourceType);
};
repositories.mirrorResources.listAllForSite = async function listAllForSite(siteId) {
  const [rows] = await (await executor()).execute(
    `SELECT ${selectColumns(TABLES.mirrorResources)} FROM mirror_resources WHERE site_id = ? ORDER BY updated_at DESC, id DESC`, [siteId],
  );
  return rows;
};

const removeContent = repositories.contents.remove.bind(repositories.contents);
repositories.contents.remove = async function remove(id) {
  return transaction(async () => {
    await (await executor()).execute('UPDATE templates SET home_mirror_content_id = NULL WHERE home_mirror_content_id = ?', [id]);
    return removeContent(id);
  });
};
repositories.contents.delete = repositories.contents.remove;

const listMedia = repositories.media.list.bind(repositories.media);
repositories.media.list = async function list(filters = {}) {
  const items = await listMedia(filters);
  return filters.type ? items.filter((item) => item.mimeType.startsWith(`${filters.type}/`)) : items;
};

async function seedAuthUsers() {
  const accounts = [...DEMO_ACCOUNTS];
  if (config.adminUser && config.adminPassword
    && !accounts.some((account) => account.username === config.adminUser)) {
    accounts.push({
      username: config.adminUser,
      displayName: '配置管理员',
      role: 'superadmin',
      password: config.adminPassword,
    });
  }
  for (const account of accounts) {
    const existing = await repositories.users.getByUsername(account.username);
    if (existing) continue;
    const salt = Buffer.from(`${account.username}:${account.role}`, 'utf8').toString('base64url').slice(0, 16);
    await repositories.users.create({
      username: account.username,
      displayName: account.displayName,
      passwordHash: hashPassword(account.password, salt),
      passwordSalt: salt,
      role: normalizeRole(account.role),
      siteId: null,
    });
  }
}

async function migrateSchema(connection) {
  for (const statement of SCHEMA) await connection.query(statement);
  await connection.query(`
    INSERT IGNORE INTO content_categories (site_id, content_id, category_id)
    SELECT site_id, id, category_id
    FROM contents
    WHERE category_id IS NOT NULL
  `);
  const [columns] = await connection.query("SHOW COLUMNS FROM contents LIKE 'allow_expired_tls'");
  if (!columns.length) {
    await connection.query('ALTER TABLE contents ADD COLUMN allow_expired_tls TINYINT(1) NOT NULL DEFAULT 0 AFTER mirror_overrides_json');
  }
  const [contentTypeColumns] = await connection.query("SHOW COLUMNS FROM contents LIKE 'content_type'");
  if (!contentTypeColumns.length) {
    await connection.query("ALTER TABLE contents ADD COLUMN content_type VARCHAR(32) NOT NULL DEFAULT 'article' AFTER source_name");
  }
  const [productDataColumns] = await connection.query("SHOW COLUMNS FROM contents LIKE 'product_data_json'");
  if (!productDataColumns.length) {
    await connection.query("ALTER TABLE contents ADD COLUMN product_data_json LONGTEXT NOT NULL DEFAULT ('{}') AFTER content_type");
  }
  await connection.query('INSERT IGNORE INTO schema_migrations (version) VALUES (1), (2), (3)');
}

async function seed() {
  const [[{ count }]] = await pool.query('SELECT COUNT(*) AS count FROM sites');
  if (Number(count)) return;
  let defaults = {};
  try { defaults = require('./default-templates'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  await transaction(async () => {
    const site = await repositories.sites.create({ name: '示例站点', slug: 'demo', domain: '', description: '这是系统自动创建的示例站点。', outputDir: 'demo' });
    const category = await repositories.categories.create({ siteId: site.id, name: '默认栏目', slug: 'news', sortOrder: 0, isVisible: true });
    await repositories.templates.create({ siteId: site.id, homeTemplate: defaults.homeTemplate || '<h1>{{site.name}}</h1>', contentTemplate: defaults.contentTemplate || '<h1>{{content.title}}</h1>' });
    await repositories.contents.create({ siteId: site.id, categoryId: category.id, title: '欢迎使用 CMS', slug: 'welcome', summary: '系统已经准备就绪。', bodyHtml: '<p>您可以开始创建内容。</p>', status: 'published', publishedAt: new Date() });
  });
  const defaultSite = await repositories.sites.getBySlug('demo');
  if (defaultSite) {
    await (await executor()).execute(
      `UPDATE users SET site_id = ? WHERE site_id IS NULL AND username IN (${DEFAULT_SITE_ASSIGNED_USERNAMES.map(() => '?').join(', ')})`,
      [defaultSite.id, ...DEFAULT_SITE_ASSIGNED_USERNAMES],
    );
  }
}

async function initDatabase(options = {}) {
  if (closing) {
    await closing;
    return initDatabase(options);
  }
  if (initializing) return initializing;
  if (pool) return pool;
  ensureDirectories();
  initializing = (async () => {
    const candidate = mysql.createPool({ ...mysqlOptions(), ...(options.mysql || {}) });
    try {
      await candidate.query('SELECT 1');
      await (options.migrateSchema || migrateSchema)(candidate);
      pool = candidate;
      await (options.seedAuthUsers || seedAuthUsers)();
      if (options.seed !== false) await (options.seedDatabase || seed)();
      return pool;
    } catch (error) {
      if (pool === candidate) pool = undefined;
      await candidate.end().catch(() => {});
      throw error;
    } finally {
      initializing = undefined;
    }
  })();
  return initializing;
}

function getDatabase() {
  return pool || initDatabase();
}

async function closeDatabase() {
  if (closing) return closing;
  closing = (async () => {
    if (initializing) await initializing.catch(() => {});
    const current = pool;
    pool = undefined;
    if (current) await current.end();
  })();
  try {
    await closing;
  } finally {
    closing = undefined;
  }
}

async function transaction(callback) {
  if (transactionContext.getStore()) return callback(transactionContext.getStore());
  if (!pool) await initDatabase();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await transactionContext.run(connection, () => callback(connection));
    await connection.commit();
    return result;
  } catch (error) {
    try { await connection.rollback(); } catch (rollbackError) { error.rollbackError = rollbackError; }
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  initDatabase, getDatabase, closeDatabase, transaction, repositories,
  siteRepository: repositories.sites, categoryRepository: repositories.categories,
  contentRepository: repositories.contents, templateRepository: repositories.templates,
  mediaRepository: repositories.media, mirrorResourceRepository: repositories.mirrorResources,
  linkLabelRuleRepository: repositories.linkLabelRules,
  migrateSchema, TABLES,
};
