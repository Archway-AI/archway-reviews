# Reconcile a review ledger against an offline import snapshot

Use the [post-import verifier](../scripts/reconcile-review-ledger.ts) to
compare the [approved source comparison](yotpo-overlap.md) with completed
CSV batches and current reviews. The verifier reads the two files again
because ledger positions alone cannot identify a review in PostgreSQL.
It accepts Yotpo, Judge.me and Okendo on Shopify and Archway Commerce.

Keep the original files, approvals, isolated database and report inside the
store's private retention boundary. Row numbers can identify people when
joined with the files. Never copy them into shared logs. Run against a
disposable offline snapshot using the existing `reviews_app` role. The
caller supplies the pool. The verifier reads no environment credentials
and runs its queries through the supplied pool in a single
tenant-scoped, read-only, repeatable-read transaction.

## Prepare independently reviewed inputs

1. Retain both original CSVs, the exact receipt bytes from collection
   and the complete output of `node scripts/compare-review-exports.ts --ledger`
   described in the [comparison guide](yotpo-overlap.md#account-for-every-source-record).
   Keep the final newline. Require a reviewed decision for changed or missing
   records before drawing conclusions. A digest cannot grant approval.
2. Obtain the expected `tenantId`, `lifecycleGeneration` as decimal text,
   `host`, `store` (exact shop key), `account` and `vendor` from the approved
   migration record. Keep the two receipt SHA-256 digests and the SHA-256
   digest of the full comparison output with that record. Pass those values
   independently of the files under verification. Recomputing an approval
   from candidate files defeats the check.
3. Set `delivery` to `whole` for complete CSV streams or `studio` for Studio's
   default uploads, including small files sent as one request. The same
   choice applies to both files. Studio reads files with `File.text()`,
   which strips a leading UTF-8 byte order mark before splitting. The
   source digests and direct whole-stream imports retain the original bytes.
   Verify the snapshot source, collection time and database target separately.
   Never pass a live database pool. The verifier cannot distinguish two
   copies of the same tenant and installation.

## Invoke from the trusted snapshot harness

With Node 24, import the module from the repository root. Supply the existing
offline application-role pool, reviewed scope and two bounded byte pairs.
The [executable fixture](../test/service/reconcile-review-ledger.test.ts)
shows how to exercise the same entry point with synthetic records.

```ts
import type pg from "pg";
import { reconcileReviewLedger } from "./scripts/reconcile-review-ledger.ts";
import type { ExportFile, LedgerScope } from "./scripts/review-ledger-source.ts";

export async function inspectImport(
  offlineSnapshot: pg.Pool,
  approved: LedgerScope,
  baseline: ExportFile,
  final: ExportFile,
) {
  return reconcileReviewLedger(offlineSnapshot, approved, baseline, final);
}
```

Each `ExportFile` contains `receipt` and `csv` as original UTF-8 bytes
(`Buffer` or `Uint8Array`). In addition to the scope and delivery fields
above, `LedgerScope` requires `baselineReceiptSha256`, `finalReceiptSha256`
and `comparisonSha256` as lowercase hex. The verifier checks receipt scope,
row counts, stable IDs and file digests, regenerates the complete version 1
comparison and checks it against the approved digest before reading the store.
If both receipts include the [submission window](yotpo-overlap.md#check-dates-in-split-exports)
field, `source.submissionOverlap` also reports the paired instants and date
exceptions from that comparison. Changing the basis requires a new comparison
and fresh approvals for the changed evidence.

Bound input reads to 4 KiB per receipt and 20 MiB per CSV. The verifier
allows 150,000 data records per file, 256 distinct batch digests, 1,024
matching attempts and 300,000 vendor references including erasure markers.
It fetches at most 2,048 current records per round trip. Invalid evidence,
duplicates within one source CSV, unsupported sizes, inactive tenants,
inactive host installations, scope mismatches and malformed completed
counts raise a generic error without returning a partial report. A tenant
without a host installation record is checked against the tenant row alone.

## Investigate warnings before relying on totals

A merged row can carry a `shared_source_review` warning when different IDs from the same source point to one review. Check the source records together. A buyer identity or display name, day, product and matching text can link two submissions even when their ratings differ. The warning does not look at the ratings. It neither splits a record nor authorizes publication. The count is a subset of merged rows. The report caps details, so use the full ledger before cutover.

On a multipart retry, Studio reports only the parts with new results. Check **Activity** for counts and warnings from earlier parts. A repeated upload does not reconstruct the old result or recalculate earlier warnings. Retain the files and reconcile the current snapshot even if every part has finished.

For an email-only correction, compare the exact stored reply and its source, product and variant. The importer recognizes older Okendo product IDs such as `shopify-17` for `17`. When newer checks reject the text, an explicit restriction can still withdraw the matching untouched imported reply. The rejected row remains unmapped. Check edited and previously emailed replies separately. Retrying a rejected row cannot undo an earlier email.

### Reconcile a canonical Okendo edit

Use `POST /v1/import/canonical-ndjson?dryRun=1` with the same lead account,
tenant and source records intended for the import. This path accepts Okendo
review records. A CSV creation date does not establish a newer edit.

A review with one matching Okendo identity can take a newer
`source_updated_at`. The importer compares microseconds against both the
local and source timestamps. Check the resulting revision and any pending
moderation. A replay with the same timestamp must leave the revision count
unchanged. An erased review or a matching erasure tombstone takes precedence.

If the response reports `shared_source_review`, use the zero-based record
index and, for NDJSON, the one-based line to locate the source record in
private storage. Check for multiple vendor IDs, a different originating
source or a disagreement between the canonical key and the external link.
A disputed update leaves the text, rating and product name unchanged.
A disputed restriction or upstream soft deletion requires review even
when its timestamp is missing or older than the local import. Preview
writes nothing. Applying the file preserves existing holds. It also holds
matching offline reviews and pending text edits for a person to decide.
**Pause cutover and escalate a disputed withdrawal immediately.** The
conflict does not hide an existing publication. Use the established
moderation or erasure procedure once the store identifies the affected
review. Never treat a rejected record as a
completed takedown.

Valid records in the same batch can still apply. Compare `rejected` with
the returned details, which stop at 500. If the list is incomplete, inspect
smaller batches in preview. Recheck the live import summary for changes
since preview. This backfill does not enqueue customer communications.

### Check a withdrawal received before a vendor ID links

A rejected private correction may leave a restriction before its source ID links to any review. Reconcile the store after the next import, including when the new link arrived on a row with an empty reply. For each linked Okendo reference, both the importer and the offline checker compare the stored product and the numeric suffix of a legacy `shopify-` ID with one to twenty ASCII digits. The checker uses the vendor of each link, even when you are reconciling a different vendor. Other prefixes, longer IDs and links belonging to other vendors retain their original product scope.

Keep the switch paused for any previously visible copy. Run the comparison against the same tenant and generation as the source receipts. Inspect every shared target and multiple-reply case separately. Record whether the reply reached a storefront, integration or email recipient. A flagged discrepancy needs review even if a new import would now keep that text private. The checker never withdraws an existing reply, recalls email or purges cached copies.

## Read the result

- **Source** counts changes, transitions and unpaired identities. Each final
  record supplies the expected current fields. For records absent from the
  final window the verifier compares the prior fields and flags the omission.
  Absence carries no deletion instruction.
- **Batches** checks the importer's vendor-specific file hash and, in Studio
  mode, the splitter's repeated headers, offsets, part sizes and file totals.
  Missing rows include unmatched parts and records omitted by normalization.
  Reused parts count a receipt matched by more than one input. Never add
  their totals as independent imports. Failed or running attempts remain
  open. Legacy hashes, changed encoding and custom part boundaries require
  separate investigation.
- **Snapshot** partitions source identities into linked, erased and missing.
  Outside references may belong to another window. Shared targets mark
  references that point at the same review and need a deduplication check.
  A legitimate catalog mapping or cross-vendor merge may also explain a
  difference. The verifier compares the visible revision for published
  reviews and current revision otherwise. It checks normalized title, body,
  rating, published rating projection, product and variant IDs, original
  timestamp, public visibility and pending holds. An earlier hidden marker
  retained after an explicit pending update counts as a hold difference.
  The verifier never clears that marker. Differences may overlap.
  `matchedFields` counts matching checked fields by identity. It cannot
  establish parity for author details, media, orders, incentives,
  translations, edited drafts or provider delivery.
- **Review language** applies to linked reviews outside erasure. The CSV readers use the first valid primary language from `language`, `review_language`, `locale`, `lang` and `language_code` in that order. The Spanish template accepts `Idioma de la reseña` for `language`. Normalization discards region and script and maps legacy aliases such as `iw` to `he`. Compound tags must pass a syntax check. This does not verify registry membership or the actual language of the text.
  `languageChecks` counts unambiguous source declarations. A missing or different stored code increments `languageDifferences`. Invalid nonblank tags and disagreements between normalized codes increment `unresolvedLanguages` instead. Either discrepancy requires investigation. Blank declarations leave detection to the importer and do not count as verified language. The report includes counts and row positions only. Reconciliation does not change previously imported values or approve publication.
- **Examples** contains at most 25 before and after positions with a reason.
  Source identifiers, customer text, file digests, account names and tenant
  identifiers stay out of the result. Compare the aggregate counts even if
  the examples omit a particular category.

### Private follow-up tags

Use this comparison only when the merchant can supply a private, reviewed annotation. Preserve original exports separately. In a working copy using the vendor's standard headers, add the column `archway_private_tags_json` **before** approving receipts and importing the same bytes. Keep these files inside the store's private retention boundary. Adding the field later invalidates the pins. The curated Spanish templates reject this extra header. Ordinary `tags` fields have no private workflow meaning here.

| Cell after CSV decoding  | Meaning                                                       |
| ------------------------ | ------------------------------------------------------------- |
| Absent or blank          | Skip the check for this identity                              |
| `[]`                     | Expect no tags. A missing follow-up also satisfies this check |
| `["returns","priority"]` | Expect exactly these tags in either order                     |
| Malformed or oversized   | Hold a linked review for investigation                        |

For example, encode the last nonempty array as `"[""returns"",""priority""]"` inside a CSV row. The trimmed cell may contain at most 4,096 UTF-8 bytes and twelve distinct entries. Each tag must already satisfy the [team tag rules](../src/domain/review-follow-up.ts). Use lowercase, NFC text beginning with a letter, with a maximum of 32 UTF-16 code units. Later characters may include letters, marks, digits, underscores and hyphens.

Use the final row when present, even when its annotation is blank. An identity omitted from the final file uses its baseline row. A valid declaration counts toward `privateTagChecks` only on an eligible, uniquely mapped review of the same origin. A disagreement increments `privateTagDifferences`. Invalid nonblank declarations on linked reviews increment `unresolvedPrivateTags`. Either discrepancy requires review. Check `sharedTargets` for aliases, including other sources. Erased and missing records cannot establish a match. Use the existing holds for mapping or origin conflicts.

The verifier compares digests in a read-only snapshot under tenant row security. The report omits tags and digests. Staff assignments, notes and history stay untouched. Importing the annotation does not create or update tags. A reviewer must reconcile discrepancies against the private records before cutover.

### Imported replies

Reply counters cover linked, unerased ledger identities. A review can have
more than one vendor reference. `sourceReplies` counts identities whose
latest available source record has reply text. `importedReplies` counts
identities with at least one stored reply marked `author_id='import'`.
Merchant replies with other authors stay outside this comparison. The marker
alone cannot establish who wrote a response or its edit history.

- `missingReplies`, `unexpectedReplies` and `multipleReplies` flag absent,
  extra and ambiguous imports. A blank final reply field can signal a gap
  without authorizing removal. `emailedReplies` flags any imported reply
  marked emailed. That field alone cannot prove delivery.
- With one stored import, `replyContentDifferences` checks a digest of the
  trimmed source text against the exact stored text. `replyTimestampDifferences`
  checks a supplied posting time. When the source omits a date, the importer
  can supply its clock time, so the verifier skips that check.
- `replyPermissionDifferences` compares explicit public permission against
  whether any stored import is marked for display, even on held reviews.
  Missing or unclear permission never grants display. `replyExposureDifferences`
  checks whether a published review with a visible revision exposes the
  expected reply. A hidden review or withdrawn permission requires no public
  reply. Unexpected public text and multiple imports with any visible reply
  also trigger investigation. This models visibility in the snapshot.
  Confirm the actual storefront and any cached responses separately.
- `restrictedPublicReplies` counts single imported replies marked for display
  that conflict with a saved restriction on the same text and product. The
  check includes linked aliases across vendors, product-wide restrictions
  and the current variant. It also checks held reviews before they could
  go live. Multiple imported replies and shared targets already require
  manual investigation and skip this single-reply check. The offline
  cursor groups linked aliases across the tenant before filtering to one
  vendor. Allow for a tenant-wide sort on the offline database.
  Check unlinked identities separately. A new public CSV never clears an
  earlier privacy decision. Keep the switch paused and investigate the source
  of the conflict. The comparison does not change visibility.

The generation check applies to the current tenant. `import_batch` has no
lifecycle generation column, so a matching batch may predate a reinstall.
The database does not retain the vendor account or a complete immutable
row-to-batch decision history. Batch hashes and matching current references
cannot prove which attempt created a row or who approved it. Consequently
`coverageVerified`, `sourceAccountVerified` and `historicalRowOutcomesVerified`
remain false. A false `needsReview` means these checks found no discrepancy.
No result authorizes a write, publication, customer contact, cutover or
rollback. Preserve the [pilot gates](pilot-cutover-runbook.md).

## Reproduce the measurement

```sh
unset TEST_DATABASE_URL
REVIEWS_LEDGER_BENCH=1 repo-run pnpm test --maxWorkers=1 --silent=false test/service/reconcile-review-ledger.test.ts
```

Set `REVIEWS_LEDGER_SCALE=1` alongside the benchmark flag to increase the
multipart case from 2,101 to 100,001 records per file on a disposable
database. Add `REVIEWS_LEDGER_REPLIES=1` to include a dated reply on every
record, alternating private and public permission. Set `REVIEWS_LEDGER_PRIVATE_TAGS=1`
on the disposable database to add two explicit private tags to each row and independently
seed matching follow-ups in reverse order. Run once without that flag for the control.
Both paths check every
identity and require the same statement count. Each run measures three
reconciliations after the actual imports.
Times cover receipt validation, regenerated comparisons, split reconstruction,
database reads and matching. They exclude import and fixture setup.
Throughput counts both source files. Statement counts include transaction
and tenant setup. CPU and cumulative peak RSS cover the Node worker only.
These samples do not establish tail latency or production capacity.

On an isolated fixture the test also inspects the read-only PostgreSQL
cursor with `EXPLAIN ANALYZE` after the three timed runs. `peakVisits`
estimates the largest number of rows processed by a single plan node,
including filtered rows and repeated loops. A newly imported tenant can
have stale statistics. The previous query scanned 2,101 references 2,101
times and repeated a full tenant revision index scan for each one on a
fresh PostgreSQL 18 fixture. Looking up the unique review and selected
revision from each reference reduced the largest observed count from
4,414,201 to 2,101. The synthetic check allows fewer than eight times the
fixture size to accommodate plan variation while detecting full rescans.
It skips shared databases, where other tenants can affect scan counts.
