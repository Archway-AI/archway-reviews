# Reviews selected by the store

## Merchant workflow

A lead opens a published review in Studio and chooses **Check selection**. Check the displayed published revision, then choose **Feature this review** or **Remove from selection**. A change affects integrations that opt into the selected feed. It does not approve a pending edit, post a reply, send mail or change ordinary ranking, rating counts, averages or structured data. Do not present picks as a representative sample. Show **Selected by the store** next to them, including in media dialogs. A storefront integration must opt in separately.

GET `/v1/admin/reviews/:id/feature` requires a lead. POST takes the same four fields, with the desired `featured` boolean. The positive integer `revision` identifies the published text. The string `generation` identifies the installation. The integer `version` identifies a selection change. Concurrent changes are serialized under tenant, redaction and review locks. A matching no-op within the allowed version range returns the current version. At version 2,147,483,646 only removal is valid. Version 2,147,483,647 is read-only. These limits apply before the no-op check. After an uncertain response or a 409, read again and inspect the current state before making another change. Shadow mode denies writes.

A pending edit leaves the original selection in place. Publishing a replacement, withdrawing or erasing clears approval metadata. Reverting does not restore it. Disabling an installation hides the selection. A new generation cannot reuse it. Reinstalling requires explicit selection again. The database stores the current approval actor and time with the review. This is not an immutable history of past approvals.

## Public integration

GET `/v1/:publicKey/featured-reviews` with no parameters returns `selection` equal to `merchant`, `reviews` and `config`. It returns up to 12 current picks, newest first with descending review ID for ties. It uses the public card projection and the active widget settings. Preserve all disclosures. Never show private approval fields. Use the normal reviews endpoint for the complete headline summary. This endpoint does not supply a summary or cursor.

Validate the marker, shape and review disclosures before display. Hide the selection on empty or invalid responses. Do not substitute a recent page. Respect `Cache-Control: no-store` and refresh after store changes. Other reviews and reports remain available. A public response already shown in the browser does not update until the client reloads.

## Rollout and recovery

1. Verify PostgreSQL 18, the deployed migration history through 0069, rollback readiness and lock, disk and replication headroom. Retain the existing gates. The normal migrator runs pending files consecutively. Its five-second lock timeout limits each lock wait, not the time spent holding a lock.
2. For a busy table, first stage a reviewed migration directory containing exactly the original 0001 through 0070 files. In the authorized migration job, import `migrate` from `src/store/migrate.ts` and call `await migrate(pool, stagedDir)` with that directory. Do not use `pnpm migrate` for this step. Its CLI ignores directory arguments and would also run 0071. Confirm 0070 committed before starting the scan. Keep feature traffic off. A regular index build during 0071 can block writes throughout the build.
3. Have the authorized database operator build the index outside a transaction on busy installations.

```sql
CREATE INDEX CONCURRENTLY review_feature_recent
    ON public.review (tenant_id, featured_generation, submitted_at DESC, id DESC)
    WHERE featured_revision IS NOT NULL AND state = 'published';

SELECT indisvalid, indisready, pg_get_indexdef(indexrelid)
FROM pg_index
WHERE indrelid = 'public.review'::regclass
  AND indexrelid = 'public.review_feature_recent'::regclass;
```

4. Require one valid, ready index matching the definition in 0071. Inspect any failed or incompatible prebuild with the operator before proceeding. Run the full migrator to validate the constraint and record 0071. Confirm a second run is empty and the schema matches. Enable readers before exposing the Studio action. Require an empty initial selection.
5. If rollback is needed, disable the display and write controls, return to the previous application, and leave the forward migrations, index and withdrawal trigger installed. Before re-enabling, verify each pick is still intended. Do not replay stored requests.

## Local verification

Use disposable PostgreSQL 18 with no external test URL. Browser tests require a built Studio, local Chromium and Playwright Core. These commands exercise both host fixtures, including disabled installations and an unchanged full rating summary.

```sh
unset TEST_DATABASE_URL
pnpm test --maxWorkers=1 test/api/review-feature.test.ts test/api/featured-reviews.test.ts test/runtime/w1-storefront-cors.test.ts test/store/release-migration-scale.test.ts test/store/pg-contract-gate.test.ts
pnpm build:admin
REVIEWS_FEATURE_BROWSER=1 pnpm test --silent=false test/api/selection-browser.test.ts
REVIEWS_FEATURE_PUBLIC_PROFILE=1 pnpm test --silent=false test/store/feature-public-profile.test.ts
REVIEWS_FEATURE_PUBLIC_PROFILE=1 REVIEWS_FEATURE_BASELINE_FIRST=1 pnpm test --silent=false test/store/feature-public-profile.test.ts
```

The warm, serial profile restores the index in an isolated test clone. With 13 of the oldest reviews selected out of 100,001 published, the indexed p99 measured 2.05–2.29 ms across both orders on a local PostgreSQL 18.7 Mini. Without the index it measured 11.00–11.62 ms. A 17-review neighbor had indexed p99 of 1.92–2.40 ms versus 1.80–1.83 ms without. Each result used five statements and identical response bytes within the paired run. These measurements exclude browser networking, concurrent writers, production contention and provider behavior.
