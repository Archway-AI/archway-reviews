# Counting decided reviews

An unfiltered page must exclude a decided review with no effective review decision. That includes some imports and histories in which all decisions were reverted. Multiple decisions on one review must still count once. Pending edits and their ratings stay out of the page.

The [unfiltered count](../../src/store/decided-reviews.ts) reads the tenant’s review-scope decisions and subtracts each exact pair of review ID and reverted decision ID. PostgreSQL intersects the surviving review IDs with the tenant’s published, rejected and unpublished reviews. This counts each review once even after repeated changes. Page selection, the decided revision check, byte limits, filtered counts, role, snapshot isolation, three page statements and pool bounds stay the same.

The lowest review ID in the tenant gives PostgreSQL a starting point in the partial decision index. Looking for the lowest and highest _decided_ IDs made the trial walk a pending-only store twice. The [regressions](../../test/store/decided-reviews-perf.test.ts) cover that case, both tenant sizes below, empty results, reversals recorded against another review and a historical review whose only decision was undone.

## Benchmark inputs

Select a trusted, clean Git worktree root for each baseline. Vitest resolves the paired, mixed and backend profile readers through distinct test aliases. A dirty checkout, a subdirectory or the revision under test stops the comparison. With no baselines selected the regular suite still runs the deterministic latency and deadline cases. Arrival and backend tests also check the expected commit for each comparison.

## Compare the two three-statement versions

Use a trusted clean checkout of `277b583dfc04facd988da9e4c0b65701eeca2bed` for the baseline. Install frozen dependencies in both checkouts and use disposable local PostgreSQL 18. The backend process sampler requires macOS.

```sh
unset TEST_DATABASE_URL
base=/path/to/clean/277b583d
pnpm test --maxWorkers=1 test/store/decided-reviews-perf.test.ts test/store/decided-reviews-indexes.test.ts
REVIEWS_INBOX_PROFILE_BASELINE="$base" pnpm test --maxWorkers=1 --silent=false \
  test/store/inbox-backend-profile.test.ts
REVIEWS_INBOX_BASELINE="$base" REVIEWS_INBOX_ARRIVALS=sets \
  pnpm test --maxWorkers=1 --silent=false test/store/inbox-arrivals.test.ts
REVIEWS_INBOX_MIXED_BASELINE="$base" pnpm test --maxWorkers=1 --silent=false \
  test/store/inbox-mixed.test.ts
```

### Backend profile

The Mini compared `277b583d` with `1c196426` under application row security on December 26, 2026. Six paired blocks alternated the order of the two versions. Each block requested the first page with a limit of 25, 30 times in the same transaction and checked every total. The profile compared complete pages before timing. Times show the median of six block averages and their range in milliseconds per read. They exclude transaction setup and commit. CPU is cumulative across 180 reads per version. Block counts include shared hits and reads for the count only.

| Reviews | Previous ms         | Revised ms          | Count blocks    | PostgreSQL CPU ms | Node CPU ms  |
| ------- | ------------------- | ------------------- | --------------- | ----------------- | ------------ |
| 20      | 1.46 (1.38–1.52)    | 1.43 (1.29–1.49)    | 88 → 20         | 210 → 210         | 53.6 → 38.8  |
| 10,000  | 12.52 (10.70–13.12) | 7.57 (6.49–7.89)    | 40,049 → 961    | 2,130 → 1,260     | 101.0 → 97.0 |
| 40,000  | 39.82 (39.48–41.00) | 23.02 (21.81–23.21) | 160,131 → 3,779 | 7,070 → 4,000     | 87.8 → 72.3  |

The new plans replaced thousands of individual lookups with two scans of decision rows in the 10,000 and 40,000 review fixtures. The 20-review timing ranges overlap. No profiled statement wrote temporary blocks. The shared backend reached 94,832 KiB at block boundaries. That measure includes shared memory and cannot isolate either version’s allocation.

### Scheduled reads and concurrent editing

