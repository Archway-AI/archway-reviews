# Spanish column names for review imports

Choose the original provider in Studio. Use a comma-separated UTF-8 file. Keep the original export and check its review counts, visibility, disclosures and reply permissions before importing. The [mapping](../../src/domain/csv-headings.ts) covers a synthetic Spanish template. Real vendor export generations, installed stores and independent native-language review remain unverified.

| Spanish heading         | Yotpo                 | Judge.me        | Okendo           |
| ----------------------- | --------------------- | --------------- | ---------------- |
| ID de la reseña         | Review ID             | id              | reviewId         |
| ID del producto         | Product ID            | product_id      | productId        |
| ID de la variante       | Variant ID            | variant_id      | variant_id       |
| Idioma de la reseña     | language              | language        | language         |
| Puntuación de la reseña | Review Score          | rating          | rating           |
| Contenido de la reseña  | Review Content        | body            | body             |
| Título de la reseña     | Review Title          | title           | title            |
| Fecha de la reseña      | Review Creation Date  | review_date     | dateCreated      |
| Estado de la reseña     | Review Status         | status          | status           |
| Publicada               | Published             | Unsupported     | Unsupported      |
| Nombre del autor        | Reviewer Display Name | reviewer_name   | name             |
| Correo del autor        | Reviewer Email        | reviewer_email  | email            |
| Respuesta del comercio  | Comment Content       | reply           | reply            |
| Respuesta pública       | Comment Public        | reply_is_public | replyIsPublic    |
| Fecha de la respuesta   | Comment Date          | reply_date      | replyDateCreated |
| URL de imágenes         | Published Image URL   | picture_urls    | imageUrls        |
| Reseña incentivada      | Incentivized          | incentivized    | incentivized     |
| Afiliación              | Affiliation           | affiliation     | affiliation      |
| Tipo de incentivo       | Incentive Kind        | incentive_kind  | incentive_kind   |

The first recognized Spanish heading selects the template for the chosen provider. Each other heading must appear in the Spanish column or the chosen provider's column. Case and surrounding whitespace are ignored. A space and an underscore match. Accents are required and can use composed or decomposed Unicode. For example, Okendo's `productId` matches `PRODUCTID`, while `Product ID` belongs to another format. No language or provider is inferred when none of the Spanish headings match. Check unrecognized exports separately.

- Using the Spanish and English names for the same field together stops the file with `csv_duplicate_columns`. An unlisted field in a translated file returns `csv_unsupported_column`. Keep fields that might affect publication, erasure, attribution or consent for manual reconciliation. Do not discard them to force an import.
- Headings change, values stay as supplied. A new review marked `oculta` or `publicada` in the status column stays held indefinitely, even alongside Yotpo's `Published=true`. A supported explicit Yotpo flag can supply visibility if the status value is blank. Recognized pending states can have a deadline. A reply marked `sí` lacks recognized public consent and stays private. An incentive marked `sí` triggers a disclosure hold.
- Check existing public reviews separately during remoderation. A new hold does not automatically remove an earlier published version. Resolve store versus product assignments and compare star totals before switching traffic.
- Preview and import use the same mapping, including the separate picture transfer. The API checks each CSV payload before starting that batch. A multipart upload still requires checking every part. Direct streams can commit earlier chunks before a later row fails. Reconciliation retains the normalized source heading names, so a renamed field can change a receipt comparison even with identical values.

The optional review language describes the text. The heading language does not determine it. For example, `pt-BR` and `pt_PT` both store `pt`. The [ledger](reconcile-review-ledger.md) flags conflicting or invalid declarations. Keep the source file when region or script matters.

## Review affiliations and incentives before import

The optional affiliation and incentive columns are Archway mappings. Confirm their meaning with the merchant before transforming a vendor export. Keep the original file. Use `employee` or `affiliated` in the affiliation column and `coupon`, `points`, `product` or `free_product` in the incentive column. Use `none` only for a confirmed absence. Blank values and the older negative markers `0`, `false` and `no` also leave the disclosure check clear for that field. The same values work with Spanish headings. Case and surrounding whitespace do not matter.

On a new CSV review, the importer stores those typed values with the review and marks a recognized incentive for disclosure. It holds the review before publication regardless of the score. No reward is issued. Other affirmative or unrecognized values in these two fields hold the review without creating a label from free text. The importer does not infer a reward type from a generic incentivized flag. Compare held records with the source before any manual release. Do not use a repeat import to correct a previously published review. Existing matches, contradictory metadata, separate incentive histories, XML and manual changes to prior records require reconciliation.

Run `pnpm test --maxWorkers=1 test/domain/csv-headings.test.ts test/service/migration-cutover.test.ts` and `pnpm --filter @archway-ai/reviews-admin test test/review-migration.test.tsx`. The PostgreSQL fixtures cover both hosts and all three sources. They compare preview decisions with stored values and published ratings after the deadline sweep.

## Repeat the local checks

Use the repository's Node 24 environment and disposable PostgreSQL 18 test cluster.

```sh
pnpm test --maxWorkers=1 test/domain/csv-headings.test.ts test/domain/vendor-overlap.test.ts test/api/wave9-integration.test.ts test/service/migration-cutover.test.ts test/service/import-pictures.test.ts test/service/reconcile-review-ledger.test.ts
pnpm --dir apps/admin test --maxWorkers=1 test/review-migration.test.tsx
node scripts/benchmark-csv-headings.mjs 1000 5
node scripts/benchmark-csv-headings.mjs 20000 5
node scripts/benchmark-csv-headings.mjs 100001 5
```

On 26 December 2026 all 90 timed Studio file checks matched the complete native-heading report at their respective sizes. Each vendor and size had one warm-up per format and five measured pairs in alternating order. Each 100,001-row report counted 85,715 published and 14,286 held. Every seventh record used an unknown status and all bodies contained a quoted line break.

| 100,001 rows | Native elapsed ms, median (range) | Spanish elapsed ms, median (range) | Native / Spanish median CPU ms |
| ------------ | --------------------------------: | ---------------------------------: | -----------------------------: |
| Yotpo        |               1,311 (1,281–1,496) |                  1,813 (799–1,849) |                      341 / 352 |
| Judge.me     |               1,265 (1,100–1,327) |                1,489 (1,308–1,546) |                      290 / 283 |
| Okendo       |               1,613 (1,146–2,088) |                1,571 (1,221–1,809) |                      278 / 294 |

Timing differences are inconclusive. Node 24.22.2 ran on a shared 12-core Apple M2 Max with one-minute load averages of 186–188. Peak RSS reached 258 MiB across the 100,001-row process. The script times Studio's local check including cooperative yields, excluding rendering, uploads and database work. Five observations cannot qualify tail latency. Column mapping runs once per file in the existing TypeScript reader. See the [parser comparison](csv-file-check.md) for the separate Rust experiment.
