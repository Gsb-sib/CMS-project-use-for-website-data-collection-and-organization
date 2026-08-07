const { DatabaseSync } = require('node:sqlite');
const { config, ensureDirectories } = require('./config');
const { hashPassword } = require('./services/passwords');
const { DEMO_ACCOUNTS, normalizeRole } = require('./services/users');

let database;
const DEFAULT_SITE_ASSIGNED_USERNAMES = DEMO_ACCOUNTS
  .filter((account) => account.role === 'site_admin' || account.role === 'editor')
  .map((account) => account.username);

const LEGACY_HOME_TEMPLATE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{site.name}}</title><body><h1>{{site.name}}</h1>{{#each contents}}<article><a href="{{url}}">{{title}}</a></article>{{/each}}</body></html>';
const LEGACY_CONTENT_TEMPLATE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{content.title}} - {{site.name}}</title><body><a href="/">{{site.name}}</a><h1>{{content.title}}</h1>{{{content.bodyHtml}}}</body></html>';

const TABLES = {
  sites: {
    table: 'sites',
    fields: {
      id: 'id', name: 'name', slug: 'slug', domain: 'domain', description: 'description',
      outputDir: 'output_dir', createdAt: 'created_at', updatedAt: 'updated_at',
    },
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
    fields: {
      id: 'id', siteId: 'site_id', parentId: 'parent_id', name: 'name', slug: 'slug',
      sortOrder: 'sort_order', isVisible: 'is_visible', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    create: ['siteId', 'parentId', 'name', 'slug', 'sortOrder', 'isVisible'],
    update: ['siteId', 'parentId', 'name', 'slug', 'sortOrder', 'isVisible'],
    filters: ['siteId', 'parentId', 'isVisible'],
    order: 'sort_order ASC, id ASC',
  },
  contents: {
    table: 'contents',
    fields: {
      id: 'id', siteId: 'site_id', categoryId: 'category_id', title: 'title', slug: 'slug',
      summary: 'summary', bodyHtml: 'body_html', sourceUrl: 'source_url', sourceName: 'source_name',
      coverMediaId: 'cover_media_id', status: 'status', publishedAt: 'published_at',
      contentType: 'content_type', productDataJson: 'product_data_json',
      renderMode: 'render_mode', sourceSnapshotHtml: 'source_snapshot_html',
      mirrorOverridesJson: 'mirror_overrides_json', allowExpiredTls: 'allow_expired_tls',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    create: [
      'siteId', 'categoryId', 'title', 'slug', 'summary', 'bodyHtml', 'sourceUrl',
      'sourceName', 'coverMediaId', 'status', 'publishedAt', 'renderMode', 'sourceSnapshotHtml',
      'mirrorOverridesJson', 'allowExpiredTls', 'contentType', 'productDataJson',
    ],
    update: [
      'siteId', 'categoryId', 'title', 'slug', 'summary', 'bodyHtml', 'sourceUrl',
      'sourceName', 'coverMediaId', 'status', 'publishedAt', 'renderMode', 'sourceSnapshotHtml',
      'mirrorOverridesJson', 'allowExpiredTls', 'contentType', 'productDataJson',
    ],
    filters: ['siteId', 'categoryId', 'status'],
    order: 'COALESCE(published_at, created_at) DESC, id DESC',
  },
  contentCategories: {
    table: 'content_categories',
    fields: {
      id: 'id', siteId: 'site_id', contentId: 'content_id', categoryId: 'category_id',
      createdAt: 'created_at',
    },
    create: ['siteId', 'contentId', 'categoryId'],
    update: ['siteId', 'contentId', 'categoryId'],
    filters: ['siteId', 'contentId', 'categoryId'],
    order: 'id ASC',
  },
  templates: {
    table: 'templates',
    fields: {
      id: 'id', siteId: 'site_id', homeTemplate: 'home_template',
      homeMirrorContentId: 'home_mirror_content_id',
      contentTemplate: 'content_template', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    create: ['siteId', 'homeTemplate', 'contentTemplate', 'homeMirrorContentId'],
    update: ['siteId', 'homeTemplate', 'contentTemplate', 'homeMirrorContentId'],
    filters: ['siteId'],
  },
  media: {
    table: 'media',
    fields: {
      id: 'id', siteId: 'site_id', originalName: 'original_name', fileName: 'file_name',
      mimeType: 'mime_type', size: 'size', relativePath: 'relative_path', sourceUrl: 'source_url',
      createdAt: 'created_at',
    },
    create: ['siteId', 'originalName', 'fileName', 'mimeType', 'size', 'relativePath', 'sourceUrl'],
    update: ['siteId', 'originalName', 'fileName', 'mimeType', 'size', 'relativePath', 'sourceUrl'],
    filters: ['siteId', 'mimeType'],
    order: 'created_at DESC, id DESC',
  },
  mirrorResources: {
    table: 'mirror_resources',
    fields: {
      id: 'id', siteId: 'site_id', sourceUrl: 'source_url', resourceType: 'resource_type', finalUrl: 'final_url',
      fileName: 'file_name', mimeType: 'mime_type', size: 'size',
      contentHash: 'content_hash', relativePath: 'relative_path', createdAt: 'created_at', updatedAt: 'updated_at',
    },
    create: ['siteId', 'sourceUrl', 'resourceType', 'finalUrl', 'fileName', 'mimeType', 'size', 'contentHash', 'relativePath'],
    update: ['resourceType', 'finalUrl', 'fileName', 'mimeType', 'size', 'contentHash', 'relativePath'],
    filters: ['siteId', 'sourceUrl', 'resourceType'],
    order: 'updated_at DESC, id DESC',
  },
  linkLabelRules: {
    table: 'link_label_rules',
    fields: {
      id: 'id', siteId: 'site_id', sourceKey: 'source_key', sourceText: 'source_text',
      labelText: 'label_text', targetContentId: 'target_content_id', isVisible: 'is_visible',
      createdAt: 'created_at', updatedAt: 'updated_at',
    },
    create: ['siteId', 'sourceKey', 'sourceText', 'labelText', 'targetContentId', 'isVisible'],
    update: ['sourceText', 'labelText', 'targetContentId', 'isVisible'],
    filters: ['siteId', 'sourceKey', 'targetContentId', 'isVisible'],
    order: 'updated_at DESC, id DESC',
  },
};

function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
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
  return value === undefined ? null : value;
}

function makeRepository(definition) {
  const select = selectColumns(definition);
  const filters = definition.filters || [];

  return {
    list(filterValues = {}) {
      const where = [];
      const parameters = {};
      for (const field of filters) {
        if (filterValues[field] === undefined || filterValues[field] === '') continue;
        where.push(`${quoteIdentifier(definition.fields[field])} = $${field}`);
        parameters[`$${field}`] = normalizeValue(field, filterValues[field]);
      }
      const limit = Math.min(Math.max(Number(filterValues.limit) || 500, 1), 5000);
      const offset = Math.max(Number(filterValues.offset) || 0, 0);
      const sql = `SELECT ${select} FROM ${quoteIdentifier(definition.table)}`
        + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
        + ` ORDER BY ${definition.order || 'id DESC'} LIMIT $limit OFFSET $offset`;
      return getDatabase().prepare(sql).all({ ...parameters, $limit: limit, $offset: offset });
    },

    get(id) {
      return getDatabase().prepare(
        `SELECT ${select} FROM ${quoteIdentifier(definition.table)} WHERE id = ?`,
      ).get(id) || null;
    },

    create(data = {}) {
      const fields = definition.create.filter((field) => data[field] !== undefined);
      if (!fields.length) throw new TypeError(`No fields supplied for ${definition.table}`);
      const columns = fields.map((field) => quoteIdentifier(definition.fields[field])).join(', ');
      const placeholders = fields.map((field) => `$${field}`).join(', ');
      const parameters = Object.fromEntries(
        fields.map((field) => [`$${field}`, normalizeValue(field, data[field])]),
      );
      const result = getDatabase().prepare(
        `INSERT INTO ${quoteIdentifier(definition.table)} (${columns}) VALUES (${placeholders}) RETURNING id`,
      ).get(parameters);
      return this.get(result.id);
    },

    update(id, data = {}) {
      const fields = definition.update.filter((field) => data[field] !== undefined);
      if (!fields.length) return this.get(id);
      const assignments = fields
        .map((field) => `${quoteIdentifier(definition.fields[field])} = $${field}`)
        .concat(definition.fields.updatedAt ? ['updated_at = CURRENT_TIMESTAMP'] : [])
        .join(', ');
      const parameters = Object.fromEntries(
        fields.map((field) => [`$${field}`, normalizeValue(field, data[field])]),
      );
      parameters.$id = id;
      const result = getDatabase().prepare(
        `UPDATE ${quoteIdentifier(definition.table)} SET ${assignments} WHERE id = $id`,
      ).run(parameters);
      return result.changes ? this.get(id) : null;
    },

    remove(id) {
      return getDatabase().prepare(
        `DELETE FROM ${quoteIdentifier(definition.table)} WHERE id = ?`,
      ).run(id).changes > 0;
    },
  };
}

const repositories = Object.fromEntries(
  Object.entries(TABLES).map(([name, definition]) => [name, makeRepository(definition)]),
);

for (const repository of Object.values(repositories)) {
  repository.delete = repository.remove;
}

repositories.sites.getBySlug = function getBySlug(slug) {
  return getDatabase().prepare(
    `SELECT ${selectColumns(TABLES.sites)} FROM sites WHERE slug = ?`,
  ).get(slug) || null;
};

repositories.users.getByUsername = function getByUsername(username) {
  return getDatabase().prepare(
    `SELECT ${selectColumns(TABLES.users)} FROM users WHERE username = ?`,
  ).get(username) || null;
};

repositories.templates.getBySiteId = function getBySiteId(siteId) {
  return getDatabase().prepare(
    `SELECT ${selectColumns(TABLES.templates)} FROM templates WHERE site_id = ?`,
  ).get(siteId) || null;
};

repositories.templates.upsertForSite = function upsertForSite(siteId, data = {}) {
  const existing = this.getBySiteId(siteId);
  if (existing) return this.update(existing.id, data);
  return this.create({ siteId, ...data });
};

repositories.contents.getPublished = function getPublished(siteId) {
  return this.list({ siteId, status: 'published', limit: 1000 });
};

repositories.contents.getBySourceUrl = function getBySourceUrl(siteId, sourceUrl) {
  return getDatabase().prepare(
    `SELECT ${selectColumns(TABLES.contents)} FROM contents WHERE site_id = ? AND source_url = ? ORDER BY id ASC LIMIT 1`,
  ).get(siteId, sourceUrl) || null;
};

repositories.contentCategories.attach = function attach(data = {}) {
  const existing = this.list({
    contentId: data.contentId,
    categoryId: data.categoryId,
    limit: 1,
  })[0];
  return existing || this.create(data);
};

repositories.contentCategories.attachMany = function attachMany(siteId, contentId, categoryIds = []) {
  const ids = [...new Set(categoryIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  return ids.map((categoryId) => this.attach({ siteId, contentId, categoryId }));
};

repositories.contentCategories.listForContent = function listForContent(contentId) {
  return this.list({ contentId, limit: 1000 });
};

repositories.mirrorResources.getBySiteAndUrl = function getBySiteAndUrl(siteId, sourceUrl, resourceType = 'asset') {
  return getDatabase().prepare(
    `SELECT ${selectColumns(TABLES.mirrorResources)} FROM mirror_resources WHERE site_id = ? AND source_url = ? AND resource_type = ?`,
  ).get(siteId, sourceUrl, resourceType) || null;
};

repositories.mirrorResources.getReusableByUrl = function getReusableByUrl(sourceUrl, resourceType = 'asset') {
  return getDatabase().prepare(
    `SELECT ${selectColumns(TABLES.mirrorResources)} FROM mirror_resources WHERE source_url = ? AND resource_type = ? AND relative_path <> '' ORDER BY updated_at DESC, id DESC LIMIT 1`,
  ).get(sourceUrl, resourceType) || null;
};

repositories.mirrorResources.upsertForSiteUrl = function upsertForSiteUrl(siteId, sourceUrl, data = {}) {
  const resourceType = data.resourceType || 'asset';
  const existing = this.getBySiteAndUrl(siteId, sourceUrl, resourceType);
  const merged = {
    finalUrl: data.finalUrl ?? existing?.finalUrl ?? '',
    fileName: data.fileName ?? existing?.fileName,
    mimeType: data.mimeType ?? existing?.mimeType ?? '',
    size: data.size ?? existing?.size,
    contentHash: data.contentHash ?? existing?.contentHash ?? '',
    relativePath: data.relativePath ?? existing?.relativePath,
  };
  if (!merged.fileName || merged.size === undefined || !merged.relativePath) {
    throw new TypeError('镜像资源缺少文件名、大小或相对路径');
  }
  return getDatabase().prepare(`
    INSERT INTO mirror_resources (
      site_id, source_url, resource_type, final_url, file_name, mime_type,
      size, content_hash, relative_path
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(site_id, source_url, resource_type) DO UPDATE SET
      final_url = excluded.final_url,
      file_name = excluded.file_name,
      mime_type = excluded.mime_type,
      size = excluded.size,
      content_hash = excluded.content_hash,
      relative_path = excluded.relative_path,
      updated_at = CURRENT_TIMESTAMP
    RETURNING ${selectColumns(TABLES.mirrorResources)}
  `).get(
    siteId, sourceUrl, resourceType, merged.finalUrl, merged.fileName, merged.mimeType,
    merged.size, merged.contentHash, merged.relativePath,
  );
};

repositories.mirrorResources.listAllForSite = function listAllForSite(siteId) {
  return getDatabase().prepare(
    `SELECT ${selectColumns(TABLES.mirrorResources)} FROM mirror_resources WHERE site_id = ? ORDER BY updated_at DESC, id DESC`,
  ).all(siteId);
};

const removeContent = repositories.contents.remove.bind(repositories.contents);
repositories.contents.remove = function remove(id) {
  getDatabase().prepare(
    'UPDATE templates SET home_mirror_content_id = NULL WHERE home_mirror_content_id = ?',
  ).run(id);
  return removeContent(id);
};
repositories.contents.delete = repositories.contents.remove;

const listMedia = repositories.media.list.bind(repositories.media);
repositories.media.list = function list(filters = {}) {
  const items = listMedia(filters);
  if (!filters.type) return items;
  return items.filter((item) => item.mimeType.startsWith(`${filters.type}/`));
};

function seedAuthUsers() {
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
    const existing = repositories.users.getByUsername(account.username);
    if (existing) continue;
    const salt = Buffer.from(`${account.username}:${account.role}`, 'utf8').toString('base64url').slice(0, 16);
    repositories.users.create({
      username: account.username,
      displayName: account.displayName,
      passwordHash: hashPassword(account.password, salt),
      passwordSalt: salt,
      role: normalizeRole(account.role),
      siteId: null,
    });
  }
}

function migrateSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      domain TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      output_dir TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'editor',
      site_id INTEGER REFERENCES sites(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_visible INTEGER NOT NULL DEFAULT 1 CHECK (is_visible IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (site_id, slug)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS media (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL CHECK (size >= 0),
      relative_path TEXT NOT NULL UNIQUE,
      source_url TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;

    CREATE TABLE IF NOT EXISTS contents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      body_html TEXT NOT NULL DEFAULT '',
      source_url TEXT,
      source_name TEXT NOT NULL DEFAULT '',
      content_type TEXT NOT NULL DEFAULT 'article',
      product_data_json TEXT NOT NULL DEFAULT '{}',
      cover_media_id INTEGER REFERENCES media(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
      published_at TEXT,
      render_mode TEXT NOT NULL DEFAULT 'template' CHECK (render_mode IN ('template', 'mirror')),
      source_snapshot_html TEXT NOT NULL DEFAULT '',
      mirror_overrides_json TEXT NOT NULL DEFAULT '{}',
      allow_expired_tls INTEGER NOT NULL DEFAULT 0 CHECK (allow_expired_tls IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (site_id, slug)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS content_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      content_id INTEGER NOT NULL REFERENCES contents(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (content_id, category_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL UNIQUE REFERENCES sites(id) ON DELETE CASCADE,
      home_template TEXT NOT NULL,
      content_template TEXT NOT NULL,
      home_mirror_content_id INTEGER REFERENCES contents(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;

    CREATE TABLE IF NOT EXISTS mirror_resources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      source_url TEXT NOT NULL,
      resource_type TEXT NOT NULL DEFAULT 'asset',
      final_url TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      size INTEGER NOT NULL CHECK (size >= 0),
      content_hash TEXT NOT NULL DEFAULT '',
      relative_path TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (site_id, source_url, resource_type)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS link_label_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
      source_key TEXT NOT NULL,
      source_text TEXT NOT NULL,
      label_text TEXT NOT NULL,
      target_content_id INTEGER REFERENCES contents(id) ON DELETE SET NULL,
      is_visible INTEGER NOT NULL DEFAULT 1 CHECK (is_visible IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (site_id, source_key)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_categories_site ON categories(site_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_contents_site_status ON contents(site_id, status, published_at);
    CREATE INDEX IF NOT EXISTS idx_contents_category ON contents(category_id);
    CREATE INDEX IF NOT EXISTS idx_media_site ON media(site_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_mirror_resources_site ON mirror_resources(site_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_link_label_rules_target ON link_label_rules(target_content_id);
  `);

  const mirrorResourceColumns = new Set(
    db.prepare('PRAGMA table_info(mirror_resources)').all().map((column) => column.name),
  );
  const mirrorResourceSql = String(db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mirror_resources'",
  ).get()?.sql || '');
  if (!mirrorResourceColumns.has('resource_type')
    || !mirrorResourceColumns.has('content_hash')
    || /UNIQUE\s*\(\s*site_id\s*,\s*source_url\s*\)/i.test(mirrorResourceSql)) {
    db.exec(`
      ALTER TABLE mirror_resources RENAME TO mirror_resources_legacy;
      CREATE TABLE mirror_resources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
        source_url TEXT NOT NULL,
        resource_type TEXT NOT NULL DEFAULT 'asset',
        final_url TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT '',
        size INTEGER NOT NULL CHECK (size >= 0),
        content_hash TEXT NOT NULL DEFAULT '',
        relative_path TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (site_id, source_url, resource_type)
      ) STRICT;
      INSERT INTO mirror_resources (
        id, site_id, source_url, resource_type, final_url, file_name, mime_type,
        size, content_hash, relative_path, created_at, updated_at
      )
      SELECT id, site_id, source_url, 'asset', final_url, file_name, mime_type,
        size, '', relative_path, created_at, updated_at
      FROM mirror_resources_legacy;
      DROP TABLE mirror_resources_legacy;
      CREATE INDEX IF NOT EXISTS idx_mirror_resources_site ON mirror_resources(site_id, updated_at);
    `);
  }

  const contentColumns = new Set(
    db.prepare('PRAGMA table_info(contents)').all().map((column) => column.name),
  );
  if (!contentColumns.has('render_mode')) {
    db.exec("ALTER TABLE contents ADD COLUMN render_mode TEXT NOT NULL DEFAULT 'template' CHECK (render_mode IN ('template', 'mirror'))");
  }
  if (!contentColumns.has('source_snapshot_html')) {
    db.exec("ALTER TABLE contents ADD COLUMN source_snapshot_html TEXT NOT NULL DEFAULT ''");
  }
  if (!contentColumns.has('mirror_overrides_json')) {
    db.exec("ALTER TABLE contents ADD COLUMN mirror_overrides_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!contentColumns.has('allow_expired_tls')) {
    db.exec('ALTER TABLE contents ADD COLUMN allow_expired_tls INTEGER NOT NULL DEFAULT 0 CHECK (allow_expired_tls IN (0, 1))');
  }
  if (!contentColumns.has('content_type')) {
    db.exec("ALTER TABLE contents ADD COLUMN content_type TEXT NOT NULL DEFAULT 'article'");
  }
  if (!contentColumns.has('product_data_json')) {
    db.exec("ALTER TABLE contents ADD COLUMN product_data_json TEXT NOT NULL DEFAULT '{}'");
  }
  db.exec(`
    INSERT OR IGNORE INTO content_categories (site_id, content_id, category_id)
    SELECT site_id, id, category_id
    FROM contents
    WHERE category_id IS NOT NULL
  `);

  const templateColumns = new Set(
    db.prepare('PRAGMA table_info(templates)').all().map((column) => column.name),
  );
  if (!templateColumns.has('home_mirror_content_id')) {
    db.exec('ALTER TABLE templates ADD COLUMN home_mirror_content_id INTEGER');
    db.exec(`
      UPDATE templates
      SET home_mirror_content_id = (
        SELECT MIN(contents.id)
        FROM contents
        WHERE contents.site_id = templates.site_id
          AND contents.render_mode = 'mirror'
          AND contents.source_snapshot_html = templates.home_template
      )
      WHERE (
        SELECT COUNT(*)
        FROM contents
        WHERE contents.site_id = templates.site_id
          AND contents.render_mode = 'mirror'
          AND contents.source_snapshot_html = templates.home_template
      ) = 1
    `);
  }

  let defaults = {};
  try {
    defaults = require('./default-templates');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
  if (defaults.homeTemplate) {
    db.prepare(`
      UPDATE templates
      SET home_template = ?, updated_at = CURRENT_TIMESTAMP
      WHERE home_template = ?
    `).run(defaults.homeTemplate, LEGACY_HOME_TEMPLATE);
  }
  if (defaults.contentTemplate) {
    db.prepare(`
      UPDATE templates
      SET content_template = ?, updated_at = CURRENT_TIMESTAMP
      WHERE content_template = ?
    `).run(defaults.contentTemplate, LEGACY_CONTENT_TEMPLATE);
  }

  const currentVersion = db.prepare('PRAGMA user_version').get().user_version;
  if (currentVersion < 6) db.exec('PRAGMA user_version = 6');
}

function migrate(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    migrateSchema(db);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch (rollbackError) {
      error.rollbackError = rollbackError;
    }
    throw error;
  }
}

function seed(db) {
  const count = db.prepare('SELECT COUNT(*) AS count FROM sites').get().count;
  if (count) return;

  let defaults = {};
  try {
    defaults = require('./default-templates');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }

  const site = repositories.sites.create({
    name: '示例站点',
    slug: 'demo',
    domain: '',
    description: '这是系统自动创建的示例站点。',
    outputDir: 'demo',
  });
  const category = repositories.categories.create({
    siteId: site.id,
    name: '默认栏目',
    slug: 'news',
    sortOrder: 0,
    isVisible: true,
  });
  repositories.templates.create({
    siteId: site.id,
    homeTemplate: defaults.homeTemplate
      || '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{site.name}}</title><body><h1>{{site.name}}</h1>{{#each contents}}<article><a href="{{url}}">{{title}}</a></article>{{/each}}</body></html>',
    contentTemplate: defaults.contentTemplate
      || '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{{content.title}} - {{site.name}}</title><body><a href="/">{{site.name}}</a><h1>{{content.title}}</h1>{{{content.bodyHtml}}}</body></html>',
  });
  repositories.contents.create({
    siteId: site.id,
    categoryId: category.id,
    title: '欢迎使用 CMS',
    slug: 'welcome',
    summary: '系统已准备就绪。',
    bodyHtml: '<p>您可以开始创建内容、采集网页并生成静态站点。</p>',
    status: 'published',
    publishedAt: new Date().toISOString(),
  });
  database.prepare(
    `UPDATE users SET site_id = ? WHERE site_id IS NULL AND username IN (${DEFAULT_SITE_ASSIGNED_USERNAMES.map(() => '?').join(', ')})`,
  ).run(site.id, ...DEFAULT_SITE_ASSIGNED_USERNAMES);
}

function initDatabase(options = {}) {
  if (database) return database;
  ensureDirectories();
  database = new DatabaseSync(options.filename || config.databaseFile);
  database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  migrate(database);
  seedAuthUsers();
  if (options.seed !== false) seed(database);
  return database;
}

function getDatabase() {
  return database || initDatabase();
}

function closeDatabase() {
  if (!database) return;
  database.close();
  database = undefined;
}

function transaction(callback) {
  const db = getDatabase();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = callback(db);
    if (result && typeof result.then === 'function') {
      return result.then((value) => {
        db.exec('COMMIT');
        return value;
      }, (error) => {
        try {
          db.exec('ROLLBACK');
        } catch (rollbackError) {
          error.rollbackError = rollbackError;
        }
        throw error;
      });
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

module.exports = {
  initDatabase,
  getDatabase,
  closeDatabase,
  transaction,
  repositories,
  siteRepository: repositories.sites,
  categoryRepository: repositories.categories,
  contentRepository: repositories.contents,
  templateRepository: repositories.templates,
  mediaRepository: repositories.media,
  mirrorResourceRepository: repositories.mirrorResources,
};
