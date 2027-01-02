# Spanish shoe width evidence

Request Spanish with `language=es` on either read. The variant filter is optional.

```text
GET /v1/public/{publicKey}/products/{productId}/fit-evidence?language=es&variantId=azul
GET /v1/admin/ai/products/{productId}/fit-evidence?language=es&variantId=azul
```

The read-only MCP tool `reviews_fit_evidence` accepts `{"productId":"boots","language":"es","variantId":"azul"}`. It returns untrusted review text. Only the merchant product report can include recurring variants.

The response identifies the selected language. Omitting the parameter or choosing `en` keeps the English sample, which includes untagged rows. Spanish uses only reviews stored as `es`. The submission path normalizes regional tags such as `es-MX` to `es`. The query accepts only `en` and `es` and rejects repeated parameters. In Studio, open a product review and choose **Review language → Spanish** in the product fit panel. Press **Check published reviews**. Switching languages clears the evidence and keeps the selected variant. It sends no request until you check again or return to all variants. Product or store changes reset the panel to English. The panel ignores late results, rejects a response in a different language and marks each quoted excerpt with its original language for screen readers.

PostgreSQL applies language, tenant, publication, product, time and optional variant filters before selecting the newest 500 reviews in each consecutive 28-day period. Both periods share a snapshot. Reads bypass caches, so erasure removes the review from the next sample. With fewer than three current matched reviews the response suggests reading reviews. A change in share requires two complete periods with at least ten sampled reviews and three reviews mentioning width in each. Recurring narrow fit also requires three narrow mentions in each period. A missing comparison returns null. A reported zero indicates equal shares at the displayed precision. Update the service before Studio. Studio rejects unsupported numeric comparisons from older readers.

## What the rules can support

The matcher accepts a limited set of direct Spanish statements about footwear, toe pressure, the toe box and width. For example, “La puntera es estrecha. La horma es ancha.” yields two verbatim excerpts and one matched review. Counts include each direction at most once per review, independent of stars. Every sentence must pass the shared excerpt safety check. An unknown statement or retraction anywhere in the review withholds all signals.

A short remark about delivery, appearance, materials or first use can accompany a single direction. The entire remark must match a supported phrase. “Llegaron ayer. La puntera es estrecha.” cites only “La puntera es estrecha.” In a two-clause sentence like “Me gusta el color, pero la horma es ancha.” the citation is “la horma es ancha.”, preserving the original lower case and punctuation. When the review mixes such remarks with multiple width directions, the matcher withholds the entire review. It never selects just one side.

A compound statement can contribute more than one direction. For example, “La horma es ancha, pero la puntera es estrecha.” contributes one wide and one narrow mention from a single review. Both citations include the complete sentence. When reporting multiple directions, each clause on either side of a comma, semicolon, “y” or “pero” must describe fit. An explicit area can supply context when the shoe noun is omitted. “Puntera muy amplia” names the toe box. “Me quedan estrechas” alone is too vague. “De largo me quedan bien, pero de ancho me aprietan” contributes a single narrow observation with both clauses intact. An observation about length alone contributes no width evidence. An uncertain clause or later correction withholds all evidence, including earlier sentences.

A try-on with a named shoe can introduce a width claim in the same sentence. Explicit length statements such as “De largo me van bien” can accompany a width observation. A recognized length alone contributes no width evidence. For paired observations both directions can count, and each direction cites the original sentence. Do not infer that an unrecognized review agreed with the reported trend.

A reviewer can name the opposite shoe again or omit its noun. “La bota izquierda es estrecha y la bota derecha es ancha” and “El botín derecho es ancho pero el izquierdo es estrecho” each count once in both directions. A repeated side or a different object cannot supply the opposite shoe. “Las botas son anchas en el talón y estrechas en el antepié” also keeps both directions. “Me quedan anchos en el talón” alone still lacks a shoe or another explicit fit area. In English, “The toe box is roomy but the heel is narrow” retains both observations. The matcher distinguishes “the heel” in this context from a description of the buyer’s own heel.

The rules miss informal descriptions, some clauses that share a subject and untagged statements. They cannot reliably resolve sarcasm, every correction, mixed languages or incorrect language tags. No translation, general fit advice, automatic publication or new customer messaging is involved. Both commerce hosts were exercised locally with synthetic tenants. Live host acceptance, independent Spanish labeling and a licensed evaluation corpus remain open.

## Reproduction and measurements

Use the repository Node version and a disposable PostgreSQL 18 instance for the tests.

