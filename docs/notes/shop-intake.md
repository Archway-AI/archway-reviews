# Check a store’s Shop batches

In Studio, open **Catalog → Syndication → Shop app**. A store lead can select **View Shop batches** and **Refresh Shop batches**. Verify the domain first. The history comes from Archway’s PostgreSQL records. It cannot confirm that Shop is connected, that a review may be reused or that it appeared in Shop.

## What a batch tells you

- The list shows the ten most recently started Shop batches, newest first. A private batch key breaks timestamp ties. The response never includes the key, hashes, review text, author, ratings or internal notes.
- Created includes reviews queued for moderation at intake. Matched existing, skipped after erasure, unmapped and conflict counts come from the importer. Counts describe processing at that time. Do not add the queue count to the created count or infer current publication from either.
- A failed batch may have committed some rows. A running, failed, undated or inconsistent completion has no usable totals. Studio also withholds all six counts if one is absent or invalid. Each must be an integer from 0 to 1,000, with queued no larger than created.
- Invalid rows and duplicates may be filtered before a batch exists. An empty history means only that no local batch was found. Check the authorized source record before considering a repeat submission.

## Access and writes

`GET /v1/admin/shop-app/intake` accepts no parameters. It requires an authenticated person with the lead role, an active Shopify tenant, and an installed Shopify record with a matching shop domain. Case is ignored for the domain. A missing install is ineligible, including for signed service requests. App Bridge resolves an existing installation for Shop operations. The ordinary managed setup route still handles first visits. Neither this report nor its refresh calls Shopify or submits an import.

Manual product sync is separate. In a live store it can replace a Shopify metafield with a summary and up to 100 recent public reviews, including author names. Check the product and domain before confirming. Changing the ID cancels confirmation. Shadow Studio disables manual sync. Sample mode uses in-memory data. The server checks the installation before a manual sync and rechecks during preparation. A changed tenant lifecycle during a lease wait or session lookup invalidates the operation. The service does not hold a database transaction during the host call. A request already in flight can still reach the host. Check Shopify before retrying an uncertain result. No receipt here establishes a Shop listing.

## Upgrade and recovery

Apply [migration 0067](../../migrations/0067_shop_intake_recent.sql) before enabling the endpoint, following the existing migration gate. For a large table, have the database owner review capacity and schedule the following exact prebuild outside a transaction on the approved target.

```sql
create index concurrently shop_intake_recent
  on public.import_batch (tenant_id, created_at desc, id) where source = 'shop_app';
```

Check for an existing index first. The migration validates table, readiness, validity, key order and predicate even when the name already exists. A failed or incompatible prebuild stops the migration. Preserve it for owner review. Roll back the application and Studio together if necessary. Leave the additive index and receipts in place. No review replay, notification, publication or production migration is part of this change.

## Reproduce the checks

Run the following in the local development environment with PostgreSQL 18 binaries and the repository toolchain. Keep `TEST_DATABASE_URL` unset. The optional profile seeds a disposable database. The browser script needs the built Studio and the existing Playwright environment.

```sh
pnpm test --maxWorkers=1 test/api/managed-shopify-provision.test.ts test/api/wave9-integration.test.ts test/store/release-migration-scale.test.ts test/service/retail-syndication-delivery.test.ts
REVIEWS_SHOP_INTAKE_PROFILE=1 pnpm test --maxWorkers=1 --silent=false test/store/shop-intake.test.ts
pnpm --dir apps/admin test --maxWorkers=1 test/shop-intake-panel.test.tsx
pnpm --dir apps/admin build
node scripts/check-shop-intake.mjs
```

On Studio, the initial 100,001-row mixed fixture read ten rows after a sequential scan and used 1,729 shared hits. Local p50, p95 and p99 were 13.22, 32.10 and 51.70 ms. After the partial index and installation checks, the query read ten index entries, used eight shared hits and wrote no temporary blocks. The index used 5,505,024 bytes. The one-connection app-role transaction measured 0.59, 0.92 and 1.28 ms across 101 timed reads after one warmup. Each transaction executes one history query plus transaction setup and completion. These were separate local runs under variable load. They do not establish end-to-end latency, partner ingestion or a production service target.

The S09 entry covers local Shopify intake only. Rights, authorized upstream synchronization, listing confirmation and revocation remain open. There is no corresponding Archway Commerce marketplace claim.
