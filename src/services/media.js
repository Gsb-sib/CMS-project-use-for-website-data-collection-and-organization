const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { config, ensureDirectories } = require('../config');
const { repositories } = require('../db');
const { downloadRemote, safeFetch } = require('./fetcher');
const { assertPathInside } = require('../utils/files');

const MIME_EXTENSIONS = new Map([
  ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/gif', '.gif'], ['image/webp', '.webp'],
  ['video/mp4', '.mp4'], ['video/webm', '.webm'], ['video/ogg', '.ogv'], ['video/quicktime', '.mov'],
]);
const MINIMUM_BYTES = new Map([
  ['image/jpeg', 4], ['image/png', 24], ['image/gif', 13], ['image/webp', 12],
  ['video/mp4', 16], ['video/webm', 8], ['video/ogg', 8], ['video/quicktime', 16],
]);
const LINK_ONLY_VIDEO_BYTES = 2 * 1024 * 1024;
const LINK_ONLY_REMOTE_MIME_TYPES = new Set(['image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);

function normalizeMimeType(value) {
  return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

function sniffMimeType(buffer) {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    return buffer.subarray(8, 12).toString('ascii') === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm';
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return 'video/ogg';
  return '';
}

function shouldPreflightMedia(url) {
  try {
    return ['.mp4', '.webm', '.ogv', '.ogg', '.mov'].includes(path.extname(new URL(url).pathname).toLowerCase());
  } catch {
    return false;
  }
}

async function preflightMedia({ url, allowExpiredTls, authorizedOrigin, timeoutMs }) {
  if (!shouldPreflightMedia(url)) return false;
  try {
    const response = await safeFetch(url, {
      method: 'HEAD',
      maxBytes: 1024 * 1024 * 1024,
      timeoutMs: Math.min(timeoutMs || config.remoteTimeoutMs, 3_000),
      accept: '*/*',
      allowExpiredTls: allowExpiredTls === true,
      authorizedOrigin,
    });
    const size = Number(response.headers?.['content-length']);
    return Number.isFinite(size) && size > LINK_ONLY_VIDEO_BYTES;
  } catch (error) {
    if (/HTTP 403|HTTP 405/i.test(String(error?.message || ''))) return false;
    throw error;
  }
}

function decorate(media) {
  return media ? { ...media, url: `/uploads/${String(media.relativePath).replaceAll('\\', '/')}` } : null;
}

function localMediaPath(media) {
  if (!media?.relativePath) throw new TypeError('媒体记录缺少文件路径');
  return assertPathInside(config.uploadDir, path.join(config.uploadDir, media.relativePath));
}

async function saveUploadedMedia({ siteId, originalName, mimeType, buffer, sourceUrl = null, strictMimeMatch = true }) {
  ensureDirectories();
  if (!(await repositories.sites.get(siteId))) throw new TypeError('站点不存在');
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new TypeError('媒体文件为空');
  if (buffer.length > config.maxUploadBytes) throw new RangeError('媒体文件超出上传大小限制');

  const declaredMime = normalizeMimeType(mimeType);
  const detectedMime = sniffMimeType(buffer);
  const finalMime = detectedMime;
  if (!MIME_EXTENSIONS.has(finalMime)
    || buffer.length < (MINIMUM_BYTES.get(finalMime) || 16)
    || (strictMimeMatch && MIME_EXTENSIONS.has(declaredMime) && declaredMime !== detectedMime)) {
    throw new TypeError('仅支持常见图片和小视频，且文件内容必须与类型匹配');
  }

  const fileName = `${crypto.randomUUID()}${MIME_EXTENSIONS.get(finalMime)}`;
  const relativePath = path.posix.join(`site-${siteId}`, fileName);
  const destination = assertPathInside(config.uploadDir, path.join(config.uploadDir, relativePath));
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, buffer, { flag: 'wx' });
  try {
    const media = await repositories.media.create({
      siteId,
      originalName: path.basename(String(originalName || fileName)).slice(0, 255),
      fileName,
      mimeType: finalMime,
      size: buffer.length,
      relativePath,
      sourceUrl,
    });
    return decorate(media);
  } catch (error) {
    await fs.rm(destination, { force: true });
    throw error;
  }
}

async function downloadMedia({
  siteId,
  url,
  allowExpiredTls = false,
  authorizedOrigin = '',
  timeoutMs,
}) {
  if (await preflightMedia({ url, allowExpiredTls, authorizedOrigin, timeoutMs })) return null;
  const response = await downloadRemote(url, {
    allowExpiredTls: allowExpiredTls === true,
    authorizedOrigin,
    timeoutMs,
  });
  const mimeType = normalizeMimeType(response.headers['content-type']);
  if (LINK_ONLY_REMOTE_MIME_TYPES.has(mimeType)) return null;
  let originalName = 'remote-media';
  try { originalName = decodeURIComponent(new URL(response.url).pathname.split('/').pop()) || originalName; } catch {}
  return saveUploadedMedia({
    siteId,
    originalName,
    mimeType,
    buffer: response.buffer,
    sourceUrl: response.url,
    strictMimeMatch: false,
  });
}

async function deleteMedia(id) {
  const media = await repositories.media.get(id);
  if (!media) return false;
  const source = localMediaPath(media);
  const quarantine = `${source}.deleting-${crypto.randomUUID()}`;
  let moved = false;
  try {
    await fs.rename(source, quarantine);
    moved = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    const removed = await repositories.media.remove(id);
    if (!removed) {
      if (moved) await fs.rename(quarantine, source);
      return false;
    }
    if (moved) await fs.rm(quarantine, { force: true });
    return true;
  } catch (error) {
    if (moved) await fs.rename(quarantine, source).catch(() => {});
    throw error;
  }
}

module.exports = {
  saveUploadedMedia,
  saveLocalMedia: saveUploadedMedia,
  downloadMedia,
  deleteMedia,
  localMediaPath,
  getMediaPublicUrl: (mediaOrId) => typeof mediaOrId === 'object'
    ? `/uploads/${String(mediaOrId.relativePath).replaceAll('\\', '/')}`
    : `/media/${mediaOrId}`,
  normalizeMimeType,
  sniffMimeType,
};
