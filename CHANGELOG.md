# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses semantic versioning for public releases.

## [1.0.0] - 2026-08-07

### Added

- Initial public release of CMS AI CMS.
- Multi-site CMS with category, content, template, media, user, and static publishing modules.
- MySQL-backed runtime data model with SQLite migration support.
- AI-assisted and rule-based website content extraction.
- Sanitized mirror snapshots for preserving source page layout and localizing supported resources.
- Maintainable mirror editor for text, image, video, and unified link-label updates.
- Commerce-site extraction strategy for product catalogs, product details, images, parameters, and category traceability.
- Vue 3 / Vite / Element Plus admin console build.
- Dockerfile and Docker Compose deployment path.
- Automated tests covering repositories, permissions, crawler behavior, mirror preview, resource localization, MySQL integration, and publishing.

### Changed

- Refined the visual system with a more restrained graphite/teal theme, semantic color scales, improved typography, dark-mode coverage, and detailed hover/focus/active states.

### Deprecated

- SQLite runtime is no longer the default path; it remains available for legacy migration and tests.

### Removed

- No public release removals.

### Fixed

- Public release includes preview, mirror, commerce, TLS, resource, permission, and publishing fixes validated by the current test suite.

### Security

- Includes SSRF private-network blocking, HTML sanitization, strict SameSite cookies, upload/download size limits, static output path protection, and safe mirror script neutralization.
