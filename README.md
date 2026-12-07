# archway-reviews

Archway reviews app: Judge.me and Okendo-class product reviews, built to Shopify's app contract

## Status

This repository holds unit R1 of the design: the review store and moderation core. It has no
OAuth, webhooks, host adapters, widgets or sending yet. The layers are `src/domain` (pure rules and
state-machine tables), `src/store` (SQL), `src/service` (the core that joins them) and `src/api`
(the public read handler). `pnpm boundaries:check` enforces the direction of imports.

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
