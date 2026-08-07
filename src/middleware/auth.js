const crypto = require('node:crypto');
const { normalizeRole, publicAccountList } = require('../services/users');
const { verifyPassword } = require('../services/passwords');

const COOKIE_NAME = 'cms_session';

function secureEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function signature(payload, secret) {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

function createSession(user, secret, maxAgeMs = 12 * 60 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({
    user,
    expiresAt: Date.now() + maxAgeMs,
    csrf: crypto.randomBytes(24).toString('base64url'),
  })).toString('base64url');
  return `${payload}.${signature(payload, secret)}`;
}

function readSession(value, secret) {
  if (!value || !value.includes('.')) return null;
  const [payload, provided] = value.split('.', 2);
  if (!secureEqual(provided, signature(payload, secret))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed.user || !parsed.expiresAt || parsed.expiresAt < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function authMiddleware(config, repositories) {
  const secret = config.sessionSecret || process.env.CMS_SESSION_SECRET || 'development-only-secret-change-me';
  const loginAttempts = new Map();

  function buildSessionUser(user) {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName || user.username,
      role: normalizeRole(user.role),
      siteId: user.siteId || null,
    };
  }

  async function getUserByUsername(username) {
    return repositories?.users?.getByUsername ? repositories.users.getByUsername(username) : null;
  }

  function requireAuth(req, res, next) {
    const session = readSession(req.cookies?.[COOKIE_NAME], secret);
    if (!session) {
      const nextUrl = encodeURIComponent(req.originalUrl || '/');
      return res.redirect(`/login?next=${nextUrl}`);
    }
    req.currentUser = session.user;
    req.session = session;
    res.locals.currentUser = session.user;
    res.locals.csrfToken = session.csrf;
    return next();
  }

  async function login(req, res) {
    if (loginAttempts.size > 1000) {
      const now = Date.now();
      for (const [attemptKey, value] of loginAttempts) {
        if (value.resetAt <= now || loginAttempts.size > 1000) loginAttempts.delete(attemptKey);
      }
    }
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const key = `${req.ip || req.socket?.remoteAddress || 'unknown'}:${username.toLowerCase()}`;
    const now = Date.now();
    const previous = loginAttempts.get(key);
    const attempt = !previous || previous.resetAt <= now ? { count: 0, resetAt: now + 15 * 60 * 1000 } : previous;
    if (attempt.count >= 5) {
      return res.status(429).render('login', { error: '\u767b\u5f55\u5931\u8d25\u6b21\u6570\u8fc7\u591a\uff0c\u8bf7 15 \u5206\u949f\u540e\u91cd\u8bd5', next: req.body.next || '/', demoAccounts: publicAccountList() });
    }

    const user = await getUserByUsername(username);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      attempt.count += 1;
      loginAttempts.set(key, attempt);
      return res.status(401).render('login', { error: '\u7528\u6237\u540d\u6216\u5bc6\u7801\u9519\u8bef', next: req.body.next || '/', demoAccounts: publicAccountList() });
    }

    loginAttempts.delete(key);
    res.cookie(COOKIE_NAME, createSession(buildSessionUser(user), secret), {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure ?? process.env.NODE_ENV === 'production',
      maxAge: 12 * 60 * 60 * 1000,
      path: '/',
    });
    const nextUrl = String(req.body.next || '/');
    return res.redirect(nextUrl.startsWith('/') && !nextUrl.startsWith('//') ? nextUrl : '/');
  }

  function logout(_req, res) {
    res.clearCookie(COOKIE_NAME, { path: '/' });
    return res.redirect('/login');
  }

  function requireCsrf(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const provided = req.body?._csrf || req.get('x-csrf-token') || '';
    if (provided) {
      if (req.session?.csrf && secureEqual(provided, req.session.csrf)) return next();
      return res.status(403).render('error', { status: 403, error: '\u8bf7\u6c42\u9a8c\u8bc1\u5931\u8d25\uff0c\u8bf7\u5237\u65b0\u9875\u9762\u540e\u91cd\u8bd5' });
    }
    const isMultipart = req.is('multipart/form-data');
    if (isMultipart) {
      try {
        const origin = new URL(req.get('origin') || req.get('referer') || '');
        const protocol = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
        if (origin.origin === `${protocol}://${req.get('host')}`) return next();
      } catch {}
    }
    return res.status(403).render('error', { status: 403, error: '\u8bf7\u6c42\u9a8c\u8bc1\u5931\u8d25\uff0c\u8bf7\u5237\u65b0\u9875\u9762\u540e\u91cd\u8bd5' });
  }

  return { requireAuth, requireCsrf, login, logout, readSession: (value) => readSession(value, secret) };
}

module.exports = { authMiddleware, createSession, readSession };
