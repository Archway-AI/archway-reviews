# Contributing to Archway Reviews

Contributions are welcome under the [Apache License 2.0](LICENSE).

## Prerequisites

- Node.js `>= 24.11.0` (see `.node-version`)
- pnpm `10.x` (pinned in `package.json`)
- PostgreSQL 18 (required for full database integration tests; not needed for static checks or Studio tests)
- Rust `1.95.0` with `wasm32-unknown-unknown` (only if you modify `tools/reviews-jpeg` or `tools/reviews-ratings`)

## Development workflow

1. Install dependencies with scripts disabled:

```sh
pnpm install --frozen-lockfile --ignore-scripts
```

2. Run static checks and Studio unit tests before opening a pull request:

```sh
pnpm typecheck
pnpm lint
pnpm boundaries:check
pnpm db:contracts:check
pnpm verify:bare-metal
pnpm build:admin && pnpm verify:admin-build
pnpm test:source-grep-ratchet
pnpm test:admin
```

3. Run database tests against a disposable PostgreSQL 18 instance when touching `src/store`, `src/service`, `src/api`, or `migrations/`:

```sh
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test
```

## Architecture rules

- Keep layer boundaries strict (`domain <- store <- service <- api`). `src/domain` may import only `node:crypto`.
- Never edit frozen migrations (`0001` through `0069`). Add new forward-only numbered migrations with `SET LOCAL lock_timeout` and `ENABLE + FORCE ROW LEVEL SECURITY`, and keep `migrations/schema.sql` and `scripts/grant-app-role.sql` in sync.
- Keep merchant-facing copy and moderation workflows rating-neutral per FTC 16 CFR 465.
- Write behavioral tests rather than reading implementation source files from tests (`pnpm test:source-grep-ratchet`).
- Update `DESIGN.md` in the same pull request when changing Studio screens.

## Pull requests

- Keep pull requests focused on one change.
- Explain why the change is needed and list the exact verification commands you ran.
- Never commit `.env` files, credentials, real customer data, or private client identifiers.
