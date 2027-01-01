# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, a minor release may change
behavior; its entry says how.

## [Unreleased] — 1.0.0-rc.1 release candidate

These changes come after 0.1.0 and form the 1.0.0-rc.1 release candidate. They are in no release
yet. `package.json` still reads `0.1.0`.

### Round 4 and Round 5 hardening

- **Overlap reconciliation that never changes the live review.** When a later, overlapping export
  differs from a stored review in status, rating, title, body, disclosure or reply, the import
  opens one immutable re-moderation item holding the incoming values and expected review revision
  (migrations 0074 and 0075). A changed overlap supersedes the earlier item, and reverting back to
  the stored state closes it automatically. A lead chooses **Keep existing**, **Accept incoming** or
  **Hold offline**, one by one or up to 100 at a time, with optimistic revision checks (`409` on
  concurrent edits). **Accept incoming** respects public-reply permissions, preserves operator-edited
  or emailed replies (`replyPreserved: true`), and moves incoming `pending` reviews offline into
  moderation. The list stays rating-blind, previews split pending vs held rows and oversized
  replies, and completed imports include a downloadable JSON reconciliation report.
- **Fail-closed visibility on all nine CSV formats.** See **Changed** below for the new defaults.
- **Erasure cleanup.** `customers/redact` and shop erasure delete buffered order webhooks
  (`pending_host_order_event`) and any `remoderation_item` rows for erased reviews (migration 0075
  cleans legacy rows as well), and `shop/redact` clears queued widget refresh jobs and Flow
  deliveries. The open conflict count excludes erased reviews.
- **Durable storefront refresh and Shopify Flow outbox.** Widget setting changes queue a
  cursor-paginated `widget_refresh_job` drained by the background worker for stores above 500
  products. Shopify Flow triggers write to the durable `shopify_flow_delivery` outbox with worker
  retries, dead-letter tracking, and list/replay controls in Studio.
- **Shopify install, cutover, checkout CRO and Customer Accounts.** Token exchange requests
  expiring offline tokens, upgrades legacy non-expiring grants, and `POST /v1/admin/setup/reconnect`
  assigns the first lead when none exists. Setup reports missing scopes and per-capability readiness
  separately. Checkout CRO respects `verifiedOnly`, rejects post-purchase experiment slots, and
  Customer Accounts order review status paginates beyond 50 line items (`limit`/`offset`).
- **Out-of-order order webhooks.** Order events arriving before `orders/create` wait in
  `pending_host_order_event`, replay on `orders/create`, and retry in the background worker
  (including cancelled-order recovery).
- **Migration integrity and safe local secret handling.** `pnpm migrate` enforces SHA-256 checksums
  (`MigrationChecksumError`) and detects missing or renamed applied files (`MigrationHistoryError`).
  `pnpm init:env --rotate-studio-password` replaces `STUDIO_ADMIN_PASSWORD` and
  `STUDIO_SESSION_SECRET` (signing out active Studio sessions) after a `0600` backup, and keeps the
  database passwords, keyring key and `ADMIN_HMAC_SECRET`; bare `--force` refuses on an existing install unless paired with `--confirm-reset-secrets`.
- **Multilingual copy guard, SFTP syndication runtime and zero-warning config.** The rating-neutral
  request copy guard rejects steering copy across six European languages as well as English, the
  API Docker image installs `openssh-client` (`/usr/bin/sftp`), `agent-pack/reviews/config.example.json`
  validates with zero warnings, and CLI live writes derive deterministic idempotency keys.
- **PostgreSQL 16, 17 and 18 in CI plus Liquid and Studio browser smoke checks.** The full test
  suite runs on 18; `pg-compat` validates every migration, checksums, RLS and store tests on 16
  and 17; Liquid rendering fixtures verify theme blocks; and Compose CI runs headless Chrome against
  Studio (`scripts/ci-studio-browser-smoke.mjs`).
- **Verified dual-architecture releases.** The release workflow builds `linux/amd64` and
  `linux/arm64` on native runners and stages them by digest. It smoke-tests both architectures from
  those digests before writing any tag, then promotes the API and Studio images one after the
  other, reads back every promoted tag on both images, and uploads an attested
  `release-images-manifest.json` with the release tag, git SHA and multi-arch and per-arch digests.
  GHCR has no transaction across the two repositories, so a failure partway leaves a partial
  release. The job summary then says so and lists the recovery steps.

