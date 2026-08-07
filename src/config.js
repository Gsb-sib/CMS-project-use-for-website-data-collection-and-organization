const path = require('node:path');
const fs = require('node:fs');

const projectRoot = path.resolve(process.env.PROJECT_ROOT || path.resolve(__dirname, '..'));

function resolveFromProject(value, fallback) {
  return path.resolve(projectRoot, value || fallback);
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function booleanValue(value, fallback) {
  if (value === undefined || value === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(value)) return true;
  if (/^(0|false|no|off)$/i.test(value)) return false;
  throw new TypeError(`无效的布尔配置值: ${value}`);
}

function validateProductionConfig(value) {
  if (process.env.NODE_ENV !== 'production') return;
  const weakPasswords = new Set([
    '', 'admin', 'password', 'password123', '123456', '12345678', 'change-me-now',
  ]);
  const password = String(value.adminPassword || '');
  const secret = String(value.sessionSecret || '');
  if (password.length < 12
    || weakPasswords.has(password.toLowerCase())
    || password.toLowerCase() === String(value.adminUser || '').toLowerCase()) {
    throw new Error('生产环境必须配置至少 12 位的非默认管理员密码');
  }
  if (secret === 'development-only-secret-change-me' || secret.length < 32) {
    throw new Error('生产环境必须配置至少 32 位的 CMS_SESSION_SECRET');
  }
}

const configValues = {
  projectRoot,
  port: positiveNumber(process.env.PORT, 3000),
  host: process.env.HOST || '127.0.0.1',
  adminUser: process.env.CMS_ADMIN_USER || 'admin',
  adminPassword: process.env.CMS_ADMIN_PASSWORD || 'change-me-now',
  sessionSecret: process.env.CMS_SESSION_SECRET || 'development-only-secret-change-me',
  cookieSecure: booleanValue(
    process.env.CMS_COOKIE_SECURE,
    process.env.NODE_ENV === 'production',
  ),
  dataDir: resolveFromProject(process.env.DATA_DIR, 'data'),
  uploadDir: resolveFromProject(process.env.UPLOAD_DIR, 'uploads'),
  staticOutputRoot: resolveFromProject(process.env.STATIC_OUTPUT_ROOT, 'generated-sites'),
  databaseFile: resolveFromProject(
    process.env.DATABASE_FILE,
    path.join(process.env.DATA_DIR || 'data', 'cms.sqlite'),
  ),
  maxUploadBytes: positiveNumber(process.env.MAX_UPLOAD_MB, 50) * 1024 * 1024,
  maxRemoteHtmlBytes: positiveNumber(process.env.MAX_REMOTE_HTML_MB, 3) * 1024 * 1024,
  maxRemoteMediaBytes: positiveNumber(process.env.MAX_REMOTE_MEDIA_MB, 50) * 1024 * 1024,
  remoteTimeoutMs: positiveNumber(process.env.REMOTE_TIMEOUT_MS, 15_000),
  remoteMaxRedirects: Math.floor(positiveNumber(process.env.REMOTE_MAX_REDIRECTS, 3)),
  aiApiKey: process.env.AI_API_KEY || '',
  aiBaseUrl: (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  aiModel: process.env.AI_MODEL || '',
};

validateProductionConfig(configValues);
const config = Object.freeze(configValues);

function ensureDirectories() {
  for (const directory of [
    config.dataDir,
    config.uploadDir,
    config.staticOutputRoot,
    path.dirname(config.databaseFile),
  ]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  return config;
}

module.exports = { config, ensureDirectories, validateProductionConfig };
