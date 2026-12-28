# Inbox latency and request outcomes

These are local synthetic results from 26 December 2026. Keep pilot, production and live comparison gates open. See the [earlier six-to-three statement change](reviews-resumption.md#verification-on-26-december-2026) and [comparison register](reviews-parity.md).

## Inbox

`ae2bc66` changes the search and rating paths. Counting already requires the effective revision. PostgreSQL materializes matching IDs and timestamps for the count and ordered slice in one statement. Only the bounded page of IDs crosses the connection. The remaining statements load those reviews and flags under the same repeatable-read snapshot. The default list still avoids revisions in its count. Publication of a replacement revision between selection and hydration affects the next read.

On 10,000 reviews with 8,500 effective decisions, the production role visited 8,500 revision rows to count and 8,525 to load a 25-row filtered page before the change. Afterward it visited 8,500 and 25. The [plan test](../test/store/decided-reviews-perf.test.ts) checks both terms, result equality and the empty page beyond the last result. The [race test](../test/service/r1-decided-flags-and-qa-all.test.ts) publishes an edit on a separate connection. Blanket membership and alternate decision counts failed the dense-store scan check or increased median time despite fewer buffer hits. They are excluded.

### Mixed reads and edits

The [harness](../test/store/inbox-mixed.test.ts) compares against `278f790b7e65b95eabeb02c6fcd73d33d9fed8a6`. It imports code from a trusted checkout. Use a disposable local PostgreSQL 18 instance and the workspace's frozen dependencies.

```sh
unset TEST_DATABASE_URL
export REVIEWS_INBOX_MIXED_BASELINE=/path/to/trusted/278f790
pnpm test --maxWorkers=1 --silent=false test/store/inbox-mixed.test.ts \
  test/store/decided-reviews-perf.test.ts test/service/r1-decided-flags-and-qa-all.test.ts
```

Two tenants have 10,000 and 40,000 reviews. Six concurrent reads rotate their launch order across two pool clients. Each batch also writes one private note over a separate connection. Three warmup pairs precede 125 measured pairs per workload, alternating which version goes first. All 1,500 measured reads agreed across versions and used three page statements, in addition to transaction control, tenant setting and status. The writer confirmed all 256 version increments including warmup. The five-pair smoke mode (`REVIEWS_INBOX_MIXED_QUICK=1`) is for integration only.

Times are nearest-rank p50 / p95 / p99 in milliseconds. Entry includes pool wait, BEGIN and setting the tenant. Processing starts after entry and ends after commit. Total includes both. Separate percentiles cannot be added.

| Workload                 | Processing before | Processing after | Total before      | Total after       |
| ------------------------ | ----------------- | ---------------- | ----------------- | ----------------- |
| 10k, first 100           | 147 / 296 / 397   | 159 / 306 / 338  | 288 / 938 / 1193  | 248 / 887 / 1118  |
| 40k, first 100           | 546 / 836 / 1090  | 543 / 947 / 1103 | 682 / 1293 / 1440 | 684 / 1120 / 1345 |
| 10k, offset 4000         | 240 / 494 / 592   | 258 / 444 / 564  | 415 / 878 / 1072  | 410 / 770 / 943   |
| 10k, published rating    | 179 / 361 / 454   | 108 / 253 / 311  | 437 / 919 / 1288  | 406 / 904 / 1012  |
| 10k, text                | 274 / 478 / 565   | 143 / 298 / 392  | 577 / 1038 / 1115 | 317 / 899 / 1118  |
| 40k, assigned and tagged | 73 / 181 / 225    | 79 / 191 / 248   | 309 / 923 / 1065  | 163 / 875 / 1171  |

The fixture observed 216.14 seconds for the paired batches, 3.74 seconds of Node CPU and 198,768 KiB peak Node RSS. The one-minute host load average ended near 180. Fifty snapshots at batch launch saw no lock waits. They cannot exclude waits later in a request. The peak immediate pool queue reading was six, including connection setup. Text search entry p99 rose from 810 to 913 ms. Its page statement median fell from 118 to 12 ms. The 40k first-page count alone took 442 ms at the candidate median.

**Decision.** Keep the reduction in revision reads. Total search p99 remained flat and team-filter p99 rose. Do not raise pool limits or claim fleet-wide p99 improvement from this comparison. Repeat on a quiet host with a fixed arrival rate, production pool limits and separate wait measurements before changing concurrency. Measure temporary disk use on wider search matches. A long list of IDs in application memory would break the page bound.

### Scheduled arrivals with bounded admission

The [scheduled test](../test/store/inbox-arrivals.test.ts) compares the original six page statements at `402ddd3b` with three at `f58440b8`. Use clean trusted checkouts, matching frozen dependencies and disposable PostgreSQL 18. This separate run used Node 24.24.0 on the Mini. Host load varied from 4.48 to 19.68 at block end.

```sh
env -u TEST_DATABASE_URL REVIEWS_INBOX_BASELINE=/path/to/trusted/402ddd3 \
  REVIEWS_INBOX_ARRIVALS=1 pnpm test --maxWorkers=1 --silent=false test/store/inbox-arrivals.test.ts
```

The arrival summaries now include a `service` object. It counts every offered read, including refusals. The counts within 50, 100 and 250 milliseconds are sensitivity checks. They do not define a production objective. The `p99Ms` field is the time needed to return pages for at least 99% of all offers. It is null when fewer than 100 were offered or that many pages never arrived. Use the original `scheduled` distribution for the admitted subset.

Four rounds alternate the version order. Each round schedules 30 requests per task per version. The 10k store receives first-page and offset-4,000 requests. The 40k store receives first-page requests. Both return 25 reviews per page. The harness admits at most four outstanding reads per store across four shared connections. A refusal here is a skipped benchmark slot. It does not measure HTTP errors. Times start at the scheduled instant and include event-loop delay, pool wait, transaction and tenant setup, page work and commit. A 2 ms delay means a timer after each page statement, not a measured network round trip.

Each row shows admitted requests out of 120 and p50 / p95 / p99 in milliseconds for those reads only. The second slowest observation determines p99 for 120 samples.

| Offered reads/s | Delay | Task      | Six admitted | Six times                | Three admitted | Three times              |
| --------------- | ----- | --------- | -----------: | ------------------------ | -------------: | ------------------------ |
| 20              | 0     | 10k first |          120 | 20.25 / 68.10 / 75.02    |            120 | 18.11 / 38.96 / 47.57    |
| 20              | 0     | 40k first |          120 | 69.25 / 173.33 / 203.90  |            120 | 62.23 / 134.74 / 143.18  |
| 20              | 0     | 10k deep  |          120 | 36.53 / 95.09 / 125.11   |            120 | 33.21 / 72.41 / 79.71    |
| 40              | 2 ms  | 10k first |          112 | 59.97 / 157.12 / 260.77  |            112 | 43.37 / 180.10 / 192.34  |
| 40              | 2 ms  | 40k first |          118 | 144.26 / 279.97 / 333.29 |            117 | 125.74 / 302.23 / 355.90 |
| 40              | 2 ms  | 10k deep  |          115 | 92.36 / 209.15 / 229.25  |            114 | 70.85 / 217.29 / 248.88  |

At 20/s all requests completed. All six p99 observations and maxima came from the last round as host load rose. At 40/s with delay, all three p95s and two p99s increased. At 80/s with no added delay, the six-statement version refused 199 of 360 and the three-statement version refused 210. Completion rates including drain time were 29.80 and 27.04/s respectively. Every task had fewer than 100 admitted samples, so the harness omits p99.

The 24 blocks used 2.63 seconds of Node CPU and peaked at 202,576 KiB process RSS. None of 1,588 activity samples saw a lock wait. The reported temporary-byte delta was zero. Brief waits and delayed database statistics can escape these checks. An independent calculation reproduced the 18 summaries from 2,160 scheduled slots. Keep the statement reduction and the existing pool limits. These measurements leave production tail latency and fairness under unequal demand open.

### Check repeated scheduled runs

Save the complete standard output of each successful mode 1 run in a separate private file. Include `--no-color` in the Vitest command. Check the exit status and signed revisions separately. The [arrival report](../scripts/inbox-arrivals.ts) validates the recorded measurements. It cannot attest the process that produced a log.

```sh
node scripts/inbox-arrivals.ts run-1.log run-2.log run-3.log
```

Each file must contain one configuration, all 24 alternating blocks and all 18 task summaries. Use one to eight files of at most 8 MiB each for the same baseline, candidate and Node version. The report verifies task rotation, the six and three statement counts, time budgets, offer slots, queue limits and the original task summaries. It checks admitted intervals against the recorded peak and requires four earlier admissions for that store before a refusal. Refusals lack timestamps, so the full admission history cannot be reconstructed. It rejects repeated observations even when resource metadata differs and never prints the raw observations.

Compare each member of `runs` with `combined`. The combined percentiles rank individual observations. `completedMs` includes admitted requests only, measured from scheduled arrival. `offeredP99Ms` treats each refusal as missing every deadline. A null value means the rank was unreachable or there were fewer than 100 offers. Read the refusal and deadline counts beside it. `small` combines first and deep reads for the 10,000-review store. `large` covers the 40,000-review store. Their offer counts differ. Compare fractions and time distributions before judging fairness.

Throughput divides completions by summed block time. Peak RSS covers the Node process. CPU, pool waits, observed lock samples, temporary bytes and block-end load help distinguish changes in the query from pressure on the shared machine. Polling can miss transient waits. Statement times include any injected delay. The admission caps belong to the benchmark harness.

On December 27 the Mini ran `e16c408f` against `402ddd3b`. At 80 arrivals per second, the three-statement candidate refused 47, one and zero offers out of 360 across three runs. The first run shared a two-worker suite. The other two ran with one worker. Pooled completed p50, p95 and p99 were 35.38, 103.87 and 250.21 ms. The smaller store saw 39 refusals among 720 offers and missed 64 deadlines at 100 ms, including refusals. The larger store saw nine refusals and 42 missed deadlines among 360 offers. The candidate completed 974 of 1,080 within 100 ms versus 185 for the baseline. Neither reached the pooled offered p99. The results do not establish sustained production throughput.

### Recheck the six-to-three statement change

The separate [first-page test](../test/store/inbox-benchmark.test.ts) compared the original integration revision `402ddd3` to `e704f0e` during the combined PostgreSQL run. Each case has 125 paired observations. Run the analyzer against the unabridged Vitest log. It checks contiguous pair numbers and statement counts, then attributes the actual nearest-rank p99 request. It does not add independently sorted percentiles.

```sh
unset TEST_DATABASE_URL
REVIEWS_INBOX_BASELINE=/path/to/trusted/402ddd3 pnpm test --maxWorkers=1 \
  --silent=false test/store/inbox-benchmark.test.ts > /tmp/reviews-first-page.log
node scripts/inbox-tail.ts < /tmp/reviews-first-page.log
```

| Rows, page | Traffic    | Faster pairs | Paired median difference ms | Original p99 ms | Revised p99 ms | Count in revised p99 ms | Details in revised p99 ms |
| ---------- | ---------- | ------------ | --------------------------- | --------------- | -------------- | ----------------------- | ------------------------- |
| 10k, 25    | Alone      | 73           | −11.8                       | 258.6           | 223.1          | 25.1                    | 165.4                     |
| 10k, 25    | Concurrent | 71           | −19.2                       | 521.3           | 526.9          | 242.7                   | 137.8                     |
| 40k, 25    | Concurrent | 69           | −16.9                       | 1216.4          | 1095.0         | 991.6                   | 77.1                      |
| 10k, 100   | Alone      | 84           | −38.3                       | 388.4           | 367.2          | 279.4                   | 70.0                      |
| 10k, 100   | Concurrent | 75           | −20.4                       | 447.9           | 484.4          | 337.7                   | 140.9                     |
| 40k, 100   | Concurrent | 68           | −23.4                       | 1022.0          | 1087.1         | 956.8                   | 114.0                     |

The candidate won 440 of 750 pairs. In every workload the median paired difference favored the candidate in both execution orders. Three concurrent p99 values rose. At 125 observations, p99 is the second-slowest request. For the 40k store with 100 rows, pair 13 took 1,087.1 ms while its matched baseline took 978.7 ms. Entry took 2.7 ms, and count accounted for 956.8 ms of the candidate. This differs from the overloaded pool in the mixed read test. Both tests ran under unrelated host load. Repeat before treating a change in the tail as stable.

## Repeating both inbox comparisons under lighter load

The run at `220beae0` used the same integration and mixed-load baselines and pair ordering as above. It shared Studio with PostgreSQL tests. The mixed run ended at a one-minute load of 13.67, down from about 180 during the earlier run. This was still a local closed-loop test. Neither run estimates production percentiles.

The six-to-three comparison favored three statements in 523 of 750 pairs. Each row below uses 125 pairs. Each three-number group is total latency in milliseconds at p50 / p95 / p99. The last column uses the count from the actual three-statement p99 observation.

| Reviews, page | Traffic    | Six statements           | Three statements         | Faster pairs | Count at p99 |
| ------------- | ---------- | ------------------------ | ------------------------ | -----------: | -----------: |
| 10k, 25       | Single     | 25.88 / 27.91 / 30.26    | 25.17 / 26.83 / 28.32    |          103 |        24.02 |
| 10k, 25       | Concurrent | 29.33 / 34.30 / 38.26    | 28.64 / 32.96 / 37.71    |           80 |        33.92 |
| 40k, 25       | Concurrent | 98.15 / 105.84 / 113.16  | 97.54 / 104.95 / 110.77  |           78 |       105.42 |
| 10k, 100      | Single     | 27.84 / 40.96 / 58.03    | 26.50 / 35.66 / 44.46    |           99 |        28.44 |
| 10k, 100      | Concurrent | 35.73 / 47.72 / 58.64    | 34.26 / 43.28 / 48.44    |           86 |        39.96 |
| 40k, 100      | Concurrent | 106.29 / 127.28 / 141.97 | 104.76 / 126.76 / 142.63 |           77 |       132.73 |

The separate mixed comparison repeated 1,500 reads with 256 confirmed note writes including warmup. The run took 41.91 seconds, used 2.97 seconds of Node CPU and reached 230,848 KiB peak process RSS. The peak immediate queue was six. All 50 lock samples were clear. The test checks page identity and statement counts on every measured pair.

| Mixed workload           | Previous total           | Current total            |
| ------------------------ | ------------------------ | ------------------------ |
| 10k, first 100           | 76.05 / 159.14 / 197.55  | 58.96 / 143.26 / 170.64  |
| 40k, first 100           | 147.76 / 201.64 / 237.69 | 135.17 / 183.52 / 201.71 |
| 10k, offset 4000         | 90.16 / 159.75 / 172.40  | 89.94 / 138.77 / 182.52  |
| 10k, published rating    | 112.40 / 169.20 / 202.46 | 98.66 / 149.95 / 178.80  |
| 10k, text                | 115.74 / 196.97 / 224.16 | 61.66 / 170.31 / 205.74  |
| 40k, assigned and tagged | 61.73 / 164.23 / 184.83  | 58.06 / 139.07 / 162.23  |

Keep the statement reduction and the smaller revision scan. The 40k concurrent 100-row p99 and the deep-page p99 rose. The remaining first-page cost is concentrated in the exact count. A follow-up must verify the same snapshot, revision, tenant and filter semantics before changing how totals are obtained. A fixed-rate run remains necessary to measure queueing under saturation.

## Request reporting

[Analytics](../apps/admin/src/studio/views/AnalyticsView.tsx) shows two order cohorts and two product breakdowns. The selected period starts at midnight UTC on the first included date and ends at the measurement instant. All time has no lower bound. The schedule and outcomes exports each have one aggregate row. Each export includes the interval and the counts from its table. No names, addresses, search terms, order IDs or free text are exported.

- **Request schedule** follows the first due time. It excludes undated rows and reminders. Sent, skipped, failed and unconfirmed partition the due orders. Late sends are also in sent. Skipped reflects a recorded exclusion and can include a cancellation that raced delivery.
- **Request outcomes** follows the first accepted send. A provisional timestamp alone does not qualify. First sends and both sent reminders contribute at most one report of each event per order. Events before their own send or after the cutoff are excluded. Reports may be missing or overlap. One failed attempt and one delivery can belong to the same order.
- **Published** requires an observed submission and a currently published signed-link product review on that order in the same tenant, submitted since the first send. Multiple products count once. This association cannot establish which message, link or channel caused the review. Edits, erasure and moderation may change a later report.

**Products reviewed after a request** ranks up to five exact product IDs from submitted orders in the first-send cohort. It includes a product only when a non-erased review from a signed request link was submitted between the first send and the measurement instant. It excludes sampling and imported reviews. Each row counts distinct orders for that product. Publication is the number and share of those orders with a currently published review for the product. One order can appear under several products. Keep the overall order counts separate.

Ties use byte order on the original IDs. The CSV prefixes the key with `product:` so spreadsheet software treats numeric IDs and leading minus signs as text. Only [supported product keys](../src/domain/safe-key.ts) appear in the breakdown. The table and export are absent when there are no eligible products or the server omits the field.

**Products in first requests** ranks the five products included in the most first emails accepted during the period. Zero responses count. Each product’s submitted and published percentages both use the number of invited orders for that product. Only a qualifying review for the same store, order and exact product contributes. A buyer can review other products through the hosted form. Those products remain eligible for the reviewed-products report above.

Studio shows how many sent orders have a known selection. The invitation CSV repeats the sent, covered and excluded order totals alongside each product. Never sum these totals across rows. When no selections qualify, Studio shows an explanation and omits the export.

The [sender](../src/service/invitation-dispatch.ts) records one to seven distinct product IDs on the existing first-send receipt after the provider accepts the rendered email. Resend, Campaigns and SES can qualify. A queued acceptance does not guarantee delivery. Klaviyo events, SMS links, synthetic sends, reminder selections, unconfirmed attempts and older receipts without product IDs do not establish coverage. A malformed selection is excluded in full. The [reader](../src/store/analytics.ts) checks tenant, request, step, delivery, adapter and provider identity in one snapshot. It never infers a selection from scheduled lines or the current order. A review after an invitation cannot establish which channel or message prompted it.

**First request routes** divides those first sends into three rows. The sent, submitted and published columns each sum to the corresponding order total. A qualifying signed review can come from any product on the order. An order with several reviews still contributes at most once to each column. Studio exports the same three rows with the selected interval and measurement time. Older servers without this breakdown display no route table or route export.

- Email includes accepted Resend, Campaigns and SES receipts. A validated email receipt can identify the route even if it predates product capture. New first email receipts retain the confirmed adapter even if a product ID prevents saving the selection. Older SES receipts without an adapter remain unclassified. No product coverage is inferred.
- Klaviyo event counts accepted events. The event alone cannot confirm a subsequent send.
- Unclassified includes missing, erased and inconsistent receipts, unknown adapters and invalid product lists. An event with a product selection is inconsistent.

This breakdown describes the first accepted mail workflow. Reminders do not change the route. SMS can share the signed link, so the report cannot establish first contact or which message led to a review.

No schema migration or historical backfill is needed. Older senders will leave gaps during a rolling update. A retry keeps the original selection even when the policy changes. [Customer erasure](../src/store/requests.ts) removes matching sender receipts in the same transaction that clears request identifiers, including when recipient plaintext has expired. Rolling back the report can hide the additional fields without changing the database. Retain the erasure and dispatch protections on every active worker.

The [service](../src/service/analytics.ts) reads a single read-only tenant snapshot. A [regression](../test/service/analytics.test.ts) prevents pending send claims, impossible timestamps, reminder duplication and unrelated tenants from changing the denominator. A response from an older server can omit the new sections. The Studio client rejects invalid counts or a mismatched date range.

```sh
unset TEST_DATABASE_URL
REVIEWS_COHORT_PROFILE=1 pnpm test --maxWorkers=1 --silent=false \
  test/store/request-cohort.test.ts test/service/analytics.test.ts
```

The [benchmark](../test/store/request-cohort.test.ts) uses 10,000 first sends, 8,333 reminder records, 6,667 distinct responding orders and 2,500 published signed-link reviews. It measures one application connection, including transaction setup and commit. After one warmup, 100 samples gave 174.93 / 273.11 / 291.52 ms. Five analytics statements exclude connection control and the service's installation check. These measurements predate product rows. Run the same command with `REVIEWS_COHORT_PROFILE=products` for a second workload with 1,251 product IDs and half the reviews on one ID. The plan runs separately after the timed requests. Variant, channel and locale drilldowns and full provider reconciliation remain open.

### Invitation benchmark

Use a disposable PostgreSQL 18 instance. The invitation workload adds 10,000 accepted receipts with four products each, including two products without reviews. The diagnostic run collects per-node timings. The timed profile records the plan separately with node timing off. The Studio script needs Chromium and Playwright Core and uses only synthetic responses.

```sh
unset TEST_DATABASE_URL
for workload in products invitation-plan invitations
do
  REVIEWS_COHORT_PROFILE="$workload" pnpm test --maxWorkers=1 --silent=false test/store/request-cohort.test.ts
done
pnpm build:admin
node scripts/check-invitation-products.mjs
```

On the shared Mini running PostgreSQL 18.7, the 100-read run at `7ce225a0` timed out after two minutes. With the same SQL, `66d7d8bd` recorded 10,000 receipt scans. Joining receipts by tenant and request before checking product lists in `7581e3ee` reduced the diagnostic plan from 3,141,899 to 2,540 shared buffer hits and from 4,063 ms to 58 ms. Both plans processed the same synthetic selections. Neither used temporary storage.

The following 100-read runs at `f50c3bc9` used one connection and a warmup. Each read took eight round trips including transaction control and tenant binding. Throughput divides the number of reads by their total measured duration. The two rows measure different workloads.

| Workload                                         | p50 / p95 / p99 in ms | Reads/s | PostgreSQL leader CPU in ms | Leader RSS in KiB | Node CPU in ms | Node peak RSS in KiB |
| ------------------------------------------------ | --------------------- | ------- | --------------------------- | ----------------- | -------------- | -------------------- |
| 1,251 reviewed IDs without invitation evidence   | 18.63 / 19.37 / 23.24 | 53.2    | 1,840                       | 31,120            | 52.1           | 100,512              |
| Same review distribution plus 40,000 invitations | 55.10 / 58.78 / 65.15 | 18.2    | 5,430                       | 43,888            | 59.2           | 96,656               |

Before this feature, `49be6e77` took 17.12 / 17.79 / 18.39 ms without receipts. The new reader adds work even when coverage is empty. PostgreSQL CPU covers the sample interval at 10 ms resolution. Leader memory is a final snapshot. The read-during-deletion regression checks committed visibility and removal after commit. These warm local measurements do not predict production tails under contention. Keeping the join in PostgreSQL returns at most five product rows per report and avoids transferring per-order receipt data to another process.

### Cost of the first request route breakdown

Repeat the invitation benchmark above with the route report enabled. The same workload on `d572c705` used eight round trips and one receipt scan. The plan built the distinct set of 2,500 published orders once and read it twice, once for the overall count and once for the partition. No temporary blocks were read or written. Warm PostgreSQL 18.7 runs on the Mini gave the following results.

| Workload           | p50 / p95 / p99 in ms | Reads/s | PostgreSQL leader CPU in ms | Leader RSS in KiB | Node CPU in ms | Node peak RSS in KiB |
| ------------------ | --------------------- | ------- | --------------------------- | ----------------- | -------------- | -------------------- |
| No receipts        | 19.87 / 21.66 / 22.16 | 49.7    | 1,940                       | 32,288            | 72.5           | 101,376              |
| 40,000 invitations | 59.71 / 63.39 / 67.28 | 16.6    | 5,960                       | 44,736            | 72.0           | 102,608              |

With recorded invitations the median rose by 4.61 ms against the preceding run. The two runs took place at different times. This comparison includes machine variation. The two known route totals come back alongside the existing product summaries. Computing the remainder from the cohort totals preserves unknown orders without transferring any sender receipt to Studio.

## Empty pages after a deep offset

The decided inbox already reads an exact count in a repeatable-read tenant transaction. For an unfiltered offset of at least 1,000 at or beyond that count, the reader now returns the empty page directly. It preserves the limit, offset and total. The threshold bounds this optimization to the deep path exercised by the regression. It is not an estimated break-even point. Filtered, partial and populated pages still use the existing selection and hydration logic.

On December 27, 2026 the shared Mini compared signed `a2853946` against `4b625151` on PostgreSQL 18.7 with 4 MB work memory and Node 24.24.0. The 10,000-row synthetic fixture had 8,500 eligible rows. At offsets 8,500 and 10,000 the candidate won all twelve paired batches of ten reads. Total time fell from 3,203.3 to 889.2 ms. PostgreSQL leader CPU fell from 3,050 to 850 ms. The separate execution plans showed one statement and 1,003 shared buffer accesses per empty page, down from two statements and 46,992 accesses. Neither empty case used temporary storage.

Populated controls at offsets 0, 4,000 and 8,490 took 1.21% less elapsed time overall and 9.54% more Node CPU. The unchanged filtered empty control took 4.36% longer. These warm measurements exclude transaction setup and commit. The CPU sample resolution is 10 ms per batch. The results do not establish request p99, production throughput or performance at other offsets.

Run from a clean candidate with an installed, clean checkout of the baseline on the same machine. Use the repository's disposable PostgreSQL 18 test setup. Each side has six batches per case with alternating order. Retain the 72 timing records and 28 separate statement plans along with the two revisions.

```sh
REVIEWS_INBOX_PROFILE_BASELINE=/absolute/path/to/4b625151 \
REVIEWS_INBOX_PROFILE_EMPTY=1 \
pnpm test --maxWorkers=1 --silent=false --no-color \
  test/store/inbox-backend-profile.test.ts \
  test/store/decided-reviews-perf.test.ts \
  test/store/decided-publication.test.ts
```
