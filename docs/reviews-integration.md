# Archway Reviews integration notes

These notes describe how a store's review history moves into Archway Reviews and how to check the result. They cover store review markers, import safeguards, rating reconciliation and the team workflows that follow an import. The [parity checklist](reviews-parity.md) lists the tasks these notes support. The [migration guide](migration-guide.md) is the step-by-step version for a merchant.

## Confirm store review markers

Keep the original export intact. In a migration copy, check the source fields before asking Studio to match reviews. These are supported input conventions, with [fixtures](../test/service/vendor-store-markers.test.ts) for both hosts. Obtain actual exports from each merchant before relying on them.

| Source   | Explicit store marker                                                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Yotpo    | `product_id=yotpo_site_reviews` or `review_type=site_review`                                                                                    |
| Okendo   | `handle=site_review`                                                                                                                            |
| Judge.me | Archway annotation `review_type=store_review` on a reviewed copy. The same header is accepted in the [Spanish template](notes/csv-headings.md). |

Leave product and variant keys empty on these rows apart from the marker itself. When the marker conflicts with a catalog reference, reconcile the rejected row against the original export. Keep publication, notifications and downstream writers paused. Resolve any permission changes on the rejected row separately, including [email-only restrictions](notes/yotpo-overlap.md#separate-email-only-responses). Compare both store and product totals, including rating-only submissions. A missing key can still classify a text review as a store review. Studio flags those implicit classifications for inspection. The marker grants no publication or purchase verification.

## Rehearse a switch

1. Collect independent product, store and group totals, source visibility, disclosure and reply flags. Keep customer files out of Git. For new Yotpo, Judge.me and Okendo CSV reviews, absent or unknown visibility and recognized positive disclosure fields trigger a hold without a publication timer. Explicit pending status can still carry a deadline. Resolve changed visibility on already published reviews in remoderation before cutover. Missing or conflicting reply permission keeps that response private.
2. In **Catalog and feeds**, **Import**, select the right vendor. Local preview is automatic. **Check against store** sends a file to the server on demand. A lead can retrieve a manifest using `GET /v1/admin/imports/preview?id=<id>`. Store redaction deletes manifests and saved views. The check stores row numbers and outcomes, including source variant IDs when available. It does not verify ownership of a variant in the host catalog or contact the purchase verification provider.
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

Exit 0 means all supplied buckets agree. Exit 1 reports candidate minus source by bucket, including subjects present on only one side. Exit 2 means incomplete or malformed input. The two-file command cannot detect subjects missing from both sides. Use the [inventory comparison](notes/rating-files.md) with a separately counted catalog for cutover. It checks disjoint export parts and flags shared omissions and unexpected subjects.

## Merchant and shopper workflows

- **All reviews** supports saved personal views, opt-in sharing, pins, reordering, editing and deletion. Names and filter settings are persisted per operator and store. Search terms are excluded. A conflicting save requires a reload. The additional controls cover UTC date range, source, purchase verification, image, video, media presence and up to 20 product IDs. Leads can download up to 5,000 matching index rows with **Export review index**. Team follow-up supports private notes, self-assignment, tags and escalation. Cross-page tag and escalation operations use a bounded preview with exclusions.
- **Requests**, **Schedule**, **Sample order** evaluates draft delays, product exclusions and the cap, opt-out, cancellation, consent and completion. When fulfillment is selected as the trigger, it now uses the configured first delay. For delivery-based policies the first fulfillment event still schedules the fallback. The first scheduled event retains its date. Review this behavior before enabling real delivery.
- **Storefront API** accepts `variantId` and up to six distinct attributes, for example `?variantId=blue&attribute.fit=Large&attribute.style=Classic&verifiedOnly=true`. The legacy attribute pair is still accepted. Counts follow the filtered list. Headline ratings remain unfiltered. See [combined widget controls and their limits](notes/storefront-filters.md).
- **Fit evidence** in the review drawer is fetched on demand. The shopper route is `GET /v1/public/{publicKey}/products/{productId}/fit-evidence?variantId=blue`. Responses are uncached and use active, published revisions for this store and product. Review links are API paths. Each 28-day period uses up to 500 recent English or untagged reviews by default. Choosing [Spanish](notes/fit-spanish.md) limits both periods to Spanish reviews. Below three current matches the fallback is to read reviews. To report a change in narrow-fit share, each period needs at least ten reviews, at least three distinct reviews with width evidence and no truncation. A null change means insufficient evidence. A zero change means the shares agree at the displayed precision. These thresholds are provisional. This is a descriptive signal. Validate before turning it into shopper copy.

### Hand off a decided review

In **All reviews**, open the review and its team follow-up. The owner or a lead can choose **Hand off to team**. Check any unsaved tags and the private note. **Save follow-up** saves those edits, releases the claim and escalates the review together. **Undo assignment change** cancels the staged assignment change before saving. If another operator has edited the record, check the current version before retrying. Discarding the draft also discards unsaved note and tag edits.

Another authorized operator can open **Unassigned escalations**, review the note and claim the review. A handoff leaves the publication decision intact. It sends no message and gives no particular coworker a claim. A named assignment still requires a trusted, current list of eligible operators in that store. Pending reviews keep their separate rating-blind escalation flow.

Run `REVIEWS_QUEUE_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/api/team-handoff.test.ts` with a disposable PostgreSQL 18 cluster and `TEST_DATABASE_URL` unset. The Commerce benchmark compares one combined save with two sequential saves over the same API. The follow-up already permits a combined save. The shortcut makes that operation explicit.

## Performance evidence

Reported from an earlier revision. The [PostgreSQL tests](../test/service/wave4-n1-batching.test.ts) count application statements with tenant isolation enabled. The baseline is the same fixture before statement batching. Counts exclude the transaction envelope and tenant configuration. Fixtures isolate unrelated background work.

| Operation                                       | Before batching, 25 inputs | Batched, 25 inputs | Batched, 2 inputs |
| ----------------------------------------------- | -------------------------: | -----------------: | ----------------: |
| Canonical create including purchase check       |                        162 |                 20 |                20 |
| Canonical update without buyer email            |                        160 |                 17 |                17 |
| CSV merge with remoderation                     |                        140 |                 19 |                19 |
| CSV merge with order backfill only              |                         77 |                 16 |                16 |
| Alerts for flagged reviews, two endpoints       |                        204 |                  8 |                 8 |
| Checkout attribution with four candidate tokens |                         87 |                  3 |                 3 |

These counts apply within one batch for the stated inputs. Private reply withdrawal, external verification, additional slices and contention change the work. Rows processed, memory, CPU and elapsed time still depend on volume. Measure the 95th and 99th percentile latency, rows per CPU second, peak memory, lock waits and pool saturation with concurrent stores before raising worker counts. Database calls were the measured problem. Profile parsing and media processing under representative load before adding a Rust component. Any trial should include transfer overhead, failure recovery and identical output checks.

### Synthetic migration cost

Reported: one run at an earlier revision on a shared machine using Node 24 and local PostgreSQL 18.7. Other checks ran concurrently. The process figures include the test worker and exclude PostgreSQL. Peak memory is cumulative. The export rate uses input reviews, with seven output rows. File generation and exact replay rejection run outside the measured phases.

| Phase              | Input rows | Elapsed seconds | Node CPU seconds | Rows per second | Node peak MiB |
| ------------------ | ---------: | --------------: | ---------------: | --------------: | ------------: |
| Preview A          |     50,001 |          11.609 |           10.056 |           4,307 |         290.3 |
| Import A           |     50,001 |          94.763 |            9.797 |             528 |         306.8 |
| Preview B          |     50,001 |          14.121 |            6.480 |           3,541 |         330.0 |
| Import B           |     50,001 |          49.819 |            9.143 |           1,004 |         363.0 |
| Merge overlap      |     10,000 |           1.612 |            0.975 |           6,203 |         363.0 |
| Export star counts |    100,001 |           0.390 |            0.003 |         256,459 |         363.0 |

Preview A consumed about ten CPU seconds in twelve elapsed seconds. Import A used a similar amount of Node CPU over a much longer wall time. Profile CSV parsing and normalization separately if testing a Rust implementation. Track query plans, write volume, storage waits and pool occupancy for ingestion. These measurements cannot separate those costs or establish production capacity.

### Open work

| Work                          | Next evidence                                                                                                                                                                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build and access              | Run the entire suite in an isolated environment. Verify a production-like migration, authentication, tenant switching and mobile use on both supported hosts.                                                                                         |
| Switch and rollback           | Obtain a licensed Yotpo baseline and overlapping delta with independent totals. Resolve Q&A, hides, deleted content, metadata, suppression history, pending offers, outstanding invitations, ownership and rollback. Repeat with Judge.me and Okendo. |
| Merchant inbox                | Test teammate delegation, linked support cases, retry and undo beyond the current self-assignment, notes, templates, tags and escalation. Test five matched tasks with experienced operators.                                                         |
| Collection and display        | Complete the hosted multi-product and store journey with resume, background media transfer, permissions, accessible widgets, locales, product group totals and real client previews.                                                                  |
| Delivery and partner channels | Demonstrate retries, correction, withdrawal and disconnect at actual destinations. Confirm plan and regional restrictions with each reference account.                                                                                                |
| Engine                        | Benchmark realistic mixed workloads, validate answer quality and model cost, then verify outcomes with holdouts.                                                                                                                                      |

## Build verification records

Run [the generator](../scripts/reviews-scorecard.ts) separately for each licensed tier, region, host and build. Keep the results with your QA records. This example uses shell variables for the real tier and region.

```sh
node scripts/reviews-scorecard.ts Yotpo "$PLAN" "$REGION" "Shopify Plus" "$(git rev-parse HEAD)" > yotpo-checks.json
```

Each run generates 229 checks from the [42 groups in the parity checklist](reviews-parity.md), including provider lifecycle stages. Every plan gets the same checklist. Every entry starts Unverified. Record the fixture, observed result, operator, date and sanitized evidence. Use Blocked for missing access and Failed for a mismatch. A local pass cannot qualify a vendor or partner.

Before a live switch, confirm a rollback owner, accepted source deltas, provider receipts and a rehearsal on each host the store uses. Compare the common tasks with operators who know the old app: unanswered reviews, pending media, private responses, reminder changes and rating explanations. Verify that nothing was published or sent by accident. Track differences daily during the first week.

## Reproduce the checks

Use the repository's frozen dependencies. The database tests start a disposable PostgreSQL server (`PG_BIN`) or use `TEST_DATABASE_URL`.

```sh
pnpm typecheck
pnpm lint
pnpm boundaries:check
pnpm build:widgets --check
pnpm build:admin
node scripts/studio-size.ts
pnpm test
pnpm test:admin
REVIEWS_LARGE_REHEARSAL=1 pnpm test --silent=false --maxWorkers=1 test/service/large-migration.test.ts
```

The last command runs the opt-in scale rehearsal: two synthetic 50,001-row exports per vendor that overlap by one row, plus 10,000 overlapping rows. It checks that replays create no duplicates and that every product and star bucket matches the fixture.