The [arrival test](../../test/store/inbox-arrivals.test.ts) on the same revisions and Node 24.24.0 admitted all 2,160 scheduled reads across four alternating rounds per rate. Both versions returned identical pages. Four shared connections served at most four outstanding reads per store. Each cell compares 120 requests per side, in milliseconds from the scheduled time through commit. The second slowest request sets p99. The 40/s case added a 2 ms timer after each of three page statements.

| Offered reads/s | 10k first p99 | 10k offset 4,000 p99 | 40k first p50 / p95 / p99                     |
| --------------- | ------------- | -------------------- | --------------------------------------------- |
| 20              | 19.16 → 10.91 | 30.36 → 23.88        | 41.71 / 44.25 / 46.38 → 29.43 / 34.48 / 35.61 |
| 40              | 29.41 → 19.69 | 45.72 → 33.17        | 50.16 / 62.39 / 74.67 → 31.89 / 34.65 / 41.39 |
| 80              | 21.77 → 10.74 | 39.04 → 28.33        | 47.39 / 64.60 / 69.44 → 24.71 / 28.89 / 30.68 |

The actual 40k p99 observations at 80/s spent 64.88 and 27.03 ms respectively in the count. Pool waits were 0.07 and 0.01 ms. The test sampled no lock wait in 1,525 polls. One-minute load ranged from 3.08 to 4.01 at block boundaries. The harness used 1.66 seconds of Node CPU and reached 204,624 KiB peak RSS.

The [mixed run](../../test/store/inbox-mixed.test.ts) rotated six tasks through two readers while a third connection edited a private note. All 1,500 measured reads agreed across 125 paired rounds. All 256 edits including warmups incremented the version once. No lock wait appeared in 50 samples. For the 40k first page of 100 reviews, total p50 / p95 / p99 fell from 55.78 / 74.58 / 77.71 to 37.76 / 52.59 / 56.18 ms. The unchanged search query shared the pool. Its median rose from 23.94 to 25.08 ms while p99 fell from 66.57 to 50.90 ms.

### Limits and rollback

The new query processes the tenant’s decision history even when few reviews remain visible. In a separate plan check with 17 visible items and 2,048 erased histories, count block accesses rose from 64 to 69. With 2,048 publish and revert pairs on one pending review, the prior query used 141 blocks and the new query used 149. The neighboring 20-review tenant used fewer blocks in both checks. All result pages matched. These single plan observations measure work only.

Retain pool limits. Measure older stores, large histories, memory, temporary files and sustained writes over the intended network before setting service targets. Polling can miss short waits. The local synthetic results do not establish production p99. To roll back, restore the previous unfiltered count in `src/store/decided-reviews.ts` from `277b583d` and rerun the comparisons. There is no schema or persisted-state change.

## Earlier count comparison

The previous query first identified distinct reviews with reversals in the tenant. Only these reviews needed a check against each decision's revert target. The others needed one review-scope decision that was not a revert. Both probes stopped at the first match.

### Reproduce the earlier comparison

Run these commands from the earlier implementation at `277b583d`. Use a clean trusted checkout at `a68244a4b035ca4f0c3f3591bb019c7ae5df8358` for the previous three-statement implementation. Install the frozen dependencies for both revisions. Use disposable local PostgreSQL 18. The [earlier study](inbox-tail-and-request-outcomes.md) retains the six-statement comparison at `402ddd3b` in mode `1`.

```sh
unset TEST_DATABASE_URL
base=/path/to/clean/a68244a4
REVIEWS_INBOX_MIXED_BASELINE="$base" pnpm test --maxWorkers=1 --silent=false \
  test/store/inbox-mixed.test.ts test/store/decided-reviews-perf.test.ts
REVIEWS_INBOX_BASELINE="$base" REVIEWS_INBOX_ARRIVALS=count \
  pnpm test --maxWorkers=1 --silent=false test/store/inbox-arrivals.test.ts
# macOS only. Read CPU and resident memory for the disposable database client process.
REVIEWS_INBOX_PROFILE_BASELINE="$base" \
  pnpm test --maxWorkers=1 --silent=false test/store/inbox-backend-profile.test.ts
```

### Measurements on 26 December 2026

