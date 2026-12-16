# archway-reviews

Archway reviews app: Judge.me and Okendo-class product reviews, built to Shopify's app contract

## Status

This repository implements Units **R1–R5** of Archway Reviews on Shopify Plus and Archway Commerce
from one codebase via `@archwayai/host-kit`, `@archwayai/workflow-kit`, `@archwayai/sender-port`,
and `@archwayai/ui`:

- **Unit R1 & Config-as-Code (`reviews-profile.json`):** FTC 16 CFR 465 rating-blind moderation
  core, closed 16 CFR 465.7(b) rejection reasons, 4 state machines, erasure tombstones, canonical
  `archway.reviews.profile.v1` (`export`, `diff`, `apply` with `expectedVersion` + `planHash`),
  and PG18 `FORCE ROW LEVEL SECURITY` on all new tenant tables.
- **Unit R2 (Host Integration, Durable Review Requests & 1-Tap Collection):** Dual-host OAuth &
  webhooks (`@archwayai/host-kit`), IDs-only PG18 `SKIP LOCKED` request scheduling (`@archwayai/workflow-kit`),
  RFC 8058 one-click unsubscribe + suppressions (`@archwayai/sender-port`), signed 60-day collection
  links, magic-byte sniffed EXIF/GPS-stripped photo uploads, and rate-limited on-site forms.
- **Unit R3 (Checkout CRO Block Provider & Experiment Lift Engine):** Signed `POST /v1/checkout-blocks/render`
  (`CHECKOUTBLOCKS1`: `rating_banner`, `trust_grid`, cart-matched `quote_card`, `control_holdout`),
  sticky HMAC `cartToken` bucketing, `<50ms` in-DB verified summary reads, idempotent `orders/create`
  attribution, daily lift rollups, z-test/Bayesian lift stats, and synthetic Magic Story parity fixture.
- **Unit R4 (PDP Widgets, SEO, Sync, Importers & Google v2.4 Feed):** `@archwayai/reviews-widgets`
  with XSS-safe `Product` JSON-LD, Shopify Theme App Extension Liquid blocks, `reviews.rating`
  metafield sync + 20-tag storefront revalidation outbox, idempotent Judge.me/Okendo/Trustpilot
  importers (derived ±1-day keys, tombstone guard, SSRF media guard), and rotating-token Google v2.4 XML feed.
- **Unit R5 (Replies, Governed MCP Server & Admin UI):** Two-flag replies with FTC 16 CFR 465.7(a)
  lint & immutable emailed replies, governed rating-blind MCP tools (`/v1/mcp`), unified app router,
  and `@archwayai/ui` Admin UI (`apps/admin`).

Layers are strictly enforced by `pnpm boundaries:check`: `src/domain` (pure, `node:crypto` only)
`<- src/store <- src/service <- src/api`.

## Config-as-Code (`reviews-profile.json`)

Use Node 24. Both `reviews-profile.json` (`archway.reviews.profile.v1`, schema at
`schemas/reviews-profile.v1.schema.json`) and policy-only `archway.reviews.config.v1`
(`examples/policy.json`) are supported through the same governed write path (`exportProfile`,
`planProfile`, `applyProfile`, `/v1/admin/profile`, and `scripts/reviews-config.ts`).

```sh
node scripts/reviews-config.ts validate examples/magic-story-pilot.reviews-profile.json
node scripts/reviews-config.ts diff before.json examples/magic-story-pilot.reviews-profile.json
```

Save the result of `await core.exportProfile(tenantId)` (or `GET /v1/admin/profile`) as
`before.json`. Use `-` for stdin. `diff` prints structured adds/changes/removals, the full
canonical profile, and a SHA-256 `planHash`. Exit codes are `0` for valid/no changes, `2` for
planned changes, and `1` for errors. Plaintext secrets, tokens, and customer PII are rejected;
FTC 16 CFR 465 forbidden signals (`rating`, `star`, `sentiment`, `refund`, `return`, `ticket`,
`satisfaction`) are rejected in both `publishPolicy` and `requestPolicy`.

## Run the checks

You need Node 24 and pnpm 10 (see `.node-version` and `packageManager`).

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm boundaries:check
pnpm test
pnpm test:admin
```

The database tests need a Postgres server. They never touch a cloud database.

- **No setup.** If `postgres` is on your PATH (for example `brew install postgresql@18`), `pnpm test`
  starts a throwaway server in a temporary directory, builds a migrated template database, clones it
  for each test file, and deletes everything at the end. Set `PG_BIN` to a Postgres `bin` directory
  if the binaries are elsewhere.
- **Your own server.** Set `TEST_DATABASE_URL` to a server where the user may create databases, for
  example `docker run --rm -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:18` and
  `TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test`. The tests
  create and drop databases named `reviews_template_*` and `t_*` and touch nothing else. CI does this with a
  job-scoped service container.

Migrations are plain SQL files in `migrations/`, applied in order by `src/store/migrate.ts`.

## Gates for later units

- **R10 (importers) is gated on the erasure tombstone.** `finalizeErasure` frees a review's import
  key and vendor references, and keeps them in `erasure_tombstone` (migration 0002). The importer
  must call `core.tombstoneHits` before it creates a review, on both match paths and with the
  one-day window, and list each hit in the import report. The database refuses a tombstoned key or
  reference as a backstop (SQLSTATE 23P01). A tombstoned key cannot be recomputed after a secret
  rotation, so old key ids stay readable for lookups. The table holds a keyed hash of vendor data,
  which is still pseudonymous personal data: it belongs on the counsel list for the tombstone.
- **R7a (agent tools and person approvals) should own the deadline alerts.** Design D8 and §5.4
  call for an alert at the decision SLA and lead alerts at day 3 and day 10 for flagged reviews.
  No unit in §10 owns them yet. R1 stores `decision_sla_hours` and builds no alerts.
- **R0 or the host owns the public API rate limit** (§5.6). The read handler has none.
- **R7b (rule runner) may write rule decisions.** `core.decide` refuses a rule actor. Only
  `sweepDeadlines` writes the deadline rule today.
