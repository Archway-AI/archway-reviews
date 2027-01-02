# Switch from Yotpo, Judge.me or Okendo

This guide moves a Shopify store's reviews to Archway Reviews while the old app keeps serving the
storefront. The storefront changes only at the last step, when you swap the theme blocks, and you
can swap them back. Plan on two exports from the old app, a baseline and a final overlapping delta.

Read the [migration compatibility matrix](migration-compatibility-matrix.md) first. It says, field
by field and app by app, what the import keeps, what waits for your confirmation, what needs a
separate import and what does not transfer.

Before you start:

- Run Archway Reviews with the Shopify app installed on the store. The README covers the
  [Shopify app setup](../README.md#shopify-app-setup).
- Keep review requests off until the switch. In the store profile, set `requestPolicy.enabled` to
  `false` and `requestPolicy.senderAdapter` to `"capture"`.
- Keep rating metafield sync off until the switch. A new store starts with
  `widgets.metafieldSyncEnabled` set to `false`, so a rehearsal import cannot overwrite the
  `reviews.rating` metafields that Yotpo, Judge.me or Okendo write. On a store created before
  this default, set it to `false` yourself. You turn it on in step 8.
- Sign admin API requests as a lead. Use a Bearer token from your OIDC issuer, or sign with
  `ADMIN_HMAC_SECRET` as the `archway-reviews` CLI does (`REVIEWS_ADMIN_HMAC_SECRET`,
  `REVIEWS_TENANT_ID`).
- Try the steps on a local stack first. Keep its `.env` files between runs. To rotate the Studio
  password and session secret (which signs out active Studio sessions) without disturbing database
  or keyring keys, run `pnpm init:env --rotate-studio-password` and `docker compose up -d studio`.
  Bare `pnpm init:env --force` refuses on an existing install. Use
  `pnpm init:env --force --confirm-reset-secrets` only on a new or wiped database after
  `docker compose down --volumes`.
- Use the sample files on that local stack. `examples/sample-judgeme.csv`,
  `examples/sample-okendo.csv` and `examples/sample-yotpo.csv` are small exports for a fictional
  store, with replies, photo links and custom attributes. Importing an identical file a second
  time is rejected by file-hash deduplication. To watch the overlap and conflict checks locally,
  copy `examples/sample-judgeme.csv`, edit a row in the copy (for example a review body or reply)
  and import the copy after the original. Each row keeps its stable `id`, so the checks match the
  edited row to the one already imported.

## 1. Export reviews and record independent totals

Export every review from the old app as CSV. Before you rely on the file, record totals from the
old app itself: reviews per product, per visibility status and per star rating. You compare against
these totals in step 7.

- **Yotpo.** Export Q&A separately. Plan a final export at least 24 hours after the last review
  arrives in Yotpo. Compare two Yotpo exports with
  `node scripts/compare-review-exports.ts first.json first.csv final.json final.csv`. See
  [docs/notes/yotpo-overlap.md](notes/yotpo-overlap.md) for the receipt format.
- **Judge.me.** Split exports at the 100,000-review file limit. Let the split files overlap by one
  full day. [docs/notes/judgeme-split.md](notes/judgeme-split.md) describes the date checks.
- **Okendo.** Check attributes, incentives, variants and video against the Okendo admin, because
  the CSV does not prove them.

Studio also reads exports from PowerReviews, Loox, Junip, Klaviyo Reviews, REVIEWS.io and
Trustpilot. If the export uses Spanish column names, see [docs/notes/csv-headings.md](notes/csv-headings.md).

## 2. Backfill historical Shopify orders

Imported reviews get a verified-buyer badge only when Archway Reviews holds a matching order. The
old app's "verified" column is kept as a claim and is never displayed. Load past orders first, with
`mode` set to `evidence_only` so that no review requests are scheduled:

```http
POST /v1/admin/orders/backfill
Content-Type: application/json

{ "mode": "evidence_only", "since": "2024-01-01" }
```

The response reports `ordersScanned`, `ordersStored`, `requestsScheduled` and `nextCursor`. While
`nextCursor` is not `null`, send the same request with `"cursor": "<nextCursor>"` and without
`since`. A rerun of the same window stores no new orders. Shopify's `read_orders` scope reaches back
60 days. Request `read_all_orders` to backfill older orders.

## 3. Preview the import

In Studio, open **Catalog and feeds**, then **Import**. In **Import reviews from another app**,
choose the **Source app** and add the **Export file**.

1. Read **Before you import**. For Yotpo, Judge.me and Okendo files, Studio checks the file in
   the browser. It counts problem rows: unclear publication status, conflicting product or variant
   IDs, invalid ratings and dates, repeated review IDs, rating-only rows, private replies and
   columns that do not transfer, such as tags. It also warns when the file looks like another
   app's export.
2. Select **Check against store**. Studio sends the file to `POST /v1/admin/imports/preview` and
   shows the **Store comparison**. Each row gets one action (create, merge, hold, reject or skip)
   and a reason. Select **Download row report** to keep the full list. The preview writes no
   reviews.
3. Compare the preview with the totals from step 1. Resolve unmapped products, conflicting variant
   IDs, unreadable dates and missing visibility flags in the source before you continue.

The same status rules apply to all nine formats:

- Published reviews import as published.
- Pending and in-review statuses enter the moderation queue in **Reviews**, **Waiting**. If nobody
  decides, the review publishes at the moderation deadline (`deadline_days`, at most 14 days).
- Held-back statuses (rejected, archived, hidden), unknown statuses, empty statuses and a missing
  status column stay offline until a person publishes the review. The deadline never publishes
  them. The rules are in `src/domain/import-status.ts`.
- A review with an affirmative incentive, gift, reward, sponsorship, affiliation or employee
  column stays offline until a person publishes it.
- A reply whose visibility the export does not state stays private, in every format. Step 4
  explains how to confirm that those replies were public.
- A review with stars and an explicitly empty body imports as a rating-only review. It counts in the
  star rating and is left out of Google and syndication text feeds.

## 4. Import reviews, replies and custom attributes

Run the import from the same screen. Studio sends the file to `POST /v1/admin/imports` in parts and
shows progress. Each review keeps its original date, author name, reply and reply date. Buyer
answers such as Yotpo `cf_` custom fields and Okendo `attribute_` columns become review attributes.

A reply imports as public only when the export says it was public: a Yotpo `Comment Public` value
of true, a Judge.me or Okendo reply permission column that says public, or a Klaviyo Reviews
`public_reply` column. Every other reply imports as private. Native Judge.me and Okendo exports
have no permission column, and neither do the Loox, Junip, REVIEWS.io, PowerReviews and Trustpilot
exports, so all their replies import as private.

If the old app showed those replies on the storefront, turn on the public-reply confirmation in
Studio before you import. The API takes the same choice as `"confirmPublicReplies": true` on
`POST /v1/admin/imports` and `POST /v1/admin/imports/preview`. The confirmation publishes only
replies whose visibility the export leaves unspecified. This includes a Yotpo file without a
`Comment Public` column, or with a blank cell. A reply stays private when its permission column
says it is not public, for example a Yotpo `Comment Public` value of false, or when it is marked
email-only.

- Importing the same file again creates no duplicates. The importer refuses an exact replay of a
  finished file.
- If an import stops, run the same file again. It continues from where it stopped.
- **Last import** lists the rows that were left out and the rows that conflicted. Keep it with
  the row report and the totals from step 1.

## 5. Import photos

After the import, select **Copy pictures**. Studio copies each photo from the old app's servers
through `POST /v1/admin/imports/pictures`. Keep the browser tab open until the page shows the
result, and run this while the old app still serves the photos. Running it again copies only the
missing photos.

Confirm that you may reuse the photos before you copy them. A photo of a review that is published
in Archway Reviews and was public in the old app is published with the review. To hold every photo
for approval in **Reviews**, **Waiting** instead, send `"publishApprovedMedia": false` to
`POST /v1/admin/imports/pictures`. A review keeps at most 5 photos. Video links are not copied.
The import report counts them as `videosNotImported`. Move video separately.

## 6. Import Q&A and opt-outs

**Yotpo Q&A.** Send the Yotpo Q&A to `POST /v1/admin/qa/imports/yotpo/preview`, check the
counts, then send it to `POST /v1/admin/qa/imports/yotpo/apply`. Each request covers one product,
either as a JSON batch of up to 50 questions or as a `csv` field of up to 1,000 rows. The CSV needs
`question_id`, `question_body` and `question_created_at` columns, plus answer columns such as
`answer_id`, `answer_body` and `answer_created_at`. [docs/notes/yotpo-qa.md](notes/yotpo-qa.md) has the batch
format. Store answers show as the merchant. Shopper answers show without a verified-buyer badge.
Archway Reviews has no Q&A importer for Judge.me or Okendo.

**Email and SMS opt-outs.** Send explicit, dated opt-outs to `POST /v1/admin/imports/opt-outs`,
either as JSON `rows` (up to 100 recipients) or as a `csv` field with the columns `channel`,
`address` and `opted_out_at` (up to 5,000 rows). `vendor` is `yotpo`, `judgeme` or `okendo`. Send
`"mode": "preview"` first. The response has a `planHash` and counts. Send the same batch with
`"mode": "apply"` and that `planHash`. [docs/notes/opt-out-import.md](notes/opt-out-import.md) has the row
format.

## 7. Reconcile ratings

Check that every product shows the same stars in both systems before shoppers see them.

1. Take the final overlapping export from the old app. Preview and import it as in steps 3 and 4.
   The importer matches each row to the review it already holds. It adds a missing reply and
   opens a moderation item when the publication status differs. It does not overwrite a stored
   review with the export's text.
2. Resolve each overlap conflict in Studio. When a review in the final export differs from the
   stored review, Studio shows both and offers three choices:
   - **Keep existing** keeps the stored review as it is.
   - **Accept incoming** takes the version from the final export.
   - **Hold offline** takes the review off the storefront until a person publishes it.
3. In **Reviews**, **All reviews**, choose **Published**, then **Export ratings**. The same data is
   at `GET /v1/admin/reviews?export=ratings&state=published`.
4. Write the old app's totals in the same shape. Use one record per subject, with `scope`, `id`
   and a `stars` array of five counts.
5. Compare the two files:

   ```sh
   node scripts/reconcile-ratings.ts source.json candidate.json
   ```

   Exit code 0 means every bucket agrees. Exit code 1 prints candidate minus source for each
   differing bucket. Exit code 2 means a file is incomplete or malformed.

6. Run `scripts/check-published-ratings.sql` as the app role in the store's tenant scope. It must
   return zero mismatches between stored ratings and published revisions.

[docs/reviews-integration.md](reviews-integration.md#compare-independent-ratings) explains the
export limits. [docs/notes/rating-files.md](notes/rating-files.md) compares split exports against a separately
counted catalog.

### Download the reconciliation files

After each CSV import completes, the import result offers **Download reconciliation report
(JSON)**. It saves `reconciliation-<batchId>.json`. Characters other than letters, digits, `.`,
`_` and `-` in the batch ID become `-`. For a file that went up in parts the name joins every
part's batch ID, for example `reconciliation-<first batch>-<second batch>.json`. **Activity**
offers the same download for a past import: open the import and choose **Download
reconciliation report (JSON)**.

The file holds the server's `reconciliationReport` from `src/service/importers.ts`:

- `sourceRows`, `acceptedRows`, `created`, `merged`, `duplicates` and `remoderationOpened`.
- `published`, `pending` and `held`: where the new reviews landed.
- `starsBefore` and `starsAfter`: the store's published star counts before and after the run.
- `verifiedClaimed`, `verifiedConfirmed` and `verifiedUnmatched`: purchase claims in the file.
- `repliesPublic`, `repliesPrivate` and `repliesDiscarded` (a `total` across the file and up to
  500 detailed `rowIndex` and `reason` entries per batch).
- `mediaLinksFound`, `disclosuresHeld`, `unmappedCount`, plus `rejected` (every source row
  refused during normalization or validation across all nine CSV importers, including fractional
  scores such as `4.5`, invalid ratings, incomplete rows, or rows mapped to another product) and
  `skipped` (rows skipped because their review was erased).
- `batchIds` and `partCount`, added by Studio: one batch per part, in file order.

A large file goes up in parts of up to 2,000 rows or 4 MiB of data rows per part (excluding the
repeated header line; a single row larger than 4 MiB travels alone in its own part within Studio's
12 MiB upload cap), tagged with the SHA-256 `fileId` of the original
file bytes and keyed per-file so competing same-length exports never cross-merge and overlapping
newer exports always reconcile every row against the current store state (rather than skipping
chunks that matched an older export). Files over 50 parts (such as a 100,001-row import in 51
parts) retrieve all of their parts together; default **Activity** reads the 50 most recent groups
up to 1,000 batch rows (including failed or repeated batch rows), and per-`fileId` recovery reads
up to 500 batch rows for that file. Legacy pre-`fileId` multipart batches stay separate in
**Activity** so history cutoffs or interleaved runs never fabricate combined counts or reports.
Studio groups parts sharing a `fileId` by offset regardless of retry order and merges them into one
file-level report. Counts add up, lists join in file order, `starsBefore` comes from the first part
and `starsAfter` from the last. Fresh, resumed, duplicate-retry, and **Activity** reconciliation
downloads all enforce the same per-part source-row completeness invariant (`sourceRows` must equal
each part's `rows` on every individual part and match `rowsInFile`), using the same
`reconciliation-<batchIds>.json` filename covering every part's batch ID. For a part an earlier run
of the same file completed, Studio reads the report the server stored with that batch (migration
0076). When any part is missing, incomplete, lacks a stored report (for example from a pre-0076
batch), lacks a `fileId`, or disagrees on per-part `sourceRows`, both the immediate import result
and **Activity** withhold the combined download rather than emitting an incomplete receipt (and any
programmatic count fallback is marked `incomplete: true`).

Note on catalog-repair retries: completed import batches are idempotent by file hash, including
batches whose rows passed CSV normalization and were all rejected as `product_unmatched`. Always
run **Preview** (`POST /v1/admin/imports/preview`) first to verify product matching before running
an import. If an import already completed while catalog mappings were missing, fix the catalog
mappings and re-export the file (or export the unmatched subset) so the corrected import carries a
new file hash, then preview and import again.

Note on historical fractional-rating upgrades: `scripts/reconcile-ratings.ts` compares rating
snapshots and does not rewrite stored reviews or previously completed batches. If an earlier
pre-fix release imported fractional ratings (such as `4.5`) through a secondary CSV format (Loox,
Junip, Klaviyo, REVIEWS.io, Trustpilot or PowerReviews), remediate them before storefront cutover:

1. **Identify:** Run `POST /v1/admin/imports/preview` against the original source export (or scan
   its rating column) to list every row rejected with `invalid_rating` and record its vendor review
   ID (`source_id`).
2. **Map and remediate:** Because **Export review index** (`GET /v1/admin/reviews?export=rows&state=published`)
   returns internal Archway review UUIDs only (and caps at 5,000 rows / 1.5 MiB), resolve each
   affected vendor `source_id` to its internal `review_id` in the store's tenant scope using
   `review_external_ref`:

   ```sql
   BEGIN READ ONLY;
   SET LOCAL app.workspace_id = '<tenant-uuid>';
   SELECT source, source_id, review_id
     FROM public.review_external_ref
    WHERE tenant_id = public.archway_tenant_id()
      AND source = 'import_loox'
      AND source_id = ANY(ARRAY['<vendor-id-1>', '<vendor-id-2>']);
   COMMIT;
   ```

   Substitute the matching secondary `source` value (`import_loox`, `import_junip`,
   `import_klaviyo`, `import_reviewsio`, `import_trustpilot` or `import_powerreviews`) and verify
   every affected `source_id` resolves before proceeding. Then unpublish or erase those `review_id`s
   in Studio (or replace them only from verified integer source records).

3. **Re-verify against the source:** Re-export `ratings-published.json`
   (`GET /v1/admin/reviews?export=ratings&state=published`) and re-run
   `node scripts/reconcile-ratings.ts source.json candidate.json` (must exit 0) against the original
   source totals before switching theme blocks. Run `scripts/check-published-ratings.sql` as an
   internal consistency check (it verifies stored `review.published_rating` matches
   `review_revision.rating`, not against the external vendor export).

A server older than the report sends no `reconciliationReport`. Studio then builds the file from
the import counts, with `batchId`, `source`, `rowsInFile`, `counts`, `unmapped`, `conflicts`,
`rejectedMediaUrls` and `generatedAt`.

Keep these files together with the totals from step 1.

| File                            | Where to get it                                                                                                                                                               | What it holds                                                          |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `reconciliation-<batchId>.json` | **Download reconciliation report (JSON)** on the import result or on the import in **Activity** (the API returns it as `reconciliationReport` from `POST /v1/admin/imports`). | The file-level `reconciliationReport` described above.                 |
| `review-import-check.json`      | **Store comparison**, **Download row report** in step 3. The data comes from `POST /v1/admin/imports/preview`.                                                                | One action (create, merge, hold, reject or skip) and a reason per row. |
| `ratings-published.json`        | **Reviews**, **All reviews**, **Published**, **Export ratings**, or `GET /v1/admin/reviews?export=ratings&state=published`.                                                   | Star counts per subject, the input for `scripts/reconcile-ratings.ts`. |
| `review-index-published.json`   | **Export review index**, or `GET /v1/admin/reviews?export=rows&state=published`.                                                                                              | Review identifiers without customer content.                           |
| `reviews-published.csv`         | **Export CSV**, or `GET /v1/admin/reviews?export=csv&state=published`.                                                                                                        | One line per review.                                                   |

`node scripts/reconcile-ratings.ts` prints the rating differences. It does not write a file.
[docs/notes/reconcile-review-ledger.md](notes/reconcile-review-ledger.md) describes the offline verifier that
compares completed import batches with the source files.

## 8. Swap the Shopify theme blocks

1. In the Shopify theme editor, turn on the **Archway Reviews Core** app embed.
2. Add **Archway Product Reviews** and **Archway Star Rating** where the old app's blocks are. Add
   **Archway Reviews Carousel**, **Archway Photo Gallery**, **Archway All Reviews** or **Archway
   Floating Reviews Tab** if the old theme used the equivalent.
3. Remove or disable the old app's blocks and embeds. Check 10 product pages for the average, the
   count, replies, badges and photos.
4. Stop the old app's rating sync, confirm it is idle, then set `widgets.metafieldSyncEnabled` to
   `true`. Archway Reviews then writes the `reviews.rating` metafields.
5. Point Google Merchant Center at the Archway Reviews product review feed.
6. Turn on review requests. Set `requestPolicy.senderAdapter` to your mail provider and
   `requestPolicy.enabled` to `true`. Turn off requests in the old app at the same time, so only
   one system sends.

To roll back, turn the old app's blocks back on and turn Archway Reviews' blocks off. Set
`requestPolicy.enabled` and `widgets.metafieldSyncEnabled` to `false`. Rollback deletes nothing.
The [cutover runbook](pilot-cutover-runbook.md#rollback) lists every rollback step.

## Related documents

- [docs/pilot-cutover-runbook.md](pilot-cutover-runbook.md): database, secrets, smoke tests and
  rollback for a live store.
- [docs/migration-rehearsal.md](migration-rehearsal.md): a disposable rehearsal at 100,001 reviews
  per vendor.
- [docs/notes/reconcile-review-ledger.md](notes/reconcile-review-ledger.md): offline batch, review and reply
  reconciliation.
