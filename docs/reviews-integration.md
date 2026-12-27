# Archway Reviews integration evidence

**December 25, 2026 · Hold pilot and production rollout.** The [tested integration](https://github.com/Archway-AI/archway-reviews/commit/942d4c0e83e3bdf5171c4f0d5445d23f7b4b8af7) combines main through 62da3a2, the migration preview at 6b8d744, release candidate #89 through 1226f8a and batching from #96 through 7eea72b. The working branch is `integration/reviews-parity-15a59b6`. Current changes stay isolated from main. The release candidate is under active development. Repeat the checks after subsequent changes.

The [resumption report](reviews-resumption.md) records subsequent work starting at `402ddd3`, migrations through 0050, current qualification limits and the expanded register. The measurements below describe their named earlier revisions.

## What the local checks established

| Check                                                      | Result                                                                                                                                                                                                                                                                                                | Remaining uncertainty                                                                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL 18.7, Node 24                                   | 723 tests passed in 48 selected files. Includes a clean migration through 0047, forced tenant isolation, manifests, conflicting mappings, repeat imports, evidence, lock contention, erasure, attribution, feeds and simulated connector lifecycles.                                                  | Full suite and a production-like database copy remain open.                                                                 |
| Studio                                                     | 933 tests passed across 15 files, plus four selected server checks for rendering and asset delivery. Includes a real rating-blind queue rendered from sample data, module failure recovery, filtered export, saved views and search.                                                                  | Browser, mobile, keyboard, dark mode and real two-account checks remain open.                                               |
| [Scale rehearsal](../test/service/large-migration.test.ts) | Two synthetic Judge.me exports of 50,001 rows overlap by one. Both exact replays were refused. An additional 10,000 overlapping rows created zero new reviews or moderation items. All 35 product and star buckets matched the fixture after replay, in SQL and the new export.                       | Exercises the service directly. Repeat with real segmented files, independent counts, groups and the Studio multipart path. |
| Additional isolation and API checks                        | 287 tests passed in 10 selected files. Includes redaction during writes, opt-out during sampling, media cleanup after restart, language migration, forced row-level security, legacy Okendo aliases and [Studio client responses from the real router](../test/api/r7-admin-client-contract.test.ts). | Runs in-process with synthetic tenants and local providers. Real host sign-in, proxies and partner endpoints remain open.   |
| Static checks                                              | Type, lint, boundary, Studio build and widget checks passed. Core widget size was 24,716 bytes gzip against a 25,000-byte limit.                                                                                                                                                                      | Lint warnings remain. Measure live page performance.                                                                        |
| End to end with a capture provider                         | [Synthetic order](../test/service/request-parity.test.ts) exercises repeated fulfillment, delivery, one invitation, excluded products, two submissions, publication, removal and reminder suppression.                                                                                                | No actual email, text, reward, remote feed or commerce-host acceptance.                                                     |
| Width evidence                                             | [Tests](../test/service/fit-evidence.test.ts) cover conflicting statements, a five-star complaint, variant and store separation, sparse results, removal and a 12/60 vs 3/60 comparison.                                                                                                              | English phrase rules only. No general answer generation, merchant benchmark, experiment lift or model comparison.           |

Automatic approval review stopped wider tests after detecting attempted HTTPS traffic to an unapproved external test host. The completed subsets used local databases, in-process handlers, fixtures and capture providers. Do not treat them as an all-suite pass.

The busy response from #95 is scoped to a single moderation decision. [The lock test](../test/api/admin-decision-busy.test.ts) confirms that the decision can be retried after the lock is released. Multipart operations may already have committed work. The [batching integration](https://github.com/Archway-AI/archway-reviews/commit/8439dfd0bbcd5244d251580815f84d7c537e7098) retains the release candidate’s lifecycle checks and private reply withdrawal in the merge path.

## Performance evidence

The [PostgreSQL tests](../test/service/wave4-n1-batching.test.ts) count application statements with tenant isolation enabled. The baseline used the same fixture against [18a22ae](https://github.com/Archway-AI/archway-reviews/commit/18a22aeafa066a7f5943910440da7dac09a6e752). Counts exclude the transaction envelope and tenant configuration. Fixtures isolate unrelated background work.

| Operation                                                  | Baseline, 25 inputs | Integrated, 25 inputs | Integrated, 2 inputs |
| ---------------------------------------------------------- | ------------------: | --------------------: | -------------------: |
| Canonical create including purchase check on the candidate |                 162 |                    20 |                   20 |
| Canonical update without buyer email                       |                 160 |                    17 |                   17 |
| CSV merge with remoderation                                |                 140 |                    19 |                   19 |
| CSV merge with order backfill only                         |                  77 |                    16 |                   16 |
| Alerts for flagged reviews, two endpoints                  |                 204 |                     8 |                    8 |
| Checkout attribution with four candidate tokens            |                  87 |                     3 |                    3 |

These counts apply within one batch for the stated inputs. Private reply withdrawal, external verification, additional slices and contention change the work. Rows processed, memory, CPU and elapsed time still depend on volume. Measure the 95th and 99th percentile latency, rows per CPU second, peak memory, lock waits and pool saturation with concurrent stores before raising worker counts. Database calls were the measured problem. Profile parsing and media processing under representative load before adding a Rust component. Any trial should include transfer overhead, failure recovery and identical output checks.

[Studio size](../scripts/studio-size.ts) sums each required JavaScript file once per cold live route using Node gzip. Against [ec3bda2](https://github.com/Archway-AI/archway-reviews/commit/ec3bda22970e6abc8cceb55d9410f425112a62f7), Overview fell from 314,812 to 224,541 bytes and Reviews to 235,712 bytes. The file count rose from 2 to 13 for Overview and 15 for Reviews. The server preloads shared dependencies. Validate latency on a mobile network and through Shopify. The estimate excludes fonts, CSS, sample data and later interactions.

### Synthetic migration cost

One run on a shared machine using Node 24.24.0 and local PostgreSQL 18.7. Other checks ran concurrently. The process figures include the test worker and exclude PostgreSQL. Peak memory is cumulative. The export rate uses input reviews, with seven output rows. File generation and exact replay rejection run outside the measured phases.

| Phase              | Input rows | Elapsed seconds | Node CPU seconds | Rows per second | Node peak MiB |
| ------------------ | ---------: | --------------: | ---------------: | --------------: | ------------: |
| Preview A          |     50,001 |          11.609 |           10.056 |           4,307 |         290.3 |
| Import A           |     50,001 |          94.763 |            9.797 |             528 |         306.8 |
| Preview B          |     50,001 |          14.121 |            6.480 |           3,541 |         330.0 |
| Import B           |     50,001 |          49.819 |            9.143 |           1,004 |         363.0 |
| Merge overlap      |     10,000 |           1.612 |            0.975 |           6,203 |         363.0 |
| Export star counts |    100,001 |           0.390 |            0.003 |         256,459 |         363.0 |

Preview A consumed about ten CPU seconds in twelve elapsed seconds. Import A used a similar amount of Node CPU over a much longer wall time. Profile CSV parsing and normalization separately if testing a Rust implementation. Track query plans, write volume, storage waits and pool occupancy for ingestion. These measurements cannot separate those costs or establish production capacity.

### Remaining work before release

| Work                          | Next evidence                                                                                                                                                                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build and access              | Run the entire suite in an approved isolated environment. Verify a production-like migration, authentication, tenant switching and mobile use on both supported hosts.                                                                                |
| Switch and rollback           | Obtain a licensed Yotpo baseline and overlapping delta with independent totals. Resolve Q&A, hides, deleted content, metadata, suppression history, pending offers, outstanding invitations, ownership and rollback. Repeat with Judge.me and Okendo. |
| Merchant inbox                | Test teammate delegation, linked support cases, retry and undo beyond the current self-assignment, notes, templates, tags and escalation. Test five matched tasks with experienced operators.                                                         |
| Collection and display        | Complete the hosted multi-product and store journey with resume, background media transfer, permissions, accessible widgets, locales, product group totals and real client previews.                                                                  |
| Delivery and partner channels | Demonstrate retries, correction, withdrawal and disconnect at actual destinations. Confirm plan and regional restrictions with each reference account.                                                                                                |
| Engine                        | Benchmark realistic mixed workloads, validate answer quality and model cost, then verify outcomes with holdouts.                                                                                                                                      |

## Confirm store review markers

Keep the original export intact. In a migration copy, check the source fields before asking Studio to match reviews. These are supported input conventions, with [fixtures](../test/service/vendor-store-markers.test.ts) for both hosts. Obtain actual exports from each merchant before relying on them.

| Source   | Explicit store marker                                                                                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Yotpo    | `product_id=yotpo_site_reviews` or `review_type=site_review`                                                                              |
| Okendo   | `handle=site_review`                                                                                                                      |
| Judge.me | Archway annotation `review_type=store_review` on a reviewed copy. The same header is accepted in the [Spanish template](csv-headings.md). |

Leave product and variant keys empty on these rows apart from the marker itself. When the marker conflicts with a catalog reference, reconcile the rejected row against the original export. Keep publication, notifications and downstream writers paused. Resolve any permission changes on the rejected row separately, including [email-only restrictions](yotpo-overlap.md#separate-email-only-responses). Compare both store and product totals, including rating-only submissions. A missing key can still classify a text review as a store review. Studio flags those implicit classifications for inspection. The marker grants no publication or purchase verification.

## Rehearse a switch

1. Collect independent product, store and group totals, source visibility, disclosure and reply flags. Keep customer files out of Git. For new Yotpo, Judge.me and Okendo CSV reviews, absent or unknown visibility and recognized positive disclosure fields trigger a hold without a publication timer. Explicit pending status can still carry a deadline. Resolve changed visibility on already published reviews in remoderation before cutover. Missing or conflicting reply permission keeps that response private.
2. In **Catalog & feeds → Import**, select the right vendor. Local preview is automatic. **Check against store** sends a file to the server on demand. A lead can retrieve a manifest using `GET /v1/admin/imports/preview?id=<id>`. Store redaction deletes manifests and saved views. The check stores row numbers and outcomes, including source variant IDs when available. It does not verify ownership of a variant in the host catalog or contact the purchase verification provider.
3. Download the JSON report. Each part has its own manifest and independently forecasts matches. Review cross-part duplicates, rows without product keys, variant aliases, unsupported disclosures, rating-only records and rejects. The checker is advisory. A preview does not reserve a snapshot. Run import rechecks matches and erasure markers. A same-ID, same-text private reply can withdraw its original imported public version. Separately resolve edited, missing or operator-modified replies.
4. Reconcile snapshots after the baseline and after an overlapping final export. Use a separate Q&A export and a Yotpo overlap of at least 24 hours. Keep the prior service available. Compare suppressions, pending invites and offers with both sending paths disabled or in capture mode. Rehearse a single owner for each of the widget, request sender, feeds and ratings writer. Verify reversal in staging.
5. Keep media copying open in the browser. Product, variant and publication checks run again before attachment. Each new CSV picture waits for individual approval, even on a published review. Confirm reuse rights and visibility against all exports before choosing **Approve media**. Audit older copies separately. Refresh expired links and repeat an incomplete copy. Compare actual contents when a row already has enough pictures. Matching counts skip downloads and cannot detect a replacement. Video remains open. Background copy after browser closure, comprehensive rights reconciliation, a unified product and store form, and complete historical backfill remain outstanding.

### Import safeguards

- For these three CSV formats, a star-only review needs an explicitly blank body field, stable vendor ID, valid date, integral rating and a product ID or recognized site marker. Its text stays empty. Published stars contribute to ratings. Google and syndication text feeds omit these rows. Verify destination totals separately.
- The [local purchase check](../src/store/import-evidence.ts) uses the current order email under accepted tenant keys, product, supplied order ID when available, and fulfillment or delivery by the review date. Missing evidence, future dates, test orders, cancellations and revocations cannot support the badge. An installed CSV verifier can supply host evidence. Canonical claims require local evidence. Reconcile existing badges separately, including later revocations.
- Older Okendo imports can store `shopify-<digits>` while new product rows use the digits. Preview and import accept the exact historical alias on a match without moving its product. Other product changes on CSV re-import require resolution. Use the same product mapping in the independent totals.
- Overlapping files can disagree. A status change on a previously published review opens a moderation item in the standard merge path. It does not automatically override a merchant decision. Resolve all differences with the source before exposing the new store.

## Compare independent ratings

In **All reviews**, clear unrelated filters, choose **Published**, then **Export ratings** as a lead. The equivalent request is `GET /v1/admin/reviews?export=ratings&state=published`. The export uses the same filters over all matching decided reviews and includes only scope, ID and star counts. It rejects pagination and unknown fields. More than 10,000 subjects or 1.5 MiB returns HTTP 413. Split into disjoint selections in that case. The page and its count share one database snapshot. The download uses a later snapshot and Studio refuses a changed count. Equal counts can conceal edits. Reconcile at a stable cutoff. Supply zero-count subjects and group totals separately.

Produce two JSON arrays using the same catalog ID mapping, grouping rules, cutoff and visibility rules. Include subjects with zero published reviews. Keep store reviews distinct from the product aggregate. Each record has exactly three fields. The five positions run from one to five stars.

```json
[
  { "scope": "product", "id": "42", "stars": [1, 0, 2, 0, 1] },
  { "scope": "group", "id": "boots", "stars": [1, 1, 2, 0, 1] },
  { "scope": "store", "id": "site", "stars": [0, 0, 0, 0, 0] }
]
```

```sh
node scripts/reconcile-ratings.ts source.json candidate.json
```

Exit 0 means all supplied buckets agree. Exit 1 reports candidate minus source by bucket, including subjects present on only one side. Exit 2 means incomplete or malformed input. The two-file command cannot detect subjects missing from both sides. Use the [inventory comparison](rating-files.md) with a separately counted catalog for cutover. It checks disjoint export parts and flags shared omissions and unexpected subjects.

## Merchant and shopper workflows

- **All reviews** supports saved personal views, opt-in sharing, pins, reordering, editing and deletion. Names and filter settings are persisted per operator and store. Search terms are excluded. A conflicting save requires a reload. The additional controls cover UTC date range, source, purchase verification, image, video, media presence and up to 20 product IDs. Leads can download up to 5,000 matching index rows. Team follow-up supports private notes, self-assignment, tags and escalation. Cross-page tag and escalation operations use a bounded preview with exclusions.
- **Request schedule → Preview a sample order** evaluates draft delays, product exclusions and the cap, opt-out, cancellation, consent and completion. When fulfillment is selected as the trigger, it now uses the configured first delay. For delivery-based policies the first fulfillment event still schedules the fallback. The first scheduled event retains its date. Review this behavior before enabling real delivery.
- **Storefront API** accepts `variantId` and up to six distinct attributes, for example `?variantId=blue&attribute.fit=Large&attribute.style=Classic&verifiedOnly=true`. The legacy attribute pair is still accepted. Counts follow the filtered list. Headline ratings remain unfiltered. See [combined widget controls and their limits](storefront-filters.md).
- **Fit evidence** in the review drawer is fetched on demand. The shopper route is `GET /v1/public/{publicKey}/products/{productId}/fit-evidence?variantId=blue`. Responses are uncached and use active, published revisions for this store and product. Review links are API paths. Each 28-day period uses up to 500 recent English or untagged reviews by default. Choosing [Spanish](fit-spanish.md) limits both periods to Spanish reviews. Below three current matches the fallback is to read reviews. To report a change in narrow-fit share, each period needs at least ten reviews, at least three distinct reviews with width evidence and no truncation. A null change means insufficient evidence. A zero change means the shares agree at the displayed precision. These thresholds are provisional. This is a descriptive signal. Validate before turning it into shopper copy.

### Hand off a decided review

In **All reviews**, open the review and its team follow-up. The owner or a lead can choose **Hand off to team**. Check any unsaved tags and the private note. **Save follow-up** saves those edits, releases the claim and escalates the review together. **Undo assignment change** cancels the staged assignment change before saving. If another operator has edited the record, check the current version before retrying. Discarding the draft also discards unsaved note and tag edits.

Another authorized operator can open **Unassigned escalations**, review the note and claim the review. A handoff leaves the publication decision intact. It sends no message and gives no particular coworker a claim. A named assignment still requires a trusted, current list of eligible operators in that store. Pending reviews keep their separate rating-blind escalation flow.

Run `REVIEWS_QUEUE_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/api/team-handoff.test.ts` with a disposable PostgreSQL 18 cluster and `TEST_DATABASE_URL` unset. The Commerce benchmark compares one combined save with two sequential saves over the same API. The follow-up already permits a combined save. The shortcut makes that operation explicit.

## Build verification records

Run [the generator](../scripts/reviews-scorecard.ts) separately for each licensed tier, region, host and build. Store results in a restricted QA location. Example using shell variables for the real tier and region follows.

```sh
node scripts/reviews-scorecard.ts Yotpo "$PLAN" "$REGION" "Shopify Plus" "$(git rev-parse HEAD)" > yotpo-checks.json
```

The starting inventory generates 219 Yotpo checks, 162 Judge.me checks and 201 Okendo checks per plan, host and region. They are derived from the [42-group audit](reviews-parity.md). They overlap, and the vendor and entitlement mapping needs confirmation. Every entry starts Unverified. Record fixture, observed result, operator, date and sanitized evidence. Use Blocked for missing access and Failed for a mismatch. A local pass cannot qualify a vendor or partner.

**Pilot gate** requires a consenting merchant, rollback owner, accepted source deltas, provider receipts, both host rehearsals as applicable, and a timed comparison with experienced Yotpo operators. Compare unanswered reviews, pending media, private responses, reminder changes and rating explanations. Verify no accidental publication or sends. Track first-week differences daily. The release approval process remains in force.

## Focused reproduction

Use the repository's frozen dependencies and disposable PostgreSQL 18 test harness.

```bash
pnpm typecheck
pnpm lint
pnpm boundaries:check
pnpm build:widgets --check
pnpm build:admin
node scripts/studio-size.ts
pnpm test --maxWorkers=2 test/service/{request-parity,fit-evidence,w2b-ai-topics,review-workspace,email-opt-out,w2b-attribution,r4-e-integration-delivery-lifecycle,r4-e-feeds-lifecycle,w2c-flow-actions,checkout-cro,custom-questions,wave4-n1-batching,webhooks-and-billing,moderation-alerts,r4-e-checkout-cro-lifecycle,erasure-lock-order,erasure,hotpath-optimizations,product-names,powerreviews-and-syndication,w0c-catalog-feeds,decided-reviews-and-setup,r1-decided-flags-and-qa-all,r9-decided-review-lock}.test.ts test/api/{w1b-public-filters,admin-decision-busy,canonical-ndjson-import}.test.ts test/domain/{request-preview,w2c-ecosystem-integrations,w2b-attribution,sms-settings,checkout-cro,w2b-ai-topics,canonical-migration,powerreviews-and-syndication,migration-reconciliation}.test.ts test/service/*import*.test.ts test/domain/*import*.test.ts test/store/release-migration-scale.test.ts
pnpm test --maxWorkers=1 test/api/{r7-admin-client-contract,admin-reviews-and-setup,moderation-queue-budget,r4-f-store-reviews,w0d-bulk-moderation-and-reply-edit}.test.ts test/service/{okendo-product-ids,product-groups,product-id,pr42-content-lifecycle,astra-r1-r2-r3-r5-hardening}.test.ts
REVIEWS_LARGE_REHEARSAL=1 pnpm test --silent=false --maxWorkers=1 test/service/large-migration.test.ts
cd apps/admin
pnpm exec vitest run --maxWorkers=2 test/{admin-client-routes,sample-data}.test.ts test/{deferred-view,analytics-view,overview-settings-view,w2-studio-ia,w15-studio-ux-passthrough,review-migration,import-screen,catalog-activity-view,reviews-view,reviews-products,reviews-ia-overhaul,widgets-collect-cro-view,w0b-email-template}.test.tsx
pnpm exec vitest run test/studio-server.test.ts -t 'renders the real blind queue|renders every route without forbidden strings|compresses static assets|serves hashed assets'
```