The Mini used PostgreSQL 18.7, Node 24.24.0 and the application role. Both implementations returned the same pages. A set-based alternative scanned the full decision table for the larger store. The selected query kept the indexed plans in the scale fixtures. The smaller store regression used 96 shared blocks for 20 reviews alongside 50,000 others. The partial revert index starts with the target decision, so very high reversal rates in neighboring stores still need qualification.

The mixed run used the count in `f697680c`. It rotated six reads over two connections and changed one private note on a third. The 125 paired rounds produced 1,500 measured reads and 256 confirmed writes including warmups. No lock wait appeared in the 50 samples. These samples can miss short waits. Times below are nearest-rank milliseconds.

| Workload          | Previous p50 / p95 / p99 | Revised p50 / p95 / p99 |
| ----------------- | ------------------------ | ----------------------- |
| 10k, 100 results  | 30.08 / 79.05 / 83.07    | 27.74 / 69.68 / 78.19   |
| 40k, 100 results  | 71.75 / 101.58 / 127.69  | 59.83 / 82.57 / 98.84   |
| 10k, offset 4,000 | 51.00 / 71.50 / 105.93   | 43.52 / 64.27 / 108.53  |
| 10k, rating       | 53.64 / 75.03 / 85.92    | 46.54 / 65.34 / 99.06   |
| 10k, text         | 32.50 / 83.72 / 103.01   | 32.51 / 75.92 / 93.10   |
| 40k, team filter  | 30.80 / 74.38 / 81.29    | 29.93 / 66.60 / 71.46   |

Deep and rating p99 increased. The maximum on the 40k first page rose from 131.46 to 148.44 ms. Even unchanged queries can wait behind a different workload. The 40k count itself fell from 54.53 to 42.09 ms at the median. Keep pool and admission limits unchanged.

Two [scheduled comparisons](../../test/store/inbox-arrivals.test.ts) admitted all 4,320 slots. The second run used one worker with no other Reviews tests. Four connections served three tasks. Each side had 120 observations per task and rate, so p99 is the second slowest. The 40/s scenario adds a nominal 2 ms timer per page statement. It does not measure network latency. All nine p99 values fell on each run. The second run's deep-page p95 at 20/s rose from 28.56 to 30.69 ms. The first run overlapped another test, so treat the larger differences under load cautiously.

| 40k first page  | First run p99, previous → revised | Second run p99, previous → revised |
| --------------- | --------------------------------- | ---------------------------------- |
| 20/s            | 59.50 → 50.65                     | 71.53 → 60.10                      |
| 40/s with delay | 70.43 → 65.27                     | 99.73 → 51.81                      |
| 80/s            | 119.55 → 63.04                    | 70.07 → 48.93                      |

The [backend profile](../../test/store/inbox-backend-profile.test.ts) at `ac3e819e` alternated four blocks of 30 reads per side, with a single PostgreSQL backend and a repeatable snapshot per store. The same process served all stores. CPU is cumulative in ms for each side. Resident size is the largest sample at block end in KiB and can include shared memory. The plan counts shared block hits plus reads for the count query. No measured plan wrote temporary blocks.

| Reviews | Shared blocks     | PostgreSQL CPU | Node CPU    | Backend resident size, both |
| ------- | ----------------- | -------------- | ----------- | --------------------------- |
| 20      | 114 → 88          | 130 → 140      | 40.6 → 30.2 | 81,200                      |
| 10,000  | 54,891 → 40,054   | 1,880 → 1,580  | 73.5 → 69.9 | 37,632                      |
| 40,000  | 219,458 → 159,889 | 6,190 → 4,950  | 61.7 → 64.2 | 80,272                      |

The 20-review database CPU change is one timer tick. Wall time was 167.6 versus 172.2 ms across 120 reads. No small-store speedup is established. An earlier profile loaded the 20-review store first and recorded 5,940 versus 4,570 ms PostgreSQL CPU for 40k. Fixture order, plan statistics and concurrent work matter. Repeat on an authorized staging copy before changing production limits or promising a latency target.
