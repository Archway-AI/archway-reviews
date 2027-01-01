# Archway Reviews

[![CI](https://github.com/Archway-AI/archway-reviews/actions/workflows/ci.yml/badge.svg)](https://github.com/Archway-AI/archway-reviews/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![PostgreSQL 16-18](https://img.shields.io/badge/PostgreSQL-16--18-336791.svg)](docs/database.md)

Own your product reviews — self-hosted Apache-2.0 reviews, Q&A and verified-buyer platform for
Shopify and headless stores, in your own PostgreSQL.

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

Open [`docs/demo/index.html`](docs/demo/index.html) in a browser to try the widgets with sample data.
It needs no install, no server and no network. It has the four theme presets, all 18 widget
locales including Arabic and Hebrew, a product switcher, the photo lightbox, questions and answers,
the review form, and HTML and React snippets to copy.
[`.github/workflows/pages-demo.yml`](.github/workflows/pages-demo.yml) publishes the same folder to
GitHub Pages.

Five things set it apart:

- **Your reviews live in your PostgreSQL.** Reviews, media metadata and moderation history are rows
  in your own database. Every tenant table uses `FORCE ROW LEVEL SECURITY`.
- **Apache-2.0 and self-hosted, with no per-order fee.** You pay for your own servers and
  providers, and nothing per order.
- **A 24.5 kB storefront script in Shadow DOM.** Theme CSS cannot break the widgets. The script is
  24.5 kB gzip ([how it is measured](docs/benchmarks.md#storefront-bundle-size)) and ships in a
  Shopify theme app extension.
- **Rating-blind moderation and technical controls supporting neutral review collection (FTC 16
  CFR 465), with order-backed verified badges.** The moderation queue hides the star rating.
  Default request templates are neutral across 1 to 5 stars, incentive offers never branch on
  rating, and a technical copy guard checks merchant-edited email and SMS templates in 7 languages
  for rating-gated or sentiment-conditioned reward language (merchants remain responsible for
  compliant copy). Reviews of free products carry the disclosure everywhere they render. The
  verified badge comes from a matched order, never from a vendor's claim. These controls support
  your compliance work. The software does not make a store compliant by itself.
- **Config as code and MCP.** Export, diff, validate and apply a store's whole configuration
  (`archway.reviews.config.v1`) from the CLI or from an AI agent over MCP.

It also covers these jobs:

- **Migration from nine apps.** Import review exports from Yotpo, Judge.me, Okendo and six other
  apps. What carries over differs by app and by field. Read the
  [migration compatibility matrix](docs/migration-compatibility-matrix.md) before you migrate.
  Held-back and unknown statuses stay offline until a person publishes them. Historical Shopify
  orders back the verified badge after an order backfill.
- **Checkout CRO.** Rating banners, trust grids and review quotes in Shopify checkout extensions,
  with A/B experiments, holdouts and order attribution. The block inside checkout
  (`purchase.checkout.block.render`) needs Shopify Plus. Shopify documents the Thank you page and
  Order status page blocks for stores on the Basic plan or higher.

Node.js 24 and PostgreSQL 16 or later. CI runs the full test suite on PostgreSQL 18. On 16 and 17 it applies every
migration and runs the migration, grant and rating store tests.

## Preview a migration CSV in five seconds, with no database

Point the preview at an export from Yotpo, Judge.me, Okendo, Loox, Junip, Klaviyo, REVIEWS.io,
Trustpilot or PowerReviews:

```sh
pnpm install
pnpm migrate:preview examples/sample-judgeme.csv
```

The preview reads the file offline and writes nothing. It reports the row count, the star
breakdown, verified-buyer claims, photos, replies, custom attributes and the lines it could not
map. Check those numbers before you import into a store. The
[migration compatibility matrix](docs/migration-compatibility-matrix.md) says what each field
becomes after the import.

## Run it locally without a Shopify store

You need Docker with Compose 2.24 or later, Node.js 24.11 or later and pnpm 10.

### One command

```sh
git clone https://github.com/Archway-AI/archway-reviews.git
cd archway-reviews
node scripts/quickstart.mjs
```

`pnpm quickstart` runs the same script. It does the four manual steps below in order:

1. It writes `.env`, `.env.api` and `apps/admin/.env` with `scripts/init-env.mjs`.
2. It runs `docker compose up -d --build --wait`.
3. It creates a store named `demo` with sample reviews (`--seed-demo`).
4. It writes the store's UUID to `STUDIO_DEFAULT_TENANT_ID` in `apps/admin/.env`, keeps the file
   mode `0600`, and restarts only the `studio` service.

At the end it prints <http://localhost:3000/readyz>, <http://localhost:4420>, the store UUID and
its public widget key. It never prints a secret. Sign in to Studio with the `STUDIO_ADMIN_PASSWORD`
value from `apps/admin/.env`.

- Pass `--dry-run` to print the steps and change nothing.
- Pass `--dir <path>` to run in another checkout.
- Run it again at any time. It keeps the existing settings files and their secrets.

To rotate only the Studio sign-in secrets on a live install, run:

```sh
pnpm init:env --rotate-studio-password
docker compose up -d studio
```

`--rotate-studio-password` writes a timestamped `0600` backup of `apps/admin/.env` and replaces
both `STUDIO_ADMIN_PASSWORD` and `STUDIO_SESSION_SECRET`. The new session secret signs out every
active Studio session. The database passwords, keyring key and `ADMIN_HMAC_SECRET` stay intact.

Do not pass `--force` to change a password on a stack that already has data. Replacing `.env`
generates new database passwords that do not match the existing `postgres` volume and a new keyring
key that cannot read secrets sealed under the old one. Both `pnpm init:env --force` and
`pnpm quickstart --force` refuse on an existing install unless you also pass
`--confirm-reset-secrets`. Before resetting, `quickstart` reads `docker compose config --format json`
to resolve the exact named Docker volume covering `services.postgres` data (honoring an explicit
`PGDATA` path when set, or `/var/lib/postgresql` by default) and refuses if that volume exists,
if PostgreSQL uses a bind mount or anonymous volume, or if Compose cannot identify a single named
volume covering the data directory. Use `--force --confirm-reset-secrets` only on a fresh or wiped
database, for example after `docker compose down --volumes`.

### Four manual steps

1. Clone the repository and write the local settings files.

   ```sh
   git clone https://github.com/Archway-AI/archway-reviews.git
   cd archway-reviews
   pnpm init:env
   ```

   `pnpm init:env` writes three files with random secrets from `node:crypto`: `.env` (database
   passwords, keyring key, signing secrets, `BILLING_MODE=disabled`, `MEDIA_STORAGE_DIR`),
   `.env.api` (`ADMIN_HMAC_SECRET`, `DEFAULT_SENDER_DOMAIN`) and `apps/admin/.env`
   (`STUDIO_ADMIN_PASSWORD`, `STUDIO_SESSION_SECRET` and the same `ADMIN_HMAC_SECRET`). It does
   not print the secrets. When all three files exist, it changes nothing. When only some exist, it
   refuses. Pass `--rotate-studio-password` to replace `STUDIO_ADMIN_PASSWORD` and
   `STUDIO_SESSION_SECRET`, which signs out active Studio sessions and leaves the database
   passwords, keyring key and `ADMIN_HMAC_SECRET` untouched. Pass `--force --confirm-reset-secrets` only on a fresh or
   wiped database. Pass `--dir <path>` to write the files somewhere else.

2. Start the stack.

   ```sh
   docker compose up -d
   ```

   Compose starts `postgres`, a one-shot `migrate` job, the API on `127.0.0.1:3000` and Studio on
   `127.0.0.1:4420`. Check the API with `curl http://localhost:3000/readyz`.

3. Create a store.

   ```sh
   pnpm tenant:create --host commerce --shop demo --seed-demo
   ```

   The command runs `archway-reviews tenant create` inside the `api` container. It prints the new
   store's UUID and its public widget key.

4. Sign in to Studio. In `apps/admin/.env`, set `STUDIO_DEFAULT_TENANT_ID` to the UUID from step 3.
   Run `docker compose up -d` again. Open <http://localhost:4420> and sign in with the
   `STUDIO_ADMIN_PASSWORD` value from `apps/admin/.env`.

To browse Studio without creating a store, add `STUDIO_REVIEWS_API_URL=` (empty) to `.env` and run
`docker compose up -d`. Studio then serves a bundled, read-only sample store.

To try the storefront widgets against your local API, build them and start the playground:

```sh
pnpm install
pnpm build:widgets
pnpm demo:playground --api http://localhost:3000 --public-key <public key> --product <product id>
```

The playground runs at <http://localhost:4430>. It also reads `?api=`, `?pk=` and `?product=` from
the URL. It has theme preset, locale and right-to-left, and product switchers, and shows embed
snippets you can copy. `node examples/playground/build-demo.mjs` exports the playground to
`docs/demo/` as static files.

What to expect from the local stack:

- `.env`, `.env.api` and `apps/admin/.env` hold passwords and keys. `.gitignore` ignores them. Keep
  them out of version control.
- Uploaded review media is written to disk in the `reviews_media` volume, mounted at
  `/var/lib/archway-reviews/media` (`MEDIA_STORAGE_DIR`).
- `BILLING_MODE=disabled` gives every store every feature with no order limit.
- The API and Studio restart unless you stop them. Ports bind to `127.0.0.1` only.
- The API runs with `NODE_ENV=development` because the bundled database has no TLS. Set
  `NODE_ENV` and `APP_BASE_URL` in `.env` to change them. Production needs a TLS database URL and
  HTTPS origins.

## How it compares

Archway Reviews cells describe the code in this repository. Competitor cells summarize what the
vendors commonly state in public material. We have not checked them against paid accounts, and
plans and prices change, so confirm them with each vendor. "Not published" means the vendor
publishes no figure. "Not compared" means we have no reliable public source.

| Area                         | Archway Reviews                                                                                                                                                                                                                                                 | Yotpo                                       | Judge.me                             | Okendo                                      |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------ | ------------------------------------------- |
| License                      | Apache-2.0, self-hosted                                                                                                                                                                                                                                         | Proprietary SaaS                            | Proprietary SaaS                     | Proprietary SaaS                            |
| Pricing                      | $0 per order when self-hosted. You pay for your own servers and providers.                                                                                                                                                                                      | Plan tiers, varies by plan and order volume | Free plan and flat monthly paid plan | Plan tiers, varies by plan and order volume |
| Storefront JS payload        | 24.5 kB gzip storefront script. Review forms load on first use (13.3 kB gzip). [Measured](docs/benchmarks.md#storefront-bundle-size).                                                                                                                           | Not published                               | Not published                        | Not published                               |
| Product page hot path        | One SQL statement per warm, unfiltered product page (`fetch_product_page_bundle`). [Test](docs/benchmarks.md#one-sql-statement-per-warm-unfiltered-product-page).                                                                                               | Not published                               | Not published                        | Not published                               |
| Migration                    | CSV imports from Judge.me, Okendo, Yotpo, PowerReviews, Loox, Junip, Klaviyo Reviews, REVIEWS.io and Trustpilot. Fidelity differs by app and by field. See the [migration compatibility matrix](docs/migration-compatibility-matrix.md).                        | Vendor importers, varies by plan            | Vendor importers                     | Vendor importers, varies by plan            |
| Checkout and post-purchase   | Block inside checkout (`purchase.checkout.block.render`) needs Shopify Plus. Shopify documents the Thank you page (`purchase.thank-you.block.render`) and Order status page (`customer-account.order-status.block.render`) blocks for the Basic plan or higher. | Not compared                                | Not compared                         | Not compared                                |
| Historical orders            | Shopify order backfill turns past orders into purchase evidence and, on request, review requests                                                                                                                                                                | Not compared                                | Not compared                         | Not compared                                |
| FTC 16 CFR 465 support       | Rating-blind moderation and technical controls supporting neutral review collection: the moderation queue, request templates and incentives never see or depend on the star rating. The software does not guarantee legal compliance by itself.                 | Not compared                                | Not compared                         | Not compared                                |
| Video reviews                | Uploaded video served from your own storage with HTTP `206` Range seeking. With Mux or Cloudflare Stream, HLS playback plus a progressive MP4 for browsers without native HLS.                                                                                  | Varies by plan                              | Varies by plan                       | Varies by plan                              |
| Studio sign-in               | Built-in password sign-in, any OAuth 2.1 or OIDC issuer, and Shopify managed install with token exchange                                                                                                                                                        | Vendor accounts, Shopify install            | Vendor accounts, Shopify install     | Vendor accounts, Shopify install            |
| Mail and SMS                 | Resend, Postmark, SMTP, Amazon SES, Klaviyo events with a per-store key, Twilio with per-store credentials                                                                                                                                                      | Varies by plan                              | Varies by plan                       | Varies by plan                              |
| Loyalty and help desk        | Smile.io, LoyaltyLion, Yotpo Loyalty or any webhook for points. Gorgias and Zendesk for ticket routing.                                                                                                                                                         | Varies by plan                              | Varies by plan                       | Varies by plan                              |
| Privacy and tenant isolation | Shopify GDPR webhooks (data request, customer redact, shop redact). PostgreSQL `FORCE ROW LEVEL SECURITY` on every tenant table under a `NOSUPERUSER NOBYPASSRLS` app role.                                                                                     | Hosted by the vendor                        | Hosted by the vendor                 | Hosted by the vendor                        |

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

| Part               | Path                        | What it does                                                                                                                        |
| ------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| API                | `src/`                      | HTTP service on port 3000: public storefront reads, review collection, admin, webhooks, checkout blocks and the background worker.  |
| Studio             | `apps/admin/`               | Merchant admin on port 4420. Runs standalone or embedded in Shopify Admin. Proxies `/api/*` to the API with the person's own token. |
| Storefront widgets | `packages/reviews-widgets/` | Custom elements in Shadow DOM: stars, review lists, carousel, gallery, Q&A, forms. Built into the theme app extension.              |
| Shopify extensions | `extensions/`               | Theme app extension, Checkout UI extension, customer account UI, Flow triggers and Flow actions.                                    |
| CLI and MCP        | `src/cli/`, `agent-pack/`   | `archway-reviews` CLI for config as code, and `archway-reviews mcp`, a stdio MCP server for agents.                                 |
| Database           | `migrations/`               | Forward-only SQL migrations. Every tenant table uses `FORCE ROW LEVEL SECURITY` under a `NOSUPERUSER NOBYPASSRLS` app role.         |

Layers point one way: `domain <- store <- service <- api`. The domain core imports nothing but
`node:crypto`. `pnpm boundaries:check` enforces it. [docs/database.md](docs/database.md) covers the
schema, row level security and supported PostgreSQL versions.

## Add reviews to a storefront

### Shopify theme app extension

Deploy `extensions/theme-app-extension` with the Shopify CLI. In the theme editor, turn on the
**Archway Reviews Core** app embed and set its public key and API origin. Then add these blocks:

| Block                        | File                             | Element                      |
| ---------------------------- | -------------------------------- | ---------------------------- |
| Archway Product Reviews      | `blocks/reviews.liquid`          | `<archway-reviews>`          |
| Archway Star Rating          | `blocks/star-rating.liquid`      | `<archway-star-badge>`       |
| Archway Reviews Carousel     | `blocks/reviews-carousel.liquid` | `<archway-reviews-carousel>` |
| Archway Photo Gallery        | `blocks/ugc-gallery.liquid`      | `<archway-ugc-gallery>`      |
| Archway All Reviews          | `blocks/all-reviews.liquid`      | `<archway-all-reviews>`      |
| Archway Floating Reviews Tab | `blocks/floating-tab.liquid`     | `<archway-floating-tab>`     |

A managed install through Shopify token exchange writes the public key to a shop metafield, so the
merchant does not paste it.

### Plain HTML

Build the script with `pnpm build:widgets` and serve `packages/reviews-widgets/dist/archway-reviews.js`
from your own origin. Keep `archway-reviews-forms.js` next to it. The script loads it on the first
click that needs a form.

```html
<script>
  window.ArchwayReviewsConfig = {
    publicKey: "pk_your_public_key",
    apiOrigin: "https://reviews.example.com",
  };
</script>
<script src="/assets/archway-reviews.js" defer></script>

<archway-star-badge product-id="8101" show-count="true"></archway-star-badge>
<archway-reviews
  product-id="8101"
  product-name="Dewdrop Barrier Serum"
  page-size="10"
></archway-reviews>
<archway-reviews-carousel scope="store" media-only="true"></archway-reviews-carousel>
<archway-ugc-gallery scope="store" columns="4"></archway-ugc-gallery>
```

Each element also accepts `public-key`, `api-origin`, `theme` (`light`, `dark` or `auto`),
`star-style` and `locale` attributes. `packages/reviews-widgets/types/archway-reviews.d.ts` lists
every attribute.

### React and Hydrogen

`@archwayai/reviews-widgets` is a workspace package in this repository. It is not published to npm
yet, so depend on it by path. `./elements` defines the custom elements, and `./react` adds their
attributes to React 19's `JSX` types. Use `./jsx` instead for Preact, Solid or React 18.

```tsx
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

This component is safe to render on the server. The `import type` line is erased at build time,
`./elements` is safe to import in Node without a DOM (`defineArchwayElements()` is a no-op when
`customElements` is absent), and dynamic `import()` inside `useEffect` keeps the element code out
of the server bundle. The server sends the empty `<archway-reviews>` tag, and the browser upgrades
it after the module loads. [`docs/demo/index.html`](docs/demo/index.html) generates the same
snippet with theme tokens.

## Self-hosting options

- **Built-in password sign-in.** Studio signs one admin in with `STUDIO_ADMIN_PASSWORD` (or
  `STUDIO_ADMIN_PASSWORD_HASH`) and a session signed with `STUDIO_SESSION_SECRET`. It calls the
  API as a lead of the store named by `STUDIO_DEFAULT_TENANT_ID`, using the `ADMIN_HMAC_SECRET`
  that the API also holds. See section 2b of [apps/admin/.env.example](apps/admin/.env.example).
- **OIDC sign-in.** Studio signs people in with Authorization Code and PKCE against Archway Console
  or any OAuth 2.1 or OIDC issuer. Set `CONSOLE_OIDC_*` in `apps/admin/.env` and the matching
  settings in `.env.api` ([template](.env.example), section 3).
- **Media storage.** Set `MEDIA_STORAGE_DIR` to an absolute directory, as Compose does with the
  `reviews_media` volume, or set `MEDIA_S3_*` for S3-compatible storage such as S3 or R2. You
  cannot set both. Either one satisfies `NODE_ENV=production`.
- **Billing.** `BILLING_MODE=disabled` gives every store every feature with no order limit and is
  the API default when `SHOPIFY_CLIENT_ID` is unset. Set `BILLING_MODE=shopify` (or configure
  `SHOPIFY_CLIENT_ID`) to gate paid features by Shopify app subscription.
- **Privacy requests.** A Shopify `customers/data_request` is saved for 30 days. Leads can list and
  download JSON exports in Studio under **Settings -> Privacy requests**, or via
  `GET /v1/admin/privacy/data-requests` and `GET /v1/admin/privacy/data-requests/:id`.
  `customers/redact` and `shop/redact` erase matching exports along with customer or shop data.
- **Historical order backfill.** On Shopify, leads can run `evidence_only` or `schedule_requests`
  backfill in Studio under **Settings -> Setup -> Backfill past orders**, or via
  `POST /v1/admin/orders/backfill`.

## Config as code

`archway.reviews.config.v1` holds a store's settings in one JSON document.
`archway-reviews config export`, `validate`, `diff` and `apply` work on it from the CLI, and
`archway-reviews mcp` gives the same operations to an agent. The document has these 10
resources ([schema](schemas/reviews-config.v1.schema.json),
`REVIEWS_CONFIG_RESOURCE_SECTIONS` in `src/domain/config-v1.ts`):

| Resource                     | What it sets                                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `host`                       | Shopify or Archway Commerce, the shop domain, the storefront URL and references to host secrets       |
| `publish_policy`             | Automatic checks, auto-publish rules, custom blocked words, the decision SLA and the deadline in days |
| `request_policy`             | Review request timing, reminders, consent mode, excluded products and the sender                      |
| `widgets`                    | Sort order, page size, badges, photos, rich snippets, metafield sync, theme and locale                |
| `checkout_cro`               | Checkout blocks and their experiments                                                                 |
| `incentive_program`          | The review reward, its value, conditions, expiry and disclosure text                                  |
| `product_review_groups`      | Products that share one set of reviews                                                                |
| `outbound_webhooks`          | Up to 10 signed webhook endpoints and their topics                                                    |
| `retail_syndication_targets` | Walmart, Target, Bazaarvoice, PowerReviews, Google seller ratings and Shop app feeds                  |
| `ecosystem_integrations`     | Up to 5 of Klaviyo, Archway help desk, Gorgias, Zendesk and loyalty                                   |

Custom review questions and team reply templates are not part of `config.v1`. Manage them in
Studio, or through `/v1/admin/custom-questions` and `/v1/admin/reply-templates`.

## Move from another reviews app

[docs/migration-guide.md](docs/migration-guide.md) walks through a low-downtime switch from Yotpo,
Judge.me or Okendo. It covers exports, order backfill, the dry-run preview, photos, Q&A, opt-outs,
rating reconciliation and the theme block swap. The
[migration compatibility matrix](docs/migration-compatibility-matrix.md) lists, field by field,
what each app's export keeps, what needs your confirmation or a separate import, and what does not
transfer. `examples/sample-judgeme.csv`,
`examples/sample-okendo.csv` and `examples/sample-yotpo.csv` are small exports for a fictional
store that you can import locally. [docs/pilot-cutover-runbook.md](docs/pilot-cutover-runbook.md)
covers the database, secrets and rollback for a live store.

## Local development

Prerequisites: Node.js 24.11 or later, pnpm 10, PostgreSQL 16 or later. Do these steps in this
order. [The cutover runbook](docs/pilot-cutover-runbook.md#1-database) uses the same order.

1. Install the packages and copy the settings template.

   ```sh
   pnpm install
   cp .env.example .env.api   # fill in the secrets; delete settings you do not use
   ```

2. As the database owner, create the `reviews_app` role before the first migration. A migration
   grants its lookup functions only to a role that exists.

   ```sql
   create role reviews_app login password :'app_password'
     nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
   ```

3. Run the migrations as the owner.

   ```sh
   DATABASE_URL=postgres://<owner>@localhost:5432/reviews pnpm migrate
   ```

4. As the owner, run `scripts/grant-app-role.sql`. Run it again after every later migration.

   ```sh
   psql postgres://<owner>@localhost:5432/reviews -f scripts/grant-app-role.sql
   ```

5. Set `DATABASE_URL` in `.env.api` to the `reviews_app` role, then start the API and Studio.
   `pnpm start` runs `src/runtime/server.ts`. The command below runs the same file with
   `.env.api` loaded.

   ```sh
   node --env-file=.env.api src/runtime/server.ts                               # API on :3000
   pnpm build:admin && REVIEWS_API_URL=http://localhost:3000 pnpm start:admin   # Studio on :4420
   ```

The API refuses a superuser or `BYPASSRLS` role in production. `src/runtime/config.ts` names the
first invalid setting at startup.

Pure domain and unit tests (`pnpm vitest run test/domain/...`) run without PostgreSQL. Integration
tests start a throwaway server from local PostgreSQL binaries (`postgresql@18`, `@17` or `@16`, or
`PG_BIN`), or use `TEST_DATABASE_URL`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full check
list.

Try the CLI without a server:

```sh
pnpm cli config validate agent-pack/reviews/config.example.json --json
```

## Shopify app setup

1. Create an app in the Shopify Partner Dashboard and copy its client ID and secret into
   `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`. Fill in [shopify.app.toml](shopify.app.toml)
   and deploy the extensions with the Shopify CLI.
2. Serve both services on one HTTPS origin behind a reverse proxy: `/v1/*` to the API (port 3000)
   and `/` to Studio (port 4420). OAuth callbacks and webhooks land on `/v1/auth/shopify/*` and
   `/v1/webhooks/shopify`. Set `TRUST_PROXY_HOPS` on the API and `STUDIO_TRUST_PROXY=true` on Studio.
3. Request protected customer data access in the Partner Dashboard. Review requests need the
   buyer's name and email, so the app needs Level 2 access before it can install on a live store.
4. The default scopes include `read_orders`, which reaches back 60 days. To request reviews for or
   attribute older orders, also request `read_all_orders`, which Shopify must approve.
5. Set `SHOPIFY_API_KEY` on Studio to open it embedded in Shopify Admin with App Bridge. Set
   `SHOPIFY_ADMIN_SESSION_AUTH_ENABLED=true` on the API to accept App Bridge session tokens.

[docs/pilot-cutover-runbook.md](docs/pilot-cutover-runbook.md) walks through moving a live store,
starting from [examples/northwind-goods.reviews-profile.json](examples/northwind-goods.reviews-profile.json).

## What you run yourself

| Area          | Included                                                                              | You provide                                                     |
| ------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Data          | Reviews, media metadata and history in your PostgreSQL, isolated per tenant           | PostgreSQL 16+ with backups                                     |
| Email and SMS | Resend, Postmark, SMTP, Amazon SES, Klaviyo events and Twilio adapters; capture mode  | A provider account and a sending domain                         |
| Media         | JPEG checks, local disk or S3-compatible storage, Cloudflare Stream or Mux for video  | A disk volume or a bucket (S3, R2 or similar), optionally video |
| AI            | Review summaries and reply drafts                                                     | An Anthropic or OpenAI API key (optional)                       |
| Syndication   | Google product review feeds, Shopify metafields, CDN purge                            | Your Merchant Center and CDN accounts                           |
| Plans         | Five plan tiers that gate features per tenant, or `BILLING_MODE=disabled` to turn off | Nothing when billing is disabled; a Shopify app plan otherwise  |

## Benchmarks and load test

[docs/benchmarks.md](docs/benchmarks.md) lists each measured number with the command that
reproduces it: bundle size, one SQL statement per warm, unfiltered product page, the Rust and
WebAssembly kernels, the database contract gate and the test suite size.

`pnpm loadtest --database-url=postgres://<superuser>@<host>:<port>/postgres` runs four suites against a throwaway database on a disposable PostgreSQL server: a mixed-traffic soak, tenant isolation and race checks, black-box security checks, and production boot and shutdown checks.

Each run creates and drops its own database and login role (member of `reviews_app`). Pass `--suites=1,2,3` to skip the network-dependent `pnpm audit` check in Suite 4, `--mode=quick` for a 10-second soak (45 to 50 seconds total on an 8-CPU host), and `--json-out=<path>` for full metrics. Never point `pnpm loadtest` at a server that holds real data.

## What CI proves and what needs a Shopify Partner store

CI (`.github/workflows/ci.yml`) runs these migration gates on every pull request:

- `pnpm db:contracts:check` reads the migrations without a database. It fails when a migration
  numbered 0070 or later has no `SET LOCAL lock_timeout`, when a new table lacks `ENABLE` and
  `FORCE ROW LEVEL SECURITY` or a `COMMENT ON TABLE`, when code writes the retired `app.tenant_id`
  setting, or when a `SECURITY DEFINER` function does not pin its `search_path`.
- `pnpm migrate` records the SHA-256 of each applied file. It stops with `MigrationChecksumError`
  when an applied file has changed, and with `MigrationHistoryError` when an applied file is
  missing or renamed (`src/store/migrate.ts`, `test/store/migrate-checksums.test.ts`).
- `test/store/populated-upgrade-0071-0073.test.ts` fills a database at migration 0070, upgrades it
  through 0071 to 0076, and checks that existing rows are unchanged and the app role is neither
  superuser nor `BYPASSRLS`.
- `test/store/pg-contract-gate.test.ts` checks tenant scoping, row level security on all 104
  `FORCE ROW LEVEL SECURITY` tables and the committed `migrations/schema.sql` against a live
  PostgreSQL.
- The `pg-compat` job applies every migration to an empty PostgreSQL 16 and 17 database, runs
  `scripts/grant-app-role.sql`, compares the migration ledger with the SHA-256 of each file, and
  fails when any table other than `schema_migrations` and `tenant` lacks `ENABLE` and `FORCE ROW
LEVEL SECURITY`. It then runs the migration, grant and rating store tests.
- The Compose job starts the stack from an empty database, runs migrations and grants,
  creates a demo store, then signs in to Studio in headless Chrome and opens its reviews
  (`scripts/ci-studio-browser-smoke.mjs`).

CI does not install the app on a Shopify store. Shopify calls in tests go to a local mock, such as
the token exchange in `test/api/shopify-token-exchange.test.ts`. For the extensions, CI typechecks
the UI extensions, keeps the theme Liquid under Shopify's size limit, renders the theme blocks
against Liquid fixtures (`test/domain/r6-theme-liquid.test.ts`) and runs the extension unit tests
(`test/api/w1e-extension-self-contained.test.ts`). These steps still need a Shopify Partner
development store:

- `shopify app deploy` of `shopify.app.toml` and the extensions.
- A managed install, then token exchange and the offline token against real Shopify.
- Webhook delivery from Shopify, including the three privacy compliance topics.
- The checkout, Thank you page and Order status page blocks in a real checkout. The in-checkout
  block needs a store with Shopify Plus checkout features.
- Flow triggers and Flow actions inside Shopify Flow.

The core scopes in `shopify.app.toml` are `read_orders`, `read_customers`, `read_fulfillments`,
`write_products` and `write_discounts`. Protected customer data access needs approval in the Partner
Dashboard before a live store can install the app. `read_all_orders` is not a core scope. Add it
only to backfill review requests for orders older than 60 days, and Shopify must approve it first.

## Open operational gaps

- The public read limit (`PUBLIC_READ_RATE_LIMIT_PER_MINUTE`, default 600 per client IP) lives in memory in the single process or the cluster primary. Two hosts behind one load balancer each allow the full limit, and a restart resets the counts. Keep a limit at the edge as well when running more than one host.
- A moderation alert is recorded by the background worker, so it lags by up to `WORKER_INTERVAL_MS` plus tick time, multiplied by the number of 100-tenant pages (at most 200 alerts recorded and 20 webhook deliveries sent per tenant per tick). Changing `decision_sla_hours` applies only to reviews that have not yet alerted.
- `erasure_tombstone` stores three items for an erased review: its review ID, the keyed hash of its import key, and each vendor reference as raw vendor source and source ID. Because vendor source IDs are not hashed, keep the table on the privacy counsel list.
- Never remove a key ID from `KEYRING_JSON`. Erased imports match under the key that hashed them.
- A helpfulness vote does not purge the CDN. A cached product page shows vote counts up to 5 minutes old; the vote response itself returns the fresh counts.
- A shopper is told apart by a keyed hash of client address and user agent under the current key ID. After a key rotation each shopper can vote and report once more.
- A `q` search on the all-reviews feed (`GET /v1/:publicKey/reviews`) scans the shop's reviews newest first. A rare word costs about 240 ms per 30,000 reviews, and the API refuses a search that runs past 1.5 seconds.
- Shopify Flow triggers are stored in the durable `shopify_flow_delivery` outbox with worker
  retries, dead-letter tracking and Studio replay (`GET /v1/admin/integrations/flow-deliveries`,
  `POST /v1/admin/integrations/flow-deliveries/:id/replay`). Triggers that lack a declared Flow
  reference field, such as a guest review with no Shopify customer ID, are recorded as
  `skipped_missing_fields` and not sent.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, checks and pull request standards.
- [SECURITY.md](SECURITY.md): report a vulnerability privately. Do not open a public issue.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) and [CHANGELOG.md](CHANGELOG.md).
- [DESIGN.md](DESIGN.md) says how Studio uses the shared Archway frame, sign-in and design rules.
  Read it before you change a screen.
- Archway Console registration lives in [console-app.manifest.json](console-app.manifest.json).

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
