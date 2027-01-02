# Archway Reviews documentation

This page lists every guide and reference document in the repository. Start with the
[README](../README.md) for what the project is and what it does not cover yet.

## Getting started

- [Quickstart](../README.md#run-it-locally-with-one-command). Run PostgreSQL, the API and Studio
  with Docker and one command, with a seeded demo store.
- [Migration preview](../README.md#try-it-in-five-seconds-with-no-database). Read a vendor CSV
  export offline, with no database.
- [Playground](demo/index.html). Try the storefront widgets in a browser with sample data and no
  server.
- [Local development](../CONTRIBUTING.md#run-without-docker). Run the API and Studio against your
  own PostgreSQL, and run the checks CI runs.
- [Shopify app setup](../README.md#shopify-app-setup). Generate `shopify.app.local.toml` with
  `pnpm shopify:init`, proxy both services on one origin and request the scopes.
- [Deployment templates](../deploy/README.md). Run on one host with automatic Caddy HTTPS, or on
  Fly.io, Render or Railway.
- [Production cutover](pilot-cutover-runbook.md). Set up the database, secrets, TLS, backups and
  rollback for a live store.

## Migration guides

- [Switch from Yotpo, Judge.me or Okendo](migration-guide.md). A low-downtime, step-by-step
  switch that swaps the storefront at the last step.
- [Migration compatibility matrix](migration-compatibility-matrix.md). What each of the nine CSV
  formats keeps, what needs a confirmation and what does not transfer.
- [Migration rehearsal](migration-rehearsal.md). Import checks on generated files in an isolated
  PostgreSQL 18 cluster.
- [Pilot cutover runbook](pilot-cutover-runbook.md). Move one merchant. It covers the store
  profile, the database, secrets and rollback.

## Platform and architecture

- [Database](database.md). Supported PostgreSQL versions, row level security and the schema.
- [Benchmarks](benchmarks.md). Every measured number with the command that reproduces it.
- [Integration notes](reviews-integration.md). How review history moves in and how to check the
  result.
- [Parity checklist](reviews-parity.md). The tasks of a switch, marked candidate, partial, open or
  external.
- [OpenAPI 3.1 specification](../schemas/openapi.v1.json). Every public, admin, config, webhook and
  MCP HTTP route, also served at `GET /v1/openapi.json` and `GET /docs` in non-production.
- [Storefront widget SDK](../packages/reviews-widgets/README.md). Install, plain HTML, React 19,
  Shopify Hydrogen, Next.js App Router, SSR with Product JSON-LD, attributes and CSS theming tokens.
- [Config schema](../schemas/reviews-config.v1.schema.json). The JSON Schema for
  `archway.reviews.config.v1`.
- [Store profile schema](../schemas/reviews-profile.v1.schema.json). The JSON Schema for a
  pilot store profile.
- [MCP agent pack](../agent-pack/AGENTS.md). How an agent reads and changes a store's config
  through MCP.

## Release and operations

- [Public release checklist](public-release-checklist.md). What must be true before the repository
  goes public: Partner-store acceptance, a history scrub and the publish order.
- [Changelog](../CHANGELOG.md). Changes since 0.1.0, grouped as added, changed, fixed and security.
- [Security policy](../SECURITY.md). How to report a vulnerability privately.

## Engineering notes

[`notes/`](notes/) holds detailed implementation and rehearsal records. Each one records how one
behavior works and how it was checked. Read the note before you change that behavior. The notes are
not setup guides.

| Area                | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Imports             | [CSV file check](notes/csv-file-check.md), [Spanish column names](notes/csv-headings.md), [first-load imports](notes/cold-import-followup.md), [Judge.me split export](notes/judgeme-split.md), [Yotpo overlap](notes/yotpo-overlap.md), [Yotpo Q&A](notes/yotpo-qa.md), [opt-out import](notes/opt-out-import.md), [interrupted import](notes/migration-switch-recovery.md), [ledger reconciliation](notes/reconcile-review-ledger.md), [rating files](notes/rating-files.md), [rating file memory](notes/rating-file-memory.md) |
| Moderation          | [Bulk decisions](notes/bulk-audit.md), [mixed queue](notes/mixed-moderation-queue.md), [unconfirmed decisions](notes/merchant-recovery.md), [decided counts](notes/inbox-count.md), [inbox latency](notes/inbox-tail-and-request-outcomes.md), [generated replies](notes/draft-source.md), [reply delivery](notes/reply-delivery.md), [acceptance rehearsal](notes/reviews-acceptance.md), [verification notes](notes/reviews-resumption.md)                                                                                      |
| Requests and orders | [Request evidence](notes/collection-evidence.md), [purchased variants](notes/collection-and-queue-upgrade.md), [email previews](notes/email-preview-language.md), [cancellations before creation](notes/order-replay.md), [Shop batches](notes/shop-intake.md), [delivery under slow DNS](notes/integration-delivery-evidence.md), [checkout experiments](notes/checkout-measurement.md)                                                                                                                                          |
| Storefront          | [Filters](notes/storefront-filters.md), [gallery](notes/storefront-gallery.md), [empty media filter](notes/storefront-media-recovery.md), [trust indicators](notes/storefront-trust.md), [later media](notes/later-media.md), [question retry](notes/question-submission.md), [Spanish fit evidence](notes/fit-spanish.md), [narrow-fit reports](notes/reviews-intelligence-followup.md)                                                                                                                                          |
