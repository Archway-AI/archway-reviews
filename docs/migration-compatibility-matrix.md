# Migration compatibility matrix

This page lists what happens to each merchant-critical field when you import a review export into
Archway Reviews. It covers the nine CSV formats that `POST /v1/admin/imports` and
`archway-reviews migrate preview` accept. Each cell names the code or document that decides it. A
cell says "Not checked" when nobody has traced that case in the code.

The [migration guide](migration-guide.md) has the steps. This page has only the outcomes.

## Outcomes

Each cell uses one of these five outcomes.

| Outcome                               | Meaning                                                                                            |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Preserved automatically               | The review import keeps the field with no extra step.                                              |
| Preserved after merchant confirmation | The import keeps the field, but it stays private or offline until a person confirms it or decides. |
| Requires a separate import            | The review import does not carry the field. Another endpoint or step brings it over.               |
| Available for reconciliation only     | Archway Reviews can compare the field against what it stored, but the import does not write it.    |
| Unsupported                           | Nothing in this repository imports or compares the field. Move it by hand or leave it behind.      |

## Matrix

"Secondary" means the Loox, Junip, Klaviyo Reviews, REVIEWS.io and PowerReviews formats. They share
one reader, `toNormalizedRow`. Trustpilot has its own reader and differs in one row, so it has its
own column. Every format, Trustpilot included, then goes through the same record holds
(`importHolds` in [`csv-vendors.ts`](../src/domain/csv-vendors.ts)) and the same status classifier
([`import-status.ts`](../src/domain/import-status.ts)).

