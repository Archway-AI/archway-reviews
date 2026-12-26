# Archway Reviews integration evidence

**December 25, 2026 · Hold pilot and production rollout.** The [tested integration](https://github.com/Archway-AI/archway-reviews/commit/abc094a04b584f9cc1509af46a6c42e194cd5902) combines main through 62da3a2, the migration preview at 6b8d744 and release candidate #89 through 1226f8a. The working branch is `integration/reviews-parity-15a59b6`. Current changes stay isolated from main. The release candidate is under active development. Repeat the checks after subsequent changes.

## What the local checks established

| Check                                          | Result                                                                                                                                                                                                                                                                          | Remaining uncertainty                                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL 18.7, Node 24, pinned integration   | 497 tests passed in 32 selected files. Includes a clean migration through 0047, forced tenant isolation, row manifests, duplicate matching, conflicting mappings, repeat imports, lock contention, eligibility, erasure, attribution, feeds and simulated connector lifecycles. | No production database copy. Full suite incomplete, including the entire new release hardening suite.                                     |
| Studio on d24952f                              | 867 tests passed in 10 selected files. Includes API client checks, store views, file comparisons, search, sample data, sparse fit evidence and template editing. The following order-locking update changed backend code and one backend test.                                  | Browser, mobile, keyboard, dark mode and real two-account checks remain open. A broader server test timed out.                            |
| Scale on the variant-aware importer at 5ddcebc | Two synthetic Judge.me exports of 50,001 rows overlap by one. Received 100,001 unique reviews. All 35 product and star buckets agreed with the independent fixture loop. The exact same files were refused on replay.                                                           | Exercises the service directly. Repeat with real segmented vendor exports, separate source counts, groups, and the Studio multipart path. |
| Static checks                                  | Full type, lint, boundary, Studio build and widget checks passed on d24952f. Rechecked backend types, boundaries, changed-file formatting and lint after 1226f8a. The core widget weighed 24,716 bytes gzip against a 25,000-byte limit.                                        | Lint warnings and a Studio chunk-size warning remain. Measure live page performance.                                                      |
| End to end with a capture provider             | [Synthetic order](../test/service/request-parity.test.ts) exercises repeated fulfillment, delivery, one invitation, excluded products, two submissions, publication, removal and reminder suppression.                                                                          | No actual email, text, reward, remote feed or commerce-host acceptance.                                                                   |
| Width evidence                                 | [Tests](../test/service/fit-evidence.test.ts) cover conflicting statements, a five-star complaint, variant and store separation, sparse results, removal and a 12/60 vs 3/60 comparison.                                                                                        | English phrase rules only. No general answer generation, merchant benchmark, experiment lift or model comparison.                         |

Automatic approval review stopped wider tests after detecting attempted HTTPS traffic to an unapproved external test host. The completed subsets used local databases, in-process handlers, fixtures and capture providers. Do not treat them as an all-suite pass.

The busy response from #95 is scoped to a single moderation decision. [The lock test](../test/api/admin-decision-busy.test.ts) confirms that the decision can be retried after the lock is released. Multipart operations may already have committed work. #96 remains separate because it replaces the merge loop where this branch handles the withdrawal of imported replies. Preserve those semantics in a batching rebase and repeat overlap, erasure and load checks.

## Rehearse a switch

1. Collect independent product, store and group totals, source visibility, disclosure and reply flags. Keep customer files out of Git. A file missing review status can still publish readable rows. Stop for an explicit vendor visibility check. Missing or conflicting reply permission keeps that response private.
2. In **Catalog & feeds → Import**, select the right vendor. Local preview is automatic. **Check against store** sends a file to the server on demand. A lead can retrieve a manifest using `GET /v1/admin/imports/preview?id=<id>`. Store redaction deletes manifests and saved views. The check stores row numbers and outcomes, including source variant IDs when available. It does not verify ownership of a variant in the host catalog or contact the purchase verification provider.
3. Download the JSON report. Each part has its own manifest and independently forecasts matches. Review cross-part duplicates, rows without product keys, variant aliases, unsupported disclosures, rating-only records and rejects. The checker is advisory. A preview does not reserve a snapshot. Run import rechecks matches and erasure markers. A same-ID, same-text private reply can withdraw its original imported public version. Separately resolve edited, missing or operator-modified replies.
4. Reconcile snapshots after the baseline and after an overlapping final export. Use a separate Q&A export and a Yotpo overlap of at least 24 hours. Keep the prior service available. Compare suppressions, pending invites and offers with both sending paths disabled or in capture mode. Rehearse a single owner for each of the widget, request sender, feeds and ratings writer. Verify reversal in staging.
5. Keep media copying open in the browser. Background copy after browser closure, comprehensive rights reconciliation, a unified product and store form, and complete historical backfill remain outstanding.

## Compare independent ratings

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

Exit 0 means all supplied buckets agree. Exit 1 reports candidate minus source by bucket, including subjects present on only one side. Exit 2 means incomplete or malformed input. Missing subjects on both sides cannot be detected. Check each inventory independently.

## Merchant and shopper workflows

- **All reviews** supports saved personal views, opt-in sharing, pins, reordering, editing and deletion. Names and filter settings are persisted per operator and store. Search terms are excluded. A conflicting save requires a reload. The additional controls cover UTC date range, source, media presence and up to 20 product IDs. Export and bulk selection over the same full result, private notes, ownership, tags and escalation still need work.
- **Request schedule → Preview a sample order** evaluates draft delays, product exclusions and the cap, opt-out, cancellation, consent and completion. When fulfillment is selected as the trigger, it now uses the configured first delay. For delivery-based policies the first fulfillment event still schedules the fallback. The first scheduled event retains its date. Review this behavior before enabling real delivery.
- **Storefront API** accepts `variantId` and up to six distinct attributes, for example `?variantId=blue&attribute.fit=Large&attribute.style=Classic&verifiedOnly=true`. The legacy attribute pair is still accepted. Counts follow the filtered list. Headline ratings remain unfiltered. Widget controls for all combinations are outstanding.
- **Fit evidence** in the review drawer is fetched on demand. The shopper route is `GET /v1/public/{publicKey}/products/{productId}/fit-evidence?variantId=blue`. Responses are uncached and use active, published revisions for this store and product. Review links are API paths. Each 28-day period uses the newest 500 English or untagged reviews at most. Below three current mentions the fallback is to read reviews. Comparison needs at least ten reviews per period and no truncation. These thresholds are provisional. This is a descriptive signal. Validate before turning it into shopper copy.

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
pnpm test --maxWorkers=2 test/service/{request-parity,fit-evidence,w2b-ai-topics,review-workspace,email-opt-out,w2b-attribution,r4-e-integration-delivery-lifecycle,r4-e-feeds-lifecycle,w2c-flow-actions,checkout-cro}.test.ts test/api/w1b-public-filters.test.ts test/domain/{request-preview,w2c-ecosystem-integrations,w2b-attribution,sms-settings,checkout-cro,w2b-ai-topics}.test.ts test/service/*import*.test.ts test/domain/*import*.test.ts test/store/release-migration-scale.test.ts test/api/admin-decision-busy.test.ts test/domain/migration-reconciliation.test.ts test/service/custom-questions.test.ts
REVIEWS_LARGE_REHEARSAL=1 pnpm test --maxWorkers=1 test/service/large-migration.test.ts
cd apps/admin; pnpm exec vitest run --maxWorkers=2 test/{admin-client-routes,sample-data}.test.ts test/{review-migration,import-screen,catalog-activity-view,reviews-view,reviews-products,reviews-ia-overhaul,widgets-collect-cro-view,w0b-email-template}.test.tsx
```
