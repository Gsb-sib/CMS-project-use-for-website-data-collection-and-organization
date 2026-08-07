const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { X509Certificate } = require('node:crypto');
const dns = require('node:dns').promises;
const path = require('node:path');
const { config } = require('../config');
const { assertPublicHttpUrl, isBlockedIp, blockedAddressError } = require('../utils/network');

let defaultTrustAnchors;
let browserPromise;
let browserCloseTimer;

function certificatesFromCa(ca) {
  const values = Array.isArray(ca) ? ca : [ca];
  const certificates = [];
  for (const value of values.filter(Boolean)) {
    if (Buffer.isBuffer(value) && !value.includes(Buffer.from('-----BEGIN CERTIFICATE-----'))) {
      certificates.push(new X509Certificate(value));
      continue;
    }
    const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
    for (const match of text.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)) {
      certificates.push(new X509Certificate(match[0]));
    }
  }
  return certificates;
}

function trustAnchors(ca) {
  if (ca) return certificatesFromCa(ca);
  if (!defaultTrustAnchors) {
    const systemCertificates = typeof tls.getCACertificates === 'function'
      ? tls.getCACertificates('system')
      : [];
    defaultTrustAnchors = certificatesFromCa([
      ...tls.rootCertificates,
      ...systemCertificates,
    ]);
  }
  return defaultTrustAnchors;
}

function certificateIsCurrent(certificate, now = Date.now()) {
  const from = Date.parse(certificate.validFrom);
  const to = Date.parse(certificate.validTo);
  return Number.isFinite(from) && Number.isFinite(to) && from <= now && now <= to;
}

function trustedChainIgnoringLeafExpiry(peer, ca) {
  if (!peer?.raw) return false;
  const anchors = trustAnchors(ca).filter((certificate) => certificate.ca === true);
  const anchorByFingerprint = new Map(anchors.map((item) => [item.fingerprint256, item]));
  const visited = new Set();
  let currentPeer = peer;
  let current = new X509Certificate(currentPeer.raw);
  if (current.ca !== false) return false;
  const leafExtendedKeyUsage = current.keyUsage;
  if (Array.isArray(leafExtendedKeyUsage) && leafExtendedKeyUsage.length
    && !leafExtendedKeyUsage.includes('1.3.6.1.5.5.7.3.1')
    && !leafExtendedKeyUsage.includes('2.5.29.37.0')) {
    return false;
  }
  let depth = 0;
  while (current && depth < 16) {
    if (visited.has(current.fingerprint256)) return anchorByFingerprint.has(current.fingerprint256);
    visited.add(current.fingerprint256);
    if (depth > 0 && !certificateIsCurrent(current)) return false;
    if (depth > 0 && current.ca !== true) return false;
    if (anchorByFingerprint.has(current.fingerprint256)) return true;

    const issuerPeer = currentPeer.issuerCertificate;
    if (issuerPeer?.raw && !Buffer.from(issuerPeer.raw).equals(Buffer.from(currentPeer.raw))) {
      const issuer = new X509Certificate(issuerPeer.raw);
      if (issuer.ca !== true) return false;
      if (!current.verify(issuer.publicKey)) return false;
      currentPeer = issuerPeer;
      current = issuer;
      depth += 1;
      continue;
    }

    for (const anchor of anchors) {
      if (current.issuer === anchor.subject && current.verify(anchor.publicKey)) return true;
    }
    return false;
  }
  return false;
}

async function resolvePublicAddress(hostname) {
  const lookupHost = String(hostname).replace(/^\[|\]$/g, '');
  const addresses = await dns.lookup(lookupHost, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isBlockedIp(address))) {
    throw blockedAddressError();
  }
  return addresses[0];
}

function presentTlsError(error) {
  if (error?.code !== 'CERT_HAS_EXPIRED') return error;
  const presented = new Error('目标网站证书已过期，可在确认信任后勾选允许过期证书');
  presented.code = error.code;
  return presented;
}

