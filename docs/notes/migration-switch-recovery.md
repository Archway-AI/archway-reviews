# Recover an interrupted review import

The [rehearsal](../../test/service/migration-switch-recovery.test.ts) uses synthetic Yotpo, Judge.me and Okendo exports on both Shopify and Archway Commerce. Run it with Node 24, pnpm 10.34.7 and local PostgreSQL 18. It skips a supplied database because it temporarily adds a constraint to the disposable outbox.

```sh
unset TEST_DATABASE_URL REVIEWS_SWITCH_REHEARSAL
pnpm test --maxWorkers=1 test/service/migration-switch-recovery.test.ts
REVIEWS_SWITCH_REHEARSAL=1 pnpm test --maxWorkers=1 --silent=false test/service/migration-switch-recovery.test.ts
```

Expect six passes per run. The first command tests 101 identities per case. The second logs phase timings, SQL counts, Node CPU and cumulative peak memory by `source` and `host`. Each scale case must meet these checks.

1. Import 90,000 rows and hash review and decision IDs in source order. Overlap the last 5,000 rows. An outbox failure rolls back one batch and leaves exactly 95,000 committed identities. Verify the first 90,000 retain their IDs and hash the full committed set for the retry check.
2. Preview and retry the same file. Merge 10,000 rows and create 5,001. Reject replays of either completed file. Check original review and decision IDs, source links, text, dates, product IDs and all five rating buckets per product and group.
3. Capture the first Shopify rating write, pause before the second send, resume the seven remaining products and pause again. The Commerce fixture has no Shopify writer, so it expects zero writes and zero receipts. Publication jobs remain queued.
4. Advance the clock 20 days and sweep deadlines. Expect 94,118 public reviews, 5,883 held reviews with no decisions and no requests, email or SMS send records, replies or reply commands.

This covers local transaction rollback and pausing the rating writer. A pause cannot undo publication. Restoring the previous provider, reconciling queued work and verifying one active writer still require the [approved pilot](../pilot-cutover-runbook.md).
