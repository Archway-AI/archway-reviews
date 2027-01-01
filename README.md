# Archway Reviews

[![CI](https://github.com/Archway-AI/archway-reviews/actions/workflows/ci.yml/badge.svg)](https://github.com/Archway-AI/archway-reviews/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![PostgreSQL 18+](https://img.shields.io/badge/PostgreSQL-18%2B-336791.svg)](docs/database.md)

Self-hosted product reviews, verified-buyer collection, and Checkout CRO social proof for Shopify Plus and Archway Commerce. Licensed under Apache-2.0.

![Archway Reviews storefront widgets showcase](docs/assets/widgets-showcase.png)

## Why Archway Reviews

Yotpo, Judge.me, and Okendo lock review history, moderation queues, and checkout social proof behind proprietary SaaS contracts and heavy third-party storefront scripts. Archway Reviews puts the full stack in your own PostgreSQL 18 database and Node 24 runtime.

- **Under 25 KB gzipped widgets.** Storefront Shadow-DOM Web Components (`packages/reviews-widgets`) render product reviews, star summaries, Q&A, and XSS-safe Product JSON-LD with zero framework runtime.
- **Checkout CRO with holdout lift.** Signed `CHECKOUTBLOCKS1` endpoints serve rating banners, trust grids, and product-matched quote cards with sticky variant bucketing and Bayesian lift reporting.
- **Direct vendor importers.** Built-in CSV and XML parsers migrate history from Judge.me, Yotpo, Okendo, Stamped, Loox, and PowerReviews while holding back previously rejected or hidden rows under FTC 16 CFR 465 rules.
- **Rating-blind moderation and auditability.** Moderators review pending submissions without star ratings, and every policy revision, erasure tombstone, and config apply is recorded in PostgreSQL.
- **Forced PostgreSQL 18 RLS.** Every tenant-scoped table enforces `ENABLE + FORCE ROW LEVEL SECURITY` under the least-privilege `reviews_app` role (`NOSUPERUSER NOBYPASSRLS`) via transaction-local `app.workspace_id`.
- **Governed Config-as-Code and MCP.** Manage profiles (`archway.reviews.config.v1`) with deterministic `plan`, `diff`, and `apply` workflows over HTTP, CLI, or MCP.

## Architecture

```mermaid
flowchart LR
  Storefront["Storefront and Checkout (<25 KB gzipped Shadow-DOM + Shopify UI)"] -->|Public reads and submissions| API["Reviews API (Node 24, :3000)"]
  Studio["Reviews Studio (React 19 BFF, :4421)"] -->|Admin and Config-as-Code| API
  Hosts["Shopify Plus and Archway Commerce"] -->|Webhooks and signed checkout render| API
  API -->|app.workspace_id + FORCE RLS| PG["PostgreSQL 18 (reviews_app role)"]
  API -->|Background maintenance| Worker["Outbox, Requests, Feeds and Sync"]
  Worker --> PG
  Worker -->|Mail, SMS, Media, Feeds| Providers["Resend, SES, Klaviyo, Twilio, R2, XML Feeds"]
```

## Preview widgets offline

Open [`examples/widgets-showcase.html`](examples/widgets-showcase.html) directly in a browser with no build step, network connection, or server. The page inlines the Shadow-DOM widget bundle and sample data so you can inspect light and dark themes, filters, Q&A, and star summaries immediately.

## 60-second quickstart

Requires Docker with Compose v2 (or Node 24.11+, pnpm 10.x, and PostgreSQL 18 for native runs).

1. Clone the repository.

```sh
git clone https://github.com/Archway-AI/archway-reviews.git
cd archway-reviews
```

2. Generate a local `.env` with strong random secrets (`umask 077`, mode `0600`).

```sh
./scripts/quickstart.sh
```

3. Start PostgreSQL 18 (`:5442`), migrations, least-privilege `reviews_app` grants, API (`:3000`), and Studio (`:4421`).

```sh
docker compose up -d --build --wait
```

4. Run the one-command live local demo against the running API (`:3000`) and PostgreSQL 18 (`:5442`). It provisions or reuses a local demo tenant (`demo-local.example.com`), submits a review over HTTP, reads it back, and prints copy-paste `curl` commands with zero external credentials.

```sh
./scripts/demo-live.sh
```

You can also probe individual endpoints with `curl`:

```sh
# Liveness and PostgreSQL 18 readiness
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz

# Public Config-as-Code JSON Schema (archway.reviews.config.v1)
curl -fsS http://127.0.0.1:3000/v1/config/schema.json | head -c 200

# Using the public key printed by ./scripts/demo-live.sh, submit and read product reviews
PUBLIC_KEY="pk_demo_local_reviews_v1"
curl -fsS -X POST "http://127.0.0.1:3000/v1/${PUBLIC_KEY}/reviews" \
  -H "content-type: application/json" \
  -d '{"productId":"prod-001","rating":5,"title":"Great fit","body":"Arrived fast and holds up well.","authorDisplayName":"Alex"}'

curl -fsS "http://127.0.0.1:3000/v1/${PUBLIC_KEY}/products/prod-001/reviews"
```

Open Reviews Studio at `http://localhost:4421`.

### Sample mode and live local tenants

Docker Compose starts Reviews Studio in interactive sample mode by default because `REVIEWS_API_URL` is unset. In sample mode, Studio serves an in-memory sample store (`pk_sample_fieldwork`) and does not read from or write to your local PostgreSQL instance. The Reviews API at `http://127.0.0.1:3000` is connected to PostgreSQL 18 (`:5442`) immediately.

Run `./scripts/demo-live.sh` to exercise a real live end-to-end API and PostgreSQL 18 flow in one command without configuring Studio OIDC or Shopify auth. For a larger synthetic smoke run against the migrated database (150 imported reviews, Checkout CRO holdout lift, and XML syndication feeds), run `DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm pilot:smoke`.

Studio remains in sample mode until you point it at a loopback or HTTPS API origin alongside Console OIDC (`CONSOLE_OIDC_ISSUER`, `CONSOLE_OIDC_CLIENT_ID`, `CONSOLE_OIDC_AUDIENCE`) or Shopify session auth (`SHOPIFY_API_KEY`):

```sh
REVIEWS_API_URL=http://127.0.0.1:3000 PORT=4421 pnpm start:admin
```

### Run natively with Node 24

After `./scripts/quickstart.sh` and starting PostgreSQL 18 (`docker compose up -d postgres db-role`):

```sh
pnpm install --frozen-lockfile --ignore-scripts
set -a && . ./.env && set +a
DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm migrate
docker compose run --rm db-grants   # or: psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/grant-app-role.sql
pnpm start
```

`pnpm start` passes `--env-file-if-exists=.env` to Node 24 so local `.env` configuration loads automatically.

## Workspace layout

- `src/domain`: pure domain core (zero database or HTTP imports)
- `src/store`: PostgreSQL 18 queries, migrations runner, and `app.workspace_id` RLS binders
- `src/service`: review lifecycle, moderation, importers, Checkout CRO, requests, feeds, and worker
- `src/api` and `src/runtime`: HTTP router, auth, rate limiting, and cluster server
- `apps/admin`: Archway Reviews Studio (standalone and Shopify-embedded UI)
- `packages/reviews-widgets`: `<25 KB` gzipped Shadow-DOM storefront widgets and SSR renderers
- `extensions/`: Shopify Theme App, Checkout UI, and Customer Account UI extensions
- `migrations/`: forward-only PostgreSQL 18 migrations (`0001`..`0070`) and `schema.sql`
- `examples/`: `merchant-pilot.reviews-profile.json`, `policy.json`, and `widgets-showcase.html`

## Verification and testing

Run static checks and Studio tests without PostgreSQL:

```sh
pnpm typecheck
pnpm lint
pnpm boundaries:check
pnpm db:contracts:check
pnpm verify:bare-metal
pnpm build:admin && pnpm verify:admin-build
pnpm test:admin
```

Run the full PostgreSQL 18 integration suite against a disposable PostgreSQL 18 instance:

```sh
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test
```

Run the end-to-end pilot smoke harness against a migrated local database:

```sh
DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm pilot:smoke
```

## Load and resilience test

`pnpm loadtest --database-url=postgres://<superuser>@<host>:<port>/postgres` runs four suites against a throwaway database on a disposable PostgreSQL 18 server: a mixed-traffic soak, tenant isolation and race checks, black-box security checks, and production boot and shutdown checks.

Each run creates and drops its own database and login role (member of `reviews_app`). Pass `--suites=1,2,3` to skip the network-dependent `pnpm audit` check in Suite 4, `--mode=quick` for a 10-second soak (45 to 50 seconds total on an 8-CPU host), and `--json-out=<path>` for full metrics. Never point `pnpm loadtest` at a server that holds real data.

## Open operational gaps

- The public read limit (`PUBLIC_READ_RATE_LIMIT_PER_MINUTE`, default 600 per client IP) lives in memory in the single process or the cluster primary. Two hosts behind one load balancer each allow the full limit, and a restart resets the counts. Keep a limit at the edge as well when running more than one host.
- A moderation alert is recorded by the background worker, so it lags by up to `WORKER_INTERVAL_MS` plus tick time, multiplied by the number of 100-tenant pages (at most 200 alerts recorded and 20 webhook deliveries sent per tenant per tick). Changing `decision_sla_hours` applies only to reviews that have not yet alerted.
- `erasure_tombstone` stores three items for an erased review: its review ID, the keyed hash of its import key, and each vendor reference as raw vendor source and source ID. Because vendor source IDs are not hashed, keep the table on the privacy counsel list.
- Never remove a key ID from `KEYRING_JSON`. Erased imports match under the key that hashed them.
- A helpfulness vote does not purge the CDN. A cached product page shows vote counts up to 5 minutes old; the vote response itself returns the fresh counts.
- A shopper is told apart by a keyed hash of client address and user agent under the current key ID. After a key rotation each shopper can vote and report once more.
- The all-reviews feed (`GET /v1/:publicKey/reviews`) has no `q` search. Across a whole shop a rare word costs about 240 ms per 30,000 reviews, so search runs on product pages only.

## Documentation and design

- [Database architecture and PG18 RLS](docs/database.md)
- [Pilot cutover runbook](docs/pilot-cutover-runbook.md)
- [Studio design rules](DESIGN.md)
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md)

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution details.
