# Judge.me split export rehearsal

The [split rehearsal](../../test/service/judgeme-split-rehearsal.test.ts) checks
a complete overlapping date in synthetic Judge.me files. It complements the
[three-vendor rehearsal](../migration-rehearsal.md) with Studio's CSV splitter,
progress aggregation and typed admin client. Before previewing either file, the [submission window check](yotpo-overlap.md#check-dates-in-split-exports) must pair every overlapping ID at the same instant with no unexplained gap. The client calls the admin
handler in memory as a synthetic lead. The importer and verification queries
use the tenant-scoped application role on disposable PostgreSQL 18.

## Run

Use a clean checkout with the repository dependencies installed. Leave
`TEST_DATABASE_URL` unset. The first command runs the small regression on
both hosts. The second also runs the two large cases, one worker at a time.

```sh
repo-run pnpm test --maxWorkers=1 test/service/judgeme-split-rehearsal.test.ts
REVIEWS_LARGE_REHEARSAL=1 repo-run pnpm test --maxWorkers=1 test/service/judgeme-split-rehearsal.test.ts
```

Check the number of tests run. An external database URL disables the large
cases. Each completed large case logs aggregate counts, elapsed time through
reconciliation and the duration of a subsequent change and erasure check.
The separate `preflightMs` covers generating the two files, hashing and comparing them. The import timings include the local client and database and exclude preflight, fixture setup and teardown. For the large case, the disposable database owner runs `ANALYZE` after all
part replays and before the independent check. A cold plan for the check ran for more
than two minutes. Planning again on the same database after automatic statistics
collection gave a 160 ms execution. The original plan was not captured. The log
reports import including previews and replays, statistics, and reconciliation with
the ratings snapshot separately. This test measures an analyzed store during
verification. It supplies no bound for a cold database.

## Expected counts per host

| Input or outcome                | Small |   Large |
| ------------------------------- | ----: | ------: |
| First file                      |    40 | 100,000 |
| Second file                     |    31 |   2,501 |
| Overlap merged                  |    30 |   2,500 |
| Rows received across both files |    71 | 102,501 |
| Distinct source IDs             |    41 | 100,001 |
| Hidden and held                 |     4 |  10,000 |
| Published before erasure        |    37 |  90,001 |
| Completed parts                 |     4 |      52 |
| Rows in refused exact replays   |    71 | 102,501 |

The baseline covers midnight on 28 March 2026 until midnight on 30 March UTC. The final file starts at midnight on 29 March and ends at midnight on 31 March UTC. End instants are exclusive. The expected comparison still needs review because each file has records outside the overlap. Half of the repeated records share the
first millisecond and half share the last, expressed in the CSV with a
`-04:00` offset. The preceding and following records sit one millisecond
outside that day. Each body contains a quoted comma and line break. The
small case uses 20 rows per part and the large case uses Studio's default
2,000. The second export begins inside a part of the first, so the service
must identify repeated reviews across different part boundaries.

Verify every preview row number and action, part offset, cumulative progress
and completed batch total. Exact part replays must return HTTP 409. The
database check matches each source ID to its expected product, rating, body,
visibility and original instant. Held revisions start the moderation clock at
import. The published snapshot must match these fixed counts in star order
from one to five.

| Product | Small         | Large                            |
| ------- | ------------- | -------------------------------- |
| 42      | 5, 4, 4, 2, 4 | 10001, 10000, 10000, 5000, 10000 |
| 77      | 4, 4, 4, 4, 2 | 10000, 10000, 10000, 10000, 5000 |

After reconciliation, erase a synthetic one-star review from product 77 and
reimport its stale row alongside a hide request for the newest review. The
import must skip the erased identity, open one moderation item for the other
identity and leave the existing publication in place for merchant review.
The changed snapshot should lose just one one-star rating for product 77.
An exact replay of the two-row change must be refused.

## Limits

These are expected values for generated data on Shopify and Commerce fixtures.
The test cannot establish the completeness of a vendor export, the merchant's
timezone conventions, browser behavior, installed host permissions or live
cutover. Before switching a store, collect independent source counts by
product, star and visibility, check the export's inclusive date boundaries,
and resolve status changes with the merchant. Keep the
[pilot release gates](../pilot-cutover-runbook.md) in place.