async function requestOnce(url, options) {
  const resolved = options.resolveAddress
    ? await options.resolveAddress(url.hostname)
    : await resolvePublicAddress(url.hostname);
  const transport = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      method: options.method || 'GET',
      headers: {
        'user-agent': 'CMS-AI-Importer/1.0',
        accept: options.accept || '*/*',
        'accept-encoding': 'identity',
        ...options.headers,
      },
      lookup(hostname, lookupOptions, callback) {
        callback(null, resolved.address, resolved.family);
      },
      family: resolved.family,
      autoSelectFamily: false,
      timeout: options.timeoutMs,
      ...(url.protocol === 'https:' && options.ca ? { ca: options.ca } : {}),
      ...(url.protocol === 'https:' ? { rejectUnauthorized: options.allowExpiredTls !== true } : {}),
    }, (response) => {
      if (url.protocol === 'https:' && !response.socket.authorized) {
        const authorizationError = response.socket.authorizationError || 'TLS_CERTIFICATE_ERROR';
        const certificate = response.socket.getPeerCertificate(true);
        const hostnameError = certificate && Object.keys(certificate).length
          ? tls.checkServerIdentity(url.hostname, certificate)
          : new Error('TLS peer certificate is missing');
        const expiredAt = Date.parse(certificate?.valid_to || '');
        const chainTrusted = trustedChainIgnoringLeafExpiry(certificate, options.ca);
        const onlyAllowedExpiry = options.allowExpiredTls === true
          && authorizationError === 'CERT_HAS_EXPIRED'
          && !hostnameError
          && Number.isFinite(expiredAt)
          && expiredAt < Date.now()
          && chainTrusted;
        if (!onlyAllowedExpiry) {
          const error = new Error(`TLS certificate rejected: ${authorizationError}`);
          const selfSigned = certificate?.raw && certificate?.issuerCertificate?.raw
            ? Buffer.from(certificate.raw).equals(Buffer.from(certificate.issuerCertificate.raw))
            : certificate?.issuer && certificate?.subject
              && JSON.stringify(certificate.issuer) === JSON.stringify(certificate.subject);
          error.code = hostnameError?.code
            || (authorizationError === 'CERT_HAS_EXPIRED' && !chainTrusted
              ? (selfSigned ? 'DEPTH_ZERO_SELF_SIGNED_CERT' : 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')
              : authorizationError);
          response.destroy(error);
          reject(error);
          return;
        }
      }
      const contentLength = Number(response.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
        response.destroy();
        reject(new RangeError('远程响应超出大小限制'));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > options.maxBytes) {
          response.destroy(new RangeError('远程响应超出大小限制'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        headers: response.headers,
        buffer: Buffer.concat(chunks),
      }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('远程请求超时')));
    request.on('error', (error) => reject(presentTlsError(error)));
    request.end(options.body);
  });
}

async function safeFetch(input, options = {}) {
  let url = assertPublicHttpUrl(input);
  const performRequest = options.requestOnce || requestOnce;
  let authorizedOrigin = '';
  if (options.allowExpiredTls === true && options.authorizedOrigin) {
    authorizedOrigin = new URL(options.authorizedOrigin).origin;
  }
  const maxRedirects = options.maxRedirects ?? config.remoteMaxRedirects;
  const requestOptions = {
    maxBytes: options.maxBytes ?? config.maxRemoteHtmlBytes,
    timeoutMs: options.timeoutMs ?? config.remoteTimeoutMs,
    method: options.method,
    headers: options.headers,
    accept: options.accept,
    body: options.body,
  };

  for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
    const response = await performRequest(url, {
      ...requestOptions,
      allowExpiredTls: options.allowExpiredTls === true && url.origin === authorizedOrigin,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (redirect === maxRedirects) throw new Error('远程重定向次数过多');
      const location = response.headers.location;
      if (!location) throw new Error('远程重定向缺少目标地址');
      url = assertPublicHttpUrl(new URL(location, url));
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`远程服务返回 HTTP ${response.status}`);
    }
    return { ...response, url: url.href, finalUrl: url.href };
  }
  throw new Error('远程请求失败');
}

