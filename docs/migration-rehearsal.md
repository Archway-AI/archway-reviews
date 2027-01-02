# Review migration rehearsal

These checks use generated CSV files and an isolated PostgreSQL 18 cluster. They exercise
the import service under `reviews_app`, including row-level security. They use a local
product resolver, a capture callback for Shopify rating writes and no Commerce rating
writer. They establish no live merchant, tier or partner acceptance.

## Reproduce

Use Node 24 and pnpm 10.34.7 with frozen dependencies. Point `PG_BIN` to PostgreSQL 18
if multiple versions are installed. Unset `TEST_DATABASE_URL` so the test harness creates
and removes its own temporary databases. Run the scale cases sequentially.

```sh
unset TEST_DATABASE_URL
pnpm test --maxWorkers=1 test/support/db.test.ts test/service/migration-cutover.test.ts \
  test/domain/expanded-importers.test.ts test/service/held-back-imports.test.ts \
  test/service/large-migration.test.ts test/service/import-reference-plan.test.ts
REVIEWS_LARGE_REHEARSAL=1 pnpm test --silent=false --maxWorkers=1 \
  test/service/import-reference-plan.test.ts test/service/large-migration.test.ts
```

The first command runs the small cases. The second adds six large imports across the two host configurations and prints
aggregate timings and buffer counts. Keep customer exports, connection details and
review text out of test logs.

## Check dates and buyer badges before cutover

For Yotpo, Judge.me and Okendo CSV files, verify the export timezone with the source
owner. Use `YYYY-MM-DD` for dates and an explicit offset for times. The importer
accepts ISO and SQL forms such as `2026-03-01T00:30:00.123+01:00` and
`2026-02-28 23:30:00 UTC`. A date alone starts at midnight UTC, including dates
with an explicit zone such as `2026-02-28 UTC`, `2026-02-28Z` or `2026-02-28 GMT`.
The importer also accepts `2026-02-28 15:30:45 GMT` and numeric offsets after
UTC or GMT. A bare numeric suffix on a date such as `2026-02-28-01` is ambiguous.
A timestamp without an offset uses UTC. Convert local wall times before import. CSV precision
stops at milliseconds.

Resolve every missing, ambiguous or invalid date in the source file before cutover.
For example, `02/03/2026` needs a date convention, and `2026-02-29` never occurred.
Studio flags unusable review dates. If imported anyway, a new text review uses the
import time and remains subject to its ordinary publication rules. The local purchase
check cannot grant a badge from that fallback time. A star-only row needs a valid
date to import. A reply without a usable timestamp uses the import time as well.
Reconcile older imports and badges separately. This change leaves existing records
alone.

Run the [date cases](../test/domain/vendor-dates.test.ts) and
[PostgreSQL round trips](../test/service/vendor-csv-fidelity.test.ts) in a non-UTC
timezone to catch accidental dependence on the importer's clock settings.

```sh
unset TEST_DATABASE_URL
TZ=America/Chicago pnpm test test/domain/vendor-dates.test.ts test/service/vendor-csv-fidelity.test.ts
```

Each host and source pair streams a six-row file one byte at a time. Check the
original IDs, variant, embedded CRLF, timestamps across midnight, and the order
fulfilled one second after an earlier review. Only the later purchase claim with
a valid timestamp earns a badge. A repeat upload fails, a private reply stays off
the storefront and hidden and gifted reviews stay held through the deadline sweep.
The fixture covers the local order ledger. It leaves host-supplied verification,
live catalogs and original disclosure wording open.

## What to reconcile

Run [the same cutover](../test/service/migration-cutover.test.ts) for Yotpo, Judge.me
and Okendo on each host. Check the following against separately specified counts.

1. With requests disabled, sender set to capture and rating writes paused, four published
   rows cover two products and one store review. Product 43 has two stars and no text.
   The product group includes products 42 and 43. One reply is public and one private.
2. Advance the test clock one day. The overlap adds a four-star review and matches two
   others. An unchanged imported reply becomes private. Neither reply is emailed.
   A previously published review is now hidden at the source. The importer opens one
   moderation item and preserves the prior publication decision. Replaying the completed
   file returns `command_conflict`.
