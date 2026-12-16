# archway-reviews

Archway reviews app: Judge.me and Okendo-class product reviews, built to Shopify's app contract

## Status

This repository holds the Archway Reviews platform: the FTC 16 CFR 465 rating-blind review store
and moderation core (`R1`), canonical Config-as-Code profiles (`reviews-profile.json`,
`archway.reviews.profile.v1`), and PG18 `FORCE ROW LEVEL SECURITY` tenant isolation. Layers are
`src/domain` (pure rules and state-machine tables; imports only `node:crypto`), `src/store` (SQL),
`src/service` (the core that joins them) and `src/api` (web-standard HTTP handlers).
`pnpm boundaries:check` enforces the direction of imports.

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
```

The database tests need a Postgres server. They never touch a cloud database.

- **No setup.** If `postgres` is on your PATH (for example `brew install postgresql@17`), `pnpm test`
  starts a throwaway server in a temporary directory, builds a migrated template database, clones it
  for each test file, and deletes everything at the end. Set `PG_BIN` to a Postgres `bin` directory
  if the binaries are elsewhere.
- **Your own server.** Set `TEST_DATABASE_URL` to a server where the user may create databases, for
  example `docker run --rm -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:17` and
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
