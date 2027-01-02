# Benchmarks

Each number on this page has a label. **Measured** numbers come from a run on 1 January 2027 on a
shared Linux build machine with 8 CPUs (`nproc`), Node.js v24.22.3 and PostgreSQL 18. Other jobs
ran on the machine at the same time, with a one-minute load average between 5 and 9. **Reported**
numbers come from another document, which the row links. Rerun the command to check a number on
your own hardware.

| Number                                           | Value                                  | Label    | Command                                                          |
| ------------------------------------------------ | -------------------------------------- | -------- | ---------------------------------------------------------------- |
| Storefront script, gzip level 9                  | 24,504 bytes                           | Measured | `pnpm build:widgets --check`                                     |
| Storefront script, default gzip                  | 24,563 bytes                           | Measured | `pnpm build:widgets --check`                                     |
| Review forms chunk, gzip level 9                 | 13,258 bytes                           | Measured | `pnpm build:widgets --check`                                     |
| SQL statements per warm, unfiltered product page | 1                                      | Measured | `pnpm exec vitest run test/store/product-rating-summary.test.ts` |
| JPEG marker scan, 10 MiB mixed stream            | 35.3 ms Wasm, 50.3 ms scalar (medians) | Measured | `node tools/reviews-jpeg/benchmark.mjs 5`                        |
| Tables with `FORCE ROW LEVEL SECURITY`           | 104 of 105                             | Measured | See [the contract gate](#row-level-security-contract-gate)       |
| Root test suite                                  | 4,575 tests in 449 files               | Measured | `pnpm exec vitest list --json=<file>`                            |
| Studio test suite                                | 1,292 tests in 92 files                | Measured | `cd apps/admin && pnpm exec vitest list --json=<file>`           |
| Ratings comparison tool tests                    | 12 Rust tests                          | Counted  | `rg -c '#\[test\]' tools/reviews-ratings`                        |

## Storefront bundle size

The storefront script is `packages/reviews-widgets/dist/archway-reviews.js`. The theme app extension
ships a byte-identical copy at `extensions/theme-app-extension/assets/archway-reviews.js`.

```sh
pnpm build:widgets --check
```

`--check` builds in memory and writes nothing. It prints the raw and gzip size of every output and
fails when a committed output is stale. The last line reads:

```text
Storefront gzip bytes (default / level 9): 24563 / 24504
```

The build fails when either number reaches 25,000 bytes (`IIFE_GZIP_BUDGET` in
`packages/reviews-widgets/scripts/build.ts`). The review form, the media lightbox and the client
JSON-LD are in `archway-reviews-forms.js`, 13,258 bytes at gzip level 9. The script loads that
chunk on the first click that needs it, so a product page that only shows reviews does not download
it. The sizes are compressed transfer sizes. They do not include the API responses or the merchant's
theme.

## One SQL statement per warm, unfiltered product page

A warm, unfiltered product page, newest reviews first, is one call to the PostgreSQL function
`public.fetch_product_page_bundle`. It returns the page of reviews as JSON and the 1 to 5 star
histogram in one row. Migration `migrations/0026_product_rating_summary_and_single_rtt.sql` created
it, and later migrations replaced its body. `migrations/0072_oss_sms_source_and_bundle_mp4.sql`
holds the current definition, which also returns processed video MP4 URLs.

`productPageBundle` in `src/store/public.ts` is the one caller:

```ts
const { rows } = await db.query<{
  reviews: (Omit<PublicRowWithExtras, "submittedAt"> & { submittedAt: string })[];
  histogram: number[];
}>("select reviews, histogram from public.fetch_product_page_bundle($1, $2, $3, $4, $5, $6)", [
  tenantId,
  productId,
  page.after?.submittedAt ?? null,
  page.after?.id ?? null,
  page.limit,
  page.language ?? null,
]);
```

A filtered or re-sorted page uses other queries. The first read of a store also loads its widget
settings, so only warm reads are one statement.

The test `serves each warm hot read in one statement and one pool checkout` in
`test/store/product-rating-summary.test.ts` records every statement a warm product page sends
through a one-connection pool. It asserts exactly one statement and one pool checkout. It checks the
same for the product group rollup, shared group reviews and published Q&A.

```sh
pnpm exec vitest run test/store/product-rating-summary.test.ts -t "serves each warm hot read in one statement"
```

Measured: the test passed in 11.7 seconds, including startup of a throwaway PostgreSQL 18 server.
The test needs PostgreSQL binaries on the machine (`PG_BIN`) or `TEST_DATABASE_URL`.

To see the plan yourself, connect to a test database as the `reviews_app` role with a tenant that
has published reviews, and run:

```sql
explain (analyze, buffers)
select reviews, histogram
from public.fetch_product_page_bundle('<tenant uuid>', '<product id>', null, null, 11, null);
```

The function is PL/pgSQL, so `EXPLAIN` shows one function scan. Set
`auto_explain.log_nested_statements = on` to see the plans of the statements inside it.

## Rust and WebAssembly kernels

### JPEG marker scan

Uploaded JPEGs go through a sanitizer in TypeScript that parses segments, checks dimensions and
strips metadata. One step, finding the end of each entropy-coded segment, runs in a 517-byte
WebAssembly module built from `tools/reviews-jpeg/scan.rs`. The module is embedded in
`src/domain/jpeg-kernel.generated.ts`, so the API image needs no Rust toolchain. A runtime without
WebAssembly uses the scalar TypeScript loop. [tools/reviews-jpeg/README.md](../tools/reviews-jpeg/README.md)
explains the design.

```sh
node tools/reviews-jpeg/benchmark.mjs 5
```

The benchmark checks that all three engines produce the same output and checksums before it times
them. It then alternates the scalar TypeScript loop, a native byte search and the Wasm scan, and
prints per-call wall time, CPU time and peak memory as JSON.

Measured, one run of 5 rounds. Each cell is the median wall time per call, with the range in
parentheses.

| Input                             | Scalar TypeScript         | Native byte search        | Wasm                      |
| --------------------------------- | ------------------------- | ------------------------- | ------------------------- |
| 1 MiB, mixed segments, one part   | 4.91 ms (4.59 to 5.63)    | 4.00 ms (3.75 to 4.56)    | 3.42 ms (3.25 to 3.91)    |
| 1 MiB, dense markers, one part    | 6.75 ms (6.64 to 8.19)    | 11.07 ms (10.94 to 15.60) | 6.97 ms (5.57 to 12.70)   |
| 10 MiB, mixed segments, one part  | 50.32 ms (43.15 to 56.62) | 41.86 ms (40.25 to 45.81) | 35.28 ms (32.96 to 49.77) |
| 10 MiB, mixed segments, ten parts | 83.50 ms (62.38 to 97.78) | 70.66 ms (67.68 to 78.24) | 55.68 ms (51.48 to 68.57) |

On mixed streams the Wasm median is lower than the scalar median, but the ranges overlap because the
machine was busy. On dense marker streams there is no measurable difference. The proof line of the
run reports 2,730 Wasm calls entered and completed over 60,839,406 bytes, so the timed work ran. The
numbers cover the marker scan only. They exclude upload transfer, storage and the rest of the
sanitizer.

To rebuild the module you need Rust 1.95.0 with the `wasm32-unknown-unknown` target:
`node tools/reviews-jpeg/build.mjs`. Not run for this page: the machine has no Rust toolchain.

### Ratings comparison tool

`tools/reviews-ratings` is a native Rust command-line tool, not WebAssembly. It compares rating
export files during a migration and explains a difference in one product's star buckets.
[docs/rating-files.md](notes/rating-files.md) shows how to use it. CI runs its tests with:

```sh
cargo test --locked --manifest-path tools/reviews-ratings/Cargo.toml
```

Not run for this page: the machine has no `cargo`. The crate has 12 `#[test]` functions across
`src/` and `tests/`.

## Row level security contract gate

```sh
pnpm db:contracts:check
```

The gate reads the migrations, `migrations/schema.sql`, `scripts/grant-app-role.sql` and the
TypeScript store code without a database. It fails when a new table lacks `ENABLE` and
`FORCE ROW LEVEL SECURITY`, when a `SECURITY DEFINER` function does not pin its `search_path`, when
code writes the retired `app.tenant_id` setting, or when a migration numbered 0070 or later lacks
`SET LOCAL lock_timeout`. Measured: it printed `db contracts ok` in 1.1 seconds.

In `migrations/schema.sql`, 104 of 105 tables use `FORCE ROW LEVEL SECURITY`. The exception is the
`tenant` table, the registry of stores. Count them with:

```sh
node -e 'const s=require("fs").readFileSync("migrations/schema.sql","utf8");const t=[...s.matchAll(/^CREATE TABLE (?:public\.)?(\w+)/gm)].map(m=>m[1]);const f=new Set([...s.matchAll(/ALTER TABLE (?:ONLY )?(?:public\.)?(\w+) FORCE ROW LEVEL SECURITY/g)].map(m=>m[1]));console.log(t.length,f.size,t.filter(x=>!f.has(x)))'
```

## Test suite size

`vitest list` collects every test without running it, so parameterized tests count once per case.

```sh
pnpm exec vitest list --json=/tmp/root-tests.json
(cd apps/admin && pnpm exec vitest list --json=/tmp/studio-tests.json)
node -e 'for (const f of ["/tmp/root-tests.json","/tmp/studio-tests.json"]) { const j = require(f); console.log(f, j.length, new Set(j.map((t) => t.file)).size); }'
```

Measured: 4,575 root tests in 449 files, which include the widget package tests, and 1,292 Studio
tests in 92 files. That is 5,867 tests in total. The root list starts a throwaway PostgreSQL server
through `test/support/global-setup.ts`. A default `pnpm test` skips opt-in tests guarded by variables
such as `REVIEWS_LARGE_REHEARSAL=1`, so its pass count can differ from this list.

Not run for this page: the full `pnpm test` and `pnpm test:admin` suites. CI runs both on every pull
request.

## Other scripts

These scripts measure narrower paths. Each one prints its own environment with its results.

- `scripts/studio-size.ts` sums the gzip size of the JavaScript each Studio route loads.
- `scripts/loadtest.ts` (`pnpm loadtest`) runs a mixed-traffic soak, isolation, security and boot
  checks against a disposable PostgreSQL server. The [README](../README.md#benchmarks-and-load-test)
  describes its flags.
- `scripts/benchmark-csv.mjs`, `scripts/benchmark-csv-wasm.mjs` and
  `scripts/benchmark-csv-headings.mjs` time CSV parsing for imports.
- `scripts/fit-evidence-benchmark.ts` times the fit evidence extractor without PostgreSQL.

Reported: [docs/migration-rehearsal.md](migration-rehearsal.md) and
[docs/reviews-resumption.md](notes/reviews-resumption.md) record earlier import rehearsals of 100,001
synthetic reviews per vendor and inbox latency comparisons, each with its revision and machine.
