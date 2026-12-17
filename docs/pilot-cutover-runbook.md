# Pilot Cutover Runbook

Operator guide for moving one pilot merchant onto Archway Reviews. It is generic: the pilot's
configuration lives in a governed profile (start from
`examples/magic-story-pilot.reviews-profile.json`, which is synthetic). Never paste real
customer data, credentials or tokens into tickets, chat or this document.

Use Node 24 for every command:

```sh
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
```

Each step has a **Verify** line. Do not continue past a failed verification.

## 1. Provision Neon Postgres 18 and the app role

1. Create a Neon project on Postgres 18 with one database (`reviews`) per environment
   (staging, production). Keep the project owner role for migrations only.
2. Create the least-privilege application role. It must not bypass row level security: every
   tenant table uses `FORCE ROW LEVEL SECURITY` keyed on `app.tenant_id`.

   ```sql
   -- Run as the owner role, after `pnpm migrate` (step 2) has created the schema.
   create role reviews_app login password :'app_password'
     nosuperuser nocreatedb nocreaterole noinherit nobypassrls;

   grant connect on database reviews to reviews_app;
   grant usage on schema public to reviews_app;
   grant select, insert, update, delete on all tables in schema public to reviews_app;
   grant usage, select on all sequences in schema public to reviews_app;

   -- Narrow SECURITY DEFINER lookups used before tenant context is set. These are the only
   -- routes by which the app role may resolve feed tokens or Commerce tenants across tenants.
   revoke all on function resolve_feed_token(text, text, timestamptz) from public;
   grant execute on function resolve_feed_token(text, text, timestamptz) to reviews_app;
   revoke all on function resolve_installed_commerce_tenant(text, uuid) from public;
   grant execute on function resolve_installed_commerce_tenant(text, uuid) to reviews_app;

   -- Future migrations run as the owner; keep the app role's grants current.
   alter default privileges in schema public
     grant select, insert, update, delete on tables to reviews_app;
   alter default privileges in schema public
     grant usage, select on sequences to reviews_app;
   ```

   Re-run the table/sequence grants after any migration that adds tables, unless default
   privileges cover them.

**Verify:**

```sql
select rolname, rolbypassrls, rolsuper from pg_roles where rolname = 'reviews_app';
-- expect rolbypassrls = false, rolsuper = false
select has_function_privilege('reviews_app',
  'resolve_feed_token(text, text, timestamptz)', 'execute');
select has_function_privilege('reviews_app',
  'resolve_installed_commerce_tenant(text, uuid)', 'execute');
-- expect true for both
select relname from pg_class
where relkind = 'r' and relnamespace = 'public'::regnamespace
  and relname not in ('schema_migrations', 'tenant')
  and not (relrowsecurity and relforcerowsecurity);
-- expect 0 rows
```

Also confirm the function owner (the migration role) can read `feed_token`
(`select rolbypassrls from pg_roles where rolname = current_user` as that role); otherwise feed
token lookups return nothing.

## 2. Configure Doppler and bring up the service

1. Create Doppler configs `stg` and `prd` for the reviews project. Use `.env.example` for the required
   keys and the optional integrations selected for this deployment. Generate each secret
   marked `>=32 bytes` with `openssl rand -base64 48`.
   Use the `reviews_app` role for `DATABASE_URL`. Reserve `MIGRATION_DATABASE_URL`
   (owner role) for migrations.
2. Launch only through the approved scoped Doppler launcher, never by exporting secrets into a
   shell profile.
3. Apply migrations with the owner role:

   ```sh
   DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm migrate
   ```

4. Start the service with the runtime config (`pnpm start`). Startup fails closed on any invalid
   setting. Unless the deployment supplies its own rating sync service, `startFromEnv`
   automatically connects the outbox worker to the configured integrations. Shopify credentials
   enable rating and widget metafield writes. Set `CDN_PURGE_PROVIDER` to `cloudflare` or
   `fastly` with the matching credentials from `.env.example`. Set both
   `STOREFRONT_REVALIDATE_URL` and `STOREFRONT_REVALIDATE_SECRET` (at least 32 bytes)
   for storefront revalidation. Purge and revalidation jobs stay pending until their respective
   callbacks succeed.
5. To enable AI review summaries and reply drafts, set `AI_PROVIDER` to `anthropic` or `openai`
   and set `AI_API_KEY` and `AI_MODEL`. Optionally set `AI_BASE_URL` and `AI_TIMEOUT_MS`
   (default 20,000 ms, range 1,000–120,000 ms). Leave all `AI_*` settings unset to disable.