### Round 7 Studio, copy guard and release fixes

- **Legacy overlap conflicts can be accepted.** A conflict opened before imports recorded the
  review's revision pins **Accept incoming** to the live revision, so it no longer loops on `409`.
  A conflict with a recorded revision stays pinned to it.
- **One reconciliation report per file.** A file in parts gives the same report when it runs
  fresh, is resumed, is retried after it completed, or is downloaded from the import in Activity.
  Studio reads the reports stored with earlier parts from `GET /v1/admin/imports`.
- **Incentive kind on conflict cards.** A disclosure change that only switched the incentive kind
  shows "Incentive changed to <kind>".
- **Copy guard.** It rejects `5/5` and `10/10` before sentence punctuation and a reward tied to a
  positive review in either order. It accepts spelled-out neutral 1-to-5 ranges in all seven
  languages.
- **Quickstart resets fail closed.** `--force --confirm-reset-secrets` refuses and deletes nothing
  when `docker compose config` fails or cannot name the database volume.
- **Release summary.** When the manifest was uploaded but its attestation failed, the job summary
  says the manifest is there and unattested.

### Highlights

- One-command local quickstart without a Shopify store. `node scripts/quickstart.mjs`, also run as
  `pnpm quickstart`, writes the settings files, starts Compose, creates a demo store with sample
  reviews, saves its UUID in `apps/admin/.env` and restarts Studio. It prints the API and Studio
  URLs, the store UUID and its public widget key, and no secret. `--dry-run` prints the steps and
  changes nothing.
- The manual steps still work. `pnpm init:env` writes `.env`, `.env.api` and `apps/admin/.env`
  with random secrets. `docker compose up -d` starts PostgreSQL, migrations, the API and Studio.
  `pnpm tenant:create` creates a store and prints its UUID and public key.
