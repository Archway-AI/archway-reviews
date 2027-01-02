# Reviews verification notes

These notes record how Archway Reviews checks parity with Yotpo, Judge.me and Okendo, how reply and escalation commands behave under retries, and what the database measurements showed. Measurements come from earlier revisions on shared machines. Rerun the commands before you rely on a number. Current measurements are in [docs/benchmarks.md](../benchmarks.md).

Related evidence: [mixed-load inbox results and request reports](inbox-tail-and-request-outcomes.md), [cold import planning](cold-import-followup.md), [recovery, reminder and delivery evidence](collection-evidence.md), [recurring fit reports](reviews-intelligence-followup.md), [identity and content reconciliation](../migration-rehearsal.md#identity-checks-on-26-december-2026) and [storefront disclosures](storefront-trust.md).

## Comparison register

Use Node 24 and a full commit ID. To prepare an operator worksheet and the complete matrix, run these commands from the root of the build under review.

```sh
build=$(git rev-parse HEAD)
out=$(mktemp -d)
node scripts/reviews-scorecard.ts Yotpo Premium US "Shopify Plus" "$build" > "$out/yotpo-premium.json"
node scripts/reviews-scorecard.ts --matrix unverified "$build" > "$out/reviews-comparisons.json"
```

The [task list](../../scripts/reviews-scorecard.ts) expands the [42 groups in the parity checklist](../reviews-parity.md) to 229 checks, including provider lifecycle stages. Every plan gets the same checklist on Shopify Plus and Archway Commerce. The public reference set has 12 plans: [Yotpo Free, Starter, Pro, Premium and Enterprise](https://www.yotpo.com/pricing/reviews/), [Judge.me Free and Awesome](https://judge.me/pricing) and [Okendo Essentials, Growth, Power, Advanced and Enterprise](https://okendo.io/pricing/). The [Okendo Enterprise specification](https://okendo.io/enterprise-plan-specifications/) supplies more feature references. The matrix has 5,496 rows: 229 checks for each of 12 plans on 2 hosts. Review regional, legacy and negotiated entitlements with account owners. A feature family the vendor does not mention can still be supported.

The matrix includes task-specific public restrictions when available. For example, [Judge.me external widgets](https://judge.me/help/en/articles/8394958-platform-independent-widgets) still need a Shopify store, and [Okendo Storefront MCP](https://support.okendo.io/en/articles/18626252-getting-started-with-the-okendo-storefront-mcp) covers public reads. [Yotpo Walmart syndication](https://support.yotpo.com/docs/walmart-syndication) is a paid add-on with separate moderation. A public comparison never gives permission to disclose a held item, send a message or turn on a destination.

- **Implemented** refers to the current group description and its limits. A documented vendor family only identifies a comparison to attempt.
- **Tested locally** requires a dated receipt for that build. The [file references](../../scripts/reviews-reference-plans.ts) point to narrower synthetic cases. The generator cannot certify an arbitrary commit and leaves test outcomes blank.
- **Independent verification** requires a separate reviewer and evidence for the exact task, plan, region and host. Code review and repeated synthetic tests do not fill this field.
- **Blocked** applies to every cross-product comparison until a licensed account, confirmed entitlement and authorized host fixture are available. Use the single-account mode to record owner, fixture, date, observation and sanitized evidence. Keep failed and unverified tasks visible. Do not divide rows passed by rows generated to claim parity.

## Reply commands and retries

A buyer reply email goes out at most once, across timeouts and retries.

1. In **All reviews**, open a decided review. Choosing a team template only fills the editor. A private template or an email-only reply stays private until you clear it. Check delivery and reply history before you clear a draft, change reviews or start a new session after a lost response.
2. Send a stable UUID as `commandId` on the person-authorized reply tool or the admin reply POST. The admin route also accepts `Idempotency-Key`. If you send both, they must match. The `reply_command` receipt binds tenant, command, review and reply identifiers and can record email status. A repeat with only the command returns HTTP 409 with `command_conflict` and reason `reply_already_attempted`. To recover exactly, send the original `replyId` and the original command ID. Keep the same actor, review, body, destinations and source revision. Queued or accepted status does not prove inbox delivery. Unconfirmed or refused mail stays off the storefront. Studio keeps its key for the mounted draft. A client that omits stable IDs cannot safely retry a lost response.
3. A lead can export the filtered list with **Export review index** or `GET /v1/admin/reviews?export=rows` with decided filters and no pagination. The JSON contains only `id`, `productId`, `rating`, `revisionN`, `state`, `subjectKind` and `submittedAt`. A result over 5,000 rows or 1.5 MiB fails without truncation. A changed total requires a refresh. Equal counts alone cannot prove unchanged membership between requests.
4. Saved views exclude search text. Cross-page updates of notes, tags, self-assignment and escalation do not publish reviews. Pending moderation stays rating-blind.

Migrations `0049_reply_templates.sql`, `0050_reply_command.sql` and `0060_reply_email_status.sql` add reply templates, the command receipt and the email status column. The app role gets only column-level `UPDATE` on `email_status`. Reapply [app grants](../../scripts/grant-app-role.sql) after migrating.

### Escalate a pending review

In **Waiting**, choose **Escalate** to flag a pending review for your team. **Clear escalation** removes the flag. Neither action contacts a customer, opens a support case, changes visibility or pauses the publication deadline. A held import stays on hold. The escalation follows the review into the decided list, where the team can filter for it and inspect its history. Published edits and media-only items use the decided review's team controls.

Only a moderator or lead can send `POST /v1/admin/moderation/items/:reviewId/escalation` with `revision`, `version` and `escalated`. Copy the revision from the pending text and the version from the escalation on that queue item. After a conflict or an uncertain response, reload before you decide whether to retry. A completed decision removes the pending action. The queue exposes the flag and its version without ratings, internal notes, owner or history.

To reproduce the query measurement, set `REVIEWS_QUEUE_BENCH=1` and run `pnpm test --maxWorkers=1 --silent=false test/service/review-follow-up.test.ts`. A synthetic 200-item queue has 100 escalations. The test alternates plain and team reads, warms both twice and samples 101 pairs at each of three page sizes.

## Inbox read comparison

The decided-review inbox reads its first page with an indexed decision probe and a combined page query. The previous path sent six application statements per page. The current path sends three. Broader distinct scans failed the plan check on a store that dominates the table. UUID range batching added work. Neither alternative shipped.

[`test/store/inbox-benchmark.test.ts`](../../test/store/inbox-benchmark.test.ts) runs both paths against the same app-role fixtures, checks that every page matches and records plan root nodes, buffer counts, timings and process measurements. Set `REVIEWS_INBOX_BASELINE` to a clean checkout of the earlier revision, then run `pnpm test --silent=false --maxWorkers=1 test/store/inbox-benchmark.test.ts`.

Reported: 1,000 measured pairs for the 100-row first page on a 10,000-review store, on a shared machine.

| Path     | Statements | p50 ms | p95 ms | p99 ms | Max ms |
| -------- | ---------: | -----: | -----: | -----: | -----: |
| Previous |          6 |  30.35 |  45.56 |  62.15 | 107.12 |
| Current  |          3 |  28.66 |  39.43 |  48.27 |  73.34 |

Every page matched. The current path was faster in 802 of 1,000 pairs, with a median paired difference of 1.53 ms. At the p99 request it spent 38.02 ms counting. A repeat at a later revision favored the current path in 824 pairs but had a higher maximum. Shorter runs of 125 pairs showed p99 regressions on the 100-row single-store page. These first-page measurements cannot establish production tail latency, saturation, write contention or tenant fairness.

## Other measured tradeoffs

- **Rust for rating reconciliation.** The [paired reconciliation experiment](../migration-rehearsal.md#rating-reconciliation-in-rust-and-typescript) matched all 108 comparisons. With 10,000 subjects the Rust child process took 15.993 ms median, including transfer and startup, against 6.334 ms for TypeScript. The importer keeps TypeScript here.
- **Reply receipts.** Under RLS, 125 measured internal replies per path gave p50, p95 and p99 of 0.509, 1.160 and 1.561 ms for the legacy path, 0.567, 1.204 and 1.911 ms for a claimed command and 0.578, 1.523 and 2.429 ms for a duplicate conflict. The extra receipt pays for duplicate protection. No external mail was timed.
- **Width evidence.** The revised fit extractor matched all 51 development labels and 21 reviewer cases. All 72 are development examples, not an independent test set. 100 comparisons of 1,000 reviews without PostgreSQL measured p50, p95 and p99 of 0.885, 16.00 and 37.34 ms. Run `node scripts/fit-evidence-benchmark.ts` to repeat it.

## Verification on 26 December 2026

A large synthetic Yotpo import reconciled its 100,001 IDs and raw star counts, then its published rating export ran for 324 seconds before it was canceled. Statistics on the disposable tables refreshed after that statement started. There was no lock wait at the observation points.

The [regression fixture](../../test/store/ratings-cold-plan.test.ts) reproduces the excess work before explicit analysis. Run `pnpm test --silent=false --maxWorkers=1 test/store/ratings-cold-plan.test.ts test/store/product-rating-summary.test.ts`. It uses the restricted application role, 4,000 mixed histories, independent expected counts and actual plan rows multiplied by loops. The work estimate adds rows removed by filters and join filters across plan nodes, so it can exceed the number of reviews. Times are single observations from a shared machine.

| Query                                                  | Estimated plan rows processed | Buffer hits plus reads | Database ms |
| ------------------------------------------------------ | ----------------------------: | ---------------------: | ----------: |
| Previous revision join, before explicit analysis       |                    15,675,732 |                169,917 |      356.77 |
| Lateral decision and revision lookups, before analysis |                    10,145,056 |                 80,024 |      147.60 |
| Published rating projection, before analysis           |                        16,058 |                 13,824 |        7.55 |
| Published rating projection, after analysis            |                        16,096 |                 13,811 |        7.53 |
| Exact decided revision, before analysis                |                        27,256 |                 20,624 |       11.68 |
| Exact decided revision, after analysis                 |                        24,896 |                 20,411 |       10.13 |

**Selected query.** The [decided review store](../../src/store/decided-reviews.ts) probes the unique `(review_id, n)` key and checks the tenant on the join. PostgreSQL row security still applies. The inner lookup has a one-row limit to keep a tenant-wide bitmap out of the repeated key probe. The rating filter, histogram, row export and bulk preview use the exact decided revision. On the cold fixture the index processed 27,180 plan rows in 11.51 ms and the bulk preview processed 27,983 in 11.53 ms. The [two-tenant regression](../../test/store/decided-publication.test.ts) covers shared tags and operator IDs, revision two with a newer pending edit, an in-range stale rating and a missing revision. The [published rating check](../../scripts/check-published-ratings.sql) still compares stored summaries at cutover.

A missing revision once produced an inbox page with a total of one and no items. The service now fails the request if its raw row count differs from the expected window. Stop a cutover on any unexplained count difference.

Six cutover tests cover reply withdrawal. Each leaves two reviews public with identical reply text, then imports a later file that withdraws one reply. Each test checks individual review reads and the product page, unchanged review and reply identities, an exact replay refusal, four invalidation jobs for the changed review, and zero mail and reply-command receipts. The inbox change from six to three statements per page is described in [Inbox read comparison](#inbox-read-comparison).

### Repeat at 100,001 reviews per case

All six synthetic imports reconciled the IDs, visible text, product and rating buckets and overlap. Each failed-slice test recovered. The row index and team preview refused over-limit results. Times are in milliseconds. Each import read 50,001 rows. Peak resident memory is cumulative in the test worker.

| Host     | Source   |     Import A / B |  Rows/s A / B | Node CPU A / B | 10k merge | Ratings | Refuse index / bulk | Peak KiB |
| -------- | -------- | ---------------: | ------------: | -------------: | --------: | ------: | ------------------: | -------: |
| Shopify  | Yotpo    | 136,740 / 18,048 |   366 / 2,770 |  3,045 / 2,502 |      4906 |     506 |            28 / 502 |  336,544 |
| Shopify  | Judge.me |  25,129 / 11,565 | 1,990 / 4,323 |  2,948 / 2,318 |       507 |     423 |              28 / 9 |  389,632 |
| Shopify  | Okendo   |  15,198 / 16,762 | 3,290 / 2,983 |  2,765 / 2,704 |      4879 |     511 |            28 / 513 |  435,664 |
| Commerce | Yotpo    |  21,606 / 12,863 | 2,314 / 3,887 |  2,146 / 2,242 |       535 |     446 |              26 / 7 |  435,664 |
| Commerce | Judge.me |  23,017 / 13,522 | 2,172 / 3,698 |  2,299 / 2,205 |       536 |     443 |             26 / 14 |  435,824 |
| Commerce | Okendo   |  11,099 / 12,489 | 4,505 / 4,004 |  2,683 / 2,495 |       670 |     416 |              23 / 6 |  437,376 |

The first Shopify Yotpo import took 136.74 seconds, several times the others. The [first-load diagnostic](../migration-rehearsal.md#first-load-diagnostic) tracks that variability. Run `REVIEWS_LARGE_REHEARSAL=1 pnpm test --silent=false --maxWorkers=1 test/service/large-migration.test.ts` to repeat the rehearsal.
