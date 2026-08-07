const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const cheerio = require('cheerio');
const { config } = require('../config');
const { repositories } = require('../db');
const { safeFetch } = require('./fetcher');
const { assertPathInside } = require('../utils/files');
const { assertPublicHttpUrl } = require('../utils/network');

const DEFAULT_MAX_ASSETS = 150;
const DEFAULT_MAX_TOTAL_BYTES = 80 * 1024 * 1024;
const DEFAULT_LOCALIZE_CONCURRENCY = 6;
const MAX_LOCALIZE_CONCURRENCY = 8;
const MAX_CSS_DEPTH = 3;
const RESOURCE_TIMEOUT_MS = Math.min(config.remoteTimeoutMs, 6_000);
const LINK_ONLY_MEDIA_BYTES = 2 * 1024 * 1024;
const MIRROR_FILE_NAME_PATTERN = /^[a-f0-9]{64}\.[a-z0-9]+$/i;
const CSS_FALLBACK_NAMES = ['style.css', 'index.css', 'media2.css', 'stylesheet.css', 'about.css'];
const KNOWN_EXTENSIONS = new Set([
  '.css', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico',
  '.bmp', '.mp4', '.webm', '.ogv', '.ogg', '.mov', '.mp3', '.woff', '.woff2', '.ttf', '.otf', '.eot',
]);
const MIME_EXTENSIONS = new Map([
  ['text/css', '.css'], ['image/png', '.png'], ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'], ['image/webp', '.webp'], ['image/avif', '.avif'],
  ['image/svg+xml', '.svg'], ['image/x-icon', '.ico'],
  ['image/vnd.microsoft.icon', '.ico'], ['image/bmp', '.bmp'],
  ['video/mp4', '.mp4'], ['video/webm', '.webm'], ['video/ogg', '.ogv'],
  ['video/quicktime', '.mov'], ['audio/ogg', '.ogg'], ['audio/mpeg', '.mp3'],
  ['font/woff', '.woff'], ['font/woff2', '.woff2'], ['font/ttf', '.ttf'],
  ['font/otf', '.otf'], ['application/font-woff', '.woff'],
  ['application/x-font-woff', '.woff'], ['application/font-sfnt', '.ttf'],
  ['application/vnd.ms-fontobject', '.eot'], ['application/x-font-ttf', '.ttf'],
  ['application/x-font-truetype', '.ttf'], ['application/x-font-opentype', '.otf'],
  ['application/vnd.ms-opentype', '.otf'],
]);
const EXTENSION_MIME_TYPES = new Map([
  ['.css', 'text/css'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'], ['.bmp', 'image/bmp'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'], ['.eot', 'application/vnd.ms-fontobject'],
]);
const ACTIVE_EMBED_SELECTOR = 'script,noscript,iframe,object,embed,base';

function boundedConcurrency(value) {
  return Math.min(
    Math.max(Number.parseInt(value, 10) || DEFAULT_LOCALIZE_CONCURRENCY, 1),
    MAX_LOCALIZE_CONCURRENCY,
  );
}

function createConcurrencyLimiter(concurrency) {
  const limit = boundedConcurrency(concurrency);
  let active = 0;
  const queue = [];
  const drain = () => {
    while (active < limit && queue.length) {
      const { task, resolve, reject } = queue.shift();
      active += 1;
      Promise.resolve().then(task).then(resolve, reject).finally(() => {
        active -= 1;
        drain();
      });
    }
  };
  return (task) => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    drain();
  });
}

async function retryTransient(task, attempts = 2) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      const message = String(error?.message || '');
      if (!/超时|timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(message)) break;
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }
  throw lastError;
}

function createMirrorAssetState(outputDir, options = {}) {
  const siteId = Number.parseInt(options.siteId, 10);
  const concurrency = boundedConcurrency(options.concurrency);
  return {
    outputDir,
    legacyOutputDir: options.legacyOutputDir || null,
    siteId: Number.isInteger(siteId) && siteId > 0 ? siteId : null,
    cache: options.cache || new Map(),
    warnings: options.warnings || [],
    blockedUrls: options.blockedUrls || new Set(),
    notFoundUrls: options.notFoundUrls || new Set(),
    linkOnlyResources: options.linkOnlyResources || new Set(),
    persistentCopyPromise: null,
    legacyMigrationPromise: null,
    assetCount: 0,
    totalBytes: 0,
    maxAssets: options.maxAssets || DEFAULT_MAX_ASSETS,
    maxTotalBytes: options.maxTotalBytes || DEFAULT_MAX_TOTAL_BYTES,
    allowExpiredTls: options.allowExpiredTls === true,
    authorizedOrigin: options.authorizedOrigin || '',
    concurrency,
    runLimited: createConcurrencyLimiter(concurrency),
  };
}