- Built-in password sign-in for standalone Studio (`STUDIO_ADMIN_PASSWORD`,
  `STUDIO_SESSION_SECRET`, `STUDIO_DEFAULT_TENANT_ID` and the API's `ADMIN_HMAC_SECRET`). OIDC
  sign-in with any OAuth 2.1 or OIDC issuer still works.
- `BILLING_MODE=disabled` gives every store every feature with no order limit on a self-hosted
  install. Compose sets it by default.
- `MEDIA_STORAGE_DIR` keeps review media on local disk. Compose mounts the `reviews_media` volume
  there, so uploads survive a restart without S3.
- Storefront script of 24.5 kB gzip (24,504 bytes at gzip level 9), under a 25,000-byte budget
  that the build enforces. A warm, unfiltered product page is one SQL statement, including
  processed video MP4 URLs.
- `docs/migration-guide.md` for a low-downtime switch from Yotpo, Judge.me or Okendo, and
  `docs/benchmarks.md` with each measured number and the command that reproduces it.
- `docs/migration-compatibility-matrix.md` lists, for each merchant-critical field and each of the
  nine import formats, whether the field carries over automatically, after a confirmation, through a
  separate import, for reconciliation only, or not at all.

### Added

- Mail through Postmark and SMTP, and per-store Klaviyo keys. `KLAVIYO_API_KEY` is optional.
- Per-store Twilio accounts. The SMS webhook verifies each store's own auth token.
- Imports keep replies, custom attributes and original dates. Photos of reviews that were public at
  the source publish with the review. Yotpo Q&A and email and SMS opt-outs import from CSV.
- `POST /v1/admin/orders/backfill` loads historical Shopify orders as purchase evidence and, on
  request, schedules review requests.
- Shopify `customers/data_request` exports are kept for 30 days. Leads download them from
  `GET /v1/admin/privacy/data-requests`. `shop/redact` also erases these exports.
- Shopify managed install with token exchange, so a new install needs no pasted widget key.
- Replay nonces for admin HMAC and Console requests are shared through PostgreSQL, so several API
  workers accept each signed request once.
- Gorgias, Zendesk, Smile.io and LoyaltyLion settings carry through config v1.
- Storefront playground (`pnpm demo:playground`) and sample Judge.me, Okendo and Yotpo exports
  in `examples/`.

### Changed

- Every CSV import format fails closed. Loox, Junip, Klaviyo Reviews, REVIEWS.io, PowerReviews and
  Trustpilot now follow the Yotpo, Judge.me and Okendo rules:
  - A missing status column, a blank status or an unknown status holds the review offline as
    `hidden`. Before, a missing status column published every row, and a blank or unknown status
    entered the timed queue.
  - A reply with no visibility column imports as private. Before, those replies imported as
    public. Klaviyo Reviews' `public_reply` column still imports as public. Turn on the
    public-reply confirmation in Studio, or send `"confirmPublicReplies": true`, to publish the
    others. The confirmation works for every CSV format, including Yotpo replies without a
    `Comment Public` value.
  - An affirmative incentive, gift, reward, affiliation or employee column holds the review for a
    person.
  - A yes/no column such as `deleted`, `spam`, `hidden`, `archived` or `rejected` outranks a
    published status.
- Studio imports CSV files up to 150 MB and streams files over 20 MB. Only a store lead can run an
  import or copy pictures.
- The README no longer hardcodes a migration count. `migrations/` holds forward-only SQL with
  `FORCE ROW LEVEL SECURITY` on every tenant table.
- The parity, integration and verification notes in `docs/` read as public documents. Internal
  release holds, branch names and commit work logs are removed.
- The README's React and Hydrogen example imports `@archwayai/reviews-widgets/elements`
  dynamically inside `useEffect`. The old static import failed during server rendering.
- CI typechecks both Shopify UI extensions and runs the Compose first-run loop with a seeded demo
  store.

## [0.1.0] - 2026-12-31

First open-source release, under the Apache License 2.0.

### Added

- Verified-buyer review collection for Shopify and Archway Commerce: delivery-timed email and SMS
  requests, signed collection links, photo and video reviews, Q&A, moderation and replies.
- Storefront widgets as Shadow DOM custom elements (`packages/reviews-widgets`) and a Shopify theme
  app extension.
- Checkout CRO blocks for Shopify Checkout and Archway Commerce: rating banners, trust grids and
  review quotes, with experiments, holdouts and order attribution.
- Config as code (`archway.reviews.config.v1`) through the `archway-reviews` CLI, and an MCP server
  for agents (`archway-reviews mcp`).
- Importers for Judge.me, Okendo, Yotpo, PowerReviews and Loox exports. Held-back, unknown and
  deleted reviews stay offline until a person publishes them.
- FTC 16 CFR 465 safeguards: rating-neutral requests and incentives, and disclosures on incentivized
  and free-product reviews.
- Forward-only PostgreSQL migrations with `FORCE ROW LEVEL SECURITY` on every tenant table.
- `compose.yaml` for a local stack (PostgreSQL, migrations and grants, API, Studio), with
  `scripts/docker-init-db.sql` to create the `reviews_app` role.
- `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, issue and pull request templates, and
  Dependabot updates.
- `apps/admin/.env.example`, documenting every Studio setting.
- `scripts/demo-live.sh` for one-command live API and PostgreSQL smoke testing with zero external
  credentials, plus automatic `.env` loading in `pnpm start` (`--env-file-if-exists=.env`).
- Release images for `linux/arm64` as well as `linux/amd64`.

### Changed

- PostgreSQL 16 or later is supported. CI still runs PostgreSQL 18, and only the
  `migrations/schema.sql` snapshot check needs 18.
- `pnpm migrate` prints the PostgreSQL error code and message and the failing migration file,
  without the connection string.
- The API image pins `node:24.11-slim`, honors `.npmrc`, and includes
  `scripts/grant-app-role.sql`, so the image alone can set up a database.
- The cutover runbook and `.env.example` no longer assume a particular secrets manager.
- `pnpm boundaries:check` reads private brand names to block from `FORBIDDEN_BRAND_PATTERNS`
  instead of from the source.

### Removed

- Internal release notes (`REPORT.md`, `RECEIPT.md`) and private names in examples and tests. The
  example profile is now `examples/northwind-goods.reviews-profile.json`.

[Unreleased]: https://github.com/Archway-AI/archway-reviews/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Archway-AI/archway-reviews/releases/tag/v0.1.0
