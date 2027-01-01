# Contributing to Archway Reviews

Thanks for helping. This file covers setup, the checks a pull request must pass, and how the code
is laid out. [AGENTS.md](AGENTS.md) holds the full rule table, with the check that enforces each
rule.

## Prerequisites

- Node.js 24.11 or later (`.node-version`)
- pnpm 10 (`packageManager` in `package.json`; `corepack enable` installs it)
- PostgreSQL 16 or later for the database tests. CI runs the full suite on PostgreSQL 18 and a
  `pg-compat` job on PostgreSQL 16 and 17.
- Rust 1.95 with the `wasm32-unknown-unknown` target, only if you change `tools/reviews-jpeg` or
  `tools/reviews-ratings`

```sh
pnpm install
```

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
pnpm test:source-grep-ratchet
node --test scripts/check-source-grep-tests.test.mjs
pnpm test:admin
pnpm test
```

`pnpm test` needs PostgreSQL. It starts a throwaway server from local binaries (Homebrew or Debian
`postgresql@18`, `@17` or `@16`, or the directory in `PG_BIN`), or it uses the server in
`TEST_DATABASE_URL`, where it must be allowed to create databases. Never point it at a server that
holds real data. To run one file: `pnpm vitest run test/domain/reviews-profile.test.ts`.

## Layout

| Path                        | Contents                                                              |
| --------------------------- | --------------------------------------------------------------------- |
| `src/domain/`               | Pure rules and types. Imports only `node:crypto`.                     |
| `src/store/`                | PostgreSQL access. Tenant scope binds through `src/store/db.ts`.      |
| `src/service/`              | Use cases over store and domain.                                      |
| `src/api/`, `src/runtime/`  | HTTP routes, auth, configuration, server and worker.                  |
| `src/cli/`, `agent-pack/`   | `archway-reviews` CLI, Config-as-Code and the MCP agent pack.         |
| `apps/admin/`               | Studio, the merchant admin (React, Vite).                             |
| `packages/reviews-widgets/` | Storefront custom elements. Self-contained, no imports from the repo. |
| `extensions/`               | Shopify theme, checkout, customer account and Flow extensions.        |
| `migrations/`               | Forward-only SQL. `migrations/schema.sql` is the PostgreSQL 18 dump.  |
| `test/`                     | Root test suite. Production code never imports from it.               |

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
  a source file from a test; `pnpm test:source-grep-ratchet` fails on it.
- **Studio screens.** Update [DESIGN.md](DESIGN.md) when you change a Studio screen.
- **No real data.** Fixtures use `example.com` addresses and made-up names. Never commit customer
  data, credentials or a filled-in `.env`.

## Pull requests

- Keep one change per pull request. Small pull requests get reviewed faster.
- Title: `type(scope): subject`, for example `fix(api): reject empty review bodies`. Types are
  `feat`, `fix`, `docs`, `refactor`, `test`, `perf`, `build`, `ci` and `chore`.
- Sign off every commit (`git commit -s`) to certify the
  [Developer Certificate of Origin](https://developercertificate.org/).
- Say why the change is needed, what it changes, and how you checked it. The template asks for
  each.
- Add a line under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for anything a user or operator
  would notice.
- Report security problems privately, as [SECURITY.md](SECURITY.md) describes, not in a pull
  request or issue.

By contributing you agree that your contribution is licensed under the
[Apache License 2.0](LICENSE).
