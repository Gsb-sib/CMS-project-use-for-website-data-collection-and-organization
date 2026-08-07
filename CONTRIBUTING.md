# Contributing

Thank you for improving CMS AI CMS. This project is an application, not a small library, so changes should preserve existing CMS, crawler, preview, and publishing behavior unless a breaking change is explicitly discussed.

## Development Setup

```powershell
Copy-Item .env.example .env
npm install
npm test
```

For the Vue admin console:

```powershell
cd frontend
npm install
npm run build
```

Runtime requirements:

- Node.js 22.13+
- npm 10+
- MySQL 8.0+

Create a MySQL database, then configure `.env` with `DB_CLIENT=mysql` and the `MYSQL_*` values. A fresh start initializes the schema automatically.

## Code Style

- Keep backend code in CommonJS unless the project is intentionally migrated.
- Keep Vue code in TypeScript and follow existing Composition API patterns.
- Prefer existing services and repository helpers over ad-hoc SQL or filesystem logic.
- Preserve site scoping for all user, media, content, category, and mirror operations.
- Treat crawler changes as high risk: add or update tests when extraction, resource localization, publishing, or preview behavior changes.

The repository does not currently enforce ESLint or Prettier. Use the existing formatting style and run:

```powershell
npm run check
```

## Commit Convention

Use Conventional Commits:

```text
feat: add commerce product trace view
fix: preserve mirrored header during preview
docs: document MySQL restore workflow
test: cover category relation publishing
chore: update Docker metadata
```

## Pull Request Flow

1. Open an issue or describe the problem clearly in the PR.
2. Keep the change scoped to one feature, fix, or documentation update.
3. Add tests for behavior changes.
4. Run `npm test` and `npm run check`.
5. For UI changes, include screenshots or a short before/after note.
6. For crawler changes, list tested source site types and known limitations.

## Issue Guidelines

Bug reports should include:

- Node.js version and operating system
- Database client and MySQL version
- The target URL or a reproducible local HTML sample when reporting crawler behavior
- Steps to reproduce
- Expected result and actual result
- Relevant logs without secrets

Feature requests should describe the user workflow, not only the implementation idea.