3. [Compare ratings](reviews-integration.md#compare-independent-ratings). The discrepancy
   for product 42 is `[0,0,0,0,1]`, one extra five-star review. A lead verifies that the
   review describes another product and unpublishes it with a supporting quote. Never
   moderate to force a rating match. Recheck all products, the store and all five group
   buckets. The group changes from `[1,1,0,0,1]` to `[1,1,0,1,0]`.
4. Apply the active profile in the fixture. The capture callback gets two Shopify ratings,
   2.5 from two reviews and 2.0 from one. Commerce leaves the jobs open without a
   writer. Restore the paused profile, verify the exported settings, counts and import
   history, and check that the next drain makes no additional writes.
5. Erase the unrelated review. While erasure work is pending, preview and import a stale
   export with that review and one new entry. Check that the erased row has no product
   or rating in the preview, only the new row imports, and the group counts still exclude
   the erased review.

The [transaction test](../test/service/large-migration.test.ts) forces an outbox failure
in the second two-row slice of a five-row import. Two committed reviews, two references,
two decisions and eight publication jobs remain. Preview the same file again after
correcting the failure. Retry merges two reviews and creates three. All 20 publication
jobs are unique by review and kind. A completed-file replay must fail without side effects.

## Local scale results

On 2026-12-25, revision `cd99acf` passed all three transaction tests and all three
100,001-review cases in 246.60 seconds on a shared Apple M2 Max with 12 CPU cores,
64 GiB RAM, Node 24.22.2 and PostgreSQL 18.4. The disposable cluster disables
`fsync`, `synchronous_commit` and `full_page_writes`. Each source used a fresh database
in the same cluster, in the displayed order. Each part contained 50,001 rows, with one
shared ID. The additional 10,000-row overlap merged every row. Each of 100,001 IDs
matched its product, rating and published text. All 35 product and star buckets matched
both PostgreSQL rows and the merchant ratings export.

| Source   | Preview A / B, seconds | Import A / B, seconds | Import A / B, rows/s | Import A / B, Node CPU seconds | Merge 10,000, seconds | Ratings export, seconds | Node peak KiB |
| -------- | ---------------------: | --------------------: | -------------------: | -----------------------------: | --------------------: | ----------------------: | ------------: |
| Yotpo    |          7.046 / 3.325 |      122.532 / 16.285 |          408 / 3,070 |                  3.829 / 2.996 |                 0.786 |                   0.502 |       358,432 |
| Judge.me |          1.954 / 2.651 |       17.731 / 14.366 |        2,820 / 3,481 |                  2.654 / 2.810 |                 0.714 |                   0.459 |       399,392 |
| Okendo   |          2.544 / 4.040 |       26.140 / 14.446 |        1,913 / 3,461 |                  3.632 / 3.229 |                 0.890 |                   0.461 |       399,392 |

Peak memory is cumulative for the Node worker. The CPU and memory measurements exclude
PostgreSQL. A prior run with Judge.me first also took over 120 seconds for its initial
import. See the first-load diagnostic below. Single-run results cannot establish
a vendor ranking, production capacity or a latency improvement.

The [reference lookup test](../test/service/import-reference-plan.test.ts) runs
`EXPLAIN (ANALYZE, BUFFERS)` on a 500-ID slice before explicit `ANALYZE`. At 15,000
existing records, the old lookup visited 2,880,335 shared pages on a miss. Restricting
the join to matching references and reviews reduced that count to 349. A 500-hit slice
visited 706 pages. The metric counts repeated buffer accesses, including cache hits.
The regression bound allows 20 page visits per requested ID plus one per seeded row.

### Two-host repeat

The [26 December verification](notes/reviews-resumption.md#verification-on-26-december-2026) covers the subsequent cold query regression, the exact revision lookup, reply withdrawal and the final six scale cases.

On 25 December the expanded fixture passed all 12 cases in 345.63 seconds. Both hosts ran three transaction recovery tests and three scale tests. This run used the scenario changes committed in `9b886d9`. It exercised tenant host configuration in the local service with generated exports and a local product resolver. It did not access an installed store. Other work ran on the same machine.

Each scenario verified 100,001 distinct reviews after the overlapping imports, an additional 10,000-row merge, source IDs, text, ratings and all 35 star buckets. The lead rating snapshot succeeded. The row index rejected the over-limit set and the bulk cap stopped all follow-up writes. All times are milliseconds except where noted. The CPU column covers the Node worker during the two imports. Peak memory is cumulative.

| Host     | Source   |    Imports A / B |  Rows/s A / B | Node CPU A / B | 10k merge | Rating export | Reject index / bulk | Peak KiB |
| -------- | -------- | ---------------: | ------------: | -------------: | --------: | ------------: | ------------------: | -------: |
| Shopify  | Yotpo    | 126,984 / 11,589 |   394 / 4,315 |  3,296 / 2,426 |       653 |           417 |              22 / 6 |  350,592 |
| Shopify  | Judge.me |  10,692 / 11,350 | 4,677 / 4,406 |  2,232 / 2,519 |       517 |           400 |              22 / 7 |  371,632 |
| Shopify  | Okendo   |  13,305 / 13,037 | 3,758 / 3,835 |  2,683 / 3,010 |      1295 |           438 |             24 / 11 |  405,696 |
| Commerce | Yotpo    |  23,002 / 12,159 | 2,174 / 4,112 |  2,277 / 2,522 |       571 |           403 |              21 / 7 |  405,696 |
| Commerce | Judge.me |  12,762 / 12,974 | 3,918 / 3,854 |  2,026 / 2,628 |       765 |           413 |              24 / 7 |  418,480 |
| Commerce | Okendo   |  30,257 / 21,061 | 1,653 / 2,374 |  3,443 / 3,419 |       895 |           419 |              22 / 9 |  422,544 |

A separate repeat of the disposable 15,001-row profile observed 552.959 ms across 2,000 foreign-key trigger calls on the twelfth outbox batch. After updating table statistics, the next batch spent 5.612 ms across the same number of calls. The two batches wrote different rows. This is a diagnostic for a cold table, with the same production qualifications as the original profile.

### Identity checks on 26 December 2026

The original Judge.me Commerce case exceeded its 600 s limit while checking the imported rows. The revised [test](../test/service/large-migration.test.ts) joins generated ordinals to external references and published revisions, then counts both linked rows and rows with the expected publication state, product, rating and body. Each count must equal 100,001. Swapping two external IDs in each small fixture leaves all five reviews linked but only three correct. The test detects this even when all rating buckets are unchanged. The test does not independently verify source order IDs or timestamps.

All 12 cases passed in 276 s on PostgreSQL 18 at `cc8e15ff`. Each large case imported two parts of 50,001 rows, replayed 10,000 rows, checked identities and all 35 product and rating buckets, and exercised both over-limit refusals. Each small case rolled back a failed slice and resumed. Timings are single observations in milliseconds on a busy host. RSS is the cumulative high-water mark of the Node worker.

| Host     | Vendor   |   Imports A / B | Overlap | Identity check | Export | Peak KiB |
| -------- | -------- | --------------: | ------: | -------------: | -----: | -------: |
| Shopify  | Yotpo    | 15,130 / 50,662 |  10,107 |            416 |    702 |  385,552 |
| Shopify  | Judge.me | 19,004 / 17,459 |   1,098 |            195 |    822 |  390,240 |
| Shopify  | Okendo   | 18,189 / 13,434 |     818 |            208 |    695 |  423,488 |
| Commerce | Yotpo    | 13,109 / 12,871 |     544 |            121 |    467 |  427,824 |
| Commerce | Judge.me | 10,363 / 11,838 |     527 |            114 |    447 |  427,824 |
| Commerce | Okendo   | 10,943 / 11,527 |     673 |            103 |    420 |  433,168 |

For a plan comparison, run `EXPLAIN (ANALYZE, BUFFERS)` on the old and new identity checks against the same synthetic tenant immediately after overlap. Record the statistics and worker counts for each plan. Three runs of each query on the already analyzed Judge.me Commerce tables returned the same result. Median execution fell from 231.519 to 107.708 ms and shared buffer hits from 803,386 to 8,748. The new plan launched two workers and read and wrote 1,442 temporary blocks each way, up from 645. These later plans cannot explain the exact plan that timed out or bound worst-case performance. This change only affects the verifier.

## First-load diagnostic

Run the [opt-in profile](../test/service/migration-cold-write.test.ts) on its own.
The test skips when `TEST_DATABASE_URL` is set. It records only aggregate counters.

```sh
unset TEST_DATABASE_URL
REVIEWS_COLD_WRITE_PROFILE=1 pnpm test --silent=false --maxWorkers=1 \
  test/service/migration-cold-write.test.ts
```

On a new disposable cluster, import 15,001 generated Yotpo rows using one application
connection. Instrument the existing revision and outbox inserts with
`EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)`. This command executes each insert,
so use it only in a disposable rehearsal and execute the statement once. After the
first 12 committed batches of 500, have the fixture owner run `ANALYZE public.review`
on a separate connection. Compare with the next 18 full batches. Exclude the final
one-row batch from timing. Verify 15,001 reviews and 60,004 publication jobs.

| Operation                          | Before, p50 ms | After, p50 ms |
| ---------------------------------- | -------------: | ------------: |
| Insert 2,000 outbox jobs           |      1,303.023 |        17.469 |
| Outbox foreign key trigger alone   |      1,295.779 |         5.498 |
| Insert 500 revisions               |        222.383 |         9.388 |
| Revision foreign key trigger alone |        216.885 |         1.653 |

At the first cutoff, `pg_stat_user_tables.idx_tup_fetch` for `review` reached
162,060,500. It increased by 82,500 by the last observation. These counters can
lag. Median outbox WAL stayed at 916,559 bytes per batch. No checkpoints ran.
Of 431 active samples from `pg_stat_activity` at roughly 100 ms intervals, six
reported `DataFileExtend` and 425 reported no wait. Short waits can escape sampling.

A repeat using the committed profile and sampling only the importer connection found
median outbox insert times of 944.702 and 18.475 ms before and after the refresh.
The foreign key accounted for 912.734 and 8.089 ms at the median. The index tuple
fetch counts and median WAL volume matched the first run. Four of 383 active samples
reported `DataFileExtend`, and the rest reported no wait. Both runs used a busy
shared host.

These runs point to foreign key lookup costs before the planner has fresh statistics.
For a slow initial load, inspect the table's last analysis, index tuple fetches and
foreign key trigger timings in staging. Ask the database operator to assess a
statistics refresh after a representative initial slice. Keep the application role
and database settings unchanged. Repeat with production-like durability and concurrent
workloads before setting a maintenance cadence or a throughput target.

## Rating reconciliation in Rust and TypeScript

Run `node scripts/benchmark-migration-reconciliation.ts` with Node 24 and a local
Rust compiler supporting edition 2024. The script compiles the adjacent Rust source
with `rustc -O` in a temporary directory and uses no network or packages. Each pair
compares the current TypeScript function and a fresh Rust child using the same
generated snapshots. The caller encodes tab-separated records, sends them on stdin
and parses the JSON response. The Rust timer covers parsing, comparison and JSON
formatting. The end-to-end child timer includes conversion and process startup.

On the same machine with Node 24.22.2 and rustc 1.95.0, all 108 pairs returned
identical reports, including missing subjects, ordering, reasons and signed counts.
Both rejected four invalid inputs. Each size used five warmups and 31 measured
pairs with alternating order. Timings are milliseconds at p50 / p95 / p99. For this
sample size the last percentile is the maximum. Median child startup alone took
4.063 ms.

| Subjects per snapshot | Differences |              TypeScript |     Rust inside child |          Rust end to end |
| --------------------: | ----------: | ----------------------: | --------------------: | -----------------------: |
|                     7 |           0 |   0.019 / 0.069 / 0.077 | 0.005 / 0.008 / 0.010 |    4.156 / 6.035 / 8.189 |
|                 1,000 |          61 |   0.714 / 1.529 / 2.285 | 0.388 / 0.624 / 0.701 |   5.000 / 8.297 / 10.664 |
|                10,000 |         591 | 6.334 / 29.143 / 34.863 | 4.299 / 7.291 / 8.267 | 15.993 / 40.878 / 42.509 |

Keep TypeScript for this call. The large migration above yields just seven product
records. Even at 10,000 subjects the child process costs more than it saves. This
experiment excludes database time, file parsing and compilation, and makes no claim
about a persistent worker, Wasm or other import stages. No production path calls
the benchmark.

For standalone JSON files, use the [separate command benchmark](notes/rating-files.md).
It includes file parsing, inventory, output and process startup for both engines.

## Release gates still open

Obtain independently counted licensed exports, including Yotpo Q&A and a final
overlapping window of at least 24 hours. Reconcile edits, deletes, disclosures, variants,
attributes, media permissions and transfers, suppressions, outstanding offers and
invitations. Verify storefronts, feed ownership, request delivery and rollback against
real host configurations under the [pilot runbook](pilot-cutover-runbook.md#5-migrate-live-reviews).
Keep the previous provider available and pause the switch for any unexplained difference.
