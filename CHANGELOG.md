# Changelog

All notable changes to Archway Reviews are documented in this file.

## [Unreleased]

### Added

- Local 60-second quickstart with `docker-compose.yml` (PostgreSQL 18, `reviews_app` role bootstrap, migrations, RLS grants, API, and Studio) and `scripts/quickstart.sh` (`umask 077` strong secret generation).
- Automatic `.env` loading via `--env-file-if-exists=.env` in `pnpm start`.
- Open-source contributor documentation (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`).

### Changed

- Standardized the example pilot profile path to `examples/merchant-pilot.reviews-profile.json` and removed private client references from scripts, tests, and documentation.
- Updated `NOTICE` project URL to `https://archwayai.com`.
- Replaced Doppler-specific environment and cutover instructions with secret-manager-agnostic guidance.
- Refreshed `docs/database.md`, `docs/reviews-integration.md`, and `docs/reviews-resumption.md` to reflect live canonical `app.workspace_id` RLS (`0070`) and mark older integration snapshots as historical.

### Removed

- Deleted internal root scratchpads `RECEIPT.md` and `REPORT.md`.
