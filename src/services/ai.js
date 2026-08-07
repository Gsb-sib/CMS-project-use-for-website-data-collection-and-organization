const { config } = require('../config');
const { sanitizeContent } = require('./extractor');

function normalizeArticle(article, extra = {}) {
  return {
    ...article,
    title: String(article.title || '').trim().slice(0, 300),
    summary: String(article.summary || '').trim().slice(0, 500),
    bodyHtml: sanitizeContent(article.bodyHtml),
    ...extra,
  };
}

function parseJsonContent(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI 未返回 JSON 对象');
  return JSON.parse(text.slice(start, end + 1));
}

async function readLimitedJson(response, maxBytes = 2 * 1024 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) return response.json();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) throw new RangeError('AI 响应过大');
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'));
}

async function cleanWithAI(article, options = {}) {
  const apiKey = options.apiKey ?? config.aiApiKey;
  const model = options.model ?? config.aiModel;
  const baseUrl = (options.baseUrl ?? config.aiBaseUrl).replace(/\/+$/, '');
  if (!apiKey || !model) throw new Error('AI 未配置');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 30_000);
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: '你是 CMS 内容编辑。仅返回 JSON：{"title":"","summary":"","bodyHtml":""}。保留事实、链接和图像/视频标签，删除广告、导航和脚本，不要杜撰。',
          },
          { role: 'user', content: JSON.stringify(article).slice(0, options.maxInputChars || 80_000) },
        ],
      }),
    });
    if (!response.ok) throw new Error(`AI 接口返回 HTTP ${response.status}`);
    const payload = await readLimitedJson(response);
    const cleaned = parseJsonContent(payload.choices?.[0]?.message?.content);
    if (!cleaned.bodyHtml) throw new Error('AI 未返回正文');
    return normalizeArticle({
      ...article,
      title: cleaned.title || article.title,
      summary: cleaned.summary || article.summary,
      bodyHtml: cleaned.bodyHtml,
    }, { aiUsed: true, aiError: null });
  } finally {
    clearTimeout(timer);
  }
}

async function cleanArticle(article, options = {}) {
  const fallback = normalizeArticle(article, { aiUsed: false, aiError: null });
  if (options.useAI === false || !(options.apiKey ?? config.aiApiKey) || !(options.model ?? config.aiModel)) {
    return fallback;
  }
  try {
    return await cleanWithAI(article, options);
  } catch (error) {
    return { ...fallback, aiError: error.message };
  }
}

module.exports = { cleanWithAI, cleanArticle, normalizeArticle };
