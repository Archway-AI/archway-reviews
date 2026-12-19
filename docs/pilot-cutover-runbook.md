# Pilot cutover runbook

Move one pilot merchant onto Archway Reviews. Start the profile from
`examples/magic-story-pilot.reviews-profile.json`. Never paste real customer data, credentials or
tokens into tickets, chat or this file. Stop at the first failed Verify.

## 1. Database

1. Create a Neon Postgres 18 project with one `reviews` database per environment. Use the owner
   role for migrations only. The owner needs `BYPASSRLS`, or the feed token and Commerce lookups
   return nothing.
2. As the owner, create the app role before the first migration. A migration grants its lookup
   function only to a role that exists.

   ```sql
   create role reviews_app login password :'app_password'
     nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
   ```

3. Run `DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm migrate`.
4. As the owner, run `scripts/grant-app-role.sql`. Run it again after every later migration.

**Verify.** This returns `f, f, f, f, t, t, t, t, t, t`. The app can record and read opt-out receipts but cannot change or delete them.

```sql
select rolsuper, rolbypassrls,
  has_table_privilege(rolname, 'review_media_video_cleanup', 'delete'),
  has_table_privilege(rolname, 'email_opt_out_inbox', 'update, delete'),
  has_function_privilege(rolname, 'resolve_feed_token(text, text, timestamptz)', 'execute'),
  has_function_privilege(rolname, 'resolve_installed_commerce_tenant(text, uuid)', 'execute'),
  has_function_privilege(rolname, 'resolve_installed_shopify_tenant(text)', 'execute'),
  has_function_privilege(rolname, 'shared_readable_products()', 'execute'),
  has_function_privilege(rolname, 'resolve_video_asset_tenant(text, text)', 'execute'),
  (select bool_and(has_function_privilege(rolname, p.oid, 'execute')) and count(*) = 13
   from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and (p.proname in (
            'fetch_product_page_bundle', 'product_feeding_groups', 'fetch_product_group_rollup',
            'fetch_shared_product_reviews', 'fetch_published_questions',
            'read_checkout_cro_bundle', 'read_shopify_checkout_cro_bundle',
            'assign_checkout_cro_variant')
          or p.proname like 'checkout\_cro\_top\_quote%'))
from pg_roles where rolname = 'reviews_app';
```

The last column covers the one-statement hot reads that migration 0026 adds: product pages,
group rollups, shared reviews, published questions, the warm checkout render and the cold-cart
variant assignment. Each is
`SECURITY INVOKER`. It reads as `reviews_app` under `FORCE ROW LEVEL SECURITY`.

Migration 0026 also replaces the `average`, `count`, `computed_at` and `variant_id` columns of
`product_rating_summary` with live counts that triggers on `review` maintain. It moves
`synced_value` and `synced_at` to the new table `product_rating_sync_state`, and it requires a
rating between 1 and 5 on every published review. It stops if a published review has no rating
and no published revision to take one from. Repair or unpublish those rows and run it again.

Migration 0026 is one forward migration from 0025. A database that ran an earlier draft of 0026
does not get the later changes, because the ledger already lists the file. Drop and recreate any
disposable preview database that ran a draft.

**Stop the previous release before migration 0026. Do not roll across it.** The previous release
and this one cannot share the database.

1. Drain and stop every API server and every background worker of the previous release. This
   includes the workers that run `shop/redact`.
2. Confirm that no previous-release process is connected to the database.
3. Run the migration and `scripts/grant-app-role.sql`.
4. Start this release.

A previous-release process that is still running after the migration does one of three things.

- Its rating sync jobs fail against the new columns. They stay queued.
- A `shop/redact` pass of it that tries to delete a live summary row (`published_count > 0`)
  fails with `product_rating_summary_live_delete_blocked` (SQLSTATE `23514`). That release
  deletes every summary row of the tenant on each pass, also while reviews are still published.
  The redaction stays queued.
- A final `shop/redact` pass of it for a tenant with no live summary row (`published_count = 0`
  on every row, or no row) can complete. It sets `redacted_at`, and the
  `tenant_redacted_clear_rating_sync_state` trigger then deletes the tenant's
  `product_rating_sync_state` rows, which that release does not know.

Nothing is lost in any of the three.

**If versions overlapped.** Stop every previous-release process first. Then, as the owner, run
two checks.

The first check compares every summary value with a recount: both counts, both rating sums and
the histogram. A summary row that holds only zeros counts as no row.

