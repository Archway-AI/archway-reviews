# Find products with few published reviews

In Studio, open Analytics and find **Product review coverage**. Set **Fewer than** to a whole number from 1 to 1,000. Choose **Find products**. The default of five includes counts from zero to four.

The report shows the number of product IDs known to Reviews, how many have no published reviews and how many fall below the threshold. The last count includes zero. The list shows up to 20 matching IDs, fewest published reviews first. Ties use the byte order of the exact IDs. When an imported ID contains control or formatting characters, Studio shows them as Unicode escapes such as `\u{9}` for a tab. Literal backslashes are doubled. This affects display only. Changing the threshold clears the previous results. Submit again to refresh the snapshot.

The counts are current across all dates. Changing the period above the card does not narrow this report. The lookup never schedules a request, publishes a review, changes ranking or contacts a provider.

## Reading the totals

A store can have more products than Reviews knows about. A product name retained from an import can supply a known ID with no rating summary. A summary with no name still counts. If Reviews knows no IDs, Studio says so separately from the case where every known ID meets the threshold. A zero outside this data set cannot be inferred.

Each stored rating key keeps its own published count. For an older Okendo key such as `shopify-123`, Reviews can display the name stored under `123`. The plain name alone supplies no extra product in that case. If both keys have rating summaries, they count separately. Reconcile aliases and the current host catalog before interpreting this as a count of distinct items for sale. Group membership does not pool the counts.

## API and verification

A signed-in person can read `GET /v1/admin/products?below=5&limit=20` in the current tenant. Use canonical positive integers. The limit defaults to 20 and cannot exceed 50. Search and extra query parameters are unavailable in this mode. The existing picker keeps its normal behavior when `below` is absent.

The response contains `items` and `coverage`. The latter carries `below`, `known`, `zero` and `belowThreshold` for the entire known selection before the limit. The server reads both aggregates and examples in one PostgreSQL statement. Studio verifies the requested threshold, totals, ordering, exact row count, unique IDs and placement of zero counts before showing results. An older picker response with only `items` cannot establish coverage. Reverting the UI hides the report without a schema change.

```sh
pnpm test --maxWorkers=1 test/service/product-names.test.ts test/api/r7-admin-client-contract.test.ts
pnpm build:admin
node scripts/check-product-coverage.mjs
```

The local browser check exercises the built Studio against intercepted fixtures for Shopify and Commerce. It tests keyboard input, the strict boundary, a long ID without a name, two empty states and an older API at four widths in two themes. It cannot verify an installed store.

## Cost on 100,001 known product IDs

Use PostgreSQL 18 and a disposable local database. The short diagnostic records a legacy lookup plan without reporting percentiles. The timed runs use the normal fixture and a variant in which all 20 visible IDs need the historical name lookup.

```sh
unset TEST_DATABASE_URL
for workload in aliases-plan 1 aliases
do
  REVIEWS_PRODUCT_COVERAGE_PROFILE="$workload" pnpm test --maxWorkers=1 --silent=false test/store/product-coverage.test.ts
done
```

The fixture has 90,001 summaries and 90,001 names. Of 100,001 known keys, 20,001 have zero published reviews and 60,001 have fewer than five. Each request through the service uses four database calls with transaction control and tenant binding. The role is `reviews_app`. The benchmark interleaves ten batches of ten reads with the original picker after two warmups each. The picker returns different data and serves as a load reference only. Plans run separately. A five-second statement timeout bounds each query in the current benchmark.

On the shared Mac mini with PostgreSQL 18.7, this report took the following time through JSON serialization. Each line covers 100 measured requests on one connection.

| First page and build                 | p50 / p95 / p99 in ms    | Reads/s | PostgreSQL CPU in ms | Node CPU in ms | Backend RSS in KiB |
| ------------------------------------ | ------------------------ | ------- | -------------------- | -------------- | ------------------ |
| Exact keys, initial `947a3e7f`       | 293.20 / 336.76 / 343.87 | 3.37    | 29,280               | 73.50          | 69,872             |
| Exact keys, revised `c0744472`       | 68.29 / 76.57 / 79.95    | 14.61   | 6,690                | 37.67          | 62,080             |
| Legacy keys, intermediate `1aaf4dc3` | 158.32 / 174.13 / 183.29 | 6.30    | 15,740               | 65.35          | 64,112             |
| Legacy keys, revised `c0744472`      | 64.27 / 71.96 / 80.81    | 15.59   | 6,170                | 43.07          | 64,688             |

The initial query scanned all names again for each visible row. Separate equality lookups improved exact keys but the legacy lookup still scanned the table 20 times. Computing the plain ID on the limited page gave 20 primary-key probes on either fixture. Total cached block hits fell from 20,456 to 3,696. The full join still reads the tenant's keys and the plan read and wrote 291 temporary blocks with 4 MB of work memory. A separate attempt to retain only unmatched names exceeded five seconds on the legacy workload. We kept the full join.

The PostgreSQL CPU samples cover the single backend in 10 ms increments. RSS is its last observation. Node peak RSS covers the entire test process including both workloads and diagnostics. Runs occurred at different times with other tests on the machine. These figures do not establish production capacity, remote latency or concurrency limits. The query keeps tenant data in PostgreSQL and returns only totals and the page. The separate offline Rust tool operates on reconciled files.
