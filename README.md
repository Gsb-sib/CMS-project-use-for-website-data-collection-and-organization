# CMS Project - Website Data Collection and Organization

> A self-hosted CMS for rebuilding legacy Chinese websites, preserving mirrored layouts, editing recovered content, and publishing static sites from MySQL-backed data.

CMS AI CMS is an application for teams that need to migrate or maintain old public websites without losing their original visual structure. It can crawl accessible HTTP(S) pages, preserve sanitized mirror snapshots, extract site structure and product information, keep media on disk, store content in MySQL, and publish a static site that can be previewed from the admin console.

The product is primarily designed for Chinese content operations, legacy-site migration, agency delivery, and internal website maintenance.

## Why Use It

- **Preserve original layouts**: mirror snapshots keep the source HTML/CSS/media structure while removing unsafe scripts, forms, iframes, and dangerous handlers.
- **Edit recovered pages safely**: admins can update detected text, images, videos, links, categories, templates, and media without manually rewriting the captured page.
- **Handle content and commerce sites**: ordinary article sites and product/catalog sites use different extraction strategies, including product name, brand, model, parameters, images, and source category trace.
- **Publish static output**: generate a standalone `index.html`, category pages, content pages, and local assets from database records and uploaded media.
- **Run locally or with Docker**: Express, EJS, Vue 3, Vite, Element Plus, MySQL, and filesystem media storage.

## Features

- Multi-site management with isolated output directories.
- Hierarchical categories and menu ordering.
- Draft/published content, summaries, source URLs, covers, and HTML body editing.
- Site-level Handlebars templates for home and content pages.
- Image and small-video uploads with site-scoped storage.
- AI-assisted extraction through OpenAI-compatible Chat Completions APIs, with rule-based fallback.
- Dynamic rendering support for JavaScript-heavy pages when needed.
- Commerce-aware product extraction and a unified product content bucket with category traceability.
- Mirror resource localization for CSS, imports, fonts, backgrounds, images, `srcset`, posters, and favicons.
- Unified link-label management across homepage and migrated pages.
- Static preview from the protected admin console.
- MySQL schema initialization, migrations, and repository tests.
- SSRF protection, HTML sanitization, strict SameSite cookies, upload limits, and output path protection.

## Tech Stack

- **Backend**: Node.js 22+, Express 5, EJS, Handlebars
- **Admin console**: Vue 3, Vite, TypeScript, Pinia, Vue Router, Element Plus
- **Data**: MySQL via `mysql2`; SQLite is retained for legacy migration and tests
- **Crawler/extraction**: Cheerio, custom fetcher, sanitization and mirror-resource pipeline
- **Testing**: Node.js built-in test runner
- **Deployment**: npm scripts or Docker Compose

## Requirements

- Node.js 22.13 or newer
- npm 10 or newer
- MySQL 8.0 or newer

## Quick Start

```powershell
Copy-Item .env.example .env
npm install
npm start
```

Before first start, create a MySQL database and update `.env`. Use a dedicated database user for shared or production environments:

```dotenv
DB_CLIENT=mysql
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_DATABASE=cms_project
MYSQL_USER=cms_user
MYSQL_PASSWORD=your-password
```

Open:

```text
http://127.0.0.1:3000
```

The initial administrator account comes from `.env`:

```text
CMS_ADMIN_USER=admin
CMS_ADMIN_PASSWORD=change-me-now
```

Change `CMS_ADMIN_PASSWORD` and `CMS_SESSION_SECRET` before using the system outside a local demo.

## Optional AI Configuration

AI is optional. If no key is configured, the crawler uses deterministic extraction rules.

```dotenv
AI_API_KEY=your-key
AI_BASE_URL=https://api.openai.com/v1
AI_MODEL=your-model-name
```

The system sends extracted text to an OpenAI-compatible Chat Completions API for cleanup and structuring. Invalid responses, timeouts, or unavailable APIs automatically fall back to rule-based extraction.

## Common Workflow

1. Create a site and configure its output directory.
2. Import a public URL from the AI collection page, or manually create categories and content.
3. Review extracted categories, articles, products, and media.
4. Edit mirrored text/images/videos or ordinary CMS content.
5. Publish the whole site or a single content page.
6. Preview the generated static result from the admin console.

Mirror mode stores sanitized page snapshots and localizes supported resources into `uploads/site-<siteId>/mirror/`. Publishing copies the database-owned resources into `generated-sites/<site-slug>/assets/`.

## Data Layout

```text
MySQL
  sites, categories, contents, templates, media,
  mirror snapshots, mirror overrides, resource indexes, users

uploads/site-<siteId>/
  uploaded images/videos and mirrored CSS/fonts/images/icons

generated-sites/<site-slug>/
  generated static HTML and publishable assets

data/cms.sqlite
  legacy migration source and test fallback, not the default runtime database
```

Full backups should include both a MySQL dump and the `uploads/` directory. `generated-sites/` can be regenerated from database and media files.

## Docker

```powershell
Copy-Item .env.example .env
docker compose up -d --build
```

When a container connects to MySQL running on the host machine, `MYSQL_HOST` is usually:

```dotenv
MYSQL_HOST=host.docker.internal
```

## Scripts

```powershell
npm start          # Start the CMS server
npm run dev        # Start the server with Node watch mode
npm test           # Run the Node test suite
npm run check      # Syntax-check server entry and run tests
npm run migrate:mysql
```

Vue admin console:

```powershell
cd frontend
npm install
npm run build
```

## Security Notes

- The crawler blocks private-network targets and non-HTTP(S) schemes.
- Imported HTML is sanitized before storage and publishing.
- Mirror previews neutralize source scripts and unsafe event handlers.
- Uploaded and downloaded files are size-limited.
- Static output paths are constrained to `STATIC_OUTPUT_ROOT`.
- Do not commit `.env`, database dumps with private data, or full `uploads/` unless you have reviewed permissions and privacy requirements.

## Limitations

- The system does not bypass login pages, captchas, paywalls, anti-bot systems, robots restrictions, or copyright constraints.
- Pixel-perfect reproduction is not guaranteed for websites that depend on proprietary runtime APIs, protected scripts, or unavailable assets.
- For production-scale crawling, add a queue, audit logs, object storage, and stricter role approval workflows.

## Development

```powershell
npm install
npm test
npm run check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for coding standards and PR flow, [docs/USAGE_GUIDE.md](docs/USAGE_GUIDE.md) for the full usage checklist, and [docs/DATABASE.md](docs/DATABASE.md) for database handling rules.

## License

MIT. See [LICENSE](LICENSE).
