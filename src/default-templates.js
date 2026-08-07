const baseStyle = `
  :root{color-scheme:light;--ink:#172033;--muted:#667085;--brand:#2563eb;--line:#e4e7ec;--paper:#fff;--soft:#f7f9fc}
  *{box-sizing:border-box}body{margin:0;background:var(--soft);color:var(--ink);font:16px/1.75 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
  a{color:inherit;text-decoration:none}a:hover{color:var(--brand)}.wrap{width:min(1120px,calc(100% - 32px));margin:auto}
  header{background:#111827;color:#fff}.top{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:22px 0}.brand{font-size:24px;font-weight:800}
  nav{display:flex;gap:18px;flex-wrap:wrap}nav a{color:#dbeafe}.hero{padding:72px 0 48px;background:linear-gradient(135deg,#eff6ff,#f8fafc)}
  h1{font-size:clamp(34px,6vw,64px);line-height:1.1;margin:0 0 18px}.lead{max-width:760px;color:var(--muted);font-size:19px}
  main{padding:44px 0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:22px}.card{background:var(--paper);border:1px solid var(--line);border-radius:18px;overflow:hidden;box-shadow:0 12px 30px rgba(15,23,42,.05)}
  .card img{width:100%;aspect-ratio:16/9;object-fit:cover}.card-body{padding:22px}.meta{color:var(--muted);font-size:14px}.card h2{line-height:1.35;margin:8px 0}.empty{padding:48px;background:#fff;border:1px dashed var(--line);border-radius:18px;text-align:center;color:var(--muted)}
  article{background:#fff;border:1px solid var(--line);border-radius:20px;padding:clamp(24px,5vw,64px);box-shadow:0 14px 34px rgba(15,23,42,.06)}article h1{font-size:clamp(32px,5vw,54px)}article img,article video{max-width:100%;height:auto;border-radius:12px}.content{margin-top:34px}.content p{margin:1.2em 0}.back{display:inline-block;margin-bottom:24px;color:var(--brand)}
  footer{padding:36px 0;color:var(--muted);text-align:center}@media(max-width:700px){.top{align-items:flex-start;flex-direction:column}.hero{padding-top:48px}}
`;

const homeTemplate = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="{{site.description}}">
  <title>{{site.name}}</title>
  <style>${baseStyle}</style>
</head>
<body>
  <header><div class="wrap top"><a class="brand" href="{{homeUrl}}">{{site.name}}</a><nav>{{#each categories}}<a href="{{url}}">{{name}}</a>{{/each}}</nav></div></header>
  <section class="hero"><div class="wrap"><h1>{{site.name}}</h1><p class="lead">{{site.description}}</p></div></section>
  <main class="wrap">
    {{#if contents.length}}
    <div class="grid">
      {{#each contents}}
      <article class="card">
        {{#if coverUrl}}<a href="{{url}}"><img src="{{coverUrl}}" alt="{{title}}"></a>{{/if}}
        <div class="card-body"><div class="meta">{{categoryName}} · {{publishedAt}}</div><h2><a href="{{url}}">{{title}}</a></h2><p>{{summary}}</p></div>
      </article>
      {{/each}}
    </div>
    {{else}}<div class="empty">暂时没有已发布内容。</div>{{/if}}
  </main>
  <footer><div class="wrap">© {{site.name}} · 静态页面由 CMS AI CMS 生成</div></footer>
</body>
</html>`;

const contentTemplate = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="{{content.summary}}">
  <title>{{content.title}} - {{site.name}}</title>
  <style>${baseStyle}</style>
</head>
<body>
  <header><div class="wrap top"><a class="brand" href="{{homeUrl}}">{{site.name}}</a><nav>{{#each categories}}<a href="{{url}}">{{name}}</a>{{/each}}</nav></div></header>
  <main class="wrap"><a class="back" href="{{homeUrl}}">← 返回首页</a><article>
    <div class="meta">{{content.categoryName}} · {{content.publishedAt}}</div>
    <h1>{{content.title}}</h1>
    {{#if content.coverUrl}}<img src="{{content.coverUrl}}" alt="{{content.title}}">{{/if}}
    <div class="content">{{{content.bodyHtml}}}</div>
    {{#if content.sourceUrl}}<p class="meta">来源：<a href="{{content.sourceUrl}}" rel="nofollow noreferrer">{{content.sourceName}}</a></p>{{/if}}
  </article></main>
  <footer><div class="wrap">© {{site.name}}</div></footer>
</body>
</html>`;

const categoryTemplate = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>{{category.name}} - {{site.name}}</title>
  <style>${baseStyle}</style>
</head>
<body>
  <header><div class="wrap top"><a class="brand" href="{{homeUrl}}">{{site.name}}</a><nav>{{#each categories}}<a href="{{url}}">{{name}}</a>{{/each}}</nav></div></header>
  <main class="wrap"><a class="back" href="{{homeUrl}}">← 返回首页</a><h1>{{category.name}}</h1>
    {{#if contents.length}}<div class="grid">{{#each contents}}<article class="card">{{#if coverUrl}}<a href="{{url}}"><img src="{{coverUrl}}" alt="{{title}}"></a>{{/if}}<div class="card-body"><div class="meta">{{contentType}}</div><h2><a href="{{url}}">{{title}}</a></h2><p>{{summary}}</p></div></article>{{/each}}</div>{{else}}<div class="empty">暂无已发布内容。</div>{{/if}}
  </main>
  <footer><div class="wrap">© {{site.name}}</div></footer>
</body>
</html>`;

module.exports = { homeTemplate, contentTemplate, categoryTemplate };
