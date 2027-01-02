# Compare successive review exports before cutover

Use the [local comparison](../../scripts/compare-review-exports.ts) on two review CSV exports from the same vendor, account, host and store. Run it on a trusted machine inside the store's retention boundary. Keep the CSV files, receipts and discrepancy report there. The tool reads files sequentially. It cannot publish, send, modify a database or fetch a vendor export.

## Collect evidence

Record the vendor's export bounds in UTC, the independent count of nonblank data records excluding the header, and the exact file's SHA-256 digest at collection. Store one JSON receipt per file. Replace the illustrative digest and all other values with the observed data.

```json
{
  "vendor": "yotpo",
  "store": "synthetic-store",
  "host": "shopify",
  "account": "synthetic-account",
  "from": "2026-12-01T00:00:00Z",
  "through": "2026-12-24T00:00:00Z",
  "rows": 100001,
  "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

Use `shopify` or `commerce` consistently. The later window must end after the first cutoff and cover at least the preceding 24 hours of the first window. Both files need unique, stable review IDs, UTF-8 and consistent row shapes. Use a maximum of 150,000 data records and 128 MiB per file. Use UTF-8 receipts of at most 4 KiB each without a byte order mark. Supply the eight fields shown above. The [optional submission window](#check-dates-in-split-exports) adds one field to both receipts. The legacy Yotpo command also accepts the seven-field format without a vendor. Both commands and the offline ledger check reject repeated names, including equivalent JSON escapes. If a receipt contains conflicting values, collect fresh evidence and obtain approval again. Compare like-for-like filters. A shorter second window may omit old records by design.

Run with Node 24 from the repository root.

```sh
node scripts/compare-review-exports.ts first.json first.csv final.json final.csv
```

Exit 2 also covers failure to write the report. Discard partial output and resolve the destination problem before running the same comparison again.

Both receipts must declare the same vendor. Choose the export shape that matches the [importer](../../src/domain/csv-vendors.ts).

| Vendor field | Review identity | Review text            | Visibility columns                  |
| ------------ | --------------- | ---------------------- | ----------------------------------- |
| `yotpo`      | Review ID       | Review Content or body | Review Status, status and Published |
| `judgeme`    | id              | body                   | status and curated                  |
| `okendo`     | reviewId or id  | body                   | status                              |

Check conflicting ID columns before running. The old `node scripts/compare-yotpo-exports.ts` accepts Yotpo receipts with or without a vendor field. Keep it for historical Yotpo runs only. A declared vendor selects a parser. Shared columns cannot prove file provenance. Do not infer that missing IDs are deletions, or that detecting a change to an attribute, answer, private reply or video URL imports it. The comparison counts a change in any trimmed field without printing that field or carrying it into Archway.

The first and last files must each fit the limits. For split exports, verify the date filter and check segment boundaries. A row repeated in one input is ambiguous even when it carries the same text. Resolve it at the source. Check identically named products against the mapping before reconciling star counts.

## Check dates in split exports

Use this check only when **both exports filter by the original review submission time**.
Add `"windowBasis": "submittedAt"` to both JSON receipts and run the same
`compare-review-exports.ts` command. The legacy Yotpo command rejects this mode.
Leave the field out for export times, last-modified filters or unknown windows.

`from` is inclusive and `through` is exclusive. For example, windows from
March 28 through March 30 and from March 29 through March 31, all at midnight
UTC, overlap for all of March 29. Confirm the source timezone and endpoint
semantics before converting. A local calendar day can be shorter than the
required 24 hours. In that case extend the overlap before exporting.

The check reads `review_date` and `date` for Judge.me, `dateCreated` and
`date_created` for Okendo, and `Review Creation Date`, `date` and `created_at`
for Yotpo. All populated aliases must identify the same instant. Use ISO
timestamps after the Unix epoch with seconds, optional three-digit milliseconds
and a zone such as `2026-03-28T20:00:00.000-04:00` or `2026-03-29T00:00:00Z`.
Keep the original files unchanged. Bare dates or unsupported time formats
need separate review even if the importer can parse them.

In `submissionOverlap`, `paired` counts equal instants for the same ID, regardless
of changes to other fields. `changedTime` counts paired IDs with differing valid
instants. `missingFromBaseline` and `missingFromFinal` count IDs found in just
one file whose valid submission instant also falls in the other window.
These exceptions appear as `submissionIssue` on individual `--ledger` entries.
A missing, invalid, conflicting or out-of-window date adds one to `uncheckedRows`
and flags that input row for review. Match `missingSubmission`, `invalidSubmission`,
`conflictingSubmission` or `outsideWindow` to the original CSV row before proceeding.

Review unpaired IDs outside the overlap too. The command still returns exit 1
for any unpaired ID. No comparison can detect a record absent from both files.
Keep independent source totals and the [Judge.me split rehearsal](judgeme-split.md).

## Account for every source record

To pair every row, add `--ledger` immediately after `scripts/compare-review-exports.ts`.
Run in the authorized store's private retention boundary. Save the JSON to a new
file with restricted permissions. For example, in a shell with noclobber support:

```sh
(umask 077 && set -C && node scripts/compare-review-exports.ts --ledger first.json first.csv final.json final.csv >comparison.json)
```

Use a fresh destination each time. Accept only complete JSON and exit 0 or 1.
Check both file digests against the receipts. Version 1 of `ledger.rows` lists
each final row in file order, followed by the unpaired baseline rows. Each
nonblank data record has exactly one one-based position in the corresponding
`before` or `after` column. A null position means the record was absent from
that input. Review `reason`, any visibility transition and the issue lists for
each side. Changes to private text count without exposing the text. The ledger
keeps at most 300,000 pairs or unmatched rows in memory. Row positions and file
digests can link back to customer records. Protect and expire the report with
the source data. It describes file differences only. Keep the separate store
preview, import outcomes and operator decisions.

## Interpret the report

- Exit 2 means incompatible receipts, malformed or unsupported data, mismatched counts or digests, duplicate identities, or another input failure. Correct the source evidence before comparing again. No partial report is emitted.
- Exit 1 requires review. The report partitions each file into unchanged, changed and unpaired records. It gives at most 25 examples by one-based nonblank data row, excluding the header. It compares normalized column names and every trimmed cell. A changed field name or metadata value can also flag a row.
- `onlyInBaseline` means unobserved in the later export. Never delete on that basis. `deletionLabels` counts literal deleted or removed statuses in the final file, including sparse removal rows. Separate positive or unknown deletion flags such as `is_deleted` require manual reconciliation.
- `publishedToHeld` and `heldToPublished` compare the CSV normalizer’s projected statuses, including disclosure holds. A non-public status includes a pending or hidden review. `unresolvedRows` separately counts flagged row occurrences across both inputs. Two distinct labels such as `published` and `approved` on one row require manual review but do not alone constitute a visibility change. Conflicting Yotpo scores or missing, unknown or contradictory permissions for a nonempty reply also require review. An explicitly private reply stays private. Equivalent scores such as `1` and `1.0` in two columns are consistent. Studio and the importer reject a Yotpo row with a valid Review Score but an inconsistent secondary rating. The importer reports `score_conflict`. A private or ambiguous permission in another supported reply column prevents release. A field from another vendor cannot grant permission on its own. Verify the actual vendor visibility separately. A visibility change can open a moderation item. A same-ID edit can leave the original public revision intact. Use the [two-host regression](../../test/service/yotpo-delta.test.ts) as an example.
- Exit 0 means the comparator found no differences or flagged holds requiring review. `coverageVerified` always remains false. The receipts are operator assertions. They cannot establish account ownership, file completeness, late-arriving records or the last customer submission time. The creation date in a CSV cannot serve as an edit watermark.

Keep the [cutover gates](../pilot-cutover-runbook.md#5-migrate-live-reviews), including waiting at least 24 hours after the last source submission, Q&A reconciliation, independent counts, authorizations and the rollback plan. Even an unchanged comparison does not authorize switching.

## Separate email-only responses

Keep the original exports and receipts. If the owner has independently identified
email-only responses, add `reply_email_only` to an approved working copy, including
the [Spanish template](csv-headings.md). Recompute receipts and approve the comparison
for those exact files. This optional Archway field has only been tested on synthetic
Yotpo, Judge.me and Okendo rows for Shopify and Commerce. Confirm actual headers,
tier, authorship, permissions and delivery history with the source owner.

| Working copy                                                                              | Import behavior                                                                                                         |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `reply_email_only=true` with private or absent public permission                          | Keep the reply private and flag the declaration for review.                                                             |
| `reply_email_only=false`                                                                  | Require the usual unanimous explicit public permission.                                                                 |
| Blank or unclear marker, conflicting aliases or a declaration alongside public permission | Keep the reply private and flag the conflict.                                                                           |
| No marker                                                                                 | Keep existing permission rules. A literal `email_only` in a supported public permission field also restricts the reply. |

Use `true` or `false` for every reply in the marker column. Outside the translated
template the parser also checks `comment_email_only`, `commentEmailOnly` and
`replyEmailOnly` for restrictions. The marker accepts yes/no, y/n, t/f and 1/0.
The literal accepts a space, a hyphen, an underscore or no separator.
None of these values can authorize publication.

Studio lists data row numbers for declarations and conflicts among usable rows.
The offline comparison and checked ledger count each affected nonempty reply
in both exports in `unresolvedRows`. They also report `emailOnlyRows` for
declarations and `emailOnlyConflictRows` for conflicts when present.
Resolve these before cutover. Neither the private reply nor its stored restriction
asserts that email was sent. The importer preserves a valid reply timestamp,
uses the import author, sets `emailed=false` and queues no customer message.
The source copy and comparison retain the distinction between a declaration
and a conflict. The stored restriction alone cannot reconstruct it.

Before committing the first slice of a guarded CSV with an email-only restriction,
the importer forecasts aliases across that payload. It withholds matching public
copies even if a later transaction fails. An ID-less row can restrict the same
review through its tenant-scoped import key and exact trimmed reply text.
The [0056 restrictions](#handle-rejected-scores-and-private-replies) also
protect stable references in subsequent files. An ID-less row cannot supply
a durable source reference on its own.

The three guarded CSV formats reuse a single input string or snapshot a one-shot
byte stream within the existing 16 MiB file limit. The preflight handles at most
150,000 data rows, in groups of up to 500. The importer checks parsed replies
before applying that bound. A phrase in the review text cannot trigger it.
The preflight keeps a bounded index of matches and releases the forecast before importing. It stores no extra preview manifest.
Studio preview remains capped at 100,001 rows. A later upload or a separate
multipart request falls outside this preflight. Review missing IDs, mismatched
products, changed reply text, operator edits and rejected rows separately.
A different response can leave an older reply visible. Keep storefront writers
paused and verify the final snapshot.

Run `pnpm test --maxWorkers=1 test/service/reconcile-review-ledger.test.ts test/service/import-reply-permissions.test.ts -t email-only`
for both permission directions and cross-file aliases. On disposable PostgreSQL 18
with `TEST_DATABASE_URL` unset, run
`REVIEWS_LARGE_REHEARSAL=1 pnpm test --maxWorkers=1 --silent=false test/service/large-migration.test.ts -t email-only`
for 1,001 conflicting declarations on synthetic Yotpo rows in Shopify.
The initial second-slice failure is untimed. The test counts stored restrictions
separately from preserved private replies and checks the forecast after replacing
all markers with false. A private reply remaining private would not establish
that saved restrictions were consulted. Only retry and reversal report elapsed
time and Node CPU. Peak RSS covers the whole worker process. The samples exclude
database CPU and memory and cannot establish tail latency.

The same command separately measures a fresh import for each marker condition
and an unmarked control. Each case checks 1,001 rows on its own synthetic
tenant. The unrelated-text control parses 150,001 deliberately conflicting
scores to exercise the limit without storing reviews. Do not compare its
throughput to a committed import.

## Handle rejected scores and private replies

A Yotpo score conflict excludes the row from review creation, review updates,
picture fetching and published star counts. It can still restrict a matching
reply. For a private or unclear reply, the importer checks the store, stable
source reference, product mapping, supplied variant and exact reply text.
It can hide an unchanged imported reply in that transaction, including a
reply from another row in the same slice. It never emails the reply or
replaces an operator edit. A rejected row cannot create a review, a reference
or a reply.

With [migration 0056](../../migrations/0056_import_reply_restrictions.sql),
a rejected copy can restrict a reply in another part or later upload.
The server stores three 32-byte fingerprints per distinct restriction. One
binds the tenant, source and source ID. The second binds that fingerprint
to the mapped product and trimmed reply. The third also includes the variant.
A known variant on the review takes precedence. Otherwise the importer
checks the incoming variant. If either side lacks variant information, a
new reply stays private for that reference and product. Different explicit
variants do not match. An empty reply can link a reference but cannot
supply a missing variant for a different row's incoming text. If multiple
copies of that text converge on a single review in one group and any
copy matches a restriction, the review keeps the text private. Withdrawing an
existing public reply requires a matching variant if the restriction specifies one. Check previously
published replies without a variant separately. This table
contains no source IDs, author fields or reply text. Treat these fingerprints
as sensitive pseudonymous data. A repeated restriction has no additional
effect. An unchanged copy marked public cannot undo it.

An import can link another source reference to an existing review. The
importer checks both the prior and incoming references under the review
lock, including a new reference with an empty reply. It schedules a refresh
if it withdraws an existing public reply. A failed transaction rolls back
the restriction with its other changes. Earlier committed slices keep their
restrictions. Stop at the limit of 150,000 distinct restrictions per stream,
inspect the source and reconcile all committed slices before retrying.

### Check for a veto in a later batch

One CSV can propose a public reply before a rejected private copy appears.
Yotpo can express this conflict with Review Score and Rating even when the
export has no email-only column. Preview resolves the references across
groups of up to 500 rows. It saves a manifest without committing the restrictions.
The writer checks the payload before the first affected public insert. It can
keep that insert private even when the transaction containing the rejected
copy later fails. Only the rejected copy's own transaction records its durable
restriction. A forecast cannot authorize publication.

For a rehearsal, interrupt the write after the first batch. Read the review
through both its product page and its detail endpoint. Compare the same
reference and a later blank alias against controls with another product,
text or known variant. Verify that no email was sent and no permission
record survived the failed transaction. Resume using the original bytes and
part offset, check the final ledger and confirm the private replies stayed
hidden. The regression is in [deferred-score-restriction.test.ts](../../test/service/deferred-score-restriction.test.ts).

The importer rechecks saved restrictions after taking the store and erasure
locks. A new alias in an unseen file or later multipart request falls outside
the current forecast. A later withdrawal cannot undo past exposure. Keep
storefront and downstream writers paused until reconciliation. Check mismatched
identifiers, other rejection reasons and changed text separately.

### Reconcile many source IDs on one review

A saved restriction can arrive before a second vendor ID links. For Yotpo,
Judge.me and Okendo the importer resolves accepted references across the
current CSV before relying on the first affected insert. Another copy can
supply a variant only for the same response text. A blank alias contributes
its reference. A known variant on the review still takes precedence. The
writer rechecks permissions under the store lock and stops adding future
aliases for a review only after a successful insert commits. A retry cannot
use a previous forecast as a grant.

The deferred pass limits the retained reference, content, proposal and
variant sets to 150,000 entries each. Repeated copies of a rejected correction
with the same scope count once. The separate raw row limit for explicit
email-only preflight still applies. Preview and import each allow 1,000,000
supplemental permission comparisons across source IDs and variants. This
bounds the work to four full 500 by 500 comparisons. The writer also charges
repeated checks after a merge that could not insert a reply.

If the importer reports `too_many_reply_permission_checks`, keep publication
paused. Reconcile duplicate IDs, text, permissions and variant mappings
against the original source. Keep all references for a review together and
retain every restriction. Check already committed slices before resuming.
Do not separate a private correction from a public proposal to fit the limit.

Run the [alias checks](../../test/service/legacy-reply-permissions.test.ts) and
[interruption checks](../../test/service/deferred-score-restriction.test.ts)
on a disposable database. Use the large rehearsal below with the additional
filter `counts identical score vetoes once` for the 150,501-row repeated-copy
case. It must finish with one saved restriction and a single private reply.

### Measure the cost of persistence

Run `REVIEWS_LARGE_REHEARSAL=1 pnpm test --maxWorkers=1 --silent=false test/service/large-migration.test.ts -t 'stream limit'` on a disposable PostgreSQL 18 instance. Compare the `reply-restriction-limit` record across checkouts. Run `test/service/import-reply-permissions.test.ts` with the same environment and no name filter to exercise the separate uploads.

Five alternating pairs on the shared Apple M6 compared the stream-only behavior at `4b3de665` with durable restrictions at `98221203`. At 150,501 synthetic rows the median elapsed time increased from 2,118 to 5,103 ms and median Node CPU fell from 1,662 to 1,584 ms. Median peak RSS fell from 340 to 255 MiB. This stress case repeatedly writes rejected permissions and deliberately exceeds the stream cap. The baseline could forget them at the next upload. These runs predate the final variant lookup adjustments. Use the final rehearsal to check the current cost. The five pairs cannot establish a tail bound.

### Upgrade and recovery

Pause imports and erasure workers. Apply 0056 in order with the migration
owner, reapply [runtime grants](../../scripts/grant-app-role.sql), then update
all readers and writers together. The runtime role cannot update permissions.
It can remove them only for a tombstoned source reference or during shop
redaction. Review erasure clears linked fingerprints before removing external
references. Unlinked restrictions remain until a later match and erasure or
shop redaction. Obtain retention approval before using merchant files.

Earlier rejected rows left no durable record of their restrictions. The
migration cannot reconstruct them. Reconcile the original exports under the
pilot runbook. A completed file hash still refuses duplicate imports. Keep
the table intact on rollback and leave imports and erasure paused until the
running version reads and clears these restrictions. Reconcile public copies
and outstanding refresh jobs before resuming storefront writes.

## Repeat the local measurements

```sh
unset TEST_DATABASE_URL
REVIEWS_OVERLAP_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/domain/yotpo-overlap.test.ts test/domain/vendor-overlap.test.ts
pnpm test --maxWorkers=1 test/service/yotpo-delta.test.ts test/service/review-workspace.test.ts
REVIEWS_LARGE_REHEARSAL=1 pnpm test --silent=false --maxWorkers=1 test/service/import-reply-permissions.test.ts
REVIEWS_LARGE_REHEARSAL=1 pnpm test --silent=false --maxWorkers=1 test/service/large-migration.test.ts -t 'stream limit'
```

On 26 December 2026, three earlier Yotpo-only runs without the ledger each compared two generated files of 100,001 reviews. All counted 50,001 changes and 50,000 unchanged rows. Elapsed times were 1,329, 1,314 and 1,377 ms. Median throughput was 150,466 input rows/s and median Node CPU time was 1,470 ms. Peak process RSS reached 265,008 KiB including the test runner. Timings include generation of input chunks for the comparison and exclude receipt preparation, disk, database and network time. These observations cannot estimate tail latency.
