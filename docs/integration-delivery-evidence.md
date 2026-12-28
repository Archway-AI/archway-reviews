# Connector and webhook delivery under slow DNS

## Read the delivery log

Open **Settings → Integrations**. The connector log shows the latest 25 deliveries for the selected connector. Each row distinguishes when Reviews created the record from when a delivery succeeded. **Queued** means no attempt has been recorded. **Pending** means an attempt has been recorded and the outcome is still open.

**Eligible to retry from** is the earliest recorded time a worker can pick up a pending retry. It can already be in the past. A worker still checks the store, the connector and the subject before sending. Reviews withholds that timestamp while a worker holds a claim. Older servers may omit it. The separate webhook log also distinguishes creation and delivery, and never presents a worker’s lease deadline as a retry time. Both tables use the configured store time zone or the viewer’s time zone when the store has none.

After `pnpm build:admin`, run `node scripts/check-delivery-time.mjs` with Playwright available. It opens the built sample store in a different time zone, checks both logs and times a connector filter change. The [lease tests](../test/service/integration-lookup.test.ts) use a simulated clock and no provider traffic.

## Save recent activity before removing a connector

In **Settings → Integrations → Connector delivery log**, select the connector, then choose **Export deliveries**. Store leads can download the newest 200 matching records as JSON. Selecting **All connectors** shares that limit across the store, so a busy connector can crowd out another one. The on-screen table shows the newest 25. An empty selection creates no file. Changing the selection or verified store while the download is pending discards the previous result.

The version 1 file contains the selection, row limit, truncation flag and delivery records. Each record includes the connector kind, action, status, attempts, last HTTP status code and UTC timestamps for creation, delivery and retry eligibility. It excludes customer data, addresses, payloads, provider messages, credentials and IDs. A null retry time does not prove delivery. A true `truncated` value means there are older matching records. Save the file privately. It captures recent activity at one point in time and cannot establish a complete audit history or provider receipt.

Removing a connector deletes its delivery log in Reviews. Manage provider credentials separately with the provider. Downloading the snapshot never disconnects a connector, retries a delivery or contacts a provider.

### Verification

The authenticated read uses `GET /v1/admin/integrations/deliveries/export`. Omit the query to select all connectors or include a single `kind`, for example `?kind=klaviyo`. The caller must be a person with the store lead role. A tenant-scoped, read-only transaction selects at most 201 records, using the extra row to detect truncation. Filtering can still scan older records.

