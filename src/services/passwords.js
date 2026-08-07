const crypto = require('node:crypto');

const PBKDF2_ITERATIONS = 120_000;
const PBKDF2_DIGEST = 'sha256';

function normalizePassword(value) {
  return String(value || '');
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('base64url')) {
  const derived = crypto.pbkdf2Sync(normalizePassword(password), salt, PBKDF2_ITERATIONS, 32, PBKDF2_DIGEST);
  return `pbkdf2$${PBKDF2_DIGEST}$${PBKDF2_ITERATIONS}$${salt}$${derived.toString('base64url')}`;
}

function verifyPassword(password, encoded) {
  const parts = String(encoded || '').split('$');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2') return false;
  const [, digest, iterationsText, salt, stored] = parts;
  const iterations = Number(iterationsText);
  if (!Number.isFinite(iterations) || iterations <= 0) return false;
  const derived = crypto.pbkdf2Sync(normalizePassword(password), salt, iterations, 32, digest);
  const left = Buffer.from(stored, 'base64url');
  const right = Buffer.from(derived.toString('base64url'), 'base64url');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

module.exports = { hashPassword, verifyPassword };