function decodeHtml(buffer, contentType = '') {
  const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(contentType)?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

function looksLikeClientRenderedHtml(html) {
  const source = String(html || '');
  if (!source) return false;
  const shellRoots = /id\s*=\s*["'](?:app|root|reactRoot|__next|__nuxt)["']/i.test(source)
    || /\bdata-reactroot\b|\bng-app\b/i.test(source);
  if (!shellRoots) return false;
  const withoutScripts = source
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const text = withoutScripts.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const anchors = (withoutScripts.match(/<a\b/gi) || []).length;
  return anchors === 0 || text.length < 240;
}

function browserExecutablePath() {
  return process.env.BROWSER_EXECUTABLE_PATH
    || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
}

function isHomepageRenderUrl(value) {
  try {
    const pathname = new URL(String(value || '')).pathname.replace(/\/+$/, '') || '/';
    return pathname === '/' || /^\/index\.html?$/i.test(pathname);
  } catch {
    return false;
  }
}

async function getBrowser() {
  if (browserCloseTimer) {
    clearTimeout(browserCloseTimer);
    browserCloseTimer = null;
  }
  if (!browserPromise) {
    browserPromise = (async () => {
      let playwright;
      try {
        const localModule = path.join(process.cwd(), 'node_modules', 'playwright-core');
        playwright = require(localModule);
      } catch (error) {
        try {
          playwright = require('playwright-core');
        } catch (fallbackError) {
          throw new Error(`纯 JS 页面需要浏览器渲染，但未安装 playwright-core：${fallbackError.message}`);
        }
      }
      const executablePath = browserExecutablePath();
      try {
        return await playwright.chromium.launch({
          headless: true,
          executablePath,
          args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'],
        });
      } catch (error) {
        throw new Error(`纯 JS 页面浏览器启动失败（${executablePath}）：${error.message}`);
      }
    })().catch((error) => {
      browserPromise = null;
      throw error;
    });
  }
  return browserPromise;
}

function scheduleBrowserClose() {
  if (browserCloseTimer) clearTimeout(browserCloseTimer);
  browserCloseTimer = setTimeout(async () => {
    browserCloseTimer = null;
    const current = browserPromise;
    browserPromise = null;
    try {
      const browser = await current;
      await browser.close();
    } catch {}
  }, 5_000);
  browserCloseTimer.unref?.();
}

async function renderHtmlInBrowser(url, options = {}) {
  const browser = await getBrowser();
  const page = await browser.newPage({
    userAgent: 'CMS-AI-Importer/1.0',
    ignoreHTTPSErrors: options.allowExpiredTls === true,
  });
  try {
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: Math.min(options.timeoutMs || config.remoteTimeoutMs, 30_000),
    });
    await page.waitForLoadState('networkidle', {
      timeout: Math.min(options.timeoutMs || config.remoteTimeoutMs, 8_000),
    }).catch(() => {});
    await page.waitForTimeout(Math.min(Number(process.env.BROWSER_RENDER_WAIT_MS) || 1_800, 5_000));
    if (options.renderDynamic && !isHomepageRenderUrl(page.url())) {
      // 触发商品列表的懒加载和无限滚动，但设置上限避免单页采集无限等待。
      await page.evaluate(async () => {
        for (let index = 0; index < 5; index += 1) {
          window.scrollTo(0, document.body.scrollHeight);
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
        window.scrollTo(0, 0);
      }).catch(() => {});
    }
    return {
      html: await page.content(),
      url: page.url(),
      contentType: 'text/html',
    };
  } catch (error) {
    throw new Error(`纯 JS 页面渲染失败：${error.message}`);
  } finally {
    await page.close().catch(() => {});
    scheduleBrowserClose();
  }
}

async function fetchHtml(url, options = {}) {
  const result = await safeFetch(url, {
    ...options,
    maxBytes: options.maxBytes ?? config.maxRemoteHtmlBytes,
    accept: 'text/html,application/xhtml+xml;q=0.9',
  });
  const contentType = String(result.headers['content-type'] || '');
  if (contentType && !/^(text\/html|application\/xhtml\+xml)\b/i.test(contentType)) {
    throw new TypeError('目标地址返回的不是 HTML');
  }
  if (process.env.DISABLE_BROWSER_RENDER !== '1'
    && looksLikeClientRenderedHtml(result.buffer.toString('utf8'))) {
    return {
      ...result,
      ...(await renderHtmlInBrowser(result.finalUrl || result.url || url, options)),
    };
  }
  return { ...result, contentType, html: decodeHtml(result.buffer, contentType) };
}

async function downloadRemote(url, options = {}) {
  return safeFetch(url, {
    ...options,
    maxBytes: options.maxBytes ?? config.maxRemoteMediaBytes,
    accept: 'image/*,video/*',
  });
}

module.exports = {
  requestOnce,
  safeFetch,
  fetchHtml,
  downloadRemote,
  resolvePublicAddress,
  presentTlsError,
  trustedChainIgnoringLeafExpiry,
  looksLikeClientRenderedHtml,
  isHomepageRenderUrl,
  renderHtmlInBrowser,
};
