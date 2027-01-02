# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, a minor release may change
behavior. Its entry says how.

No version has a git tag yet. The first tag will be `v1.0.0-rc.1`.

## Unreleased

These changes come after 0.1.0 and form the 1.0.0-rc.1 release candidate. `package.json` still
reads `0.1.0`.

### Added

- One-command local quickstart without a Shopify store. `pnpm quickstart` writes the settings
  files, starts Compose, creates a demo store with sample reviews (`nw-mug`, `nw-blanket`,
  `nw-organizer`), saves its UUID, `REVIEWS_PUBLIC_KEY` and `REVIEWS_PUBLIC_API_URL=http://localhost:3000`
  in `apps/admin/.env` and restarts Studio. It prints the API and Studio URLs, the store UUID, its
  public widget key and the live playground command. It prints no secret. `--pull` uses prebuilt
  images (`compose.prod.yaml`) once published, and `--dry-run` prints the steps and changes nothing.
- Production deployment templates in [`deploy/`](deploy/README.md) (`compose.prod.yaml`, single-host
  Caddy automatic HTTPS, Fly.io, Render and Railway), a GitHub Codespaces devcontainer
  (`.devcontainer/devcontainer.json`), local hot reload (`pnpm dev`), and a Shopify app manifest
  generator (`pnpm shopify:init`).
- OpenAPI 3.1 specification (`schemas/openapi.v1.json`) generated deterministically by
  `pnpm openapi:generate` and verified in CI (`pnpm openapi:check`), served at `GET /v1/openapi.json`
  with a CSP-hashed self-contained explorer at `GET /docs` in non-production.
- Complete JSON Schema `inputSchema` definitions on all 42 MCP tools, full 42-tool stdio proxying in
  `archway-reviews mcp` when `REVIEWS_URL` is set (Bearer or standalone HMAC), and `doctor` and
  `migrate import` CLI subcommands with deterministic idempotency keys.
- Modern storefront install snippets in Studio (`Widgets -> Add to your store`) covering HTML, React
  and Hydrogen, Next.js App Router and Shopify Liquid with `<archway-reviews>` and
  `<archway-star-badge>` Web Components, local `http://localhost:3000` preview support, interactive
  playground links and a Quick links card for standalone stores.
- Publish-ready `@archwayai/reviews-widgets` package metadata (`README.md`, `LICENSE`, `NOTICE`,
  `publishConfig.access = "public"`), plus 4-tab framework snippets (HTML, React/Hydrogen, Next.js,
  cURL) and inline live API connection in the playground and static demo.
