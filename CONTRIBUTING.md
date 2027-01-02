# Contributing to Archway Reviews

Thanks for helping. This file covers setup, the checks a pull request must pass, and how the code
is laid out. [AGENTS.md](AGENTS.md) holds the full rule table, with the check that enforces each
rule. [docs/README.md](docs/README.md) indexes every guide and reference page.

## Prerequisites

- Node.js 24.11 or later (`.node-version`)
- pnpm 10 (`packageManager` in `package.json`; `corepack enable` installs it)
- PostgreSQL 16 or later for the database tests. CI runs the full suite on PostgreSQL 18 and a
  `pg-compat` job on PostgreSQL 16 and 17.
- Docker with Compose 2.24 or later, only for `pnpm quickstart` and the Compose stack
- Rust 1.95 with the `wasm32-unknown-unknown` target, only if you change `tools/reviews-jpeg` or
  `tools/reviews-ratings`

```sh
pnpm install
```

## Run the stack

With Docker, `pnpm quickstart` starts PostgreSQL, the API and Studio, and creates a demo store.
The [README](README.md#run-it-locally-with-one-command) explains each step. You can also open the
repository in GitHub Codespaces (`.devcontainer/devcontainer.json`) and run `pnpm dev` for live
hot reload across the API and Studio.

### Run without Docker

Use these steps to run the API and Studio against your own PostgreSQL. Do them in this order.
[The cutover runbook](docs/pilot-cutover-runbook.md#1-database) uses the same order.

1. Copy the settings template. Fill in the secrets and delete the settings you do not use.

   ```sh
   cp .env.example .env.api
   ```

2. As the database owner, create the `reviews_app` role before the first migration. A migration
   grants its lookup functions only to a role that exists.

   ```sql
   create role reviews_app login password :'app_password'
     nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
   ```

3. Run the migrations and the grants as the owner. Run the grants again after every later
   migration.

   ```sh
   DATABASE_URL=postgres://<owner>@localhost:5432/reviews pnpm migrate
   psql postgres://<owner>@localhost:5432/reviews -f scripts/grant-app-role.sql
   ```

4. Set `DATABASE_URL` in `.env.api` to the `reviews_app` role. Start the API and Studio with hot
   reload via `pnpm dev` (run `pnpm dev -- --check` first to validate settings and probe PostgreSQL),
   or start them individually.

   ```sh
   node --env-file=.env.api src/runtime/server.ts                               # API on :3000
   pnpm build:admin && REVIEWS_API_URL=http://localhost:3000 pnpm start:admin   # Studio on :4420
   ```

The API refuses a superuser or `BYPASSRLS` role in production. `src/runtime/config.ts` collects
every invalid or missing setting at startup and reports them together without printing secret
values.

To work on the storefront widgets, run `pnpm build:widgets` and then `pnpm demo:playground`. The
playground runs at <http://localhost:4430>.

## Checks

CI runs these in `.github/workflows/ci.yml`. Run them before you open a pull request.

```sh
pnpm typecheck
pnpm boundaries:check
pnpm db:contracts:check
pnpm verify:bare-metal
pnpm lint                      # pnpm format fixes formatting
pnpm build:admin && pnpm verify:admin-build
pnpm build:widgets -- --check  # committed widget bundles match the source
pnpm openapi:check             # committed OpenAPI 3.1 spec matches the route table
pnpm test:source-grep-ratchet
node --test scripts/check-source-grep-tests.test.mjs
node --test test/scripts/init-env.test.ts test/scripts/playground-and-samples.test.ts test/scripts/quickstart.test.ts test/scripts/dev-runner.test.ts test/scripts/shopify-init.test.ts
pnpm test:admin
pnpm test
```

CI also runs these steps. You need them only when you change the code they cover.

- `node tools/reviews-jpeg/build.mjs` and `node tools/reviews-jpeg/benchmark.mjs 1` rebuild the
  JPEG scanner and check both runtime paths.
- `cargo test --locked --manifest-path tools/reviews-ratings/Cargo.toml` tests the rating
  comparison tool.
- A size check keeps the theme app extension Liquid under Shopify's 100,000-byte limit.
- `tsc --noEmit` typechecks each Shopify UI extension.
- The `verify-compose` job starts the Compose stack from an empty database and signs in to Studio
  in headless Chrome (`scripts/ci-studio-browser-smoke.mjs`).

`pnpm test` needs PostgreSQL. It starts a throwaway server from local binaries (Homebrew or Debian
`postgresql@18`, `@17` or `@16`, or the directory in `PG_BIN`), or it uses the server in
`TEST_DATABASE_URL`, where it must be allowed to create databases. Never point it at a server that
holds real data. To run one file, use `pnpm vitest run test/domain/reviews-profile.test.ts`. Pure
domain tests run without PostgreSQL.

## Layout

| Path                        | Contents                                                              |
| --------------------------- | --------------------------------------------------------------------- |
| `src/domain/`               | Pure rules and types. Imports only `node:crypto`.                     |
| `src/store/`                | PostgreSQL access. Tenant scope binds through `src/store/db.ts`.      |
| `src/service/`              | Use cases over store and domain.                                      |
| `src/api/`, `src/runtime/`  | HTTP routes, auth, configuration, server and worker.                  |
| `src/cli/`, `agent-pack/`   | `archway-reviews` CLI, config as code and the MCP agent pack.         |
| `apps/admin/`               | Studio, the merchant admin (React, Vite).                             |
| `packages/reviews-widgets/` | Storefront custom elements. Self-contained, no imports from the repo. |
| `extensions/`               | Shopify theme, checkout, customer account and Flow extensions.        |
| `migrations/`               | Forward-only SQL. `migrations/schema.sql` is the PostgreSQL 18 dump.  |
| `test/`                     | Root test suite. Production code never imports from it.               |
| `docs/`                     | Guides and reference. `docs/notes/` holds engineering records.        |

Imports point one way: `domain <- store <- service <- api`. `pnpm boundaries:check` fails on any
other direction.

## Rules that catch people out

- **Migrations.** Never edit a merged migration. Add the next number. A new migration sets
  `SET LOCAL lock_timeout`, and every new table gets `ENABLE` and `FORCE ROW LEVEL SECURITY` and a
  `COMMENT ON TABLE`. Update `scripts/grant-app-role.sql` and `migrations/schema.sql` in the same
  pull request. `pnpm db:contracts:check` checks this.
- **Tenant scope.** Bind tenant scope only through the wrappers in `src/store/db.ts`. Never write
  `set_config` SQL by hand.
- **Ratings neutrality.** Review requests, reminders and incentives must read the same for a 1-star
  and a 5-star buyer (FTC 16 CFR 465). A reviewer checks this by hand.
- **Tests test behavior.** A test calls the code and checks what it returns or stores. Never read
  a source file from a test. `pnpm test:source-grep-ratchet` fails on it.
- **Studio screens.** Update [DESIGN.md](DESIGN.md) when you change a Studio screen.
- **No real data.** Fixtures use `example.com` addresses and made-up names. Never commit customer
  data, credentials or a filled-in `.env`.

## Pull requests

- Keep one change per pull request. Small pull requests get reviewed faster.
- Write the title as `type(scope): subject`, for example `fix(api): reject empty review bodies`.
  Types are `feat`, `fix`, `docs`, `refactor`, `test`, `perf`, `build`, `ci` and `chore`.
- Sign off every commit (`git commit -s`) to certify the
  [Developer Certificate of Origin](https://developercertificate.org/).
- Say why the change is needed, what it changes, and how you checked it. The template asks for
  each.
- Add a line under `Unreleased` in [CHANGELOG.md](CHANGELOG.md) for anything a user or operator
  would notice.
- Report security problems privately, as [SECURITY.md](SECURITY.md) describes, not in a pull
  request or issue.

By contributing you agree that your contribution is licensed under the
[Apache License 2.0](LICENSE).