- Run `pnpm test test/api/integration-delivery-snapshot.test.ts` to check both synthetic host settings, access, ordering, erasure state, leases, malformed rows and the size limit.
- Run `pnpm build:admin` and `node scripts/check-delivery-snapshot.mjs` with Playwright available to inspect the downloaded JSON across eight keyboard and theme combinations in the sample store.
- Run `pnpm test test/store/integration-delivery-connector-log.test.ts test/store/release-migration-scale.test.ts` to exercise the migration SQL on a populated clone with the new index removed, invalid and incompatible prebuilds, index reuse, tenant isolation and the transaction-local timeout. The release suite separately runs the full migrator on an empty database and verifies reapplication. See [0069 rollout guidance](database.md#connector-delivery-history).
- Run `REVIEWS_DELIVERY_PROFILE=1 pnpm test --maxWorkers=1 --silent=false test/store/delivery-snapshot-profile.test.ts` with local PostgreSQL 18 and no `TEST_DATABASE_URL`. Repeat with `REVIEWS_DELIVERY_FIRST=indexed` to reverse the order. Two disposable databases each start with 100,001 deliveries plus 17 for a second store. The baseline removes only the new index in its own fixture. Compare identical JSON for store-wide, dense, sparse, empty and neighboring-store reads. Each case has four warmups and 101 measurements covering the service read and serialization. Query plans and index size are captured separately. After reads, each fixture measures 101 transactions inserting 100 records each after four warmup batches. Client CPU and memory cover the read loop including test overhead. Serial warm-cache measurements cannot establish production latency or performance under contention.

The indexed fixture maintains the index during initial loading. A concurrent build on existing data may pack pages differently. Index size is measured before the timed inserts. The write samples cover inserts only. They do not measure updates, replication or write-ahead log volume.

### Observed cost on PostgreSQL 18.7

Both orders on the local Mac mini on 27 December 2026 used the same synthetic data distribution. The sparse lookup returned one row. Cached block hits fell from 2,129 to four. The empty lookup used three. Broad and dense reads showed no consistent improvement at p99. The new index occupied 12,197,888 bytes before the timed inserts.

| Measurement in ms           | Baseline p50 / p95 / p99 | Indexed p50 / p95 / p99 |
| --------------------------- | ------------------------ | ----------------------- |
| Sparse read, baseline first | 2.939 / 3.663 / 3.904    | 0.302 / 0.325 / 0.367   |
| Sparse read, index first    | 2.884 / 3.590 / 3.871    | 0.301 / 0.374 / 0.416   |
| Insert 100, baseline first  | 0.769 / 0.818 / 0.8525   | 0.876 / 0.928 / 0.988   |
| Insert 100, index first     | 0.707 / 0.752 / 0.771    | 0.865 / 0.902 / 0.929   |

Median insert time increased 14–22%. When repeated alongside the migration suite, the sparse p99 fell from 5.599 to 0.513 ms and from 5.684 to 1.165 ms. Median insert time increased 7–11% under that load. The insert p99 moved in opposite directions in those two runs. With 101 samples, p99 is the second slowest observation. Measure against the store's read and write mix under load before choosing a rollout window.

### Concurrent exports and inserts

On PostgreSQL 18.7, repeat both orders of each workload on disposable databases with `TEST_DATABASE_URL` unset.

```sh
for workload in mixed paced pressure
do
  for first in baseline indexed
  do
    REVIEWS_DELIVERY_PROFILE="$workload" REVIEWS_DELIVERY_FIRST="$first" \
      pnpm test --maxWorkers=1 --silent=false test/store/delivery-snapshot-profile.test.ts
  done
done
```

Each burst shares three application connections across four transactions. One appends 100 rows for the large store, two export its sparse connector and one exports the smaller store's sparse connector. The smaller store rotates through the three reader positions. The stores have distinct expected responses. Each burst must match all three responses. The total application statement count must equal 16 times the number of completed bursts. A separate observer samples the three application backends once per burst. Four warmups precede measurement.

`mixed` waits for each burst to finish before starting the next, for 101 bursts. The other workloads schedule 300 bursts at 10 ms (`paced`) or 3 ms (`pressure`) intervals. The test harness refuses the whole burst if three are still in flight, including observation and validation. It measures latency from the scheduled time, including client lag. For offered percentiles, refusals rank after all completions. A missing p99 means too few completions to give a finite bound. The 10 ms cutoff is a comparison point for this experiment.

We ran each order on the Mac mini both alone and alongside the PostgreSQL suite. Each pair below lists baseline-first and index-first runs. Read counts include all offers, including refusals in the denominator.

| 3 ms workload    | Admitted bursts of 300 | Small store reads within 10 ms of 300 | Large store reads within 10 ms of 600 | Completed reads/s |
| ---------------- | ---------------------- | ------------------------------------- | ------------------------------------- | ----------------- |
| Alone, baseline  | 237 / 241              | 151 / 170                             | 243 / 281                             | 782 / 795         |
| Alone, indexed   | 300 / 300              | 300 / 300                             | 600 / 600                             | 1,001 / 1,000     |
| Shared, baseline | 176 / 169              | 5 / 9                                 | 9 / 8                                 | 582 / 557         |
| Shared, indexed  | 297 / 297              | 296 / 297                             | 593 / 592                             | 986 / 990         |

At 10 ms spacing alone, both configurations admitted every burst. Large-store read p99 improved from 7.36 / 7.80 ms to 3.93 / 4.08 ms. Small-store read p99 improved from 6.87 / 7.09 ms to 3.71 / 3.88 ms. Insert p99 **increased** from 2.78 / 2.83 ms to 7.36 / 7.49 ms. Check write latency as well as sparse reads before releasing the index.

In the shared 3 ms runs the observer recorded two observations of backends waiting on lightweight locks per indexed run. Both could capture the same wait. No sampled heavyweight lock waits appeared. Short waits can escape sampling. Both stores share admission, so the experiment checks isolation and queue position under one offered mix. It cannot prove fairness with independent tenant queues or predict production capacity. These are local service calls without remote network latency, provider traffic or replication.

## Reproduced behavior

On `402ddd3`, a worker could resolve a connector's address after confirming its send lease. Advancing the fixture clock during that lookup let another worker reclaim and deliver the same event. The old worker then sent it again. A separate run captured a send after a merchant disconnected the connector during lookup.

The integration worker now resolves and validates the destination before the final PostgreSQL check. That check still requires an active shop in the same lifecycle generation, live subject, unchanged connector and unexpired claim. A connection test checks the connector and tenant generation again after lookup, with a separate short database transaction. Changes stop the attempt with `connector_changed`. A fresh test uses the latest saved settings.

In both the integration and outbound webhook workers, a pending lookup can serve multiple concurrent rows for the same hostname in one tenant batch. Every row still validates the resolved addresses, checks its own claim and pins its transport. A completed lookup leaves no cache. Both services limit lookup time to the configured HTTP timeout, separately from the HTTP deadline. A timed-out lookup follows the existing backoff schedule. The OS may finish a lookup later, but that completion cannot start a send.

## Local verification

Use Node 24, pnpm 10 and the repository's PostgreSQL 18 harness. Both tests use synthetic event data with injected DNS and capture transports.

```sh
pnpm exec vitest run --maxWorkers=1 test/service/integration-lookup.test.ts test/service/webhook-dispatch-scale.test.ts
REVIEWS_DISPATCH_BENCH=1 pnpm exec vitest run --maxWorkers=1 --silent=false test/service/webhook-dispatch-scale.test.ts
```

The regression suite checks a competing worker, connector disablement, late resolution and retry, credential replacement, uninstall and reinstall, and separate endpoint hostnames. The benchmark records the time to dispatch eight distinct webhook events to one hostname from an already populated queue, with a simulated five-millisecond resolver and immediate HTTP 202 responses. It checks every delivered event ID. The PostgreSQL client uses the RLS-bound application role with four connections. One untimed warmup counts database calls including transaction boundaries, followed by 100 timed batches.

| Local run                | Lookups per batch | PG client calls per batch | p50 ms | p95 ms | p99 ms | Events/s | Node CPU ms | Process peak KiB |
| ------------------------ | ----------------: | ------------------------: | -----: | -----: | -----: | -------: | ----------: | ---------------: |
| Baseline `402ddd3`       |                 8 |                        94 |  22.76 |  84.10 | 136.57 |   239.33 |      687.84 |           124544 |
| Shared in-flight lookups |                 1 |                        94 |  31.22 |  98.81 | 136.34 |   198.71 |      690.29 |           128352 |

The benchmark's final assertion requires one DNS call per batch. On the baseline it intentionally failed after recording the eight calls. The measured reduction is seven resolver calls per eight-event batch. Median and p95 duration increased in these sequential runs under varying shared Studio load. These samples give no evidence of improved elapsed time. Repeat on an isolated worker before setting a latency target. A PostgreSQL client call count also does not measure actual packet count or lock waits.

Live partner behavior, production DNS delays and external delivery receipts remain unverified. A remote acknowledgement lost after acceptance can still produce a retry. Consumers should deduplicate by event ID. The lease check does not make the database and remote service one atomic transaction.

## Slow down retries for an individual delivery

On `619d5242` a synthetic webhook with HTTP 429 and a 120-second delay, and a Klaviyo delivery with HTTP 503 and an absolute date three minutes ahead, were each claimed one millisecond before the requested time. Both workers had discarded the response header and used the one-minute first backoff.

Both workers now read a single `Retry-After` on 429 and 503. Whole seconds count from completion of the attempt. HTTP dates use the canonical GMT form, such as `Tue, 01 Dec 2026 00:03:01 GMT`. Malformed, repeated, and expired values cannot shorten the regular delay. The longest delay stays at twelve hours, including when a receiver asks for more. The sixth failure still exhausts the retry budget. The next attempt remains in PostgreSQL, with no timer occupying a worker and no response headers saved. The change applies per delivery. It does not suspend a tenant, endpoint or other events. Disabling a connector during the wait still prevents its next send. Rolling back the worker preserves existing scheduled times and restores the old backoff for future failures.

Run the two timing probes without external accounts or network traffic. Each uses a disposable PostgreSQL 18 database, a deterministic clock and a capture transport. The webhook probe counts sends across two shops sharing the event ID and endpoint URL. The connector probe requires one outbound attempt in total. Repeat the existing dispatch benchmark above to measure the normal HTTP 202 path.

```sh
pnpm test --maxWorkers=1 test/service/webhooks-and-billing.test.ts test/service/w2c-integration-delivery.test.ts -t 'observes Retry-After'
pnpm test --maxWorkers=1 test/domain/webhooks-and-billing.test.ts test/service/webhooks-and-billing.test.ts -t 'Retry-After|pins the real https'
```

## Resume after an inactive shop

A fully redacted shop with no cleanup can still consume the remaining worker budget while the database checks for pending cleanup. The worker now advances the in-memory cursor for each store it starts inspecting. When the next check exceeds the tick budget, processing resumes after the inspected store. The same rule applies if a store's installation check fails. The store is eligible for another check on the next pass. Stores beyond the budget stay in line. A restart still begins at the first store.

Run the scheduling fixture with PostgreSQL 18. It allows one store per tick using an injected clock and counts webhook queue visits over two passes.

```sh
pnpm test --maxWorkers=1 test/service/webhook-dispatch-scale.test.ts -t 'visits the webhook queue'
```

On the previous worker, 1, 8 and 32 idle stores ahead of two active stores each blocked the first expected active visit. The corrected fixture also covers 101 idle stores, crossing the 100-store page size. Each active queue must receive one visit per pass and no idle queue may receive a visit. This checks cursor progress only. It does not bound the time spent on one store or guarantee progress if a tick runs out before reaching any store.

## Reconnect one shop while another retries

Run the paired capture with PostgreSQL 18. Both shops share the order ID, buyer and connector destinations. Each host takes a turn as the shop that keeps its connectors. The other shop disconnects by deleting and recreating all three connectors. Deletion also removes the old delivery log through its foreign key.

```sh
pnpm test --maxWorkers=1 test/service/w2c-integration-delivery.test.ts -t 'connector lifecycle'
```

The two shops publish synthetic reviews at opposite ends of the rating scale. Both help desks use the all-published rule. Each test expects six initial HTTP 429 responses, zero attempts a millisecond before the two-minute deadline and exactly three successful retries from the still-connected shop. The Klaviyo event omits the rating and text. Gorgias receives an internal note and Zendesk a private comment. Replaying the event in the still-connected shop adds no work.

This covers local dispatch and cancellation of pending retries. A fresh event replay after recreating a connector has a new connector identity. This exercise makes no guarantee about that replay, provider-side deduplication, installed host behavior or entitlement. Existing opt-in dispatch benchmarks above measure the successful batch path separately.

## Keep loyalty identities and times distinct

An award uses the review tenant's host. Shopify keeps `customer.shopifyCustomerId`. For Archway Commerce that field is null and `customer.commerceCustomerId` contains the Commerce customer ID, which may also be null. The email is resolved again on each attempt under the existing suppression rules. No new identifiers are retained. A relay that relied on the old mislabeled ID must support the corrected shape before enabling Commerce deliveries.

The event time `occurredAt` comes from the issuance in PostgreSQL. Each attempt signs the current timestamp. Deduplicate on the event ID within the tenant and connector, even if a later delivery has a different signature or a newly suppressed email. A connector deletion removes pending deliveries and their logs. It leaves the issuance recorded. Reconcile outstanding credits with the receiver before replaying or adjusting points. Keep delivery paused if the worker is rolled back, because the previous worker would again mislabel Commerce IDs and move the event time.

```sh
REVIEWS_LOYALTY_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/service/w2c-loyalty-incentives.test.ts
```

The capture benchmark dispatches one award to a synthetic Commerce relay. It counts PostgreSQL client calls on a warmup dispatch and times the next 101. Each must produce a distinct event. The Node process measures CPU during dispatch. Peak RSS covers the entire test process. There is no external DNS or network transfer to a provider. Use nearest ranks 51, 96 and 100 for p50, p95 and p99. A real points balance and provider acceptance remain unverified.