6. To transcode buyer videos, set `VIDEO_PROVIDER` to `cloudflare_stream` (with
   `VIDEO_CLOUDFLARE_ACCOUNT_ID` and `VIDEO_CLOUDFLARE_API_TOKEN`) or `mux` (with
   `VIDEO_MUX_TOKEN_ID` and `VIDEO_MUX_TOKEN_SECRET`). Set the provider's
   `VIDEO_*_WEBHOOK_SECRET` (at least 16 characters) and point its webhook at
   `POST /v1/webhooks/video/cloudflare_stream` or `POST /v1/webhooks/video/mux`. Public reads
   add `playbackUrl`, `posterUrl` and `durationMs` to a video only once the provider reports it
   ready. The worker retries remote video deletions, and `shop/redact` completes only after
   every provider video is deleted. A stray or mistyped `VIDEO_*` setting stops startup.

**Verify** (against the deployed origin):

| Request                                     | Expect                                                     |
| ------------------------------------------- | ---------------------------------------------------------- |
| `GET /healthz` or `GET /api/health`         | `200`                                                      |
| `GET /readyz` or `GET /api/ready`           | `200` (database reachable)                                 |
| `GET /.well-known/oauth-protected-resource` | `200` JSON with `resource` = `APP_BASE_URL` and the issuer |

Check the startup log: neither `Mail delivery unconfigured` nor `Media storage is in memory`
should appear in staging or production.

## 3. Run the pilot smoke on staging

Before any real merchant data touches the environment:

```sh
DATABASE_URL="<staging owner or app URL>" pnpm pilot:smoke
```

The smoke creates a fresh synthetic tenant on each run (never deletes anything) and exercises
profile apply, imports, product-group rollups, signed checkout blocks, lift statistics and the
syndication feeds.

**Verify:** the command exits `0`. Record its output in the cutover ticket. Never point it at
production.

## 4. Mount the host surfaces

### Host installation

Apply `0017_token_custody.sql` before enabling host OAuth. PostgreSQL 18 stores encrypted grants
in `host_token_custody`. Register the configured host's callback URL on `APP_BASE_URL` and
start the installation in the merchant's browser.

| Host             | Start installation                            | Callback                     |
| ---------------- | --------------------------------------------- | ---------------------------- |
| Shopify          | `GET /v1/auth/shopify/install?shop=<domain>`  | `/v1/auth/shopify/callback`  |
| Archway Commerce | `GET /v1/auth/commerce/install?shop=<domain>` | `/v1/auth/commerce/callback` |

The browser must return to the same application instance within 10 minutes. The authorization
state lives in memory until the callback consumes it. Verify that the callback returns
`200` with the shop, scopes, token mode and grant time.

### Storefront widgets (`archway-shop`)

1. Add `@archwayai/reviews-widgets` and mount the PDP reviews list, star summary and
   `Product` JSON-LD on product pages.
2. Expose the revalidation endpoint that accepts `POST {"tags": [...]}` (at most 20 tags per
   request) authenticated by the `x-revalidate-secret` header. Set
   `STOREFRONT_REVALIDATE_URL` / `STOREFRONT_REVALIDATE_SECRET` to match.
   Check that the CDN indexes `Cache-Tag` (Cloudflare) or `Surrogate-Key` (Fastly).
   `MEDIA_CACHE_MAX_AGE_SEC` controls browser caching of public media (default 300 seconds,
   range 0–3600). A CDN purge cannot invalidate a browser's local copy.
3. On Shopify, deploy the Theme App Extension (`shopify app deploy`, manifest
   `shopify.app.toml`) and enable the app blocks in the theme editor.

### Checkout blocks

- **Archway Commerce (`CHECKOUTBLOCKS1B-v1`)**. Register
  `POST /v1/checkout-blocks/commerce-render`. Send `X-Archway-Client-Id` and
  `X-Archway-Org-Id` for the installed app. Bind both values in the signed JSON body as
  `clientId` and `orgId`, and send `subtotal` as a decimal string such as `"49.95"`.
  Set `X-Archway-Timestamp` to Unix seconds within 300 seconds of server time. Set
  `X-Archway-Signature` to `v1=<hex>` using HMAC-SHA256 over `<timestamp>.<raw body>`
  with the configured Commerce client secret. Expect `200` with a single top-level content
  block of at most 16 KiB, or `204` when no block applies.
- **Direct multi-block clients**. Send `POST /v1/checkout-blocks/render` with
  `X-Archway-Public-Key` and the same timestamp and signature headers. Sign with the tenant
  secret derived from `CHECKOUT_SIGNING_SECRET`.
- **Shopify Plus**. Have the Checkout UI Extension send
  `POST /v1/checkout-blocks/shopify-render` with the Shopify session token as a bearer token.

### Admin UI (`archway-console`)

Mount `apps/admin` behind a server-to-server BFF proxy. The browser never sees a secret:

```ts
import { createReviewsAdminClient } from "<reviews>/apps/admin/src/client.ts";
import { signAdminS2SRequest } from "<reviews>/src/domain/s2s-auth.ts";

const client = createReviewsAdminClient({
  baseUrl: process.env.REVIEWS_API_ORIGIN!,
  // Runs server-side only: sign each request with ADMIN_HMAC_SECRET for the
  // authenticated console user (tenant, actor, role = lead | moderator).
  getHeaders: () => signedHeadersForCurrentRequest(signAdminS2SRequest),
});
```