- Built-in password sign-in for standalone Studio (`STUDIO_ADMIN_PASSWORD`,
  `STUDIO_SESSION_SECRET`, `STUDIO_DEFAULT_TENANT_ID` and the API's `ADMIN_HMAC_SECRET`). OIDC
  sign-in with any OAuth 2.1 or OIDC issuer still works.
- `BILLING_MODE=disabled` gives every store every feature with no order limit. Compose sets it by
  default.
- `MEDIA_STORAGE_DIR` keeps review media on local disk. Compose mounts the `reviews_media` volume
  there, so uploads survive a restart without S3.
- Overlap reconciliation that never changes the live review. When a later export overlaps a stored
  review and differs in status, rating, title, body, disclosure or reply, the import opens one
  immutable re-moderation item with the incoming values and the expected review revision
  (migrations 0074 and 0075). A lead chooses **Keep existing**, **Accept incoming** or **Hold
  offline** for one item or up to 100 at a time. A concurrent edit returns `409`. The list hides
  star ratings. A completed import offers a JSON reconciliation report to download.
- Closed vetted FTC 16 CFR 465 disclosure preset catalogs (`INCENTIVE_DISCLOSURE_PRESETS` and
  `SAMPLING_DISCLOSURE_PRESETS`) replace free-text disclosures across the API, config v1, MCP and
  Studio. Incentive programs accept `disclosurePresetId` (`standard`, `concise`, `media_required`),
  and sampling campaigns accept `disclosurePreset` and `shippingPaidByReviewer`. Unvetted free text
  is rejected with `unapproved_disclosure_template`, while pre-existing stored copy still reads
  back safely through normalization.
- A durable `widget_refresh_job` queue. It refreshes widget settings for stores with more than 500
  products, and the background worker drains it page by page.
- A durable `shopify_flow_delivery` outbox for Shopify Flow triggers, with worker retries,
  dead-letter tracking, and list and replay controls in Studio.
- Order events that arrive before `orders/create` wait in `pending_host_order_event`. They replay
  on `orders/create` and retry in the background worker, including cancelled orders.
- `POST /v1/admin/setup/reconnect` assigns the first lead when a store has none. Setup reports
  missing scopes and the readiness of each capability.
- `POST /v1/admin/orders/backfill` loads historical Shopify orders as purchase evidence and, on
  request, schedules review requests.
- Mail through Postmark and SMTP, and per-store Klaviyo keys. `KLAVIYO_API_KEY` is optional.
- Per-store Twilio accounts.
- Imports keep replies, custom attributes and original dates. Photos of reviews that were public at
  the source publish with the review. Yotpo Q&A and email and SMS opt-outs import from CSV.
- Shopify `customers/data_request` exports are kept for 30 days. Leads download them from
  `GET /v1/admin/privacy/data-requests`.
- Shopify managed install with token exchange, so a new install needs no pasted widget key.
- Gorgias, Zendesk, Smile.io and LoyaltyLion settings in config v1.
- The storefront playground (`pnpm demo:playground`), its static export in `docs/demo/`, and
  sample Judge.me, Okendo and Yotpo exports in `examples/`.
- Verified dual-architecture releases. The release workflow builds `linux/amd64` and `linux/arm64`
  on native runners and smoke-tests both digests before it writes any tag. It then uploads an attested
  `release-images-manifest.json` with the release tag, the git SHA and every digest.
- CI runs the full suite on PostgreSQL 18 and a `pg-compat` job on 16 and 17. It renders the theme
  blocks against Liquid fixtures and signs in to Studio in headless Chrome
  (`scripts/ci-studio-browser-smoke.mjs`).
- Public documents: [the migration guide](docs/migration-guide.md),
  [the migration compatibility matrix](docs/migration-compatibility-matrix.md),
  [benchmarks](docs/benchmarks.md), [a documentation index](docs/README.md) and
  [a public release checklist](docs/public-release-checklist.md).

### Changed

- Every CSV import format fails closed. Loox, Junip, Klaviyo Reviews, REVIEWS.io, PowerReviews and
  Trustpilot now follow the Yotpo, Judge.me and Okendo rules:
  - A missing status column, a blank status or an unknown status holds the review offline as
    `hidden`. Before, a missing status column published every row, and a blank or unknown status
    entered the timed queue.
  - A reply with no visibility column imports as private. Before, those replies imported as
    public. Klaviyo Reviews' `public_reply` column still imports as public. To publish the
    others, turn on the public-reply confirmation in Studio or send `"confirmPublicReplies": true`.
  - An affirmative incentive, gift, reward, affiliation or employee column holds the review for a
    person.
  - A yes or no column such as `deleted`, `spam`, `hidden`, `archived` or `rejected` outranks a
    published status.
- Public storefront read and Q&A routes accept both `/v1/:publicKey/*` and `/v1/public/:publicKey/*`
  aliases consistently.
- Startup configuration parsing (`src/runtime/config.ts`) collects and reports every invalid or
  missing environment setting in one pass without echoing secret values.
- Cold solicitation validation splits the multi-language positive-review pattern into cue-gated
  branches and replaces the Shopify GID check with a char-code scan, cutting cold incentive
  validation from ~229 ms to ~0.8 ms.
- The copy guard for review requests checks English and six European languages. It rejects
  rating-gated, referral-reward, withholding and sentiment-conditioned language in merchant-edited
  templates without a blanket equal-reward exemption, and separates vetted disclosures so trailing
  `{{link}}` SMS templates validate cleanly.
- Token exchange requests expiring offline tokens and upgrades legacy non-expiring grants.
- Checkout CRO respects `verifiedOnly` and rejects post-purchase experiment slots.
- Studio imports CSV files up to 150 MB and streams files over 20 MB. Only a store lead can run an
  import or copy pictures.
- The storefront script is 24,504 bytes at gzip level 9. The build fails at 25,000 bytes.
- The API Docker image installs `openssh-client` for SFTP syndication.
- `agent-pack/reviews/config.example.json` validates with zero warnings. CLI live writes derive
  deterministic idempotency keys.
- Detailed engineering and rehearsal notes moved from `docs/` to [`docs/notes/`](docs/notes/).
- The parity, integration and verification notes read as public documents. Internal release holds,
  branch names and work logs are removed.

### Fixed

- A conflict opened before imports recorded the review revision can be accepted. **Accept
  incoming** pins it to the live revision, so it no longer loops on `409`.
- A file imported in parts gives one reconciliation report. The report is the same when the import
  runs fresh, resumes, retries after it completed, or downloads from the import in Activity.
- A disclosure change that only switches the incentive kind shows "Incentive changed to <kind>".
- The copy guard rejects `5/5` and `10/10` before sentence punctuation, and a reward tied to a
  positive review in either word order. It accepts spelled-out neutral 1 to 5 ranges in all seven
  languages.
- **Accept incoming** respects public-reply permissions, keeps replies that an operator edited or
  emailed (`replyPreserved: true`), and moves incoming `pending` reviews offline into moderation.
- Customer Accounts order review status pages past 50 line items (`limit` and `offset`).
- The README's React and Hydrogen example imports `@archwayai/reviews-widgets/elements`
  dynamically inside `useEffect`. The old static import failed during server rendering.
- When the release manifest uploads but its attestation fails, the job summary says the manifest is
  there and unattested. A release that fails partway lists its recovery steps.

### Security

- `customers/redact` and shop erasure delete buffered order webhooks (`pending_host_order_event`)
  and `remoderation_item` rows for erased reviews. Migration 0075 cleans earlier rows too.
  `shop/redact` clears queued widget refresh jobs, Flow deliveries and saved data request exports.
- `pnpm migrate` checks the SHA-256 of each applied file. It stops with `MigrationChecksumError`
  when a file changed and with `MigrationHistoryError` when a file is missing or renamed.
- `pnpm init:env --rotate-studio-password` writes a `0600` backup, then replaces
  `STUDIO_ADMIN_PASSWORD` and `STUDIO_SESSION_SECRET`. The database passwords, keyring key and
  `ADMIN_HMAC_SECRET` stay intact.
- `pnpm init:env --force` and `pnpm quickstart --force` refuse on an existing install unless you
  also pass `--confirm-reset-secrets`. The reset refuses and deletes nothing when
  `docker compose config` fails or cannot name the database volume.
- Replay nonces for admin HMAC and Console requests are shared through PostgreSQL, so several API
  workers accept each signed request once.
- The SMS webhook verifies each store's own Twilio auth token.

## 0.1.0 - 2026-12-31

First open-source release, under the Apache License 2.0. This version has no git tag.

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
- `apps/admin/.env.example`, which documents every Studio setting.
- `scripts/demo-live.sh`, a one-command live API and PostgreSQL smoke test that needs no external
  credentials. `pnpm start` loads `.env` when it exists (`--env-file-if-exists=.env`).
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

- Internal release notes and private names in examples and tests. The example profile is now
  `examples/northwind-goods.reviews-profile.json`.
