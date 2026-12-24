# Wave 1-B receipt: public filters, helpfulness votes and abuse reports

## Result

All six checks pass on the code commit below. Nothing was pushed or merged.

- Branch: `feat/parity-w1b-public-filters-helpfulness`
- Base: `0fed077`
- Code HEAD: `1a7be7206f814a73cdc5de23b2144b4950c4c2f2`
- Commits on the branch:
  - `6109049` feat(public): shopper filters, sorts, search, feed, batch ratings, votes and reports
  - `1a7be72` fix(public): bound cursor keys, lock the review on vote, update suite lists
  - One more commit on top adds only this file.
- Migration: `migrations/0034_w1b_helpfulness_abuse_and_filters.sql`

## Checks (run on `1a7be72`, one at a time, nothing else running)

| Command                 | Result                                                                    |
| ----------------------- | ------------------------------------------------------------------------- |
| `pnpm typecheck`        | pass (root and admin)                                                     |
| `pnpm lint`             | pass, exit 0. 4 warnings, all in files this branch does not touch         |
| `pnpm boundaries:check` | `boundaries ok`                                                           |
| `pnpm build:admin`      | pass (chunk-size warning only, as before)                                 |
| `pnpm test`             | 173 files passed, 3298 tests passed, 33 skipped, 0 failed, no type errors |
| `pnpm test:admin`       | 43 files passed, 1226 tests passed, 0 failed                              |

Baseline `pnpm test` on `0fed077` had 1 failure: the `CHECKOUT_SIGNING_SECRET` case in
`test/service/security-hardening.test.ts`. It read `TEST_DATABASE_URL`, which is unset under the
per-run test database. The test only parses that URL, so it now uses a fixed URL. It passes.

New tests: 31, in 4 files.

- `test/api/w1b-public-filters.test.ts`: 9
- `test/api/w1b-helpfulness.test.ts`: 12
- `test/runtime/w1b-storefront-http.test.ts`: 4
- `test/store/w1b-filter-indexes.test.ts`: 6

## What was built

- `GET /v1/:publicKey/products/:productId/reviews` takes `sort`, `rating`, `verifiedOnly`,
  `withMedia`, `attributeKey` with `attributeValue`, `q`, `limit` and `cursor`. A bad value
  answers 400 with `no-store`.
- Each review item has `helpfulYesCount`, `helpfulNoCount` and `attributes`. The page has
  `filteredCount`.
- `GET /v1/:publicKey/reviews` is the feed. It takes `scope`, `withMedia`, `rating`, `sort`, `limit`
  and `cursor`. It answers 400 for `q` (see "Known limits").
- `POST /v1/:publicKey/products/ratings-batch` returns ratings for up to 100 distinct products. It
  runs one SQL statement.
- `POST /v1/:publicKey/reviews/:reviewId/vote` takes `yes` or `no`. One vote counts per shopper. A
  second vote changes the first.
- `POST /v1/:publicKey/reviews/:reviewId/report` records one report per shopper. At 3 distinct
  reporters it raises one `moderation.abuse_reported` alert and webhook.
- `GET /v1/admin/reviews/:reviewId/reports` lists reports to a signed-in person only.

## Invariants and their proof

| Invariant                                      | Proof                                                                                                                                                            |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default sort is `most_recent` (FTC 16 CFR 465) | w1b-public-filters "keeps newest first with no sort…"                                                                                                            |
| Summary is never filtered                      | w1b-public-filters "filters only the list: the summary always counts every published review…" (12 filter cases, summary count and average checked in each)       |
| A report never unpublishes                     | w1b-helpfulness "records one report per shopper, raises one rating-blind alert at 3 distinct reporters, and keeps the review published"; w1b-storefront-http too |
| Alert fires once                               | w1b-helpfulness "raises exactly one alert when the threshold is crossed by concurrent reports" (advisory lock plus primary key)                                  |
| Alert is rating-blind                          | w1b-storefront-http: the delivery payload has no rating and no note. The topic is in `RATING_REDACTED_TOPICS`                                                    |
| No raw IP is stored                            | w1b-helpfulness "stores no address or user agent, only a 64-hex HMAC that differs per shop"                                                                      |
| FORCE RLS on every new table                   | w1b-helpfulness "keeps every signal table under FORCE row level security for the app role" (see below)                                                           |
| Erased with the review                         | w1b-helpfulness "deletes a review's votes, reports and alert when the review is erased"                                                                          |
| Erased on `shop/redact`                        | w1b-helpfulness "deletes every vote, report and alert of a shop on shop/redact"                                                                                  |
| Public writes are rate limited                 | w1b-helpfulness "limits votes and reports per client address before reading the key"; w1b-public-filters "limits batch ratings per client address"               |
| Search, filter and sort reads use indexes      | `test/store/w1b-filter-indexes.test.ts` (see below)                                                                                                              |