```sh
pnpm test --maxWorkers=1 test/domain/fit-spanish.test.ts test/service/fit-spanish.test.ts test/api/wave4-integration.test.ts
node scripts/fit-evidence-benchmark.ts
pnpm --dir apps/admin test --maxWorkers=1 test/fit-variants.test.tsx test/review-migration.test.tsx
node scripts/check-fit-variants.mjs
for run in 1 2 3 4 5; do node scripts/fit-spanish-benchmark.ts; done
```

The Studio browser check uses a local fixture and requires Chromium and `playwright-core` on the Node module path. It checks six screen and theme combinations. Each language gets a product read, variant read, variant refresh and return to the product. The times include keyboard input and browser automation. They do not estimate production latency. The `fonts` array records which fonts loaded. Use `--serve` with `?show=es` to inspect the Spanish result.

The previous English matcher run directly on the [44 development labels](../../test/support/fit-spanish-labels.ts) missed all 17 expected Spanish statements and accepted one English example. The Spanish matcher returned all 17 exact excerpts and abstained on the other 27. The unchanged English benchmark matched 51 of 51 labels and all 21 additional reviews. These fixtures describe development coverage. They do not estimate production accuracy.

The checks also cover direct remarks about the shoe last, the front of the shoe and regional terms such as “Los tenis son angostos.” Review-wide corrections can invalidate a statement that sounds conclusive by itself. For example, “La horma es estrecha. Perdón, me refería al modelo anterior.” contributes to the sampled count and contributes no fit signal. A comment about an unrelated topic has the same effect.

A separate reviewer wrote 70 synthetic examples before reading the matcher. At `4986bcc3`, it found 20 of 37 expected signals. After adding correction phrases, `51a3838a` found 29 of 37 and withheld all 12 retractions from an additional check. A second reviewer then found 11 unsupported claims among 12 new retractions. Both product and variant alerts fired on two periods containing only retractions and neutral comments.

Requiring direct fit statements throughout each review removed those alerts and all unsupported signals from both replay sets. Coverage fell to 24 of 37 expected signals on the original 70 examples and from 17 of 20 to 2 of 20 on the second reviewer's 36 examples. The second set deliberately includes mixed content. All 12 single affirmations were missed. Only one of four opposed pairs contained direct fit statements throughout, and the matcher retained both statements from that pair. All examples now serve as regression checks. Validation against new human labels remains open.

## Compound statement checks

The benchmark combines the 44 development labels with 26 new [compound examples](../../test/support/fit-spanish-labels.ts). To reproduce the baseline, run the updated benchmark and labels with the matcher from `1a6130a3` in an isolated checkout. The original matcher failed the benchmark assertion with 60 of 70 cases correct. It missed all 17 expected directions from ten compound reviews. The updated matcher recovered all 17 directions with exact quotes and withheld all 16 unsupported compound examples. This set differs from the independent 70 examples above. Neither set provides a production accuracy estimate.

The [service test](../../test/service/fit-spanish.test.ts) counts an opposing statement toward the three-report threshold in a ten-review period. Both public and merchant reads cite the same revision for both directions, then remove both after erasure. The test runs on local PostgreSQL for both host settings.

Three Node 24.22.2 runs on a shared Apple M2 Max measured 100 reports per size after ten warmups each. At 500 reviews per period, the medians across runs were 1.05 ms p50, 3.94 ms p95 and 5.64 ms p99 in memory. Across runs, p99 ranged from 2.22 to 17.34 ms. The median process CPU time for 100 reports including equality checks was 122 ms and the largest process peak was 95,968 KiB. The differing inputs and concurrent machine load preclude a speed comparison with the earlier measurements.

## Original measurements at `4986bcc3`

Five Node 24.22.2 processes on a shared Apple M2 Max each warmed up ten comparisons per size, then measured 100 merchant reports across two equally sized periods. Each report was checked for equality outside its timed call. The table gives medians across runs in milliseconds. CPU and elapsed totals include checks. Peak RSS is the largest process high-water mark in KiB at that size.

| Reviews per period |   p50 |   p95 |    p99 | CPU per 100 | Elapsed per 100 | Peak RSS |
| -----------------: | ----: | ----: | -----: | ----------: | --------------: | -------: |
|                 10 | 0.035 | 0.069 |  0.617 |      11.239 |           9.138 |    93152 |
|                100 | 0.170 | 0.778 |  3.705 |      34.586 |          35.432 |    95840 |
|                500 | 0.772 | 7.853 | 18.518 |      90.686 |         214.619 |    96000 |

The one-minute load average ranged from 25.2 to 30.6 on 12 logical CPUs. At 500 reviews per period, p99 varied from 4.49 to 32.23 ms. These timings cover in-memory classification and aggregation only. Database, network and concurrent tenant latency need separate qualification. The sample provides no evidence of an advantage from a Rust boundary.