Route both moderation actions through the authenticated BFF. Wire `ReviewsAdminApp` as follows.

- Point `getMediaPreviewUrl` or `onPreviewMedia` at the BFF preview route. Use
  `fetchModerationMediaPreview(reviewId, mediaId)` for
  `GET /v1/admin/moderation/items/:reviewId/media/:mediaId`. Return the binary preview
  with its content type and `Cache-Control: no-store`.
- Connect `onRejectMedia` and `onRestoreMedia` to the BFF decision route. Call
  `moderateReviewMedia(reviewId, mediaId, action)` for
  `POST /v1/admin/moderation/items/:reviewId/media/:mediaId/decide` with action
  `reject` or `restore`, respectively. Refresh the queue after a successful decision.

**Verify** the PDP shows the widget and server-rendered JSON-LD.
`GET /v1/:publicKey/products/:productId/reviews` must return `Access-Control-Allow-Origin: *`.
Check the expected checkout response for the selected host and preview media through the BFF.
Expect `401` on unauthenticated `/v1/admin/*` requests and on an unbound
`POST /v1/checkout-blocks/commerce-render`.

### Retail syndication and Shop App (person-only admin routes)

| Route                                                  | Purpose                                                   |
| ------------------------------------------------------ | --------------------------------------------------------- |
| `GET`/`PUT /v1/admin/syndication/targets`              | List or upsert partner targets. Credentials never return. |
| `POST /v1/admin/syndication/targets/:targetId/disable` | Stop deliveries to a target.                              |
| `GET`/`POST /v1/admin/syndication/deliveries`          | List deliveries, or queue `{ targetId, batchKey }`.       |
| `POST /v1/admin/syndication/deliveries/dispatch`       | Deliver due batches now. The worker also does this.       |
| `GET /v1/admin/syndication/gsr-eligibility`            | Google Seller Ratings eligibility report.                 |
| `POST /v1/admin/shop-app/sync`                         | Write a product's Shop App metafield (`{ productId }`).   |
| `POST /v1/admin/shop-app/ingest`                       | Import Shop App reviews (`{ reviews }`) as pending.       |

The Shop App routes mount only when Shopify credentials are set. Machine actors get `403`.

## 5. Migrate live reviews

1. Apply the pilot profile through the governed path (`export` → `diff` → `apply` with
   `expectedVersion` and `planHash`). Keep `requestPolicy.senderAdapter = "capture"` until mail
   is verified.
2. Export reviews from the previous vendor and import via `/v1/admin/imports` (or the admin UI)
   using the matching format. Choose from `judgeme`, `okendo`, `powerreviews_csv`,
   `powerreviews_xml`, `yotpo`, `loox`, `junip`, `klaviyo`, `reviewsio` and `trustpilot`
   (store reviews). Imports are idempotent. Re-running the same file
   creates no duplicates, and erased reviews stay erased (tombstone guard). Remote photo URLs
   pass through the SSRF-guarded importer (HTTPS only, every redirect re-validated, 10 MiB cap,
   EXIF/GPS stripped).
3. Run a rating sync drain so `reviews.rating` / `reviews.rating_count` metafields and storefront
   tags update. Products with zero published reviews have `reviews.rating` removed, not set to
   `0.0`.

**Verify:**

- The import report `counts.total` matches the vendor export row count; investigate any
  non-zero `unmapped` or `conflicts`. Spot-check 10 products: average and count match the previous vendor within rounding.
- `product_rating_summary.synced_value` is set for every product with reviews, and the host
  admin shows matching metafields.
- The Google v2.4 and syndication feeds validate and contain canonical product URLs and
  GTIN/MPN/brand where the catalog has them.
- Enable live mail delivery (`MAIL_PROVIDER=resend` or `MAIL_PROVIDER=ses` in Doppler, backed
  by durable PG18 `mail_send_idempotency`) and switch `requestPolicy.senderAdapter` from
  `capture` only after a test send to an internal address succeeds and the provider webhook
  (`/v1/webhooks/mail/*`) records delivery.

## Rollback checklist

Rollback is non-destructive. Do not drop the database or delete imported reviews.

1. Re-enable the previous vendor's widget/app embed and disable the Archway app blocks.
2. Unregister the checkout block provider in Archway Commerce (or set every block to
   `control_holdout` through the profile).
3. Set `requestPolicy.enabled = false` (and `senderAdapter = "capture"`) via the governed profile
   to stop review requests.
4. Restore the previous vendor's `reviews.rating` metafields with its own sync, then confirm a
   PDP shows the previous values.
5. Point feeds (Google Merchant Center, syndication partners) back at the previous vendor.
6. Leave the service, database and Doppler configs in place for diagnosis. Record what ran,
   what was verified, the blocker and remaining owner actions in the cutover ticket.
