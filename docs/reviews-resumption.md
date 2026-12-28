# Reviews resumption and release evidence

**Hold pilot and production.** Work started from `402ddd3b66b5e27dd889b0a5afa505b0116fe569` on 25 December 2026. The 33-file recovery patch applied cleanly in isolation. Its SHA-256 was `b1b1c1723f43a015c488b40da83a97c03fc3f594633c02defd9d2003b7ced5fb`. Both initial TS18046 errors reproduced. The [workspace regression](../test/service/review-workspace.test.ts) now verifies the JSON array and each ID at runtime before checking field names, order and revisions.

The follow-up covers [mixed-load inbox results and request reports](inbox-tail-and-request-outcomes.md), [cold import planning](cold-import-followup.md), [recovery, reminder and delivery evidence](collection-evidence.md) and [recurring fit reports](reviews-intelligence-followup.md). The latest checks add [identity and content reconciliation](migration-rehearsal.md#identity-checks-on-26-december-2026), optional prompts and [storefront disclosures](storefront-trust.md). Keep the original measurements for comparison.

The [follow-up checks](#follow-up-verification) cover the next integrated revision. The [earlier 26 December verification](#verification-on-26-december-2026) retains its original publication checks and database comparisons.

## After each merged wave

Refresh the remote main reference and record its full commit ID with the wave evidence. Compare each Reviews worktree tip with main and check the owning workspace ledger. For squash merges, confirm the accepted changes and any later local commits separately. A closed pull request alone cannot establish that a working copy is disposable.

Before removing a merged worktree, confirm ownership, no active users, a clean index and working tree, and no needed untracked or ignored files. Preserve the base, search mirrors, active pilots, recovery material and anything uncertain. Use Git worktree removal without force, then recheck registrations. Keep run evidence outside temporary directories. For scratch copies, confirm the contents, provenance and absence of active readers immediately before removing individual files. Record what was removed and what still needs review.

## Comparison register

Use Node 24 with a full commit ID. To prepare an operator worksheet and the complete matrix, run these commands from the root of the build under review. Keep filled worksheets with the private run evidence.

```sh
build=$(git rev-parse HEAD)
out=$(mktemp -d)
node scripts/reviews-scorecard.ts Yotpo Premium US "Shopify Plus" "$build" > "$out/yotpo-premium.json"
node scripts/reviews-scorecard.ts --matrix unverified "$build" > "$out/reviews-comparisons.json"
```

The [task list](../scripts/reviews-scorecard.ts) expands the [42 audit groups](reviews-parity.md) to 230 checks including lifecycle stages. Every plan gets the same checklist on Shopify Plus and Archway Commerce. The public reference set comprises [Yotpo Free, Starter, Pro, Premium and Enterprise](https://www.yotpo.com/pricing/reviews/), [Judge.me Free and Awesome](https://judge.me/pricing) and [Okendo Essentials, Growth, Power, Advanced and Enterprise](https://okendo.io/pricing/). The [Okendo Enterprise specification](https://okendo.io/enterprise-plan-specifications/) supplies additional feature references. These 5,520 rows cover the working inventory. Earlier receipts below used eleven plans. At the previous 229 checks per host, 458 comparisons came from [Yotpo Free](https://support.yotpo.com/docs/free-growth-plans-faq). Review regional, legacy and negotiated entitlements with account owners. An unmentioned family can still be supported.

The new A02 check [finds products with few reviews](rating-files.md#find-products-with-few-reviews) separately from defect detection. It adds one comparison for each of 12 plans on two hosts. Run the locked Rust tests and the coverage benchmark to verify the offline report. An installed store comparison still requires its own evidence.

The matrix includes task-specific public restrictions when available. For example, [Judge.me external widgets](https://judge.me/help/en/articles/8394958-platform-independent-widgets) still need a Shopify store, and [Okendo Storefront MCP](https://support.okendo.io/en/articles/18626252-getting-started-with-the-okendo-storefront-mcp) covers public reads. [Yotpo Walmart syndication](https://support.yotpo.com/docs/walmart-syndication) is a paid add-on with separate moderation. Never interpret a public comparison as permission to disclose a held item, send a message or turn on a destination.

- **Implemented** refers to the current group description and its limits. A documented vendor family only identifies a comparison to attempt.
- **Tested locally** requires a dated receipt for that build. The [file references](../scripts/reviews-reference-plans.ts) point to narrower synthetic cases. The generator cannot certify an arbitrary commit and leaves test outcomes blank.
- **Independent verification** requires a separate reviewer and evidence for the exact task, plan, region and host. Code review and repeating synthetic tests do not fill this field.
- **Blocked** applies to the cross-product comparison until a licensed account, confirmed entitlement and authorized host fixture are available. Use the single-account mode to record owner, fixture, date, observation and sanitized evidence. Keep failed and unverified tasks visible. Do not divide rows passed by rows generated to claim parity.

## Installation and operator checks

Use the existing migration runner in numeric order. Check the target history before applying [0049](../migrations/0049_reply_templates.sql) and [0050](../migrations/0050_reply_command.sql), then reapply [app grants](../scripts/grant-app-role.sql) under the authorized migration role. Verify row security, redaction, moderator reads, lead writes and the absence of table-wide UPDATE on reply commands under the app role. [0060](../migrations/0060_reply_email_status.sql) grants only column-level UPDATE on email_status. Test the full sequence through 0066 with the application role before rolling out any new code. No live database has been changed. Drain existing senders before switching to review-scoped email keys. Verify both key formats during erasure. Before enabling retries, check per tenant for legacy reply keys with a mixed-case tenant prefix. PostgreSQL accepts mixed-case UUIDs but the sender ledger uses text. If any exist, hold those sends and reconcile their exact stored keys and erasure state before rollout. Never infer delivery or re-send from a missing key. If reverting the app, pause reply sends and preserve both tables and their receipts. Older senders cannot enforce the command check.

1. In All reviews, open a decided review. Selecting a team template only fills the editor. A private template or an attempted email-only reply stays private until cleared. Check delivery and reply history before clearing a draft, changing reviews or starting a new session after a lost response.
2. Send a stable UUID as `commandId` on the person-authorized reply tool or the admin reply POST. Admin also accepts `Idempotency-Key`. If both are supplied they must match. The `reply_command` receipt binds tenant, command, review and reply identifiers and can also record email status. A command-only repeat returns HTTP 409 with `command_conflict` and reason `reply_already_attempted`. For exact recovery send the original `replyId` and preserve the original command ID when used. Keep the same authorized actor, review, body, destinations and source revision. Inspect status and history before any new attempt. Queued or accepted status cannot prove inbox delivery. Unconfirmed or refused mail stays off the storefront. Legacy emailed replies without a receipt can still be shown manually. Check the content and authorization before doing so. Withdrawal preserves the attempt. The Studio key lasts for the mounted draft. Clients that omit stable IDs cannot safely retry a lost response.
3. Apply [0061](../migrations/0061_incentive_additional_receipt.sql), [0062](../migrations/0062_question_submission_receipt.sql), [0063](../migrations/0063_incentive_unresolved_creates.sql), [0064](../migrations/0064_order_reward_consumed.sql), [0065](../migrations/0065_review_erased_order_reward.sql) and [0066](../migrations/0066_review_order_lookup.sql) in order, then reapply [app grants](../scripts/grant-app-role.sql). Read the [index prebuild instructions](reviews-acceptance.md#prepare-the-order-lookup-index) before 0066 on populated stores. Check [rewards before order import](reviews-acceptance.md#protect-a-reward-before-the-host-order-arrives) with current and retained keys. Pause rewards, mail and erasure until every worker supports the new schema. Follow the [order erasure rehearsal](reviews-acceptance.md#preserve-an-order-limit-through-erasure) on both commerce hosts. Test distinct coupon IDs during erasure, unresolved creates after a timeout and [question recovery](question-submission.md). Keep receipts and stop provider jobs during an application rollback. Clear unresolved state only through recorded outcomes or grant-end cleanup. No customer communication is part of this rehearsal.
4. A lead can export the filtered list using **Export review index** or `GET /v1/admin/reviews?export=rows` with decided filters and no pagination. The JSON contains only `id`, `productId`, `rating`, `revisionN`, `state`, `subjectKind` and `submittedAt`. A result over 5,000 rows or 1.5 MiB fails without truncation. A changed total requires a refresh. Equal counts alone cannot prove unchanged membership between requests. Oversized streams fail even when upstream cancellation stalls.
5. Saved views exclude search text. Check personal and shared filters, notes, tags, self-assignment, escalation and exclusions before a cross-page update. Those updates do not publish reviews. Keep pending moderation rating-blind. Delegation to another operator, linked support tickets and production sign-in across stores still need work or proof.

### Escalate a pending review

In **Needs review**, choose **Escalate** to flag a pending review for your team. **Clear escalation** removes the flag. Neither action contacts a customer, opens a support case, changes visibility, nor pauses the publication deadline. A held import stays on hold. The escalation follows the review into the decided list, where the team can filter for it and inspect its history. Published edits and media-only items still use the decided review's team controls.

Only a moderator or lead can send `POST /v1/admin/moderation/items/:reviewId/escalation` with `revision`, `version` and `escalated`. Copy the revision from the pending text and the version from the escalation on that queue item. After a conflict or an uncertain response, reload before deciding whether to retry. A completed decision removes the pending action. The queue exposes the flag and its version without ratings, internal notes, owner or history.

To reproduce the query measurement, set `REVIEWS_QUEUE_BENCH=1` and run `pnpm test --maxWorkers=1 --silent=false test/service/review-follow-up.test.ts` with the disposable PostgreSQL harness. A synthetic 200-item queue has 100 escalations. The test alternates plain and team reads, warms both twice and samples 101 pairs at each of three page sizes. Times include the transaction and response budget check. CPU and RSS describe the test process.

## Local evidence by workstream

| Area         | Exercised locally                                                                                                                                                                                                  | Still required                                                                                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migration    | [Import, overlap, discrepancy and rollback](migration-rehearsal.md) for three vendors. Independent review prompted checks of plan behavior and cold writes.                                                        | Authorized exports, separate Q&A and media, source totals and final delta, external rollback rehearsal.                                                                     |
| Inbox        | App-role tests, duplicate command races, stale responses and cross-store checks. Chromium ran keyboard, privacy, download and recovery flows at 1440, 768, 390 and 320 px in both color schemes.                   | Both development stores, live account switching, two operators and the five timed Yotpo tasks.                                                                              |
| Collection   | [Invitation, reminder, SMS and hosted form tests](collection-evidence.md). Independent review found stale eligibility, STOP ordering and a quiet-hours identity change. Regression fixtures cover the corrections. | Real client previews, approved sending domains, callback order, in-email completion and durable draft recovery.                                                             |
| Storefront   | [Variant, filter and locale checks](storefront-filters.md). Browser fixtures in English, French and Arabic. Ambiguous purchased variants remain unassigned.                                                        | Native-language and assistive technology checks, live theme, large catalogs, product sharing changes, headless host and search engine receipts.                             |
| Integrations | [Lease and connector checks after delayed lookup](integration-delivery-evidence.md). Eight simultaneous webhook events shared one pending DNS query per tenant batch. HTTP attempts still check each lease.        | Provider acknowledgments, correction and removal per destination, real disconnects and downstream reconciliation. No latency improvement established.                       |
| Intelligence | Published English width evidence on both synthetic hosts, including opposing statements, erasure, sparse evidence and equal windows.                                                                               | Independent labeled set, approved quality and cost thresholds, more topics and languages, model fallback, conversion and returns experiment with a holdout.                 |
| Reliability  | PostgreSQL 18.4 in disposable clusters, forced tenant isolation, plan comparisons, limited pools and client cancellation checks.                                                                                   | Production-like durability, sustained mixed writes and reads, fair-queue saturation, full network and database CPU profiles, recovery drills and CI for the exact revision. |

Run [the cutover procedure](pilot-cutover-runbook.md) only after the reference, host, partner and approval gates for that store have passed. Identify the rollback owner before switching. Keep sends, rating writers and publication changes paused through reconciliation.

## PostgreSQL and browser checks

Use a disposable local PostgreSQL 18 cluster with `TEST_DATABASE_URL` unset, Node 24.22.2, pnpm 10.34.7 and frozen dependencies. Set `PG_BIN` if the harness cannot find the intended binaries. Run outside a production environment with outbound traffic disabled and capture providers only. Install matching Playwright Core and Chromium locally for the Studio script. The [collection](collection-evidence.md), [storefront](storefront-filters.md) and [migration](migration-rehearsal.md) instructions include additional opt-in checks.

```sh
pnpm typecheck
pnpm lint
pnpm boundaries:check
pnpm build:widgets --check
pnpm build:admin
node scripts/studio-size.ts
pnpm test --maxWorkers=2
pnpm --filter @archway-ai/reviews-admin exec vitest run --maxWorkers=1
node scripts/check-studio-inbox.mjs
REVIEWS_LARGE_REHEARSAL=1 pnpm test --silent=false --maxWorkers=1 test/service/large-migration.test.ts
REVIEWS_REPLY_BENCH=1 pnpm test --silent=false --maxWorkers=1 test/service/replies-and-mcp.test.ts
node scripts/fit-evidence-benchmark.ts
```

At `10a7a16` the default root suite passed 5,914 tests. Its 42 opt-in cases comprised six large migrations, the cold-write profile, the inbox comparison, reply timings and 33 Convert module comparisons. The focused handoff suite passed 79 tests in the four specified files. Studio passed 1,732 tests across 72 files after the lost-response and stream-cancellation fixes. The Reviews route measured 241,179 gzip bytes across 13 files. This route is separate from the 24,927-byte storefront core, which has 73 bytes of headroom at the build's compression level. The optional forms chunk measured 6,199 bytes. Running synthetic browser flows on the built application verifies sample behavior only.

The separate Convert interoperability run passed all 64 tests in `test/domain/convert-wasm-live-parity.test.ts`. To reproduce it, set `CONVERT_WASM_PATH` to the tracked `packages/rules-engine/wasm/convert_kernel.wasm` from Archway Convert revision `dc006bc8d747e88aead2768cf80db9b6064f66af`. The local artifact had SHA-256 `79ac4947e74fa99c085c69e50df10af6095d4f769cab61f51f8c9cb5f363b5ab`. The run matched 520 assignment and exposure vectors and returned to zero live allocations in the bridge test. Lift calculations have documented numerical differences. Over 1,000 calls, the two-arm calculation took 317.17 ms via WASM and 1.69 ms in TypeScript. The local runtime selection remains unchanged. This check used a pinned artifact and does not establish the latest Convert deployment.

### Inbox read comparison

Use a separate, trusted checkout at `402ddd3b66b5e27dd889b0a5afa505b0116fe569` with its frozen dependencies installed. Set `REVIEWS_INBOX_BASELINE` to that checkout. Run `pnpm test --silent=false --maxWorkers=1 test/store/inbox-benchmark.test.ts`. The test imports its store code, runs both paths against the same app-role fixtures, checks full page equality and records plan root nodes, buffer counts, timings and process measurements. The candidate uses the indexed decision probe with a combined page query. Broader distinct scans failed the dominant-tenant plan gate. UUID range batching added work. Neither alternative shipped.

Two paired runs on the same shared Mac used three warmup pairs and 125 measured pairs per cell each. Order alternated within each run. The two-connection pool served a 10,000-review store alone or concurrently with a 40,000-review store. Each side read the first unfiltered page in a repeatable-read transaction. Both runs matched every page and reduced application statements from six to three. Wall time includes transaction setup, tenant state and commit. The three-statement count excludes those calls. These are PostgreSQL client observations, not packet traces.

| Rows / tenant | Load       | First baseline p50/p95/p99 ms | First candidate       | Repeat baseline      | Repeat candidate     |
| ------------- | ---------- | ----------------------------- | --------------------- | -------------------- | -------------------- |
| 25 / 10k      | Alone      | 26.8 / 34.9 / 49.4            | 26.4 / 32.5 / 37.8    | 23.7 / 26.0 / 28.1   | 23.5 / 24.9 / 26.4   |
| 25 / 10k      | Concurrent | 90.7 / 202.3 / 259.9          | 86.3 / 223.8 / 344.4  | 27.3 / 30.5 / 34.4   | 27.0 / 30.4 / 32.9   |
| 25 / 40k      | Concurrent | 215.7 / 432.4 / 693.6         | 172.5 / 395.7 / 505.3 | 92.0 / 100.6 / 103.9 | 92.1 / 98.7 / 100.3  |
| 100 / 10k     | Alone      | 77.6 / 156.9 / 178.8          | 75.6 / 151.1 / 211.0  | 30.2 / 60.4 / 66.6   | 29.3 / 55.8 / 84.0   |
| 100 / 10k     | Concurrent | 68.7 / 177.6 / 254.7          | 62.1 / 146.5 / 198.6  | 31.6 / 34.0 / 37.6   | 30.8 / 34.0 / 37.7   |
| 100 / 40k     | Concurrent | 164.8 / 356.6 / 374.4         | 153.8 / 315.9 / 384.7 | 97.4 / 104.1 / 107.9 | 96.7 / 102.7 / 107.0 |

**Keep latency qualification open.** The 100-row single-store p99 regressed twice. In the repeat, the candidate request at that percentile spent 66.84 ms counting, 6.13 ms on the page and 0.75 ms on titles. The same count path averaged 24.6 ms on each side. In the first run the smaller concurrent store's 25-row p99 included a 139 ms title lookup. At 125 samples p99 is the second slowest observation. An isolated sustained run with updates, filters, deep pagination and pool saturation is needed to separate scheduler delays from query changes.

The first run's one-minute load at group completion ranged from 25 to 120. The repeat ranged from 19 to 36. Combined Node CPU by group (25 alone, 25 concurrent, 100 alone, 100 concurrent) was 537 / 1,351 / 969 / 1,688 ms and 340 / 613 / 856 / 1,136 ms. Cumulative peak process RSS reached 198,816 and 213,728 KiB. These exclude the database server. Each run sampled active database lock waits 200 times shortly after requests started and observed none. Late waits can be missed. The immediate pool queue reached two, including pending checkout callbacks. Time to transaction entry includes BEGIN and tenant setup.

### Other measured tradeoffs

- **Migration.** The combined rehearsal at `1f8002b` passed six checks in 409.22 seconds. For each vendor, two 50,001-row parts shared one ID. Another 10,000 rows overlapped. Every ID and all 35 product/rating buckets reconciled. Import-only seconds were 126.522 / 23.675 for Yotpo, 40.929 / 50.067 for Judge.me and 60.513 / 38.482 for Okendo. That run used the default Shopify adapter. The expanded fixture runs on both host configurations. Fresh statistics changed foreign-key lookup costs in the [cold-write profile](migration-rehearsal.md). No production planner settings changed.
- **Rust.** The [paired reconciliation experiment](migration-rehearsal.md#rating-reconciliation-in-rust-and-typescript) matched all 108 comparisons. With 10,000 subjects the Rust child took 15.993 ms median including transfer and startup, versus 6.334 ms for TypeScript. Keep TypeScript here. CSV normalization, media, indexing and persistent analytics workers still need representative profiles before selecting a runtime.
- **Reply attempts.** Under RLS, 125 measured internal replies per path gave 1.894 / 5.940 / 11.036 ms for legacy, 2.084 / 7.563 / 10.962 ms for claimed and 2.173 / 6.618 / 14.132 ms for duplicate conflicts. Combined Node CPU was 278 ms and peak RSS 129,872 KiB. On a repeat at `10a7a16`, the same percentiles were 0.509 / 1.160 / 1.561 ms, 0.567 / 1.204 / 1.911 ms and 0.578 / 1.523 / 2.429 ms. The repeat consumed 134 ms Node CPU with a 130,112 KiB peak. The extra receipt pays for duplicate protection. No external mail was timed.
- **Width evidence.** The original extractor matched 22 of 51 development labels, with 18 unsupported and five missed opposing signals. The revised extractor matched 51, with zero of each error on those labels. Reviewers supplied another 21 cases. The first revision matched 13. After correcting ambiguous subjects and address-like excerpts it matched 21. All 72 are development examples now. The PostgreSQL-free repeat of 100 comparisons of 1,000 reviews measured p50/p95/p99 of 0.885 / 16.00 / 37.34 ms, 107.82 ms of Node CPU and 93,680 KiB peak RSS. This establishes no incremental revenue, independent accuracy or live answer cost.

## Verification on 26 December 2026

The large fixture initially passed on both tenant host configurations. Repeating it with the optional benchmarks exposed a cold-plan problem. The synthetic Shopify Yotpo import reconciled its 100,001 IDs and raw star counts, then its published rating export ran for 324 seconds before the test operator canceled that one read. The combined run at `42ed8bb` failed. Statistics on the disposable tables refreshed after that statement started. There was no lock wait at the observation points. PostgreSQL did not expose a plan for the running statement.

The [regression fixture](../test/store/ratings-cold-plan.test.ts) reproduces excess work before explicit analysis. Run `pnpm test --silent=false --maxWorkers=1 test/store/ratings-cold-plan.test.ts test/store/product-rating-summary.test.ts`. It uses the restricted application role, 4,000 mixed histories, independent expected counts and actual plan rows multiplied by loops. The work estimate adds rows removed by filters and join filters across plan nodes. It counts repeated work, so it can greatly exceed the number of reviews. Times are single observations from a shared machine.

| Query                                                  | Estimated plan rows processed | Buffer hits plus reads | Database ms |
| ------------------------------------------------------ | ----------------------------: | ---------------------: | ----------: |
| Previous revision join, before explicit analysis       |                    15,675,732 |                169,917 |      356.77 |
| Lateral decision and revision lookups, before analysis |                    10,145,056 |                 80,024 |      147.60 |
| Published rating projection, before analysis           |                        16,058 |                 13,824 |        7.55 |
| Published rating projection, after analysis            |                        16,096 |                 13,811 |        7.53 |

| Exact decided revision, before analysis | 27,256 | 20,624 | 11.68 |
| Exact decided revision, after analysis | 24,896 | 20,411 | 10.13 |

The lateral variant still read a 4,600-row bitmap 2,200 times. The stored rating was faster. A standalone run on that version passed all 12 migration checks in 331.26 seconds. Rating exports took 276 / 281 / 278 ms on Shopify and 272 / 274 / 272 ms on Commerce for Yotpo, Judge.me and Okendo respectively.

At `bb54f9e`, all 5,964 root tests passed in 395.28 seconds. However, the oversized Shopify Judge.me index took 5,739 ms to refuse and the bulk preview took 104,640 ms. On the smaller fixture the two plans processed about 10.14 million rows each. No live plan was captured for the two slow statements. Reusing the published rating and revision also reduced this work, but independent review identified a correctness problem. Old data can pass the database rating constraint with a stored value of three and a visible revision of five. A pointer to a missing revision could also enter the bulk preview.

**Selected query.** The [decided review store](../src/store/decided-reviews.ts) now probes the unique `(review_id, n)` key and checks the tenant on the join. PostgreSQL row security still applies. The inner lookup has a one-row limit to keep a tenant-wide bitmap out of the repeated key probe. The rating filter, histogram, row export and bulk preview use the exact decided revision. On the cold fixture the index processed 27,180 plan rows in 11.51 ms and the bulk preview processed 27,983 in 11.53 ms. The [two-tenant regression](../test/store/decided-publication.test.ts) covers shared tags and operator IDs, revision two with a newer pending edit, an in-range stale rating and a missing revision. The [cutover comparison](../scripts/check-published-ratings.sql) still matters for stored summaries. It runs in a separate snapshot from the export.

A separate missing-revision check reproduced an inbox page with a total of one and no items. Recounting only that page with a revision join moved the next review into two adjacent pages. The service now fails the affected request before byte trimming if its raw row count differs from the expected window. This check assumes the service’s repeatable-read transaction. Empty offsets past the end remain valid. A complete page does not rule out damage on a different page. Hold cutover on any drift or unexplained count difference.

The added six cutover tests leave two reviews public with identical reply text. A later file withdraws one reply. Each test checks both individual review reads and the product page, unchanged review and reply identities, an exact replay refusal, four invalidation jobs for the changed review and zero mail and reply-command receipts.

### Longer inbox comparison

The [paired harness](../test/store/inbox-benchmark.test.ts) at `f48048b` ran 1,000 measured pairs for the 100-row first page on the 10,000-review tenant. Reproduce in a disposable checkout with the baseline described [above](#inbox-read-comparison). Set `repeats` to 1000 and restrict the two loops to `[100]` and `[false]`. Keep both tenants in the database. This run shared the machine with other tests.

| Path      | Statements | p50 ms | p95 ms | p99 ms | Max ms |
| --------- | ---------: | -----: | -----: | -----: | -----: |
| Baseline  |          6 |  30.35 |  45.56 |  62.15 | 107.12 |
| Candidate |          3 |  28.66 |  39.43 |  48.27 |  73.34 |

Every page matched. The candidate was faster in 802 pairs. The median paired difference was −1.53 ms, with −1.64 ms when baseline ran first and −1.44 ms when candidate ran first. The candidate request at p99 spent 38.02 ms counting. The Node worker consumed 5.43 CPU seconds in 64.43 seconds of measured wall time and peaked at 270,608 KiB. The pool queue reached one. All 400 lock samples were clear.

In a separate run of 125 pairs on the same revision, the 100-row single-tenant p99 went from 42.2 to 50.8 ms. Keep the earlier regressions in the record. These first-page measurements cannot establish production tail latency, saturation, write contention or tenant fairness.

At `5f7e47e` the same 1,000-pair trial matched every page and favored the candidate in 824 pairs. The median paired difference was −1.36 ms. Node consumed 5.65 CPU seconds over 69.41 seconds and peaked at 256,400 KiB. The queue reached one. None of the 400 samples reported a lock wait.

| Path      | Statements | p50 ms | p95 ms | p99 ms | Max ms |
| --------- | ---------: | -----: | -----: | -----: | -----: |
| Baseline  |          6 |  29.04 |  69.26 |  92.34 | 125.70 |
| Candidate |          3 |  27.72 |  54.13 |  74.51 | 140.61 |

The candidate had a higher maximum. Its p99 request spent 49.65 ms counting. The shorter comparison at this revision also produced a regression. All six workloads on this run used 125 pairs apiece.

| Rows / tenant | Load       | Baseline p50/p95/p99 ms | Candidate p50/p95/p99 ms |
| ------------- | ---------- | ----------------------- | ------------------------ |
| 25 / 10k      | Alone      | 57.9 / 102.4 / 210.9    | 46.5 / 91.7 / 131.6      |
| 25 / 10k      | Concurrent | 35.7 / 63.3 / 92.9      | 33.6 / 62.9 / 105.2      |
| 25 / 40k      | Concurrent | 104.5 / 136.2 / 199.2   | 103.7 / 144.7 / 155.3    |
| 100 / 10k     | Alone      | 31.0 / 40.1 / 44.7      | 29.6 / 39.2 / 47.6       |
| 100 / 10k     | Concurrent | 32.6 / 45.7 / 58.0      | 31.8 / 40.1 / 44.8       |
| 100 / 40k     | Concurrent | 103.4 / 118.5 / 132.4   | 101.5 / 115.5 / 129.3    |

The deployment decision remains open. Measure under sustained mixed writes and deep filters on a representative connection pool before drawing a service-level conclusion.

### Integrated verification

With the trusted baseline checkout and pinned Convert module described above, run the following in a network-isolated test environment. The PostgreSQL harness creates disposable databases with fsync, synchronous commit and full-page writes disabled.

```sh
unset TEST_DATABASE_URL
REVIEWS_COLD_WRITE_PROFILE=1 REVIEWS_REPLY_BENCH=1 REVIEWS_LARGE_REHEARSAL=1 \
  REVIEWS_INBOX_BASELINE="$baseline" CONVERT_WASM_PATH="$kernel" \
  pnpm test --maxWorkers=2 --silent=false
pnpm --filter @archway-ai/reviews-admin exec vitest run --maxWorkers=1
```

At [`5f7e47e`](https://github.com/Archway-AI/archway-reviews/commit/5f7e47e1d03a2edadbd372809122bbb937836b28), all 5,966 root tests passed in 318 files in 383.99 seconds. Studio passed all 1,732 tests in 72 files in 47.09 seconds. Neither run skipped cases. These counts include the optional tests described above. The previous run at `f48048b` also passed all 5,966 root tests in 353.75 seconds before the incomplete-page guard changed. Typechecks, boundary checks, Studio build, route budgets and widget checks passed. The Reviews route was 241,179 gzip bytes across 13 files. The shipped core IIFE used 24,927 of 25,000 gzip bytes. The Studio keyboard, private reply and download harness passed eight views at this build.

Test-only cleanup at `6a75427` renamed a tenant variable and used a nonmutating sort. The 89 focused tests, including the revised fixture, and the typechecks passed again. Oxlint reported 113 existing warnings and no new warning against the starting build. No application code changed in that cleanup.

The private matrix has 5,038 rows. Dated local test receipts apply to the narrower scopes on 1,112 rows. All 5,038 licensed comparisons remain blocked. Independent source review of the corrections does not verify a plan entitlement, test store, timed operator outcome or live provider.

#### Repeat at 100,001 reviews per case

All six synthetic imports reconciled the IDs, visible text, product/rating buckets and overlap. Each of the six separate failed-slice tests recovered. The row index and team preview refused over-limit results. The latter wrote no follow-up. Times are in milliseconds. The Node CPU column covers each import. Peak resident memory is cumulative in that worker. Each import read 50,001 rows.

| Host     | Source   |     Import A / B |  Rows/s A / B | Node CPU A / B | 10k merge | Ratings | Refuse index / bulk | Peak KiB |
| -------- | -------- | ---------------: | ------------: | -------------: | --------: | ------: | ------------------: | -------: |
| Shopify  | Yotpo    | 136,740 / 18,048 |   366 / 2,770 |  3,045 / 2,502 |      4906 |     506 |            28 / 502 |  336,544 |
| Shopify  | Judge.me |  25,129 / 11,565 | 1,990 / 4,323 |  2,948 / 2,318 |       507 |     423 |              28 / 9 |  389,632 |
| Shopify  | Okendo   |  15,198 / 16,762 | 3,290 / 2,983 |  2,765 / 2,704 |      4879 |     511 |            28 / 513 |  435,664 |
| Commerce | Yotpo    |  21,606 / 12,863 | 2,314 / 3,887 |  2,146 / 2,242 |       535 |     446 |              26 / 7 |  435,664 |
| Commerce | Judge.me |  23,017 / 13,522 | 2,172 / 3,698 |  2,299 / 2,205 |       536 |     443 |             26 / 14 |  435,824 |
| Commerce | Okendo   |  11,099 / 12,489 | 4,505 / 4,004 |  2,683 / 2,495 |       670 |     416 |              23 / 6 |  437,376 |

The fastest bulk refusal took 6 ms and the slowest took 513 ms. The first Shopify Yotpo import took 136.74 seconds. Keep the [cold write investigation](migration-rehearsal.md#first-load-diagnostic) open. Faster revision reads do not resolve this variability.

For a partial 262-second interval, 168 samples of this disposable cluster recorded 213.68 CPU seconds by differencing the first and last observed CPU time for each PostgreSQL process. Short-lived processes and work outside the sampled intervals can be missed. Peak observed RSS for one process was 275,520 KiB and includes shared pages. At roughly 1.5-second intervals the sampler read the postmaster and child process counters and active client wait classes from `pg_stat_activity`. Nine active-client observations showed a lock wait. These observations cover the full test cluster, including concurrent transaction tests. They cannot identify the cause of a particular slow import. No raw SQL or customer fields were retained by this sampler.

## Follow-up verification

At `220beae0`, the integrated PostgreSQL 18 run passed all 6,073 tests in 327 files in 382.31 seconds. The Studio suite passed 1,738 tests in 73 files. Type checks, build, import boundaries, formatting, lint and the Studio route budget passed. The lint inventory fell from 113 warnings to 112 with no new warning signatures. This run included the pinned local Convert artifact, all six 100,001-review imports and both inbox comparisons. See the [timings and limitations](inbox-tail-and-request-outcomes.md#repeating-both-inbox-comparisons-under-lighter-load).

- The earlier Judge.me Commerce verifier exceeded the 600-second limit. The [identity-first verification](migration-rehearsal.md#identity-checks-on-26-december-2026) finished in 156 ms in this run. No timeout increase was needed. The [Yotpo preflight](yotpo-overlap.md) separately checks two declared windows. The follow-up in `bc50fc43` keeps discrepant label spellings separate from changes to the projected publication state.
- After an earlier dictionary check failed in 12 languages, the form now requires a nonempty list of time cues and the tests check each cue, including casing, duplicates and placeholder integrity. Positional messages keep their original checks. Browser fixtures exercised all 18 languages across five ratings.
- The inbox browser completed 48 request-report downloads and 16 keyboard moves across eight light and dark views from 320 to 1440 pixels. A separate six-case browser run opened variant evidence with the keyboard. The [English fit fixture](reviews-intelligence-followup.md) covered 51 labeled examples and 21 additional review cases. These are development fixtures.
- The private worksheet links 1,348 task, plan and host combinations to scoped local receipts. All 5,038 comparisons remain blocked on licensed and installed reference evidence. Counting the associated local receipts as completed comparisons would overstate coverage.

Apply migrations [0049](../migrations/0049_reply_templates.sql), [0050](../migrations/0050_reply_command.sql) and [0051](../migrations/0051_collection_command.sql) in sequence on an authorized disposable database before testing the candidate. Confirm the migration sequence against the destination branch and keep communications and publication paused for rehearsal. Check [the cutover conditions](pilot-cutover-runbook.md#5-migrate-live-reviews) before changing any live writer.