| Field                                                      | Yotpo                                 | Judge.me                              | Okendo                                | Secondary                             | Trustpilot                            | Proof                                                                                                                                   |
| ---------------------------------------------------------- | ------------------------------------- | ------------------------------------- | ------------------------------------- | ------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [Text, title, rating, author](#core-fields)                | Preserved automatically               | Preserved automatically               | Preserved automatically               | Preserved automatically               | Preserved automatically               | [`csv-vendors.ts`](../src/domain/csv-vendors.ts), [`importers-expanded.ts`](../src/domain/importers-expanded.ts)                        |
| [Rating-only rows](#rating-only-rows)                      | Preserved automatically               | Preserved automatically               | Preserved automatically               | Preserved automatically               | Unsupported                           | [`guarded` and `toNormalizedRow`](../src/domain/csv-vendors.ts)                                                                         |
| [Review and reply dates](#dates)                           | Preserved automatically               | Preserved automatically               | Preserved automatically               | Preserved automatically               | Preserved automatically               | [`isoDate` and `legacyDates`](../src/domain/csv-vendors.ts)                                                                             |
| [Publication status](#publication-status)                  | Preserved automatically               | Preserved automatically               | Preserved automatically               | Preserved automatically               | Preserved automatically               | [`import-status.ts`](../src/domain/import-status.ts), [`sweepDeadlines`](../src/service/review-core.ts)                                 |
| [Verified-buyer badge](#verified-buyer)                    | Requires a separate import            | Requires a separate import            | Requires a separate import            | Requires a separate import            | Requires a separate import            | [`import-evidence.ts`](../src/store/import-evidence.ts), [`importers.ts`](../src/service/importers.ts)                                  |
| [Merchant replies](#merchant-replies)                      | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | [`replyPermission` and `confirmPublicReply`](../src/domain/csv-vendors.ts), [`canShow`](../src/service/importers.ts)                    |
| [Review photos](#review-photos)                            | Requires a separate import            | Requires a separate import            | Requires a separate import            | Requires a separate import            | Requires a separate import            | [`import-pictures.ts`](../src/service/import-pictures.ts)                                                                               |
| [Review videos](#review-videos)                            | Unsupported                           | Unsupported                           | Unsupported                           | Unsupported                           | Unsupported                           | [`videoField`](../src/domain/csv-vendors.ts), [`videosNotImported`](../src/service/importers.ts)                                        |
| [Custom attributes](#custom-attributes)                    | Preserved automatically               | Unsupported                           | Preserved automatically               | Unsupported                           | Unsupported                           | [`attributeField` and `recommendation`](../src/domain/csv-vendors.ts)                                                                   |
| [Product Q&A](#product-qa)                                 | Requires a separate import            | Unsupported                           | Unsupported                           | Unsupported                           | Unsupported                           | [`yotpo-qa.ts`](../src/domain/yotpo-qa.ts), [Yotpo Q&A guide](notes/yotpo-qa.md)                                                        |
| [Email and SMS opt-outs](#opt-outs)                        | Requires a separate import            | Requires a separate import            | Requires a separate import            | Unsupported                           | Unsupported                           | [Opt-out import guide](notes/opt-out-import.md)                                                                                         |
| [Status changes in a later export](#overlap)               | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | [`remoderation_item` in `importers.ts`](../src/service/importers.ts)                                                                    |
| [Text, rating and reply edits in a later export](#overlap) | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | [`exportRevisionDiff` in `importers.ts`](../src/service/importers.ts), [migration guide step 7](migration-guide.md#7-reconcile-ratings) |
| [Tags](#tags)                                              | Available for reconciliation only     | Available for reconciliation only     | Available for reconciliation only     | Unsupported                           | Unsupported                           | [Ledger guide, private follow-up tags](notes/reconcile-review-ledger.md#private-follow-up-tags)                                         |
| [Helpful votes](#votes)                                    | Unsupported                           | Unsupported                           | Unsupported                           | Unsupported                           | Unsupported                           | [`NormalizedImportRow`](../src/domain/csv-vendors.ts)                                                                                   |
| [Incentive disclosures](#incentives)                       | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | Preserved after merchant confirmation | [`hasImportDisclosure` and `importHolds`](../src/domain/csv-vendors.ts), [CSV headings guide](notes/csv-headings.md)                    |
| [Incentive history](#incentives)                           | Unsupported                           | Unsupported                           | Unsupported                           | Unsupported                           | Unsupported                           | [CSV headings guide](notes/csv-headings.md#review-affiliations-and-incentives-before-import)                                            |

## Field notes

### Core fields

The importer keeps the review text, the title, the star rating and the author's display name. It
stores the author's email as a keyed hash and uses it to match orders.

- Yotpo, Judge.me and Okendo refuse a star value that is not a whole number from 1 to 5. A value
  such as `4.5` drops the row.
- Secondary formats and Trustpilot read the leading whole number. A value such as `4.5` imports as
  4 stars.
- A row whose product is missing becomes a store review. A row that names a product the store's
  catalog does not know is not imported. The import report lists it under `unmapped` with the
  reason `product_unmatched`.

### Rating-only rows

A row with stars and no text imports as a rating-only review when four things hold. The export has
a text column that the row leaves empty. The row has a stable vendor ID. It has a readable date.
It names a product, or it is an explicit store review. Trustpilot's reader drops every row without
text (`normalizeTrustpilotRecord`).

### Dates

The importer keeps the original review date and reply date. A date that is present but unreadable
refuses the row with `invalid_date`. A row with no review date gets the import time. For a numeric
date such as `03/04/2026`, Loox, Junip, Klaviyo Reviews and PowerReviews read the month first.
REVIEWS.io and Trustpilot read the day first (`LEGACY_DAY_ORDER`).

### Publication status

One classifier, `classifyImportStatus` in [`import-status.ts`](../src/domain/import-status.ts),
reads the status for all nine formats.

- `published`, `approved`, `ok`, `active` and `featured` import as published.
- `pending`, `not-yet` and `in_review` enter the moderation queue. If nobody decides, the review
  publishes at the moderation deadline (`deadline_days`, at most 14 days).
- Held-back statuses (`rejected`, `declined`, `archived`, `hidden`, `spam`, `flagged`,
  `unpublished`), unknown statuses and empty statuses stay offline until a person publishes the
  review. The deadline sweep skips them.
- A file with no status column holds every row offline as `hidden`, in all nine formats
  (`normalizeCsvImportStatus` and `isUnconfirmedCsvImportStatus`). The import never publishes a
  row whose status it cannot read. The one exception is a Yotpo row with a `Published` flag and
  no status, which takes its visibility from the flag.
- A yes/no column such as `deleted`, `is_deleted`, `spam`, `hidden`, `archived` or `rejected`
  holds the review even when its status says published (`restrictiveFlagHold`).

### Verified buyer

The old app's verified column is kept as a claim. It never shows a badge by itself. The badge
shows only when Archway Reviews holds a fulfilled order for that product, placed by the same email
address before the review date. Load those orders with the Shopify order backfill
(`POST /v1/admin/orders/backfill`) before you import. `archway-reviews migrate preview` counts the
claims as `verifiedBuyerClaims`.

### Merchant replies

A reply whose export does not say it was public imports as private (`shown_on_site = false`). To
publish those replies, turn on the public-reply confirmation in Studio, or send
`"confirmPublicReplies": true` to `POST /v1/admin/imports`. The confirmation works for all nine
CSV formats. It never overrides an explicit private value.

- **Yotpo.** A `Comment Public` value of true or public publishes the reply. A value of false or
  private keeps it private, even with the confirmation, and so does any other value. A file
  without the column, or a blank cell, leaves the reply unspecified, so the confirmation can make
  it public.
- **Judge.me and Okendo.** Native exports have no reply permission column, so replies import as
  private unless you confirm them. A permission column that is present still decides.
- **Yotpo, Judge.me and Okendo.** A reply marked email-only stays private. The import never emails
  it.
- **Secondary and Trustpilot.** No reader has a reply permission column, except Klaviyo Reviews'
  `public_reply`, which imports as public. Every other reply imports as private unless you confirm
  it.

### Review photos

The review import counts photo links but copies none. Run **Copy pictures** in Studio, or
`POST /v1/admin/imports/pictures`, while the old app still serves the files. A review keeps at most
5 photos.

- A photo of a review that is published here and was public at the source publishes with the
  review. This is the default (`publishApprovedMedia: true`).
- Every other photo waits for approval in **Reviews**, **Waiting**.
- Send `"publishApprovedMedia": false` to hold every photo for approval.

### Review videos

Yotpo, Judge.me and Okendo video links are read and counted in `videosNotImported`. No importer
copies them. Secondary and Trustpilot readers do not read a video column.

### Custom attributes

- **Yotpo.** Each `cf_` column becomes a review attribute.
- **Okendo.** Each `attribute_` column and each entry of an `attributes` JSON column becomes a
  review attribute. `isRecommended` becomes a "Would recommend" answer of Yes or No. Any other
  value is left out.
- The importer keeps the first answer for each key and at most 10 attributes per review.
- Judge.me, secondary and Trustpilot readers read no attribute columns.

### Product Q&A

Yotpo questions and answers go through `POST /v1/admin/qa/imports/yotpo/preview` and then
`/apply`, one product per request. New questions import as pending and their answers as hidden. A
moderator publishes each question and then each answer. See the [Yotpo Q&A guide](notes/yotpo-qa.md).
There is no Q&A importer for the other eight formats.

### Opt-outs

`POST /v1/admin/imports/opt-outs` takes explicit, dated email and SMS opt-outs with `vendor` set
to `yotpo`, `judgeme` or `okendo`. You convert the vendor's export to the endpoint's row shape
first. See the [opt-out import guide](notes/opt-out-import.md).

### Overlap

A later export that overlaps an earlier import matches rows to the reviews already stored.

- **Status changes.** When the publication status in the later export differs from the stored
  state, the importer opens a moderation item. A person decides. This holds for all nine formats,
  because they share one import path in [`importers.ts`](../src/service/importers.ts).
- **Text, rating and reply edits.** The importer does not overwrite a stored review with the
  later export. When the title, body, rating or newest reply differs, it opens a moderation item
  that keeps the incoming values (`exportRevisionDiff`). This holds for all nine formats. Studio
  shows each conflict with three choices: **Keep existing**, **Accept incoming** and **Hold
  offline**. The API is `GET /v1/admin/remoderation`. A difference a person already saw opens no
  new item, so a repeated export adds nothing.
- **Before you import.** For Yotpo, Judge.me and Okendo, `scripts/compare-review-exports.ts` reports
  changed rows between two exports. It does not read the secondary formats or Trustpilot.

### Tags

No importer creates tags. For Yotpo, Judge.me and Okendo, you can add an
`archway_private_tags_json` column to a working copy of the export. The ledger verifier then
compares those tags with the stored tags. See
[private follow-up tags](notes/reconcile-review-ledger.md#private-follow-up-tags).

### Votes

No reader maps a helpful-vote column. Imported reviews start with no votes.

### Incentives

- **Yotpo, Judge.me and Okendo.** The typed `incentive_kind` and `affiliation` columns are stored
  with the review. Any affirmative incentive, gift, reward, sponsorship, affiliation or employee
  column holds a new review offline until a person publishes it, whatever its rating.
- **Secondary and Trustpilot.** The same record holds apply. Any affirmative column whose name
  contains `incentiv`, `gifted`, `reward`, `disclosure`, `sponsored`, `affiliat` or `employee`
  holds a published or pending review offline until a person publishes it
  (`hasImportDisclosure`). The typed `incentive_kind` and `affiliation` columns are stored.
- **All formats.** The import issues no reward and brings over no record of rewards the old app
  sent.

## Canonical NDJSON files

`POST /v1/import/canonical-ndjson` takes `archway.migration.v1` records from Okendo, Yotpo,
Judge.me, Loox, Junip, REVIEWS.io and PowerReviews. It keeps the text, title, rating, author name
and `source_created_at`. It reads status with the same classifier. A record that is both deleted
and held back keeps its hold. A `verified_buyer: true` record gets the badge only with a matching
stored order. It imports no replies, photos, videos or attributes. It ignores `tags_json`,
`payload_json` and `sentiment`. The rules are in
[`canonical-migration.ts`](../src/domain/canonical-migration.ts).

## Check a file before you import

Run the offline preview on an export to see its counts with no database:

```sh
pnpm migrate:preview examples/sample-judgeme.csv
```

It reports rows, stars, `verifiedBuyerClaims`, photos, videos, public and restricted replies,
custom attributes and unmapped lines. It uses the same readers as the import
([`migrate-preview.ts`](../src/cli/migrate-preview.ts)).