```sql
select count(*)
from (
  select
    tenant_id,
    product_id,
    count(*)::int as published_count,
    count(*) filter (where app_verification_status = 'verified_buyer')::int as verified_count,
    sum(published_rating)::int as rating_sum,
    coalesce(
      sum(published_rating) filter (where app_verification_status = 'verified_buyer'), 0
    )::int as verified_rating_sum,
    array[
      count(*) filter (where published_rating = 1)::int,
      count(*) filter (where published_rating = 2)::int,
      count(*) filter (where published_rating = 3)::int,
      count(*) filter (where published_rating = 4)::int,
      count(*) filter (where published_rating = 5)::int
    ] as histogram
  from review
  where state = 'published' and subject_kind = 'product' and published_rating between 1 and 5
  group by tenant_id, product_id
) r
full join (
  select tenant_id, product_id, published_count, verified_count, rating_sum,
    verified_rating_sum, histogram
  from product_rating_summary
  where (published_count, verified_count, rating_sum, verified_rating_sum, histogram)
    is distinct from (0, 0, 0, 0, '{0,0,0,0,0}'::int[])
) s using (tenant_id, product_id)
where (r.published_count, r.verified_count, r.rating_sum, r.verified_rating_sum, r.histogram)
  is distinct from
  (s.published_count, s.verified_count, s.rating_sum, s.verified_rating_sum, s.histogram);
```

The second check counts sync receipts of tenants that are already redacted. A trigger deletes a
tenant's receipts when its `redacted_at` is set, so this finds only a receipt that was written
around the trigger.

```sql
select count(*)
from product_rating_sync_state s
join tenant t on t.id = s.tenant_id
where t.redacted_at is not null;
```

`0` from both checks means nothing drifted and no receipt is left. Queued redactions and rating
syncs then finish on this release with no further action.

If the second check does not return `0`, delete those receipts:

```sql
delete from product_rating_sync_state s
using tenant t
where t.id = s.tenant_id and t.redacted_at is not null;
```

If the first check does not return `0`, rebuild the summary from `review` in one transaction:

```sql
begin;
lock table review in share row exclusive mode;
update product_rating_summary
set published_count = 0, verified_count = 0, rating_sum = 0, verified_rating_sum = 0,
    histogram = '{0,0,0,0,0}', updated_at = now();
insert into product_rating_summary
  (tenant_id, product_id, published_count, verified_count, rating_sum, verified_rating_sum,
   histogram, updated_at)
select
  tenant_id,
  product_id,
  count(*)::int,
  count(*) filter (where app_verification_status = 'verified_buyer')::int,
  sum(published_rating)::int,
  coalesce(sum(published_rating) filter (where app_verification_status = 'verified_buyer'), 0)::int,
  array[
    count(*) filter (where published_rating = 1)::int,
    count(*) filter (where published_rating = 2)::int,
    count(*) filter (where published_rating = 3)::int,
    count(*) filter (where published_rating = 4)::int,
    count(*) filter (where published_rating = 5)::int
  ],
  now()
from review
where state = 'published' and subject_kind = 'product' and published_rating between 1 and 5
group by tenant_id, product_id
on conflict (tenant_id, product_id) do update set
  published_count = excluded.published_count,
  verified_count = excluded.verified_count,
  rating_sum = excluded.rating_sum,
  verified_rating_sum = excluded.verified_rating_sum,
  histogram = excluded.histogram,
  updated_at = excluded.updated_at;
commit;
```

Run both checks again. Each returns `0`.

## 2. Secrets and service

1. Create Doppler configs `stg` and `prd` from `.env.example`. `DATABASE_URL` is the `reviews_app`
   role. `MIGRATION_DATABASE_URL` is the owner role. Set `MAIL_PROVIDER` and its credentials now,
   before the first start. Setting it sends nothing: a tenant sends mail only after its
   `requestPolicy.senderAdapter` leaves `capture` (section 5).
2. Set `REQUIRE_STRICT_DB_ROLE=true` in `prd`. Startup then refuses a role that bypasses row level
   security, lacks a lookup grant or cannot write `product_rating_sync_state`, and a table
   without `FORCE ROW LEVEL SECURITY`. Without it, startup only warns.
3. Rotate a keyring key in two steps: deploy the new key in `KEYRING_JSON` to every instance before
   you change `KEYRING_PRIMARY_KEY_ID`, and keep a retired key in `KEYRING_JSON` while any command,
   cookie or row may still match it.
4. Launch only through the approved scoped Doppler launcher. Never export secrets into a shell
   profile.
5. Run `pnpm start`. To serve from more than one core on a host, set `HTTP_WORKERS` (2 to 32).
   One primary process then checks the configuration and the database role once and forks that
   many HTTP workers on `PORT`. Only the first worker runs maintenance. Each worker holds its own
   pool, so keep `HTTP_WORKERS` x `DATABASE_POOL_MAX` below the server's `max_connections`.
   `SIGTERM` to the primary drains every worker and exits `0`.
6. Point the video provider's webhook at `POST /v1/webhooks/video/cloudflare_stream` or
   `POST /v1/webhooks/video/mux`.

