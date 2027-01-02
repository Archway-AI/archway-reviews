# First-load review imports

The first fix limited parent reads on a new PostgreSQL 18.4 connection. Alternating two connections with existing plans exposed a second problem. For the third batch of 2,000 publication jobs the importer still visited 2,501,000 entries. With the follow-up it visited 2,000. The change trades planning time for bounded reads during initial growth. Some small, partially warmed imports took longer.

## What changed

The [importer](../../src/service/importers.ts) inserts up to 500 reviews in a transaction, followed by revisions, references, publication decisions and other dependent rows. PostgreSQL checks the parent for each foreign key. Before table statistics exist, a connection can cache a plan that scans a tenant's email index for each review ID. The first diagnostic observed 4,500 probes of `review_tenant_email` across the first slice's writes. They fetched 1,127,250 entries.

In `6524116` the importer requested transaction-local custom plans until it had created 500 reviews. The next slice then used the existing unique `(tenant_id, id)` index on a fresh connection. Disabling bitmap scans in a separate experiment left the costly lookups intact. The initial fix missed connections that had cached the broad plan before the import began.

Each slice creating new rows now checks `public.review` before insertion until the planner reports a positive row estimate. An already analyzed table needs just one check per import. Otherwise each slice takes one SQL round trip for the check.

- If the table has no pages, remember the PostgreSQL backend ID for this import only. That session can return to automatic planning after 500 creations.
- While statistics remain unavailable, other backends in automatic mode use transaction-local custom plans, even if they missed the first slice.
- An explicit planner mode always wins. Commit and rollback restore the session. The importer leaves foreign keys, transaction boundaries, roles and row security intact. Reverting this application change requires no data migration.

The first slice still incurs broad probes. Physical emptiness is a performance hint. It cannot prove the absence of an earlier failed foreign key check, and PostgreSQL can reuse backend IDs. Neither property establishes tenant identity. The guard cannot repair a stale positive row estimate. All stores share the same parent table.

## Check the mechanism

Use disposable PostgreSQL 18 and the normal frozen workspace installation. The [regression](../../test/service/import-fk-plan.test.ts) measures the difference in backend table and index tuple counters around the actual outbox insert, excluding the other writes. The [15,001-row profile](../../test/service/migration-cold-write.test.ts) executes each profiled insert once with EXPLAIN ANALYZE and has the fixture owner analyze the parent table after batch 12.

```sh
unset TEST_DATABASE_URL
REVIEWS_COLD_WRITE_PROFILE=1 pnpm test --silent=false --maxWorkers=1 \
  test/service/import-fk-plan.test.ts test/service/migration-cold-write.test.ts
```

| Batch of 2,000 jobs | Parent visits at 278f790 | Parent visits at 6524116 |
| ------------------- | -----------------------: | -----------------------: |
| First               |                  501,000 |                  501,000 |
| Second              |                1,501,000 |                    2,000 |
| Third               |                2,501,000 |                    2,000 |

The first measured run of the longer profile on the revised code took 5.569 ms at the median for all 2,000 parent checks in an outbox batch before analysis. The repeat took 5.301 ms. After analysis the medians were 5.656 and 5.403 ms. The first batch in the first run still spent 192.462 ms in these checks. Both runs verified 15,001 reviews and 60,004 jobs. The [earlier diagnostic](../migration-rehearsal.md#first-load-diagnostic) used different machine loads.

## Alternating pooled connections

Two one-client pools use the application role. Both insert 16 outbox rows for a different store before the measured import. Each subsequent slice goes to the other pool. The regression checks actual backend IDs, query counters, review and job totals, and session settings.

| Batch of 2,000 jobs | Before follow-up | After follow-up |
| ------------------- | ---------------: | --------------: |
| First               |          501,000 |         501,000 |
| Second              |        1,501,000 |           2,000 |
| Third               |        2,501,000 |           2,000 |
| Fourth              |        3,485,000 |           2,000 |

Forcing custom plans on every unanalyzed slice, even for a fresh backend, cost a median 265.695 ms in outbox foreign key checks during the first 12 batches of the 15,001-row profile. Allowing the first writer on an empty table to reuse its plans brought this to 5.243 ms before analysis and 5.423 ms afterward. Both verified 15,001 reviews and 60,004 jobs. The shared machine was heavily loaded.

For elapsed comparisons, alternate the order of the two versions over five pairs, starting with `eebd141` then `5681e5b`. Use the same two pools and CSV generator as the regression, fresh databases per trial, and no tuple counters. Time `importCsvStream` including hashing. Count SQL calls inside that interval. Check four jobs per new review. One-minute load ranged from 184 to 218 on the 12-core Studio.

| Previous activity on each backend      | New reviews | Calls before → after | Before median (range), ms | After median (range), ms |
| -------------------------------------- | ----------: | -------------------: | ------------------------: | -----------------------: |
| Imported 16 reviews                    |       3,000 |            123 → 128 |      9,325 (7,933–13,489) |      5,511 (5,145–8,030) |
| Inserted 16 outbox rows only           |       2,000 |              87 → 90 |       3,275 (2,601–4,325) |      4,342 (3,744–6,529) |
| Inserted 16 outbox rows after analysis |       1,000 |              51 → 51 |             732 (504–794) |          750 (438–1,082) |

For the first row prime each connection by importing 16 published Yotpo rows using `278f790` for a separate tenant. For the second use the regression setup. For the third seed 3,000 sibling reviews and analyze the parent before inserting 16 outbox rows per connection. All five full-import pairs improved. With only the outbox plan cached, planning the other constraints again added time in four of five pairs. The analyzed ranges overlap. These are synthetic backfills and provide no production latency guarantee.

## Initial single-connection comparison

Use `278f790b7e65b95eabeb02c6fcd73d33d9fed8a6` as baseline and `6524116b2249ed12acaaf8c5d58eafdf99c362bb` as candidate. Alternate baseline then candidate five times for each condition, with a new database per import. The timing includes CSV hashing, parsing, matching, writes and transaction completion. Setup, fixture seeding, statistics maintenance and post-run counts are outside it. The two conditions have different input sizes. Compare versions within a row only.

| Condition                                             | New reviews |   Jobs | Baseline median (range), ms | Candidate median (range), ms |
| ----------------------------------------------------- | ----------: | -----: | --------------------------: | ---------------------------: |
| No earlier reviews                                    |       3,000 | 12,000 |         7,477 (6,178–7,733) |          2,073 (1,783–2,675) |
| 3,000 earlier reviews for a different store, analyzed |       1,500 |  6,000 |               632 (521–751) |                641 (479–927) |

To reproduce, use the same `createWorld`, one-connection `reviewsAppPool`, product resolver and 500-row batches as the regression. Use the fixture's row generator with the indicated count, replacing the body with `Test review number ${i}`. For the second condition call `seedDecidedReviews(w.pool, (await w.tenant()).id, w.clock.now(), 3000)` and `w.pool.query("analyze public.review")` before timing. Disable counter instrumentation for elapsed runs. Time only `importCsvStream` with its hash arguments. Require the exact created count, tenant review total and four jobs per review.

The shared 12-core Studio was busy, with one-minute load around 144 during these trials. PostgreSQL durability settings in the disposable harness differ from production. The measurements exclude host APIs, partner traffic and simultaneous imports. Repeat those workloads on staging with normal durability before changing any operator policy.
