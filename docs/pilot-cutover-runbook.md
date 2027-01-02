# Pilot cutover runbook

Move one pilot merchant onto Archway Reviews. Start the profile from
`examples/northwind-goods.reviews-profile.json`. Never paste real customer data, credentials or
tokens into tickets, chat or this file. Stop at the first failed Verify.

## 1. Database

1. Create a PostgreSQL 16 or later server (CI applies the migrations on 16, 17 and 18) with one `reviews` database per
   environment. Use the owner role for migrations only. The owner needs `BYPASSRLS`, or the feed
   token and Commerce lookups return nothing.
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
  (select bool_and(has_function_privilege(rolname, p.oid, 'execute')) and count(*) = 14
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
Migration 0041 adds a second `fetch_product_page_bundle`, with a language filter, and keeps the
first, so the query counts 14 functions.

Migration 0026 also replaces the `average`, `count`, `computed_at` and `variant_id` columns of
`product_rating_summary` with live counts that triggers on `review` maintain. It moves
`synced_value` and `synced_at` to the new table `product_rating_sync_state`, and it requires a
rating between 1 and 5 on every published review. It stops if a published review has no rating
and no published revision to take one from. Repair or unpublish those rows and run it again.

Migration 0026 is one forward migration from 0025. A database that ran an earlier draft of 0026
does not get the later changes, because the ledger already lists the file. Drop and recreate any
disposable preview database that ran a draft.

Migration 0027 adds the table `moderation_alert` under `FORCE ROW LEVEL SECURITY`, a trigger on
`review`, and three nullable columns on `outbound_webhook_delivery`: `review_id`,
`lifecycle_generation` and `leased_until`. It also changes four more things.

- A pending delivery from before 0027 has no lifecycle generation, so the migration moves it to
  `dead_letter` with `last_error = 'pre_0027_unknown_lifecycle_generation'`. It is never sent.
- Every new delivery row gets the tenant's generation, and the review its payload names, from the
  trigger `stamp_outbound_webhook_delivery_defaults`, also when the writer does not set them.
- `endpoint_id` may be null. Deleting an endpoint keeps a delivery that a dispatcher still holds,
  without its endpoint, so an erasure waits for that send. The dispatcher deletes the row when it
  lets go.
- A host install that is uninstalled, or deleted, makes its tenant inactive. A change of
  `host_install.install_state` or `uninstalled_at` raises `tenant.lifecycle_generation`, and
  deleting a `host_install` row sets `tenant.uninstalled_at`.

The migration fills `review_id` from the payload where the payload names a review. It locks
`outbound_webhook_delivery` against reads and writes while it does that, so on a large delivery
table run it in a quiet period.

Migration 0027 is one forward migration from 0026. A database that ran an earlier draft of 0027
does not get the later changes, because the ledger keys on the file name. Drop and recreate any
disposable preview database that ran a draft.

Run `scripts/grant-app-role.sql` after it: the app needs `select`, `insert` and `delete` on
`moderation_alert`, and with `REQUIRE_STRICT_DB_ROLE=true` startup refuses a role that lacks one
of them. The triggers run as the role that writes the row, so the same grant covers them. This
returns `t` only when the role holds all three:

```sql
select bool_and(has_table_privilege('reviews_app', 'public.moderation_alert', p.name))
from unnest(array['select', 'insert', 'delete']) as p(name);
```

Do not pass `'select, insert, delete'` as one string. PostgreSQL then answers `t` when the role
holds any one of them.

**Stop the previous release before 0035.** Migration 0035 marks the reviews that the old app had
rejected, hidden or archived (`review.held_back_as`). They wait for a person, and neither the
deadline nor a later approval in the old app publishes them. The previous release does not know the mark.

1. Stop every API server and every background worker of the previous release.
2. Run the migration as the owner. It fails if row level security applies to its role.
3. Start this release's API servers and background worker, then the Studio.

The constraint `review_held_back_stays_offline` refuses to publish a review that still has its mark.
So a previous-release process that runs anyway, also after a rollback, cannot put one on a store.
It does this instead:

- Its deadline job stops at the first such review. A review that 0035 moved is often the oldest of
  its shop, so nothing of that shop is published until this release runs again. The other shops are not affected.
- A person who publishes such a review gets an error. An import that names one as approved fails as
  a whole.
- Its canonical import stores a rejected review where no list shows it. After a rollback, run the
  statements of 0035 again as the owner, in one transaction, once this release is back. They are
  safe to run again.

A CSV file that was imported before 0035 left no trace of the status in the old app. Its reviews
that still wait are published at the deadline. To mark them, export the reviews from the old app
again and import the new file. The file that was imported before is refused. If nothing changed in
the old app since, the new file is the same one. Then add an empty line at its end.

**Stop the previous release before 0027. Do not roll across it.** A previous-release process
ignores `leased_until`. Its eraser can finalize an erasure while this release sends a delivery
about that review, and its dispatcher sends without checking the review, the tenant or the
generation. So no previous-release API server, eraser or worker may run while this release
dispatches or writes. Follow this order.

1. Let the previous release's background worker send what is due, then stop it.
2. Stop every other previous-release process: API servers, and every process that erases
   reviews or runs `shop/redact`.
3. Confirm that no previous-release process is connected to the database.
4. Check the pending deliveries. Every row this counts goes to `dead_letter` in the migration:

   ```sql
   select tenant_id, count(*) from outbound_webhook_delivery
   where status = 'pending' group by tenant_id;
   ```

5. Run the migration, then `scripts/grant-app-role.sql`. Run the privilege check above.
6. Run the repair below.
7. Start this release's API servers and background worker.

**Repair after the migration.** Run these as the owner. Each is safe to run again.

Delete the alerts of erased or scrubbed reviews:

```sql
delete from moderation_alert a
using review r
where r.tenant_id = a.tenant_id and r.id = a.review_id
  and (r.state = 'erased' or r.scrubbed_at is not null);
```

Strip every delivery that still names an erased, scrubbed or tombstoned review, by its
`review_id`, by the review id in its payload, or by the review id in its event id. The last one
finds a `review.submitted:<review id>` row whose payload an earlier release already emptied. A
row that a dispatcher holds keeps its `review_id` until its lease ends. Run it again after that.

```sql
with erased as (
  select tenant_id, id as review_id from review
  where state = 'erased' or scrubbed_at is not null
  union
  select tenant_id, review_id from erasure_tombstone
)
update outbound_webhook_delivery d
set payload_json = '{}'::jsonb,
    event_id = 'erased:' || d.id::text,
    status = case when d.status = 'pending' then 'dead_letter' else d.status end,
    review_id = case when d.leased_until > now() then d.review_id end
from erased x
where d.tenant_id = x.tenant_id
  and (d.review_id = x.review_id
    or d.payload_json->>'reviewId' = x.review_id::text
    or position(x.review_id::text in lower(d.event_id)) > 0);
```

Both of these then return `0`. The second counts only deliveries about an erased, scrubbed or
tombstoned review, so a live review's delivery in the same tenant is not counted. A row may still
name the review by `review_id` only while a dispatcher holds it, after the repair stripped it and
moved it out of `pending`. A row with `leased_until` null is counted.

```sql
select count(*) from moderation_alert a
join review r on r.tenant_id = a.tenant_id and r.id = a.review_id
where r.state = 'erased' or r.scrubbed_at is not null;

with erased as (
  select tenant_id, id as review_id from review
  where state = 'erased' or scrubbed_at is not null
  union
  select tenant_id, review_id from erasure_tombstone
)
select count(*) from outbound_webhook_delivery d
where exists (
  select 1 from erased x
  where x.tenant_id = d.tenant_id
    and (d.payload_json->>'reviewId' = x.review_id::text
      or position(x.review_id::text in lower(d.event_id)) > 0
      or (d.review_id = x.review_id
        and not (d.leased_until is not null and d.leased_until > now()
          and d.status = 'dead_letter'
          and d.payload_json = '{}'::jsonb
          and d.event_id = 'erased:' || d.id::text)))
);
```

**Rolling 0027 back.** The previous release does not honour `leased_until`, so stop every process
of this release first: background workers, then API servers. Then wait until no lease is live and
remove the deliveries that lost their endpoint. This returns `0` once every lease has ended:

```sql
select count(*) from outbound_webhook_delivery where leased_until > now();

delete from outbound_webhook_delivery where endpoint_id is null;
```

The previous release sends every due `pending` row and checks neither the lifecycle generation
nor the install state. Move every pending row that this release would not send to `dead_letter`
first, whatever its `next_attempt_at`, so a retry scheduled for later is caught too. This is a row
from before 0027 or from an older lifecycle generation, or a row of a tenant that is uninstalled,
asked to redact, redacted, or whose host install is not installed. A host-bound tenant whose host
install row was deleted has `uninstalled_at` set by 0027, so the uninstalled term covers it. A
tenant that never had a host install row was made without a host, and the dispatcher judges it by
the tenant row alone, so this does too.

```sql
update outbound_webhook_delivery d
set status = 'dead_letter', last_error = 'rollback_stale_lifecycle'
from tenant t
where t.id = d.tenant_id and d.status = 'pending'
  and (d.lifecycle_generation is null
    or d.lifecycle_generation <> t.lifecycle_generation
    or t.uninstalled_at is not null
    or t.redact_requested_at is not null
    or t.redacted_at is not null
    or exists (select 1 from host_install h
      where h.tenant_id = t.id
        and (h.install_state <> 'installed' or h.uninstalled_at is not null)));
```

This returns `0` before you go on:

```sql
select count(*) from outbound_webhook_delivery d
join tenant t on t.id = d.tenant_id
where d.status = 'pending'
  and (d.lifecycle_generation is null
    or d.lifecycle_generation <> t.lifecycle_generation
    or t.uninstalled_at is not null
    or t.redact_requested_at is not null
    or t.redacted_at is not null
    or exists (select 1 from host_install h
      where h.tenant_id = t.id
        and (h.install_state <> 'installed' or h.uninstalled_at is not null)));
```

Run the repair above, then start the previous release. It ignores the new table and the new
columns, and the triggers keep working for it. Delivery rows that this release stripped stay
stripped. While the schema stays, an endpoint that the previous release deletes leaves its
deliveries without an endpoint. Run the `delete ... where endpoint_id is null` above from time to
time. To remove the schema as well, stop every process, run the quarantine `update` above again
and check that its `count(*)` returns `0`, then run:

```sql
drop trigger host_install_bump_lifecycle_generation on host_install;
drop function reviews_host_install_bump_lifecycle_generation();
create or replace function public.reviews_tenant_bump_lifecycle_generation()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.uninstalled_at is distinct from new.uninstalled_at
    or old.redact_requested_at is distinct from new.redact_requested_at
    or old.redacted_at is distinct from new.redacted_at
  then
    new.lifecycle_generation := old.lifecycle_generation + 1;
  else
    new.lifecycle_generation := old.lifecycle_generation;
  end if;
  return new;
end;
$$;
drop trigger stamp_outbound_webhook_delivery_defaults on outbound_webhook_delivery;
drop function reviews_stamp_outbound_webhook_delivery_defaults();
delete from outbound_webhook_delivery where endpoint_id is null;
alter table outbound_webhook_delivery drop constraint outbound_webhook_delivery_endpoint_fkey;
alter table outbound_webhook_delivery
  alter column endpoint_id set not null,
  add constraint outbound_webhook_delivery_tenant_id_endpoint_id_fkey
    foreign key (tenant_id, endpoint_id) references outbound_webhook_endpoint (tenant_id, id)
    on delete cascade;
drop index outbound_webhook_delivery_orphaned;
drop trigger review_erased_clear_moderation_alerts on review;
drop function reviews_review_erased_clear_moderation_alerts();
drop table moderation_alert;
drop index outbound_webhook_delivery_tenant_review;
alter table outbound_webhook_delivery
  drop column review_id, drop column lifecycle_generation, drop column leased_until;
delete from schema_migrations where name = '0027_moderation_alerts.sql';
```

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

Migration 0028 is additive. It adds the sequence `product_ai_summary_generation_seq` and the column
`product_ai_summary.generation_seq` (default `0`). It is safe to run while the previous release
serves traffic. It grants the sequence to `reviews_app` when the role exists, and
`scripts/grant-app-role.sql` grants it again. Run the grant script after it as usual. With
`REQUIRE_STRICT_DB_ROLE=true` startup refuses a role that lacks `usage` on the sequence. A
previous-release process can still save a summary, but it does not order its saves.

### Rehearse the current candidate through 0080

Use an isolated database on the PostgreSQL major version you run, with the intended starting
ledger. The current checkout holds 81 numbered migrations, `0001` through `0080`, counting both
`0020` files. It includes `0047` through `0080` beyond the historical procedure below. Two pairs
are staged: `0077` with `0080`, and `0078` with `0079`. The first file of each pair adds its check
`NOT VALID`. The second file runs `VALIDATE CONSTRAINT` in its own transaction, so writes continue
during the scan. Do not mix the migration runner from one revision with the grants or processes
from another.

`main` ends at `0070`. A production or staging database upgraded from `main` applies `0071`
through `0080` forward with no checksum mismatch. A disposable release-candidate sandbox that ran
an earlier draft commit of PR #130 can hold a migration file whose contents changed before merge.
The runner stops on that file with `MigrationChecksumError`. Rebuild such a sandbox from a clean
database, or restore its `0070` backup and run the current checkout forward. Do not edit
`schema_migrations` or its `sha256` values to let the runner pass. The ledger must record the
files that actually ran.

1. Verify a restorable backup and compare the migration ledger with the checkout. Pause imports,
   checkout experiment writers, erasure workers, question and moderation writes, publication, offers and delivery. Reconcile
   [outstanding coupons and jobs](notes/reviews-acceptance.md#reconcile-pending-coupons). Keep previous
   provider ownership intact. Use captured or disabled senders.
2. Follow the [answer inventory and rollback rules](notes/collection-and-queue-upgrade.md#rollout-and-rollback)
   and the [private reply upgrade procedure](notes/yotpo-overlap.md#upgrade-and-recovery). Preserve
   evidence for previously rejected exports and unknown historical permissions.
3. Use the authorized migration owner to run the existing runner in order through 0080.
   Apply the matching [application grants](../scripts/grant-app-role.sql) only after the final
   migration. Check the restricted runtime role, including the reply and collection commands
   and private reply permissions. Follow the [checkout upgrade](notes/checkout-measurement.md). Verify readiness and both public read paths before resuming.
4. Upgrade workers, API, hosted pages and Studio together. On failure keep affected paths paused.
   Keep [separate approval for later media](notes/later-media.md) active on all moderation writers.
   Earlier readers may disclose protected answers and earlier writers may ignore reply restrictions.
   Keep the ledger and use a compatible forward correction. Reversing [writer ownership](#rollback)
   is a separate operation. A clean local replay alone cannot qualify a populated production upgrade.

### Historical upgrade from 0035 to 0046

This procedure applies only to the release ending at 0046, as recorded at `a3f79732`.
Use its checkout for every step below. Its previous release ends at 0035. Compatibility
through 0046 was assessed by reading code. A populated upgrade still needs rehearsal.

1. Make a backup and check that it can be read.
2. Check that the app connects as `reviews_app` and that no import runs. Pick a quiet hour. The
   migrations lock `review` and `review_request_order`, and page reads can queue behind them.
3. From a checkout of this release, as an owner with `BYPASSRLS`, run
   `DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm migrate`. It lists 0036 to 0046. Without
   `BYPASSRLS`, 0041 silently leaves old language values, and later changes to those reviews fail.
4. As the owner, run `scripts/grant-app-role.sql` from the same checkout. The image does not hold
   it. The migrations already grant their own tables and functions to `reviews_app`. The script
   sets the full list again, so a grant that went missing earlier comes back.
5. Run the privilege check under **Verify** above.
6. Start this release. Check `/readyz`, the start log, a product page and a shared product page.

**Going back** means running the previous release on the new schema. Until you rule that out:

- No store turns on the free plan, points as a reward, sampling or connectors. The previous
  release has no free plan and reads points as money off. It does not erase sampling or
  connector rows.
- While the previous release runs, note every `shop/redact` and `customers/redact`. It does not
  clear the new tables, and on an order it leaves the phone and `retained_email_hmacs`.
- Sending such a webhook again does not help. This release skips an erasure that is already
  finished. Once this release is back, the owner clears by SQL what each noted request left. No
  script for that exists yet, so write and review one first.

## 2. Secrets and service

1. Create one secret set per environment (`stg` and `prd`) in your secrets manager from
   `.env.example`. `DATABASE_URL` is the `reviews_app`
   role. `MIGRATION_DATABASE_URL` is the owner role. Set `MAIL_PROVIDER` and its credentials now,
   before the first start. Setting it sends nothing: a tenant sends mail only after its
   `requestPolicy.senderAdapter` leaves `capture` (section 5).
2. Set `REQUIRE_STRICT_DB_ROLE=true` in `prd`. Startup then refuses a role that bypasses row level
   security, lacks a lookup grant or cannot write `product_rating_sync_state`, and a table
   without `FORCE ROW LEVEL SECURITY`. Without it, startup only warns.
3. Rotate a keyring key in two steps: deploy the new key in `KEYRING_JSON` to every instance before
   you change `KEYRING_PRIMARY_KEY_ID`, and keep a retired key in `KEYRING_JSON` while any command,
   cookie or row may still match it.
4. Inject the secrets at launch from your secrets manager (for example a systemd
   `EnvironmentFile=` readable only by the service user, or your platform's secret store). Never
   export secrets into a shell profile.
5. Run `pnpm start`. To serve from more than one core on a host, set `HTTP_WORKERS` (2 to 32).
   One primary process then checks the configuration and the database role once and forks that
   many HTTP workers on `PORT`. Only the first worker runs maintenance. Each worker holds its own
   pool, so keep `HTTP_WORKERS` x `DATABASE_POOL_MAX` below the server's `max_connections`.
   `SIGTERM` to the primary drains every worker and exits `0`.
6. Set `TRUST_PROXY_HOPS` to the number of proxies in front of the service before public traffic.
   `PUBLIC_READ_RATE_LIMIT_PER_MINUTE` (default `600`, `0` turns it off) caps public storefront
   reads per client IP, and the client IP comes from the socket and `TRUST_PROXY_HOPS`. Behind a
   proxy with `TRUST_PROXY_HOPS=0`, every shopper shares the proxy's address and one budget. With
   `HTTP_WORKERS` above 1 the primary holds the counts for all workers. The counts are per host:
   keep an edge limit as well if more than one host serves traffic.
   `ADMIN_RATE_LIMIT_PER_MINUTE` (default `600`, `0` turns it off) caps admin, Config-as-Code and
   MCP requests per client IP, counted before authentication.
   `AI_GENERATION_RATE_LIMIT_PER_MINUTE` (default `30`, `0` turns it off) caps AI summary and
   reply-draft model calls per actor, over HTTP and MCP together.
   `AI_GENERATION_TENANT_RATE_LIMIT_PER_MINUTE` (defaults to the per-actor limit, `0` turns it off)
   caps the same calls for all actors in one tenant. A call counts against both limits or
   neither: a refusal by either one costs the other nothing. A caller who joins a summary that is
   already being generated for the same input makes no model call and is not charged. Joining
   holds within one worker, so with `HTTP_WORKERS` above 1 two workers can each generate the
   same summary. The order of saved summaries holds across workers and hosts: each model call
   takes a number from a PostgreSQL sequence first, and a summary of the same reviews never
   replaces one from a later call. A call whose reviews changed while it ran saves nothing and
   returns `stale_revision`.
7. To receive moderation alerts, subscribe an outbound webhook endpoint to
   `moderation.sla_breached`, `moderation.flagged_day_3` and `moderation.flagged_day_10`. The
   background worker records the alerts whether or not an endpoint exists, and
   `GET /v1/admin/moderation/alerts` lists them. `moderation.abuse_reported` fires once per
   review when 3 distinct shoppers have reported it. The review stays published.
   `GET /v1/admin/reviews/:reviewId/reports` lists the reports.
8. Point the video provider's webhook at `POST /v1/webhooks/video/cloudflare_stream` or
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

## 4. Host integrations

- **Install on Shopify.** Use Shopify managed installation. `shopify.app.toml` sets
  `use_legacy_install_flow = false`, so Shopify grants the scopes at install time. Set
  `SHOPIFY_ADMIN_SESSION_AUTH_ENABLED=true` on the API. On the first embedded Studio request the
  API provisions the shop and runs token exchange. `POST /v1/admin/setup/reconnect` runs token
  exchange again.
- **Install with OAuth.** Archway Commerce installs through OAuth, because managed installation
  is Shopify only. On Shopify, use OAuth only to recover a store that has no working offline token
  after reconnect. Register `/v1/auth/shopify/callback` or `/v1/auth/commerce/callback` on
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
  `Cache-Control: no-store`. Every signed request must send `X-Archway-Actor-Kind`: `person` with
  `X-Archway-Role` `lead` or `moderator`, or `agent` with no role or the role `agent`. A request
  without an actor kind, or an agent with a human role, gets `401`. The timestamp may run at most
  60 s ahead of the server clock. To block replays inside the skew window, also sign and send
  `X-Archway-Nonce` (16 to 128 characters from `A-Z a-z 0-9 _ -`).

**Verify.** The product page shows the widget and server-rendered JSON-LD. An unauthenticated
`/v1/admin/*` request and an unsigned `commerce-render` request both return `401`.

## 5. Migrate live reviews

1. Run the [disposable rehearsal](migration-rehearsal.md) first. Record the rollback owner
   and the current owner of each live widget, rating writer, feed and sender. Save the
   pre-cutover profile. Apply a staging profile with `export`, `diff`, then `apply`. Verify
   `requestPolicy.enabled = false`, `requestPolicy.senderAdapter = "capture"` and
   `widgets.metafieldSyncEnabled = false` by exporting it again. Keep external providers
   disconnected during rehearsal. The rating switch does not pause other worker operations.
2. Export reviews from the previous vendor. Record independent source totals by product, visibility and star rating before relying on the file. For Yotpo, collect Q&A separately and plan a final overlapping export at least 24 hours after the last source submission. For Judge.me, split exports at the 100,000-review file limit. For Okendo, compare attributes, incentives, variants and video separately.
   [Compare both Yotpo exports](notes/yotpo-overlap.md) and investigate changed records and explicit removal labels. An omitted review alone cannot establish deletion.
3. In Catalog & feeds → Import, check the preview against those totals. Resolve missing publication flags, private reply visibility, unreadable records, dates and omitted disclosures before sending data. The preview is advisory. It cannot validate product matches, tombstones, remote media or prior imports. Log aggregate discrepancies only.
   Select **Check against store** and save the row report. Compare all parts against the independent source total. A repeated item across parts can merge at import. Resolve ambiguous product IDs and validate variant mappings first. [Eligible rating-only rows](reviews-integration.md#import-safeguards) contribute published stars without invented review text. Check text feeds separately. Stop if any discrepancy is unexplained.
4. Import at `/v1/admin/imports`.
   The Studio copies the pictures of a CSV file afterwards, through `/v1/admin/imports/pictures`. Keep
   its browser tab open until the page shows the result. Do this while the previous vendor still
   serves the pictures. Importing the same file again gets the ones that are missing.
5. After a failed import, preview the same file again. Prior slices can have committed. Check
   each merge before retrying and verify the counts after recovery. The importer refuses an
   exact replay of a completed file. Reconcile the final delta, including any changes to
   visibility or replies, and prior requests, including suppressions. Confirm only one system
   will send requests or write ratings during the handoff. Only after an approved handoff on
   Shopify, stop the old rating writer, verify it is idle, enable
   `widgets.metafieldSyncEnabled` and run a rating sync drain.

**Verify.**

- Count the preview records against every nonblank source row. The write report counts normalized records, so invalid and unreadable records can be absent from that count. Explain all differences, including unmapped rows and conflicts. Run the [rating comparison](reviews-integration.md#compare-independent-ratings) against independent snapshots.
- Compare published counts and each 1–5 star bucket for every product and store reviews, before and after grouping. Explain every difference, including merges and erasures. On 10 representative product pages verify the displayed average and count, replies, badges and media.
- Before accepting **Export ratings**, run the read-only [published rating check](../scripts/check-published-ratings.sql) in the authorized store's existing app-role transaction. Use the verified tenant context and a bounded statement timeout. Record only the two counts. Require one result row, zero mismatches and a published count that reconciles with the source. No row, a timeout or a mismatch leaves the gate open. This compares the stored rating with the published revision, including missing revisions. It does not check vendor totals or moderation eligibility. Investigate discrepancies before any switch.
- Before switching, complete the [migration checks](reviews-parity.md#1-switch-a-store-safely). Record any unresolved items and keep the original service available for rollback.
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
3. Set `requestPolicy.enabled = false`, `requestPolicy.senderAdapter = "capture"` and
   `widgets.metafieldSyncEnabled = false` in the profile. Export and check all three values.
   Pause the previous sender until deliveries, offers and suppressions reconcile.
4. Stop the Archway service with `SIGTERM` and wait for every instance to exit. Disabling
   rating sync leaves rating jobs open. It cannot cancel an in-flight write or stop other
   work, including widget updates. Confirm no Archway writer remains active.
5. On Shopify, restore the previous vendor's `reviews.rating` metafields with its sync. Confirm a product page
   shows the previous values.
6. Point Google Merchant Center and the syndication partners back at the previous vendor.
7. Keep the service stopped. Re-enabling sync allows the worker to drain open rating jobs
   and overwrite the restored metafields. Leave the database and the secret sets in place for diagnosis. Record what
   ran, what was verified, the blocker and the remaining owner actions in the cutover ticket.

### Email withdrawals before a first order

The trusted relay must resolve the customer from a host-owned association in the
authorized workspace. Pass that ID in the separate customerId binding to
receiveEmailOptOut. Never copy the ID from the event into the binding. A missing
association still requires a matching order. On an unknown or mismatched recipient,
pause invitations until the host reconciles the binding and replays the same event.
Acknowledge only a committed result of applied or duplicate.
