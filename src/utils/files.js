const path = require('node:path');

function assertPathInside(root, candidate, options = {}) {
  const absoluteRoot = path.resolve(root);
  const absoluteCandidate = path.resolve(candidate);
  const relative = path.relative(absoluteRoot, absoluteCandidate);
  if (relative.startsWith('..') || path.isAbsolute(relative) || (!options.allowRoot && relative === '')) {
    throw new TypeError('目标路径超出允许目录');
  }
  return absoluteCandidate;
}

function safeSegment(value, fallback = 'item') {
  const segment = String(value || '')
    .normalize('NFKC')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  return segment || fallback;
}

module.exports = { assertPathInside, safeSegment };