## PostgreSQL 18 RLS proof

The suite runs on a fresh PostgreSQL 18 cluster (`/usr/lib/postgresql/18/bin`, the only version on
this host).

The four new tables are `review_helpfulness_vote`, `review_helpfulness_summary`,
`review_abuse_report` and `review_abuse_alert`. Each one:

- has `tenant_id` and a foreign key to `review(tenant_id, id) on delete cascade`;
- has `enable` and `force row level security` with policy
  `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`;
- is granted to `reviews_app` in the migration and in `scripts/grant-app-role.sql`.
  `update` is revoked on reports and alerts.

The RLS test connects as `reviews_app` and checks:

- With no tenant set, it sees 0 rows in each table.
- With tenant A set, it cannot insert a row for tenant B.
- It cannot update a report.

`test/service/security-hardening.test.ts` and `test/store/security-audit-hardening.test.ts` list
the report and alert tables as not updatable. Both pass.

## Query proof

`test/store/w1b-filter-indexes.test.ts` loads 30,000 reviews in one shop and 10,000 in another.
It captures the exact SQL the store layer sends. It runs `EXPLAIN (ANALYZE)` as `reviews_app` inside
a tenant transaction and checks the executed plan nodes.

- The three index definitions match exactly: `review_revision_search` (GIN, `'simple'` tsvector),
  `review_published_feed` and `review_published_product_rating`.
- The newest feed page uses `review_published_feed`.
- A product's 1-star page and its `lowest_rating` page use `review_published_product_rating`.
- Product search for a rare word and a common word, page and count: no sequential scan of
  `review` or `review_revision`.
- `most_helpful`, `highest_rating`, `with_media`, `verifiedOnly`, the attribute filter and the
  filtered count: no sequential scan.
- Batch ratings for 100 products: one statement, on `product_rating_summary_pkey`, no sequential
  scan.

An earlier probe on 30,000 reviews in one shop measured product search at 5 ms for a rare word and
16 ms for a word in every review. That probe is not part of the suite.

## Known limits

- The planner does not always pick the GIN index for product search. On the two-shop test data it
  walks the product index instead. Both plans are bounded by the product's own reviews. The test
  checks "no sequential scan", not "uses GIN".
- The feed answers 400 for `q`. Across a whole shop, a rare word cost about 240 ms per 30,000
  reviews in every plan tried. This is in `README.md`.
- A shopper is the HMAC of IP plus user agent, as the brief asks. A shopper who changes the user
  agent counts as a new shopper. Rate limits per IP still apply.
- After a key rotation, each shopper can vote and report once more.
- A vote does not purge the CDN. Counts on a cached page can be up to 5 minutes old.
- `with_media` counts published media only. A review whose only video is still processing sorts
  as "no media" until the video is published.
- `most_helpful` pages by a live count. A vote between two page loads can move a review across the
  page boundary.
- Cursors keep milliseconds, and `submitted_at` can hold microseconds. The app writes whole
  milliseconds (a JS `Date`), so its own rows page correctly. A row written straight to the
  database with a sub-millisecond time, in the same millisecond as a page's last row, could be
  skipped. The old cursor behaved the same way.

## Not checked

- No run against a real CDN or a real Shopify storefront.
- No load test beyond the 40,000-review plan test.
- No run with `TEST_DATABASE_URL` set (the CI path). Only the per-run local cluster was used.
