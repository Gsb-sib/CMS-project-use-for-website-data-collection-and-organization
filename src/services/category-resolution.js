const { URL } = require('node:url');

function normalizeText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-_—–·•/\|:：,，。.!！？?()（）【】\[\]{}<>《》"'`~]+/gu, '');
}

function buildCategoryGraph(categories = []) {
  const byId = new Map();
  const childrenByParentId = new Map();
  for (const category of categories) {
    byId.set(Number(category.id), category);
    const parentId = category.parentId ? Number(category.parentId) : null;
    if (!childrenByParentId.has(parentId)) childrenByParentId.set(parentId, []);
    childrenByParentId.get(parentId).push(category);
  }
  return { byId, childrenByParentId };
}

function getContentTokens(content) {
  const tokens = new Set();
  const push = (value) => {
    const normalized = normalizeText(value);
    if (normalized) tokens.add(normalized);
  };
  push(content?.title);
  push(content?.sourceName);
  push(content?.slug);
  if (content?.sourceUrl) {
    try {
      const url = new URL(content.sourceUrl);
      for (const segment of url.pathname.split('/')) push(segment);
    } catch {}
  }
  return tokens;
}

function getCategoryTokens(category) {
  return [category?.name, category?.slug].map(normalizeText).filter(Boolean);
}

function buildContentCategoryMap(assignments = []) {
  const result = new Map();
  for (const assignment of assignments) {
    const contentId = Number(assignment.contentId || assignment.content_id);
    const categoryId = Number(assignment.categoryId || assignment.category_id);
    if (!Number.isInteger(contentId) || !Number.isInteger(categoryId)) continue;
    if (!result.has(contentId)) result.set(contentId, new Set());
    result.get(contentId).add(categoryId);
  }
  return result;
}

function getAssignedCategoryIds(content, contentCategoryMap = new Map()) {
  const ids = new Set();
  const mapped = contentCategoryMap.get(Number(content?.id)) || [];
  for (const id of mapped) ids.add(Number(id));
  for (const id of content?.categoryIds || content?.category_ids || []) ids.add(Number(id));
  if (content?.categoryId || content?.category_id) ids.add(Number(content.categoryId || content.category_id));
  return [...ids].filter((id) => Number.isInteger(id) && id > 0);
}

function getSourcePathLabel(sourceUrl) {
  try {
    const url = new URL(sourceUrl);
    const segments = url.pathname
      .split('/')
      .map((segment) => decodeURIComponent(segment || '').trim())
      .filter(Boolean);
    if (!segments.length) return url.hostname.replace(/^www\./i, '');
    if (segments.length === 1) return segments[0];
    return segments.slice(-2).join('/');
  } catch {
    return '';
  }
}

function buildContentDisplayMeta(content, category) {
  const title = String(content?.title || '').replace(/\s+/g, ' ').trim();
  const sourceName = String(content?.sourceName || '').replace(/\s+/g, ' ').trim();
  const sourcePathLabel = getSourcePathLabel(content?.sourceUrl);
  const categoryName = String(category?.name || '').replace(/\s+/g, ' ').trim();
  const subtitleParts = [sourcePathLabel, sourceName && sourceName !== title ? sourceName : '', categoryName && categoryName !== title ? categoryName : '']
    .filter(Boolean)
    .filter((item, index, items) => items.indexOf(item) === index);
  return {
    displayTitle: title || sourcePathLabel || sourceName || '未命名内容',
    displaySubtitle: subtitleParts.join(' · '),
    sourcePathLabel,
  };
}

function inferContentCategory(content, categories = [], contentCategoryMap = new Map()) {
  const { byId } = buildCategoryGraph(categories);
  const assignedIds = getAssignedCategoryIds(content, contentCategoryMap);
  for (const categoryId of assignedIds) {
    if (byId.has(categoryId)) return byId.get(categoryId);
  }
  const contentTokens = getContentTokens(content);
  let best = null;
  let bestScore = 0;
  for (const category of categories) {
    const categoryTokens = getCategoryTokens(category);
    let score = 0;
    for (const token of categoryTokens) {
      if (!token) continue;
      if (contentTokens.has(token)) {
        score = Math.max(score, 100 + token.length);
      } else if (token.length >= 2) {
        for (const contentToken of contentTokens) {
          if (contentToken.includes(token) || token.includes(contentToken)) {
            score = Math.max(score, 50 + token.length);
            break;
          }
        }
      }
    }
    if (score > bestScore) {
      best = category;
      bestScore = score;
    }
  }
  return best;
}

function decorateContents(contents = [], categories = [], assignments = []) {
  const contentCategoryMap = assignments instanceof Map
    ? assignments
    : buildContentCategoryMap(assignments);
  return contents.map((content) => {
    const categoryIds = getAssignedCategoryIds(content, contentCategoryMap);
    const category = inferContentCategory(content, categories, contentCategoryMap);
    const displayMeta = buildContentDisplayMeta(content, category);
    return {
      ...content,
      categoryIds,
      resolvedCategoryIds: categoryIds,
      resolvedCategoryId: category?.id ?? null,
      resolvedCategoryName: category?.name || '',
      resolvedCategorySlug: category?.slug || '',
      ...displayMeta,
    };
  });
}

function collectCategoryContents(category, contents = [], categories = [], assignments = []) {
  const { childrenByParentId } = buildCategoryGraph(categories);
  const descendantIds = new Set();
  const stack = [Number(category.id)];
  while (stack.length) {
    const currentId = stack.pop();
    if (descendantIds.has(currentId)) continue;
    descendantIds.add(currentId);
    for (const child of childrenByParentId.get(currentId) || []) {
      stack.push(Number(child.id));
    }
  }
  return decorateContents(contents, categories, assignments).filter((content) => (
    content.resolvedCategoryIds || []
  ).some((categoryId) => descendantIds.has(Number(categoryId))));
}

module.exports = {
  normalizeText,
  buildCategoryGraph,
  buildContentCategoryMap,
  getAssignedCategoryIds,
  inferContentCategory,
  decorateContents,
  collectCategoryContents,
};