function mirrorResourceRelativePath(siteId, fileName) {
  return path.posix.join(`site-${siteId}`, 'mirror', fileName);
}

function localMirrorResourcePath(resource) {
  const siteId = Number.parseInt(resource?.siteId, 10);
  const fileName = String(resource?.fileName || '');
  if (!Number.isInteger(siteId) || siteId <= 0 || !resource?.relativePath || !fileName) {
    throw new TypeError('镜像资源记录缺少有效站点或文件路径');
  }
  if (path.basename(fileName) !== fileName || fileName === '.' || fileName === '..') {
    throw new TypeError('镜像资源文件名不安全');
  }
  const siteMirrorRoot = assertPathInside(
    config.uploadDir,
    path.join(config.uploadDir, `site-${siteId}`, 'mirror'),
  );
  const candidate = path.join(config.uploadDir, resource.relativePath);
  try {
    return assertPathInside(siteMirrorRoot, candidate);
  } catch {
    throw new TypeError('镜像资源 directory 超出所属站点目录');
  }
}

function resourceTypeFor(kind) {
  return kind === 'css' ? 'css' : 'asset';
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function verifiedPersistentSource(resource) {
  const source = localMirrorResourcePath(resource);
  if (!(await pathExists(source))) return null;
  if (resource.contentHash) {
    const buffer = await fs.readFile(source);
    const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (actualHash !== resource.contentHash) return null;
  }
  return source;
}

async function exposePersistentResource(resource, state, url) {
  const source = await verifiedPersistentSource(resource);
  if (!source) return null;
  const relativePath = `assets/mirror/${resource.fileName}`;
  let file = source;
  if (state.outputDir) {
    if (!state.persistentCopyPromise) {
      state.persistentCopyPromise = copyPersistentSiteResources(state);
    }
    await state.persistentCopyPromise;
    file = assertPathInside(state.outputDir, path.join(state.outputDir, relativePath));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.copyFile(source, file);
  }
  return {
    url,
    relativePath,
    file,
    mimeType: resource.mimeType,
    persistentPath: source,
    resource,
  };
}

async function refreshStoredCssResource(resource, state, url) {
  if (resource?.resourceType !== 'css') return null;
  const source = await verifiedPersistentSource(resource);
  if (!source) return null;

  const before = await fs.readFile(source, 'utf8');
  const after = await rewriteCss(before, resource.finalUrl || url, state, {
    externalCss: true,
    ancestry: new Set([url]),
  });
  if (after === before) return exposePersistentResource(resource, state, url);

  const refreshed = await persistResource({
    state,
    url,
    resourceType: 'css',
    finalUrl: resource.finalUrl || url,
    fileName: resource.fileName,
    mimeType: resource.mimeType || 'text/css',
    buffer: Buffer.from(after, 'utf8'),
  });
  return exposePersistentResource(refreshed, state, url);
}

async function copyPersistentSiteResources(state) {
  if (!state.siteId || !state.outputDir) return [];
  const copied = [];
  for (const resource of await repositories.mirrorResources.listAllForSite(state.siteId)) {
    let source;
    try {
      source = await verifiedPersistentSource(resource);
      if (!source) continue;
      const destination = assertPathInside(
        state.outputDir,
        path.join(state.outputDir, 'assets', 'mirror', resource.fileName),
      );
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(source, destination);
      copied.push(destination);
    } catch (error) {
      warning(state, resource.sourceUrl, `持久化镜像资源复制失败: ${error.message}`);
    }
  }
  return copied;
}

async function persistResource({ state, url, resourceType = 'asset', finalUrl, fileName, mimeType, buffer }) {
  const relativePath = mirrorResourceRelativePath(state.siteId, fileName);
  const destination = assertPathInside(config.uploadDir, path.join(config.uploadDir, relativePath));
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = assertPathInside(
    path.dirname(destination),
    path.join(path.dirname(destination), `.${fileName}.tmp-${crypto.randomUUID()}`),
  );
  const backup = assertPathInside(
    path.dirname(destination),
    path.join(path.dirname(destination), `.${fileName}.backup-${crypto.randomUUID()}`),
  );
  let backupMoved = false;
  let replacementInstalled = false;
  await fs.writeFile(temporary, buffer, { flag: 'wx' });
  try {
    if (await pathExists(destination)) {
      await fs.rename(destination, backup);
      backupMoved = true;
    }
    await fs.rename(temporary, destination);
    replacementInstalled = true;
    const resource = await repositories.mirrorResources.upsertForSiteUrl(state.siteId, url, {
      resourceType,
      finalUrl: finalUrl || url,
      fileName,
      mimeType,
      size: buffer.length,
      contentHash: crypto.createHash('sha256').update(buffer).digest('hex'),
      relativePath,
    });
    if (backupMoved) {
      await fs.rm(backup, { force: true }).catch((error) => {
        warning(state, url, `镜像资源旧文件清理失败: ${error.message}`);
      });
    }
    return resource;
  } catch (error) {
    if (replacementInstalled) await fs.rm(destination, { force: true }).catch(() => {});
    if (backupMoved) {
      try {
        await fs.rename(backup, destination);
      } catch (restoreError) {
        error.restoreError = restoreError;
      }
    }
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function importLegacyGeneratedResource(url, kind, state) {
  if (!state.siteId || !state.legacyOutputDir) return null;
  const legacyAssetDir = assertPathInside(
    state.legacyOutputDir,
    path.join(state.legacyOutputDir, 'assets', 'mirror'),
  );
  let entries;
  try {
    entries = await fs.readdir(legacyAssetDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const hash = crypto.createHash('sha256').update(url).digest('hex');
  const entry = entries.find((item) => item.isFile() && item.name.startsWith(`${hash}.`));
  if (!entry) return null;
  const source = assertPathInside(legacyAssetDir, path.join(legacyAssetDir, entry.name));
  const buffer = await fs.readFile(source);
  const mimeType = EXTENSION_MIME_TYPES.get(path.extname(entry.name).toLowerCase())
    || (kind === 'css' ? 'text/css' : 'application/octet-stream');
  const resource = await persistResource({
    state,
    url,
    resourceType: resourceTypeFor(kind),
    finalUrl: url,
    fileName: entry.name,
    mimeType,
    buffer,
  });
  if (!state.legacyMigrationPromise) {
    state.legacyMigrationPromise = migrateLegacyGeneratedDirectory(
      state,
      legacyAssetDir,
      entries,
      entry.name,
    );
  }
  await state.legacyMigrationPromise;
  state.persistentCopyPromise = null;
  return exposePersistentResource(resource, state, url);
}

async function importReusableResource(url, kind, state, resourceType) {
  if (!state.siteId || typeof repositories.mirrorResources.getReusableByUrl !== 'function') return null;
  const reusable = await repositories.mirrorResources.getReusableByUrl(url, resourceType);
  if (!reusable || Number(reusable.siteId) === Number(state.siteId)) return null;
  const source = await verifiedPersistentSource(reusable);
  const buffer = await fs.readFile(source);
  const resource = await persistResource({
    state,
    url,
    resourceType,
    finalUrl: reusable.finalUrl || url,
    fileName: reusable.fileName,
    mimeType: reusable.mimeType,
    buffer,
  });
  return exposePersistentResource(resource, state, url);
}

async function migrateLegacyGeneratedDirectory(state, legacyAssetDir, entries, matchedFileName) {
  for (const entry of entries) {
    if (!entry.isFile() || entry.name === matchedFileName) continue;
    const extension = path.extname(entry.name).toLowerCase();
    if (!EXTENSION_MIME_TYPES.has(extension) && extension !== '.bin') continue;
    const source = assertPathInside(legacyAssetDir, path.join(legacyAssetDir, entry.name));
    const buffer = await fs.readFile(source);
    const sourceUrl = `legacy-generated://site-${state.siteId}/${entry.name}`;
    await persistResource({
      state,
      url: sourceUrl,
      resourceType: 'legacy',
      finalUrl: '',
      fileName: entry.name,
      mimeType: EXTENSION_MIME_TYPES.get(extension) || 'application/octet-stream',
      buffer,
    }).catch((error) => {
      if (!/UNIQUE constraint failed/i.test(String(error.message || ''))) throw error;
    });
  }
}

function warning(state, url, message, kind = 'download-failed') {
  state.warnings.push({
    url: String(url || ''),
    message: String(message || ''),
    kind,
  });
}

function shouldWarnAssetFailure(state, url) {
  if (!state.authorizedOrigin) return true;
  try {
    return new URL(url).origin === new URL(state.authorizedOrigin).origin;
  } catch {
    return true;
  }
}

function normalizedHttpUrl(input, baseUrl) {
  try {
    const url = new URL(String(input || '').trim(), baseUrl || undefined);
    assertPublicHttpUrl(url);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function isExplicitPrivateNetworkUrl(input, baseUrl) {
  const raw = String(input || '').trim();
  if (!raw || raw.startsWith('#') || /^(?:data|blob):/i.test(raw)) return false;
  try {
    const url = new URL(raw, baseUrl || undefined);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    assertPublicHttpUrl(url);
    return false;
  } catch (error) {
    return error.code === 'ERR_PRIVATE_NETWORK_URL';
  }
}

function removePrivateNetworkReferences($, baseUrl) {
  let changed = false;
  const requestAttributes = ['src', 'poster', 'background', 'action', 'formaction'];
  for (const element of $('[src],[poster],[background],[action],[formaction]').toArray()) {
    for (const attribute of requestAttributes) {
      const value = $(element).attr(attribute);
      if (value !== undefined && isExplicitPrivateNetworkUrl(value, baseUrl)) {
        $(element).removeAttr(attribute);
        changed = true;
      }
    }
  }
  for (const element of $('[srcset]').toArray()) {
    const candidates = splitSrcset($(element).attr('srcset'));
    const safeCandidates = candidates.filter((candidate) => (
      !isExplicitPrivateNetworkUrl(candidate.url, baseUrl)
    ));
    if (safeCandidates.length === candidates.length) continue;
    changed = true;
    if (safeCandidates.length) {
      $(element).attr('srcset', safeCandidates
        .map((candidate) => `${candidate.url}${candidate.descriptor}`)
        .join(', '));
    } else {
      $(element).removeAttr('srcset');
    }
  }
  for (const element of $('link[href],image[href],use[href],[xlink\\:href]').toArray()) {
    for (const attribute of ['href', 'xlink:href']) {
      const value = $(element).attr(attribute);
      if (value !== undefined && isExplicitPrivateNetworkUrl(value, baseUrl)) {
        $(element).removeAttr(attribute);
        changed = true;
      }
    }
  }
  return changed;
}

function removeEmptyImageElements($) {
  let changed = false;
  $('img').each((_, element) => {
    if ($(element).attr('data-cms-block-id')) return;
    const src = String($(element).attr('src') || '').trim();
    const srcset = String($(element).attr('srcset') || '').trim();
    if (src || srcset) return;
    $(element).remove();
    changed = true;
  });
  return changed;
}

function contentType(headers) {
  return String(headers?.['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
}

function extensionFor(url, mimeType, kind) {
  const mimeExtension = MIME_EXTENSIONS.get(mimeType);
  if (mimeExtension) return mimeExtension;
  try {
    const extension = path.extname(new URL(url).pathname).toLowerCase();
    if (KNOWN_EXTENSIONS.has(extension)) return extension === '.jpeg' ? '.jpg' : extension;
  } catch {}
  return kind === 'css' ? '.css' : '.bin';
}

function allowedResponse(url, mimeType, kind) {
  if (kind === 'css') {
    return mimeType === 'text/css'
      || ((!mimeType || mimeType === 'text/plain' || mimeType === 'application/octet-stream')
        && extensionFor(url, mimeType, kind) === '.css');
  }
  if (mimeType.startsWith('image/') || mimeType.startsWith('font/') || mimeType.startsWith('video/') || mimeType.startsWith('audio/')) return true;
  if (MIME_EXTENSIONS.has(mimeType) && mimeType !== 'text/css') return true;
  if (!mimeType || mimeType === 'application/octet-stream') {
    return extensionFor(url, mimeType, kind) !== '.bin';
  }
  return false;
}

function unsupportedAssetError(url, mimeType, kind) {
  const error = new TypeError(`Unsupported mirror asset content type: ${mimeType || 'unknown'}`);
  if (kind !== 'css' && mimeType === 'text/html') {
    error.code = 'ERR_ASSET_HTML_FALLBACK';
    error.message = `Mirror asset URL returned HTML instead of a downloadable resource: ${url}`;
  }
  return error;
}

function shouldPreflightAsset(url, kind) {
  if (kind === 'css') return false;
  try {
    const extension = path.extname(new URL(url).pathname).toLowerCase();
    return ['.mp4', '.webm', '.ogv', '.ogg', '.mov', '.mp3'].includes(extension);
  } catch {
    return false;
  }
}

function mediaSizeFromHeaders(headers) {
  const size = Number(headers?.['content-length']);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

function isHttpNotFound(error) {
  return /HTTP 404|HTTP 410/i.test(String(error?.message || ''));
}

async function fallbackCssResource(url, state, options = {}) {
  if (options.cssFallbackAttempted === true) return null;
  let original;
  try {
    original = new URL(url);
  } catch {
    return null;
  }
  const fileName = path.basename(original.pathname).toLowerCase();
  if (!CSS_FALLBACK_NAMES.includes(fileName) && !fileName.endsWith('.min.css')) return null;

  for (const candidateName of CSS_FALLBACK_NAMES) {
    const candidate = new URL(candidateName, `${original.origin}${original.pathname.slice(0, original.pathname.lastIndexOf('/') + 1)}`).href;
    let resource = await repositories.mirrorResources.getBySiteAndUrl(state.siteId, candidate, 'css');
    if (!resource) {
      resource = await localizeAsset(candidate, 'css', state, {
        ...options,
        cssFallbackAttempted: true,
      });
      resource = resource?.resource || resource;
    }
    if (!resource) continue;
    const alias = await repositories.mirrorResources.upsertForSiteUrl(state.siteId, url, {
      resourceType: 'css',
      finalUrl: candidate,
      fileName: resource.fileName,
      mimeType: resource.mimeType,
      size: resource.size,
      contentHash: resource.contentHash,
      relativePath: resource.relativePath,
    });
    return exposePersistentResource(alias, state, url);
  }
  return null;
}

async function preflightAsset(url, kind, state, maxBytes) {
  if (!shouldPreflightAsset(url, kind)) return false;
  try {
    const response = await safeFetch(url, {
      method: 'HEAD',
      maxBytes: 1024 * 1024 * 1024,
      timeoutMs: Math.min(RESOURCE_TIMEOUT_MS, 3_000),
      accept: '*/*',
      allowExpiredTls: state.allowExpiredTls,
      authorizedOrigin: state.authorizedOrigin,
    });
    return mediaSizeFromHeaders(response.headers) > LINK_ONLY_MEDIA_BYTES;
  } catch (error) {
    if (/HTTP 403|HTTP 405/i.test(String(error?.message || ''))) return false;
    throw error;
  }
}

function cssUrl(value, baseUrl) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('#') || /^(?:data|blob):/i.test(raw)) return null;
  return normalizedHttpUrl(raw, baseUrl) || false;
}

async function isPersistedMirrorFileReference(value, state) {
  if (!state?.siteId) return false;
  const raw = String(value || '').trim();
  const candidate = raw.split(/[?#]/, 1)[0];
  if (candidate !== path.posix.basename(candidate) || !MIRROR_FILE_NAME_PATTERN.test(candidate)) {
    return false;
  }
  const file = path.join(config.uploadDir, `site-${state.siteId}`, 'mirror', candidate);
  return pathExists(file);
}

async function replaceAsync(input, expression, replacer) {
  const matches = [...String(input || '').matchAll(expression)];
  if (!matches.length) return String(input || '');
  const replacements = await Promise.all(matches.map((match) => replacer(match)));
  let result = '';
  let offset = 0;
  matches.forEach((match, index) => {
    result += input.slice(offset, match.index) + replacements[index];
    offset = match.index + match[0].length;
  });
  return result + input.slice(offset);
}

async function rewriteCss(css, baseUrl, state, options = {}) {
  const depth = options.depth || 0;
  const prefix = options.prefix || '';
  const ancestry = options.ancestry || new Set();
  const externalCss = options.externalCss === true;
  const tokenPattern = /@import\s+(?:url\(\s*)?(?:(["'])(.*?)\1|([^\s;)]+))\s*\)?([^;]*);|url\(\s*(?:(["'])(.*?)\5|([^)'"\s]+))\s*\)/gi;

  return replaceAsync(String(css || ''), tokenPattern, async (match) => {
    const isImport = /^@import/i.test(match[0]);
    const rawUrl = isImport ? (match[2] || match[3]) : (match[6] || match[7]);
    if (await isPersistedMirrorFileReference(rawUrl, state)) return match[0];
    const absoluteUrl = cssUrl(rawUrl, baseUrl);
    if (absoluteUrl === null) return match[0];
    if (absoluteUrl === false) return isImport ? '' : 'url("")';
    if (isImport && depth >= MAX_CSS_DEPTH) {
      warning(state, absoluteUrl, `CSS @import exceeds maximum depth ${MAX_CSS_DEPTH}`);
      return match[0];
    }
    const asset = await localizeAsset(absoluteUrl, isImport ? 'css' : 'asset', state, {
      depth: isImport ? depth + 1 : depth,
      ancestry,
    });
    if (!asset) {
      if (state.blockedUrls.has(absoluteUrl)) return isImport ? '' : 'url("")';
      if (state.notFoundUrls.has(absoluteUrl)) return isImport ? '' : 'url("")';
      // CSS 已经被保存到本地，失败的相对资源不能继续使用相对路径，否则会被错误解析到镜像目录。
      return isImport
        ? `@import url("${absoluteUrl}")${match[4] || ''};`
        : `url("${absoluteUrl}")`;
    }
    const localUrl = externalCss ? path.basename(asset.relativePath) : `${prefix}${asset.relativePath}`;
    if (isImport) return `@import url("${localUrl}")${match[4] || ''};`;
    return `url("${localUrl}")`;
  });
}

async function localizeAsset(input, kind, state, options = {}) {
  const url = normalizedHttpUrl(input);
  if (!url) return null;
  const resourceType = resourceTypeFor(kind);
  const cacheKey = `${resourceType}\0${url}`;
  const ancestry = options.ancestry || new Set();
  if (ancestry.has(url)) {
    warning(state, url, 'Circular CSS import was left remote');
    return null;
  }
  if (state.cache.has(cacheKey)) return state.cache.get(cacheKey);
  if (state.assetCount >= state.maxAssets) {
    if (shouldWarnAssetFailure(state, url)) {
      warning(state, url, `Mirror asset limit of ${state.maxAssets} reached`);
    }
    return null;
  }
  state.assetCount += 1;

  const promise = (async () => {
    let mustWarnFailure = false;
    try {
      if (state.siteId) {
        const stored = await repositories.mirrorResources.getBySiteAndUrl(
          state.siteId,
          url,
          resourceType,
        );
        if (stored) {
          mustWarnFailure = true;
          const reused = resourceType === 'css'
            ? await refreshStoredCssResource(stored, state, url)
            : await exposePersistentResource(stored, state, url);
          if (reused) return reused;
          mustWarnFailure = false;
        }
        const reusable = await importReusableResource(url, kind, state, resourceType);
        if (reusable) return reusable;
        const legacy = await importLegacyGeneratedResource(url, kind, state);
        if (legacy) return legacy;
      }
      const remaining = state.maxTotalBytes - state.totalBytes;
      if (remaining <= 0) throw new RangeError('Mirror asset total size limit reached');
      const linkOnlyMedia = await state.runLimited(() => retryTransient(() => preflightAsset(
        url,
        kind,
        state,
        Math.min(config.maxRemoteMediaBytes, remaining),
      )));
      if (linkOnlyMedia) {
        state.linkOnlyResources.add(url);
        return null;
      }
      const response = await state.runLimited(() => retryTransient(() => safeFetch(url, {
        maxBytes: Math.min(config.maxRemoteMediaBytes, remaining),
        timeoutMs: RESOURCE_TIMEOUT_MS,
        accept: kind === 'css'
          ? 'text/css,*/*;q=0.1'
          : 'image/avif,image/webp,image/*,video/*,audio/*,font/woff2,font/woff,application/font-woff,*/*;q=0.1',
        allowExpiredTls: state.allowExpiredTls,
        authorizedOrigin: state.authorizedOrigin,
      })));
      const mimeType = contentType(response.headers);
      if (!allowedResponse(response.finalUrl || url, mimeType, kind)) {
        throw unsupportedAssetError(response.finalUrl || url, mimeType, kind);
      }
      if (state.totalBytes + response.buffer.length > state.maxTotalBytes) {
        throw new RangeError('Mirror asset total size limit reached');
      }
      state.totalBytes += response.buffer.length;

      const extension = extensionFor(response.finalUrl || url, mimeType, kind);
      const fileName = `${crypto.createHash('sha256').update(`${resourceType}\0${url}`).digest('hex')}${extension}`;
      let buffer = response.buffer;
      if (kind === 'css') {
        const nextAncestry = new Set(ancestry);
        nextAncestry.add(url);
        const rewritten = await rewriteCss(buffer.toString('utf8'), response.finalUrl || url, state, {
          depth: options.depth || 0,
          ancestry: nextAncestry,
          externalCss: true,
        });
        buffer = Buffer.from(rewritten, 'utf8');
      }
      if (state.siteId) {
        const resource = await persistResource({
          state,
          url,
          resourceType,
          finalUrl: response.finalUrl || url,
          fileName,
          mimeType,
          buffer,
        });
        return exposePersistentResource(resource, state, url);
      }
      if (!state.outputDir) throw new TypeError('镜像资源缺少保存目录');
      const relativePath = `assets/mirror/${fileName}`;
      const destination = assertPathInside(state.outputDir, path.join(state.outputDir, relativePath));
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, buffer);
      return { url, relativePath, file: destination, mimeType };
    } catch (error) {
      if (isHttpNotFound(error)) state.notFoundUrls.add(url);
      if (kind === 'css' && isHttpNotFound(error)) {
        const fallback = await fallbackCssResource(url, state, options);
        if (fallback) return fallback;
      }
      if (kind === 'css') state.notFoundUrls.add(url);
      if (error.code === 'ERR_ASSET_HTML_FALLBACK') {
        return null;
      }
      if (error.code === 'ERR_PRIVATE_NETWORK_URL') {
        state.blockedUrls.add(url);
        warning(state, url, error.message);
      } else if (mustWarnFailure || shouldWarnAssetFailure(state, url)) {
        warning(state, url, error.message);
      }
      return null;
    }
  })();
  state.cache.set(cacheKey, promise);
  return promise;
}

async function cacheMirrorResources(html, options = {}) {
  const state = options.state || createMirrorAssetState(null, {
    ...options,
    siteId: options.siteId,
  });
  if (!state.siteId) throw new TypeError('缓存镜像资源需要有效站点 ID');
  await localizeMirrorHtml(html, {
    baseUrl: options.baseUrl || '',
    prefix: '',
    state,
  });
  return {
    resources: await repositories.mirrorResources.listAllForSite(state.siteId),
    warnings: state.warnings,
    linkOnlyResources: state.linkOnlyResources,
    state,
  };
}

function splitSrcset(value) {
  return String(value || '').split(',').map((candidate) => {
    const match = /^\s*(\S+)([\s\S]*)$/.exec(candidate);
    return match ? { url: match[1], descriptor: match[2] } : null;
  }).filter(Boolean);
}

async function localizeAttribute($, element, attribute, baseUrl, prefix, state, kind = 'asset') {
  const original = $(element).attr(attribute);
  const absoluteUrl = normalizedHttpUrl(original, baseUrl);
  if (!absoluteUrl) {
    $(element).removeAttr(attribute);
    return true;
  }
  const asset = await localizeAsset(absoluteUrl, kind, state);
  if (asset) {
    $(element).attr(attribute, `${prefix}${asset.relativePath}`);
    return true;
  }
  if (state.blockedUrls.has(absoluteUrl)) {
    $(element).removeAttr(attribute);
    return true;
  } else if (kind === 'css' && state.notFoundUrls.has(absoluteUrl)) {
    $(element).remove();
    return true;
  } else {
    $(element).attr(attribute, absoluteUrl);
  }
  return false;
}

async function localizeSrcset($, element, baseUrl, prefix, state) {
  const localized = [];
  let changed = false;
  for (const candidate of splitSrcset($(element).attr('srcset'))) {
    const absoluteUrl = normalizedHttpUrl(candidate.url, baseUrl);
    if (!absoluteUrl) {
      changed = true;
      continue;
    }
    const asset = await localizeAsset(absoluteUrl, 'asset', state);
    if (asset) changed = true;
    if (asset) localized.push(`${prefix}${asset.relativePath}${candidate.descriptor}`);
    else if (!state.blockedUrls.has(absoluteUrl)) localized.push(`${absoluteUrl}${candidate.descriptor}`);
    else changed = true;
  }
  if (localized.length) $(element).attr('srcset', localized.join(', '));
  else $(element).removeAttr('srcset');
  return changed;
}

async function mapWithConcurrency(items, concurrency, task) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await task(items[index], index);
    }
  }
  const workerCount = Math.min(items.length, concurrency);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function localizeMirrorHtml(html, options) {
  const { outputDir, prefix = '', baseUrl = '' } = options;
  const state = options.state || createMirrorAssetState(outputDir, options);
  const concurrency = boundedConcurrency(options.concurrency || state.concurrency);
  if (!state.runLimited || state.concurrency !== concurrency) {
    state.concurrency = concurrency;
    state.runLimited = createConcurrencyLimiter(concurrency);
  }
  const $ = cheerio.load(String(html || ''));
  let changed = false;
  const localizeBatch = async (elements, task) => {
    const results = await mapWithConcurrency(elements, concurrency, task);
    if (results.some(Boolean)) changed = true;
  };

  if ($(ACTIVE_EMBED_SELECTOR).length) {
    $(ACTIVE_EMBED_SELECTOR).remove();
    changed = true;
  }
  $('meta[http-equiv]').each((_, element) => {
    const directive = String($(element).attr('http-equiv') || '').trim().toLowerCase();
    if (directive === 'refresh' || directive === 'content-security-policy') {
      $(element).remove();
      changed = true;
    }
  });

  await localizeBatch(
    $('link[rel~="stylesheet"][href]').toArray(),
    (element) => localizeAttribute($, element, 'href', baseUrl, prefix, state, 'css'),
  );
  await localizeBatch(
    $('link[href]').filter((_, item) => /(?:^|\s)(?:icon|apple-touch-icon|mask-icon)(?:\s|$)/i.test($(item).attr('rel') || '')).toArray(),
    (element) => localizeAttribute($, element, 'href', baseUrl, prefix, state),
  );
  await localizeBatch(
    $('img[src]').toArray(),
    (element) => localizeAttribute($, element, 'src', baseUrl, prefix, state),
  );
  await localizeBatch(
    $('img[srcset], picture source[srcset]').toArray(),
    (element) => localizeSrcset($, element, baseUrl, prefix, state),
  );
  await localizeBatch(
    $('picture source[src]').toArray(),
    (element) => localizeAttribute($, element, 'src', baseUrl, prefix, state),
  );
  await localizeBatch(
    $('video[poster]').toArray(),
    (element) => localizeAttribute($, element, 'poster', baseUrl, prefix, state),
  );
  await localizeBatch(
    $('video[src],audio[src],video source[src],audio source[src]').toArray(),
    (element) => localizeAttribute($, element, 'src', baseUrl, prefix, state),
  );
  $('video').each((_, element) => {
    const node = $(element);
    const sources = [
      node.attr('src'),
      ...node.find('source[src]').toArray().map((source) => $(source).attr('src')),
    ];
    const isLinkOnly = sources.some((source) => {
      const absoluteUrl = normalizedHttpUrl(source, baseUrl);
      return absoluteUrl && state.linkOnlyResources.has(absoluteUrl);
    });
    if (isLinkOnly && node.attr('preload') !== 'none') {
      node.attr('preload', 'none');
      changed = true;
    }
  });
  await localizeBatch($('style').toArray(), async (element) => {
    const before = $(element).html();
    const after = await rewriteCss(before, baseUrl, state, { prefix });
    $(element).text(after);
    return after !== before;
  });
  await localizeBatch($('[style]').toArray(), async (element) => {
    const before = $(element).attr('style');
    const after = await rewriteCss(before, baseUrl, state, { prefix });
    $(element).attr('style', after);
    return after !== before;
  });
  changed = removePrivateNetworkReferences($, baseUrl) || changed;
  changed = removeEmptyImageElements($) || changed;

  if (!changed) return { html: String(html || ''), state };
  const doctype = /^\s*<!doctype[^>]*>/i.exec(String(html || ''))?.[0] || '<!doctype html>';
  return { html: `${doctype}\n${$.html().replace(/^\s*<!doctype[^>]*>\s*/i, '')}`, state };
}

module.exports = {
  createMirrorAssetState,
  localizeMirrorHtml,
  cacheMirrorResources,
  mirrorResourceRelativePath,
  localMirrorResourcePath,
  DEFAULT_MAX_ASSETS,
  DEFAULT_LOCALIZE_CONCURRENCY,
  MAX_LOCALIZE_CONCURRENCY,
  mapWithConcurrency,
  createConcurrencyLimiter,
  DEFAULT_MAX_TOTAL_BYTES,
  MAX_CSS_DEPTH,
};
