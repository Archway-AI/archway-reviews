# Reviews resumption and release evidence

**Hold pilot and production.** Work started from `402ddd3b66b5e27dd889b0a5afa505b0116fe569` on 25 December 2026. The 33-file recovery patch applied cleanly in isolation. Its SHA-256 was `b1b1c1723f43a015c488b40da83a97c03fc3f594633c02defd9d2003b7ced5fb`. Both initial TS18046 errors reproduced. The [workspace regression](../test/service/review-workspace.test.ts) now verifies the JSON array and each ID at runtime before checking field names, order and revisions.

## Comparison register

Use Node 24 with a full commit ID. To prepare an operator worksheet and the complete matrix, run these commands from the root of the build under review. Keep filled worksheets with the private run evidence.

```sh
build=$(git rev-parse HEAD)
out=$(mktemp -d)
node scripts/reviews-scorecard.ts Yotpo Premium US "Shopify Plus" "$build" > "$out/yotpo-premium.json"
node scripts/reviews-scorecard.ts --matrix unverified "$build" > "$out/reviews-comparisons.json"
```

The [task list](../scripts/reviews-scorecard.ts) expands the [42 audit groups](reviews-parity.md) to 229 checks including lifecycle stages. Every plan gets the same checklist on Shopify Plus and Archway Commerce. The public reference set comprises [Yotpo Starter, Pro, Premium and Enterprise](https://www.yotpo.com/pricing/reviews/), [Judge.me Free and Awesome](https://judge.me/app/pricing) and [Okendo Essentials, Growth, Power, Advanced and Enterprise](https://okendo.io/pricing/). The [Okendo Enterprise specification](https://okendo.io/enterprise-plan-specifications/) supplies additional feature references. These 5,038 rows cover the working inventory. Review regional, legacy and negotiated entitlements with account owners. An unmentioned family can still be supported.

- **Implemented** refers to the current group description and its limits. A documented vendor family only identifies a comparison to attempt.
- **Tested locally** requires a dated receipt for that build. The [file references](../scripts/reviews-reference-plans.ts) point to narrower synthetic cases. The generator cannot certify an arbitrary commit and leaves test outcomes blank.
- **Independent verification** requires a separate reviewer and evidence for the exact task, plan, region and host. Code review and repeating synthetic tests do not fill this field.
- **Blocked** applies to the cross-product comparison until a licensed account, confirmed entitlement and authorized host fixture are available. Use the single-account mode to record owner, fixture, date, observation and sanitized evidence. Keep failed and unverified tasks visible. Do not divide rows passed by rows generated to claim parity.

## Installation and operator checks

Use the existing migration runner in numeric order. Check the target history before applying [0049](../migrations/0049_reply_templates.sql) and [0050](../migrations/0050_reply_command.sql), then reapply [app grants](../scripts/grant-app-role.sql) under the authorized migration role. Verify row security, redaction, moderator reads, lead writes and the absence of UPDATE on reply commands under the app role. No live database has been changed. If reverting the app, pause reply sends and preserve both tables and their receipts. Older senders cannot enforce the command check.

1. In All reviews, open a decided review. Selecting a team template only fills the editor. A private template or an attempted email-only reply stays private until cleared. Check delivery and reply history before clearing a draft, changing reviews or starting a new session after a lost response.
2. Send a stable UUID as `commandId` on the person-authorized reply tool or the admin reply POST. Admin also accepts `Idempotency-Key`. If both are supplied they must match. The `reply_command` receipt records only tenant, command, review and reply identifiers. An otherwise valid replay of a claimed command returns HTTP 409 with `command_conflict` and reason `reply_already_attempted` on the admin API. It does not confirm delivery. Withdrawal preserves the attempt. The Studio key lasts for the mounted draft. Legacy clients omitting the optional ID lack this protection.
3. A lead can export the filtered list using **Export review index** or `GET /v1/admin/reviews?export=rows` with decided filters and no pagination. The JSON contains only `id`, `productId`, `rating`, `revisionN`, `state`, `subjectKind` and `submittedAt`. A result over 5,000 rows or 1.5 MiB fails without truncation. A changed total requires a refresh. Equal counts alone cannot prove unchanged membership between requests. Oversized streams fail even when upstream cancellation stalls.
4. Saved views exclude search text. Check personal and shared filters, notes, tags, self-assignment, escalation and exclusions before a cross-page update. Those updates do not publish reviews. Keep pending moderation rating-blind. Delegation to another operator, linked support tickets and production sign-in across stores still need work or proof.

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
