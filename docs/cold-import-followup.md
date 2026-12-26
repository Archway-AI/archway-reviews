# First-load review imports

On a fresh PostgreSQL 18.4 database, the 3,000-review Yotpo fixture took a median 7,477 ms before the change and 2,073 ms with it. Five alternating trials per version all created 3,000 reviews and 12,000 publication jobs. The improvement is specific to cold parent lookups. On an analyzed database the ranges overlapped.

## What changed

The [importer](../src/service/importers.ts) inserts up to 500 reviews in a transaction, followed by revisions, references, publication decisions and other dependent rows. PostgreSQL checks the parent for each foreign key. Before table statistics exist, a connection can cache a plan that scans a tenant's email index for each review ID. The first diagnostic observed 4,500 probes of `review_tenant_email` across the first slice's writes. They fetched 1,127,250 entries.

While fewer than 500 reviews have been created by an import, each slice creating new rows now makes one extra SQL call before the first dependent insert. If the planner has no positive row estimate for `public.review` and the connection is in automatic mode, `set_config` selects custom plans for the remainder of that transaction. The default full slice then gives PostgreSQL a chance to choose a new plan against a larger table. In the trace, the next slice used the existing unique `(tenant_id, id)` index. A separate experiment disabling bitmap scans left the costly lookups intact.

The first slice still incurs extra planning and broad probes. Small slices incur more round trips before reaching 500 created reviews. Fresh and warm stores share one table, so this policy is about its statistics, independent of store age. It cannot repair every stale positive estimate or evict a generic plan cached by earlier activity on the same pooled connection. The importer leaves explicit planner modes, foreign keys, transaction boundaries, roles and row security intact. Commit and rollback restore the previous mode. Reverting this application change requires no data migration or database settings change.

## Check the mechanism

Use disposable PostgreSQL 18 and the normal frozen workspace installation. The [regression](../test/service/import-fk-plan.test.ts) measures the difference in backend table and index tuple counters around the actual outbox insert, excluding the other writes. The [15,001-row profile](../test/service/migration-cold-write.test.ts) executes each profiled insert once with EXPLAIN ANALYZE and has the fixture owner analyze the parent table after batch 12.

```sh
unset TEST_DATABASE_URL
REVIEWS_COLD_WRITE_PROFILE=1 pnpm test --silent=false --maxWorkers=1 \
  test/service/import-fk-plan.test.ts test/service/migration-cold-write.test.ts
```

| Batch of 2,000 jobs | Parent visits at 278f790 | Parent visits at f433095 |
| ------------------- | -----------------------: | -----------------------: |
| First               |                  501,000 |                  501,000 |
| Second              |                1,501,000 |                    2,000 |
| Third               |                2,501,000 |                    2,000 |

The first measured run of the longer profile on the revised code took 5.569 ms at the median for all 2,000 parent checks in an outbox batch before analysis. The repeat took 5.301 ms. After analysis the medians were 5.656 and 5.403 ms. The first batch in the first run still spent 192.462 ms in these checks. Both runs verified 15,001 reviews and 60,004 jobs. The [earlier diagnostic](migration-rehearsal.md#first-load-diagnostic) used different machine loads.

## Repeat the timing comparison

Use `278f790b7e65b95eabeb02c6fcd73d33d9fed8a6` as baseline and `f433095e1031cd1ac1e450c487722a0e00c6ba87` as candidate. Alternate baseline then candidate five times for each condition, with a new database per import. The timing includes CSV hashing, parsing, matching, writes and transaction completion. Setup, fixture seeding, statistics maintenance and post-run counts are outside it. The two conditions have different input sizes. Compare versions within a row only.

| Condition                                             | New reviews |   Jobs | Baseline median (range), ms | Candidate median (range), ms |
| ----------------------------------------------------- | ----------: | -----: | --------------------------: | ---------------------------: |
| No earlier reviews                                    |       3,000 | 12,000 |         7,477 (6,178–7,733) |          2,073 (1,783–2,675) |
| 3,000 earlier reviews for a different store, analyzed |       1,500 |  6,000 |               632 (521–751) |                641 (479–927) |

To reproduce, use the same `createWorld`, one-connection `reviewsAppPool`, product resolver and 500-row batches as the regression. Use the fixture's row generator with the indicated count, replacing the body with `Test review number ${i}`. For the second condition call `seedDecidedReviews(w.pool, (await w.tenant()).id, w.clock.now(), 3000)` and `w.pool.query("analyze public.review")` before timing. Disable counter instrumentation for elapsed runs. Time only `importCsvStream` with its hash arguments. Require the exact created count, tenant review total and four jobs per review.

The shared 12-core Studio was busy, with one-minute load around 144 during these trials. PostgreSQL durability settings in the disposable harness differ from production. The measurements exclude host APIs, partner traffic and simultaneous imports. Repeat those workloads on staging with normal durability before changing any operator policy.