**Verify.** `GET /readyz` returns `200`. The startup log contains none of
`REQUIRE_STRICT_DB_ROLE`, `Mail delivery unconfigured` and `Media storage is in memory`.

An upgrade from a release that hashed review text into the AI summary freshness check stops
serving each stored AI summary until it is regenerated with
`POST /v1/admin/ai/products/<product id>/summary`.

## 3. Smoke on staging

Run `DATABASE_URL="<staging URL>" pnpm pilot:smoke` before any merchant data arrives. Never point
it at production. Each run adds a synthetic tenant and deletes nothing.

**Verify.** The exit code is `0`. Record the output in the cutover ticket.

## 4. Host surfaces

- **Install.** Register `/v1/auth/shopify/callback` or `/v1/auth/commerce/callback` on
  `APP_BASE_URL` at the host. Open `/v1/auth/<host>/install?shop=<domain>` in the merchant's
  browser. The callback returns `200`. The OAuth state travels in a signed cookie that lasts 10
  minutes, so any instance that holds the keyring can serve the callback. Anonymous install
  requests cannot push out a merchant's install. Rate-limit `/v1/auth/*/install` at the edge if
  you want to cap that traffic.
- **Storefront.** Mount `@archwayai/reviews-widgets` on product pages. Expose the revalidation
  endpoint named by `STOREFRONT_REVALIDATE_URL`. Confirm the CDN indexes `Cache-Tag` on Cloudflare
  or `Surrogate-Key` on Fastly. A CDN purge cannot clear a browser's copy of public media. On
  Shopify, run `shopify app deploy` and enable the app blocks in the theme editor.
- **Checkout.** Register `POST /v1/checkout-blocks/commerce-render` in Archway Commerce, or ship
  the Shopify Checkout UI Extension.
- **Admin.** Mount `apps/admin` behind a server-side proxy that signs each request with
  `signAdminS2SRequest`. `ADMIN_HMAC_SECRET` never reaches the browser. Serve media previews with
  `Cache-Control: no-store`.

**Verify.** The product page shows the widget and server-rendered JSON-LD. An unauthenticated
`/v1/admin/*` request and an unsigned `commerce-render` request both return `401`.

## 5. Migrate live reviews

1. Apply the pilot profile with `export`, `diff`, then `apply`. Keep
   `requestPolicy.senderAdapter = "capture"` until mail is verified.
2. Export reviews from the previous vendor and import them at `/v1/admin/imports`.
3. Run a rating sync drain.

**Verify.**

- The import report's `counts.total` equals the vendor export's row count. Investigate any
  `unmapped` or `conflicts`.
- On 10 products, the average and count match the previous vendor within rounding.
- On Shopify, `product_rating_sync_state.synced_value` is set for every product with a published
  review, and the host admin shows the same `reviews.rating` metafields. Skip this check on Archway
  Commerce. It has no rating writer, so `synced_value` stays empty there.
- On Shopify, a product whose last published review was removed has `synced_at` set and
  `synced_value` empty, and the host admin shows no `reviews.rating` metafield for it.
- The Google and syndication feeds validate.
- On a staging tenant, switch `requestPolicy.senderAdapter` from `capture` and send a request to
  an internal address. The send succeeds and `/v1/webhooks/mail/*` records the delivery. Only then
  switch the pilot tenant's `requestPolicy.senderAdapter` from `capture`.

## Rollback

Rollback deletes nothing. Do not drop the database or delete imported reviews.

1. Re-enable the previous vendor's widget and disable the Archway app blocks.
2. Unregister the checkout block provider in Archway Commerce, or set every block to
   `control_holdout` in the profile.
3. Set `requestPolicy.enabled = false` and `senderAdapter = "capture"` in the profile.
4. Stop the Archway service with `SIGTERM` and wait for the process to exit. The worker writes
   the `reviews.rating` metafields, and no setting pauses those writes. Shutdown waits for the
   rating sync that is in flight.
5. Restore the previous vendor's `reviews.rating` metafields with its sync. Confirm a product page
   shows the previous values.
6. Point Google Merchant Center and the syndication partners back at the previous vendor.
7. Keep the service stopped. A restarted worker drains the open rating jobs and overwrites the
   restored metafields. Leave the database and Doppler configs in place for diagnosis. Record what
   ran, what was verified, the blocker and the remaining owner actions in the cutover ticket.

### Email withdrawals before a first order

The trusted relay must resolve the customer from a host-owned association in the
authorized workspace. Pass that ID in the separate customerId binding to
receiveEmailOptOut. Never copy the ID from the event into the binding. A missing
association still requires a matching order. On an unknown or mismatched recipient,
pause invitations until the host reconciles the binding and replays the same event.
Acknowledge only a committed result of applied or duplicate.
