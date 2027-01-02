# Archway Reviews

[![CI](https://github.com/Archway-AI/archway-reviews/actions/workflows/ci.yml/badge.svg)](https://github.com/Archway-AI/archway-reviews/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![PostgreSQL 16-18](https://img.shields.io/badge/PostgreSQL-16--18-336791.svg)](docs/database.md)
[![Storefront script 24.5 kB gzip](https://img.shields.io/badge/storefront_script-24.5_kB_gzip-brightgreen.svg)](docs/benchmarks.md#storefront-bundle-size)

Apache-2.0 product reviews, Q&A and verified-buyer badges for Shopify and headless stores, with
config as code and MCP, in your own PostgreSQL. It runs on its own or as part of the Archway Estate.

Archway Reviews is not a drop-in replacement for every feature of Yotpo, Judge.me, Okendo or other
hosted reviews apps. Two documents say what it covers today:

- The [migration compatibility matrix](docs/migration-compatibility-matrix.md) lists, field by
  field and app by app, what an import keeps, what waits for your confirmation and what does not
  transfer.
- The [parity checklist](docs/reviews-parity.md) lists the merchant tasks of a switch and marks
  each one as candidate, partial, open or external.

<p>
  <img src="docs/assets/storefront-light.png" width="49%" alt="The archway-reviews widget on a demo product page: a 3.9 star summary from 10 reviews, rating filters, skin type and age breakdowns, a photo and video strip, a Verified Buyer review and an AI summary with topic chips.">
  <img src="docs/assets/studio-moderation.png" width="49%" alt="The Studio moderation queue with five reviews waiting. Each card shows the author, product, flags and Publish, Reject and Escalate buttons, and no star rating. A note reads: Star ratings stay hidden until you decide.">
</p>

<details>
<summary>The same widget in the Dark preset with the Arabic locale, laid out right to left</summary>

<img src="docs/assets/storefront-dark-rtl.png" alt="The archway-reviews widget in dark colors with Arabic labels. The filters, attribute breakdowns and photo strip are mirrored right to left.">

</details>

**Try the widgets in your browser.** Open [`docs/demo/index.html`](docs/demo/index.html). It needs
no install, no server and no network. It has the four theme presets, all 18 widget locales
including Arabic and Hebrew, a product switcher, the photo lightbox, Q&A, the review form, and HTML
and React snippets to copy. [`pages-demo.yml`](.github/workflows/pages-demo.yml) publishes the same
folder to GitHub Pages.

**Contents.** [Try it with no database](#try-it-in-five-seconds-with-no-database) ·
[Run it locally](#run-it-locally-with-one-command) · [Why teams switch](#why-teams-switch) ·
[Storefront embeds](#add-reviews-to-a-storefront) · [API](#api) ·
[Config as code and MCP](#config-as-code-and-mcp) ·
[Standalone, Shopify or Archway Estate](#standalone-shopify-or-archway-estate) ·
[Local development](CONTRIBUTING.md#run-without-docker) · [Shopify setup](#shopify-app-setup) ·
[CI and Partner-store acceptance](#what-ci-proves-and-what-needs-a-shopify-partner-store) ·
[Open gaps](#open-operational-gaps) · [All documentation](docs/README.md)

## Try it in five seconds with no database

Point the preview at an export from Yotpo, Judge.me, Okendo, Loox, Junip, Klaviyo Reviews,
REVIEWS.io, Trustpilot or PowerReviews. It reads the file offline and writes nothing.

```sh
pnpm install
pnpm migrate:preview examples/sample-judgeme.csv
```

```text
Archway Reviews migration preview (offline, nothing was written)

  File                    sample-judgeme.csv
  Format                  Judge.me (judgeme, detected from the header)

  CSV rows                10
  Ready to import         10 (9 marked published, 1 held back)
  Held (manual review)    1

  Verified buyer claims   9
  Photos found            5
  Merchant replies        4 (4 public, 0 held back)
```

The output above is shortened. The full report also has the star breakdown, videos, custom
attributes and the lines it could not map. Check those numbers before you import into a store.
[The migration guide](docs/migration-guide.md) walks through a low-downtime switch from Yotpo,
Judge.me or Okendo. It covers exports, order backfill, photos, Q&A, rating reconciliation and the
theme block swap.

## Run it locally with one command

You need Docker with Compose 2.24 or later, Node.js 24.11 or later and pnpm 10. You do not need a
Shopify store.

```sh
git clone https://github.com/Archway-AI/archway-reviews.git
cd archway-reviews
pnpm quickstart
```

`pnpm quickstart` runs `scripts/quickstart.mjs`. It does four things in order:

1. It writes `.env`, `.env.api` and `apps/admin/.env` with random secrets (`scripts/init-env.mjs`).
2. It runs `docker compose up -d --build --wait`. Compose starts `postgres`, a one-shot `migrate`
   job, the API on `127.0.0.1:3000` and Studio on `127.0.0.1:4420`.
3. It creates a store named `demo` with sample reviews.
4. It writes the store's UUID to `STUDIO_DEFAULT_TENANT_ID` in `apps/admin/.env` and restarts
   Studio.

By default it prints <http://localhost:3000/readyz>, <http://localhost:4420>, the store UUID and
its public widget key. It never prints a secret. Sign in to Studio with the `STUDIO_ADMIN_PASSWORD`
value from `apps/admin/.env`. Set `PORT` and `STUDIO_PORT` in `.env` to change the API and Studio
ports. Shell variables take precedence.

- Pass `--pull` to pull prebuilt GHCR images (`compose.prod.yaml`) instead of building from source
  once a release is published.
- Pass `--dry-run` to print the steps and change nothing.
- Run it again at any time. It keeps the existing settings files and their secrets.
- `pnpm init:env --rotate-studio-password` replaces only the Studio sign-in secrets.

> [!WARNING]
> Do not pass `--force` on a stack that has data. New secrets cannot open the existing `postgres`
> volume or the secrets sealed under the old keyring key. `--force` refuses unless you also pass
> `--confirm-reset-secrets`, and it still refuses while the database volume exists.

For production deployment templates (single-host Caddy automatic HTTPS, Fly.io, Render and
Railway), see [deploy/README.md](deploy/README.md). The [cutover runbook](docs/pilot-cutover-runbook.md)
covers database roles, TLS, secrets, backups and rollback.

## Why teams switch

| What you get                             | How it works                                                                                                                                                                                                                                                                                        | Evidence                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Apache-2.0, $0 per order                 | You self-host it. You pay for your own servers and providers, and nothing per order.                                                                                                                                                                                                                | [LICENSE](LICENSE)                                                            |
| Your data in your PostgreSQL             | Reviews, media metadata and moderation history are rows in your database. 104 of 105 tables use `FORCE ROW LEVEL SECURITY` under a `NOSUPERUSER NOBYPASSRLS` app role. The exception is the `tenant` registry.                                                                                      | [Contract gate](docs/benchmarks.md#row-level-security-contract-gate)          |
| A 24.5 kB gzip storefront script         | Custom elements in Shadow DOM, so theme CSS cannot break them. Review forms load on first use (13.3 kB gzip).                                                                                                                                                                                       | [Bundle size](docs/benchmarks.md#storefront-bundle-size)                      |
| One SQL statement per warm product page  | A warm, unfiltered product page is one call to `fetch_product_page_bundle`.                                                                                                                                                                                                                         | [Test](docs/benchmarks.md#one-sql-statement-per-warm-unfiltered-product-page) |
| Rating-blind moderation (FTC 16 CFR 465) | The moderation queue hides the star rating. Request templates and incentives never depend on it. Closed vetted FTC disclosure preset catalogs (`INCENTIVE_DISCLOSURE_PRESETS`, `SAMPLING_DISCLOSURE_PRESETS`) replace free-text disclosures. A copy guard checks merchant templates in 7 languages. | [Parity checklist](docs/reviews-parity.md)                                    |
| Migration from 9 apps                    | CSV imports from Yotpo, Judge.me, Okendo, Loox, Junip, Klaviyo Reviews, REVIEWS.io, Trustpilot and PowerReviews. A later overlapping export opens a reconciliation item and never changes the live review.                                                                                          | [Compatibility matrix](docs/migration-compatibility-matrix.md)                |
| Config as code and 42 MCP tools          | One JSON document holds a store's settings. Export, diff, validate and apply it from the CLI or from an agent.                                                                                                                                                                                      | [Config as code](#config-as-code-and-mcp)                                     |
| Standalone, Shopify or Archway Estate    | Password or OIDC sign-in on its own. Managed install inside Shopify Admin. Archway Console sign-in, config and MCP alongside other Archway apps.                                                                                                                                                    | [Interoperability](#standalone-shopify-or-archway-estate)                     |

These controls support your compliance work. The software does not make a store compliant by
itself, and merchants remain responsible for their own copy. Yotpo, Judge.me and Okendo are hosted,
proprietary services with plan-based pricing. We have not checked their features against paid
accounts, so confirm any comparison with each vendor.

## Architecture

```mermaid
flowchart LR
  shopper["Shopper browser"] --> widgets["Storefront widgets (<25 kB gzip Shadow DOM)"]
  theme["Shopify theme app extension"] --> widgets
  widgets -->|"/v1/:publicKey/*"| api
  checkout["Shopify checkout UI extension"] -->|"checkout blocks"| api
  shopify["Shopify webhooks and OAuth"] -->|"/v1/webhooks/shopify"| api
  studio["Studio (apps/admin)"] -->|"/api/* proxy"| api
  cli["CLI and MCP (archway-reviews)"] -->|"/v1/config/*, /v1/mcp"| api
  subgraph server["API process (src/runtime/server.ts)"]
    api["HTTP API"]
    worker["Background worker"]
  end
  api --> db[("PostgreSQL with FORCE RLS")]
  worker --> db
  api --> media[("Media storage: local disk or S3")]
  worker --> providers["Mail and SMS providers"]
```

The API is `src/`, Studio is `apps/admin/`, the widgets are `packages/reviews-widgets/` and the
Shopify extensions are `extensions/`. Imports point one way: `domain <- store <- service <- api`.
`pnpm boundaries:check` enforces it.

## Add reviews to a storefront

### Shopify theme blocks

Deploy `extensions/theme-app-extension` with the Shopify CLI. In the theme editor, turn on the
**Archway Reviews Core** app embed. A managed install writes the public key to a shop metafield,
so the merchant does not paste it. Then add these blocks:

| Block                        | Element                      |
| ---------------------------- | ---------------------------- |
| Archway Product Reviews      | `<archway-reviews>`          |
| Archway Star Rating          | `<archway-star-badge>`       |
| Archway Reviews Carousel     | `<archway-reviews-carousel>` |
| Archway Photo Gallery        | `<archway-ugc-gallery>`      |
| Archway All Reviews          | `<archway-all-reviews>`      |
| Archway Floating Reviews Tab | `<archway-floating-tab>`     |

### Plain HTML

Run `pnpm build:widgets`, then serve `packages/reviews-widgets/dist/archway-reviews.js` and
`archway-reviews-forms.js` from your own origin. The script loads the forms file on the first click
that needs a form.

```html
<script>
  window.ArchwayReviewsConfig = {
    publicKey: "pk_your_public_key",
    apiOrigin: "https://reviews.example.com",
  };
</script>
<script src="/assets/archway-reviews.js" defer></script>

<archway-star-badge product-id="8101" show-count="true"></archway-star-badge>
<archway-reviews product-id="8101" page-size="10"></archway-reviews>
```

Each element also accepts `public-key`, `api-origin`, `theme` (`light`, `dark` or `auto`),
`star-style` and `locale`. `packages/reviews-widgets/types/archway-reviews.d.ts` lists every
attribute.

### React, Hydrogen and Next.js

`@archwayai/reviews-widgets` is not on npm yet, so depend on it by workspace path. `./elements`
defines the custom elements. `./react` adds their attributes to the React 19 `JSX` types. For
Preact, Solid or React 18, use `./jsx`.

```tsx
"use client";

import { useEffect } from "react";
import type {} from "@archwayai/reviews-widgets/react";

export function ProductReviews({ productId }: { productId: string }) {
  useEffect(() => {
    void import("@archwayai/reviews-widgets/elements").then(
      ({ ArchwayElement, defineArchwayElements }) => {
        ArchwayElement.defaults = {
          publicKey: "pk_your_public_key",
          apiOrigin: "https://reviews.example.com",
        };
        defineArchwayElements();
      },
    );
  }, []);

  return <archway-reviews product-id={productId} />;
}
```

The server renders an empty `<archway-reviews>` tag, and the browser upgrades it after the module
loads. The dynamic `import()` keeps element code out of the server bundle. In the Next.js App
Router, the `"use client"` line makes the file a Client Component. Hydrogen and other React
frameworks ignore that line.

## API

The HTTP API listens on port 3000. Its route groups are listed below.

- `/v1/:publicKey/*` (with `/v1/public/:publicKey/*` accepted as an alias) for storefront reads and
  review collection. The key is public.
- `/v1/admin/*` for Studio and server-to-server admin calls, signed with HMAC, an OIDC token or a
  Shopify session token.
- `/v1/config/*` for config as code, and `/v1/mcp` for MCP over HTTP.
- `/v1/webhooks/shopify` and `/v1/auth/shopify/*` for Shopify.
- `/v1/openapi.json` for the OpenAPI 3.1 document, `/docs` for the self-contained interactive
  explorer in non-production, and `/healthz` and `/readyz` for health checks.

The checked-in OpenAPI 3.1 specification lives at [schemas/openapi.v1.json](schemas/openapi.v1.json)
and is generated deterministically by `pnpm openapi:generate` (`pnpm openapi:check` verifies it in
CI).

## Config as code and MCP

`archway.reviews.config.v1` holds a store's settings in one JSON document
([schema](schemas/reviews-config.v1.schema.json)). It has 10 resources (`host`, `publish_policy`,
`request_policy`, `widgets`, `checkout_cro`, `incentive_program`, `product_review_groups`,
`outbound_webhooks`, `retail_syndication_targets` and `ecosystem_integrations`).

```sh
pnpm cli config validate agent-pack/reviews/config.example.json --json
```

That command needs no server. The CLI includes these commands.

| Command                                             | What it does                                                                                       |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `config schema`, `config export`, `config validate` | Print the schema, read a store's config, check a file.                                             |
| `config diff`, `config drift`, `config apply`       | Compare a file with a store, then apply it with a plan hash.                                       |
| `doctor`                                            | Check API health, readiness, OpenAPI, MCP manifest and optional admin auth.                        |
| `migrate preview`, `migrate import`                 | Preview a vendor CSV offline, or run a chunked idempotent import into a store.                     |
| `permissions audit`, `pack verify`                  | Check an agent's permissions and the MCP agent pack.                                               |
| `tenant create`                                     | Create a store (add `--seed-demo` for sample reviews).                                             |
| `mcp`                                               | Run a stdio MCP server. Queries and proxies the remote `/v1/mcp` server when `REVIEWS_URL` is set. |

For incentives, `config.v1` uses canonical `disclosure_text` in `incentive_program`. The admin HTTP
and MCP APIs also accept `disclosurePresetId` to generate the wording from the reward settings.

From a local clone, run `node src/cli/reviews-cli-main.ts mcp` or `pnpm cli mcp` to start stdio MCP.
Standalone HMAC stdio MCP signs as `agent` (`mcp-agent`) by default, so person-only tools stay
refused unless `REVIEWS_ADMIN_ACTOR_KIND=person` and `REVIEWS_ADMIN_ROLE` (`lead` or `moderator`)
are both set.

`/v1/mcp` serves 42 MCP tools over HTTP, every tool with a strict JSON Schema `inputSchema`. 26 are
read-only, and 19 refuse any caller that is not a person. When `REVIEWS_URL` is set,
`archway-reviews mcp` queries and proxies the remote server's tools over stdio using
`REVIEWS_ADMIN_TOKEN` (Bearer) or standalone HMAC (`REVIEWS_TENANT_ID` and
`REVIEWS_ADMIN_HMAC_SECRET`). Without `REVIEWS_URL`, stdio serves the 4 offline config tools.
[agent-pack/AGENTS.md](agent-pack/AGENTS.md) tells an agent how to use them. Custom review
questions and reply templates are not part of `config.v1`. Manage them in Studio.

## Standalone, Shopify or Archway Estate

Archway Reviews runs the same code in all three modes.

- **Standalone.** Studio signs one admin in with `STUDIO_ADMIN_PASSWORD`, or people sign in through
  any OAuth 2.1 or OIDC issuer (`CONSOLE_OIDC_*`). `BILLING_MODE=disabled` turns every feature on.
  Any storefront can use the widgets.
- **Shopify.** A managed install uses token exchange, and Studio opens inside Shopify Admin with
  App Bridge. Inside Shopify, Studio draws no Archway frame. `BILLING_MODE=shopify` gates paid
  features by app subscription.
- **Archway Estate.** [console-app.manifest.json](console-app.manifest.json) registers the app with
  Archway Console. Console signs people in with OIDC and maps its roles to Reviews roles. The
  manifest points Console at `/v1/config` and `/v1/mcp`, and pairs Reviews with Commerce, Convert
  and Campaigns. The host can be Shopify or Archway Commerce.

The `config.v1` document and the MCP tools are the same in every mode.

## Self-hosting options

- **Media storage.** Set `MEDIA_STORAGE_DIR` to a directory, or set `MEDIA_S3_*` for S3-compatible
  storage such as S3 or R2. You cannot set both.
- **Privacy requests.** A Shopify `customers/data_request` export is kept for 30 days. Leads
  download it in Studio under **Settings -> Privacy requests**. `customers/redact` and
  `shop/redact` erase it along with the customer or shop data.
- **Historical orders.** On Shopify, `POST /v1/admin/orders/backfill` turns past orders into
  purchase evidence for the verified badge.

| Area          | Included                                                                   | You provide                                               |
| ------------- | -------------------------------------------------------------------------- | --------------------------------------------------------- |
| Data          | Reviews, media metadata and history, isolated per tenant                   | PostgreSQL 16 or later, with backups                      |
| Email and SMS | Resend, Postmark, SMTP, Amazon SES, Klaviyo events and Twilio adapters     | A provider account and a sending domain                   |
| Media         | JPEG checks, local disk or S3-compatible storage, Cloudflare Stream or Mux | A disk volume or a bucket, and optionally a video service |
| AI            | Review summaries and reply drafts                                          | An Anthropic or OpenAI API key (optional)                 |
| Syndication   | Google product review feeds, Shopify metafields, CDN purge                 | Your Merchant Center and CDN accounts                     |

## Shopify app setup

1. Create an app in the Shopify Partner Dashboard. Put its client ID and secret in
   `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`. Generate your app manifest with
   `pnpm shopify:init --client-id YOUR_ID --url https://reviews.example.com` (pass `--dry-run`
   to preview first, and `--read-all-orders` for orders older than 60 days), then deploy the
   extensions with the Shopify CLI.
2. Serve both services on one HTTPS origin. Send `/v1/*` and `/mcp/manifest` to the API on port 3000
   and `/` to Studio on port 4420. Set `TRUST_PROXY_HOPS` on the API and `STUDIO_TRUST_PROXY=true`
   on Studio.
3. Request protected customer data access in the Partner Dashboard. Review requests need the
   buyer's name and email, so a live store cannot install the app without Level 2 access.
4. The core scopes are `read_orders`, `read_customers`, `read_fulfillments`, `write_products` and
   `write_discounts`. `read_orders` reaches back 60 days. For older orders, also request
   `read_all_orders`, which Shopify must approve.
5. Set `SHOPIFY_API_KEY` on Studio and `SHOPIFY_ADMIN_SESSION_AUTH_ENABLED=true` on the API to open
   Studio inside Shopify Admin.

The checkout block (`purchase.checkout.block.render`) needs Shopify Plus. Shopify documents the
Thank you page and Order status page blocks for the Basic plan or higher.

## Benchmarks and load test

[docs/benchmarks.md](docs/benchmarks.md) lists each measured number with the command that
reproduces it. It covers bundle size, the one-statement product page, the Rust and WebAssembly
kernels, the row level security gate and the size of the test suite (6,701 tests).

`pnpm loadtest --database-url=postgres://<superuser>@<host>:<port>/postgres` runs four suites against
a throwaway database: a mixed-traffic soak, tenant isolation and race checks, black-box security
checks, and production boot and shutdown checks. Pass `--mode=quick` for a 10-second soak. Never
point it at a server that holds real data.

## What CI proves and what needs a Shopify Partner store

CI (`.github/workflows/ci.yml`) runs on every pull request. It checks these things:

- `pnpm db:contracts:check` fails when a new migration has no `SET LOCAL lock_timeout`, when a new
  table lacks `FORCE ROW LEVEL SECURITY` or a comment, or when a `SECURITY DEFINER` function does
  not pin its `search_path`.
- `pnpm migrate` stops when an applied migration file changed, went missing or was renamed.
- A populated database at migration 0070 upgrades through 0080 with its rows unchanged, including
  staged 0077/0080 legacy currency reconciliation guards and staged 0078/0079 issuance minimum-order snapshots.
- Row level security holds on all 104 `FORCE ROW LEVEL SECURITY` tables in a live PostgreSQL 18
  server. The `pg-compat` job applies every migration on PostgreSQL 16 and 17.
- The Compose job starts the stack from an empty database, creates a demo store and signs in to
  Studio in headless Chrome.
- The theme blocks render against Liquid fixtures, and the UI extensions typecheck.

CI never installs the app on a Shopify store. Shopify calls in tests go to a local mock. These 8
items still need a Shopify Partner development store:

1. `shopify app deploy` of `shopify.app.toml` and every extension.
2. A managed install, with token exchange and the expiring offline token, against real Shopify.
3. Order and fulfillment webhook delivery from Shopify.
4. The three privacy compliance webhooks: `customers/data_request`, `customers/redact` and
   `shop/redact`.
5. The app embed and the six theme blocks in a real theme editor.
6. The Thank you page and Order status page blocks in a real checkout.
7. The in-checkout block on a store with Shopify Plus checkout features.
8. Flow triggers and Flow actions inside Shopify Flow.

[The public release checklist](docs/public-release-checklist.md) says what evidence to record for
each item.

## Open operational gaps

- The public read limit (`PUBLIC_READ_RATE_LIMIT_PER_MINUTE`, default 600 per client IP) lives in
  process memory. Two hosts behind one load balancer each allow the full limit, and a restart
  resets the counts. Keep a limit at the edge when you run more than one host.
- The background worker records moderation alerts, so an alert lags by up to `WORKER_INTERVAL_MS`
  plus tick time for each page of 100 tenants. Each tick records at most 200 alerts and sends at
  most 20 webhook deliveries per tenant. A change to `decision_sla_hours` applies only to reviews
  that have not alerted yet.
- `erasure_tombstone` keeps each erased review's ID, the keyed hash of its import key, and its raw
  vendor source and source ID. Vendor source IDs are not hashed, so keep the table on your privacy
  counsel's list.
- Never remove a key ID from `KEYRING_JSON`. Erased imports match under the key that hashed them.
- A helpfulness vote does not purge the CDN. A cached product page shows vote counts up to 5
  minutes old.
- A shopper is told apart by a keyed hash of client address and user agent. After a key rotation,
  each shopper can vote and report once more.
- A `q` search on `GET /v1/:publicKey/reviews` scans the shop's reviews newest first. A rare word
  costs about 240 ms per 30,000 reviews, and the API stops a search after 1.5 seconds.
- A Shopify Flow trigger with no declared reference field, such as a guest review with no Shopify
  customer ID, is recorded as `skipped_missing_fields` and not sent.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, checks and pull request standards.
- [SECURITY.md](SECURITY.md) says how to report a vulnerability privately. Do not open a public
  issue.
- [DESIGN.md](DESIGN.md) holds the Studio design rules. Read it before you change a screen.
- [CHANGELOG.md](CHANGELOG.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
