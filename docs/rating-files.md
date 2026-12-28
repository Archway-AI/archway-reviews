# Compare rating files before a switch

Use the Rust command for large offline comparisons on an operator machine with a verified release build. It reads local files and writes the report to standard output. It has no database role. The TypeScript command accepts the same inventory inputs. Keep TypeScript for comparisons already in memory and keep PostgreSQL authoritative.

1. Freeze the cutoff and record the store, host, source account, selection and time for every export. Store each receipt with its original file inside that store's access boundary. The files contain no tenant or cutoff proof. A mistaken combination can produce a plausible match.
2. Prepare a separate catalog of expected subjects for the selection. Derive it from the authorized inventory independently of both snapshots. Include groups, the store and products with zero reviews when those subjects belong to the selection. Do not silently replace missing observations with zero counts.
3. Export each side as nonempty JSON arrays of [five-bucket records](reviews-integration.md#compare-independent-ratings). Use exactly `scope`, `id` and `stars`. Scope is `product`, `group` or `store`. Use 1–128 ASCII letters, digits or characters from `_:./-` for the ID. The five nonnegative safe integer counts run from one star to five. Each scope and ID may appear only once per side. Partition by subject. Splitting the same subject across pages is an error.
4. Supply a nonempty inventory array containing only scope and ID per record. For example, this selection has two subjects.

```json
[
  { "scope": "store", "id": "site" },
  { "scope": "product", "id": "42" }
]
```

Build from the pinned lockfile. The following example has a single source file and two disjoint candidate files. Repeat `--source-part` or `--candidate-part` after the inventory as needed. Keep both inputs immutable while checking.

```sh
cargo build --release --locked --manifest-path tools/reviews-ratings/Cargo.toml
tools/reviews-ratings/target/release/reviews-ratings source.json first.json --inventory catalog.json --candidate-part second.json
```

For a host without the tool, use the repository's Node 24 command directly.

```sh
node scripts/reconcile-ratings.ts source.json first.json --inventory catalog.json --candidate-part second.json
```

Both commands reject duplicate field names in every input mode, even when the values agree or the name uses a JSON escape. This includes each row of every page. A pinned digest proves which bytes were read. It cannot settle conflicting values in those bytes. Regenerate ambiguous exports and obtain fresh approval before comparing them.

Both inventory commands accept up to 64 regular files per side, up to 64 inventory files, 64 MiB per side and another 64 MiB for inventory. Each side and the inventory may have up to 300,000 subjects. The native two-file mode keeps those bounds. The original TypeScript two-file mode retains its historical behavior without these caps. Neither two-file mode can detect a subject omitted on both sides. Do not retry a rejected export through a more permissive path.

| Exit | Action                                                                                                                                                                                                                 |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Require a complete, parseable report with `matched` true. Preserve it with the input receipts. Every supplied bucket agrees. Inventory mode also requires exact catalog coverage. Continue the other migration checks. |
| 1    | Keep the switch paused. Inspect one-sided subjects and candidate minus source for each star. Check `inventory.missingFromBoth` and `inventory.unexpected`. Reconcile the records before repeating.                     |
| 2    | Discard any incomplete report. Inspect file access, input shape, duplicate subjects, limits, arguments and output capacity. Regenerate complete inputs and run again.                                                  |

The report's `subjects` counts the observed union. The inventory count is independent. Matching totals cannot establish identity, disclosure, consent, grouping or media fidelity. Never change visibility to close a difference.

## Reproduce the engine decision

Run from the repository root with the release build and dependencies present. The benchmark uses generated local data. It launches fresh processes in alternating order, captures complete output and checks every byte and exit code against an independently constructed result. It excludes build and fixture creation time. It includes startup, parsing, comparison and report writing.

```sh
cargo test --release --locked --manifest-path tools/reviews-ratings/Cargo.toml
REVIEWS_TEST_NATIVE_RATINGS=1 pnpm test --maxWorkers=1 test/domain/rating-files.test.ts
python3 tools/reviews-ratings/benchmark.py --pairs 101
```

On 26 December 2026 the shared 12-core Apple M6 ran Node 24.24.0 and Rust 1.95.0 from `ff4546e7`. Each cell shows Node then Rust. Times are milliseconds. Memory is median peak RSS in MiB. Each case used 101 measured pairs after two warm-up pairs. Sparse changes affect one subject in 17. Dense changes affect every subject. Inventory adds a separate catalog and 11 candidate files to the sparse case.

| Subjects and case |   Elapsed p50 |           p95 |           p99 |       Maximum |       CPU p50 |     Peak RSS |
| ----------------- | ------------: | ------------: | ------------: | ------------: | ------------: | -----------: |
| 7 matching        |    85.8 / 5.4 |  122.8 / 10.0 |  156.7 / 12.7 |  164.7 / 24.8 |    70.8 / 2.3 |   68.9 / 1.7 |
| 10,000 sparse     |  115.9 / 19.7 |  154.9 / 30.2 |  166.6 / 33.6 |  166.9 / 34.4 |   99.5 / 14.9 |   90.7 / 7.9 |
| 10,000 dense      |  161.7 / 32.7 |  194.1 / 43.2 |  225.0 / 54.8 |  276.1 / 72.0 |  132.6 / 23.4 |   98.2 / 7.9 |
| 100,001 matching  | 330.6 / 181.8 | 439.6 / 252.4 | 464.5 / 280.5 | 484.3 / 300.1 | 277.9 / 145.7 | 229.6 / 43.8 |
| 100,001 sparse    | 295.6 / 175.3 | 395.9 / 228.8 | 423.3 / 287.1 | 464.0 / 913.9 | 280.0 / 147.2 | 234.4 / 43.8 |
| 100,001 inventory | 315.3 / 205.0 | 400.6 / 267.9 | 465.7 / 306.1 | 490.5 / 322.3 | 395.3 / 189.5 | 268.5 / 49.8 |

All 1,236 invocations including warm-ups matched the expected results. Rust finished first in 598 of 606 measured pairs. One sparse run took 914 ms. Sampled one-minute host load ranged from 17 to 40. With only 101 observations p99 is the second-slowest observation. Recheck on the target machine before setting a deadline. These measurements cover standalone commands only. The [earlier child process experiment](migration-rehearsal.md) found an extra encoding and process startup cost for data already in Node.

## Bind the files to an approved migration

Two stores can have the same rating buckets. The original two-file check cannot detect a subject absent from both sides. An inventory adds coverage. A receipt additionally checks the exact ordered bytes for the approved migration, including the inventory. Use both checks for a switch.

The operator who collects the exports records the approved host, tenant, installation generation, shop key, vendor account, cutoff and ordered list of SHA-256 digests. Retain that JSON inside the tenant boundary. Use a separately supplied SHA-256 digest of the exact receipt bytes from the approved migration record. Include the final newline if present. The operator running the comparison must not derive the approval digest from the candidate files. A digest commits to the reviewed inputs. It cannot prove origin, entitlement, cutoff or approval on its own.

| Field                             | Required value                                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `schema`                          | `archway.reviews.rating-files.v1`                                                                        |
| `tenantId`, `lifecycleGeneration` | Tenant UUID and generation as decimal text from `1` through `9223372036854775807` without leading zeroes |
| `host`, `vendor`                  | `shopify` or `commerce` and `yotpo`, `judgeme` or `okendo`                                               |
| `store`, `account`                | Exact shop key and vendor account key using the same characters and length as subject IDs                |
| `cutoffUnixMs`                    | Shared cutoff in milliseconds since the Unix epoch, a positive safe integer                              |
| `inventory`                       | One lowercase SHA-256 hex digest                                                                         |
| `source`, `candidate`             | Arrays of lowercase SHA-256 hex digests, one per file in command order on each side                      |

Keep the receipt at or below 16 KiB of UTF-8 without a byte order mark. Include each field exactly once. An escaped spelling of a field name counts as the same name. The receipt contains no paths. Supply the initial file of each side first, then the inventory and receipt, then additional parts. This example uses two candidate parts.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json first.json --inventory catalog.json --receipt reviewed.json "$APPROVED_RECEIPT_SHA256" --candidate-part second.json
```

The same arguments work after `node scripts/reconcile-ratings.ts`. Require the exact approved digest in `receiptSha256` on the completed report. A mismatched or incomplete receipt, a changed file, or a different part order exits 2 without comparison output. A correctly bound report with rating differences exits 1. Treat both outcomes as a hold. Never remove the receipt flag to obtain a pass. The report includes subject keys, so retain it privately.

Run `python3 tools/reviews-ratings/benchmark.py --receipts --pairs 101` for five synthetic bound comparisons covering agreement, sparse changes and dense changes. The harness constructs expected results separately and times all file reads, verification and report output. Use `--baseline-native /path/to/previous/reviews-ratings` to compare a trusted older build sharing the same command format. Earlier builds without receipt support can run the original six unbound cases only.

## Reconcile paginated inventories

If the approved catalog spans pages, pass its first page after `--inventory` and each remaining page after `--inventory-part`. Every page is a nonempty JSON array. A subject may appear only once across all catalog pages, including subjects absent from both snapshots. The whole catalog shares the 64 MiB and 300,000-subject cap.

Use receipt schema `archway.reviews.rating-files.v2` for a list of one to 64 inventory digests in page order. All other fields, approval process and size limits remain as in v1 above. A v1 receipt requires a single digest string. A v2 receipt requires an array. Neither form silently upgrades the other.

Both commands check the source, candidate and inventory page counts before opening any export. A missing or extra page relative to the approved receipt exits 2 without a report. Matching counts still require every file to pass its digest, size and content checks.

Run `python3 -B tools/reviews-ratings/benchmark.py --part-counts --pairs 21` for a complete 100,001-subject input, an omitted candidate page and an omitted inventory page. The receipt stays unchanged. The harness checks the exit code and exact standard output. The complete comparison has known differences and exits 1. Both incomplete comparisons exit 2 with empty standard output. The input byte count covers the files named on the command line, including the receipt. To compare against an earlier trusted release, supply either `--baseline-native /path/to/reviews-ratings` for Rust or `--baseline-node /path/to/previous/scripts/reconcile-ratings.ts` for Node. Keep the earlier script in its clean checkout with matching dependencies.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json first.json --inventory catalog1.json --receipt reviewed.json "$APPROVED_RECEIPT_SHA256" --inventory-part catalog2.json --candidate-part second.json
python3 tools/reviews-ratings/benchmark.py --paged --pairs 21
```

The benchmark checks exact output and exit status against an independent result for 100,001 subjects, including a separate entirely disjoint catalog, and 300,000 subjects. Use the same CLI arguments with Node for operators without a native build. Keep the approved files immutable and never bypass a rejection with another command.

## Compare all 64 pages of each input

Run `python3 tools/reviews-ratings/benchmark.py --full-pages --pairs 21` after building the release executable. Each input has 100,001 subjects in 64 files. Product and group IDs fill the 128-byte limit. The inventory, candidate and source use different page orders. An independent answer requires eleven five-star bucket changes and exit 1. Each process must reproduce the entire report.

The six receipts change only vendor and host labels over the same fixture. They cover the file-count limit. They do not reproduce vendor export formats or exercise the 64 MiB cap. Two warm-up pairs per label precede the timed runs. Use at least 100 pairs per label when reporting per-label p99.

The initial trial on a shared Apple M6 on December 26, 2026 used the release binary from `55eded2f` with Node 24.24.0. Across 126 timed pairs with identical subjects, Node and Rust took 436.44 and 257.72 ms at p50, 508.41 and 305.89 ms at p95, and 529.74 and 329.97 ms at p99. Median peak RSS was 293.67 and 36.28 MiB. These are pooled nearest ranks from fresh local processes. They include reading and writing files. They exclude generating the fixtures and building the executable.

## Check the native result independently

Run `cargo test --locked --release --manifest-path tools/reviews-ratings/Cargo.toml`. The [executable test](../tools/reviews-ratings/tests/partitions.rs) places the same ID in product, group and store scopes. Seven nonempty subsets on each of three sides give 343 combinations. It reverses candidate page order, checks the observed union and missing and unexpected subjects, and changes all five store buckets without changing the total or mean. Every run checks the exit status and the complete parsed report. This test exercises unpinned pages. The differential CLI tests cover receipt validation.

## Catalog memory and page order

At `76c43a87` the Rust reader records catalog membership on the observed subjects. For the same 100,001-subject sparse comparison against Rust at `277b583d`, the revised command used 32.4 MiB median peak RSS instead of 37.9 MiB. It finished first in 81 of 101 pairs. Its median time fell from 123.9 to 121.3 ms. This comparison uses the original single catalog format. The earlier command cannot check a paged receipt.

On the shared 12-core Apple M6 on December 26, 2026, all 568 measured pairs against Node produced the expected reports and exit codes. Rust finished first in each pair. The table shows Node 24.24.0 then Rust 1.95.0. Each pair includes process startup. Node also loaded the local network guard. Each case excludes two warm-up pairs. Report p99 only for the 101-pair cases. A sparse case changes one subject in 17.

| Subjects | Receipt          | Pairs |     Median ms |        p95 ms |        p99 ms | Median CPU ms | Median peak MiB |
| -------: | ---------------- | ----: | ------------: | ------------: | ------------: | ------------: | --------------: |
|  100,001 | Single, sparse   |   101 | 220.3 / 111.0 | 237.6 / 121.3 | 246.4 / 123.9 | 307.3 / 109.5 |    293.6 / 32.4 |
|  100,001 | Single, matching |   101 | 205.8 / 105.4 | 238.2 / 128.0 | 258.6 / 134.5 | 286.1 / 104.4 |    287.0 / 32.3 |
|  100,001 | Paged, sparse    |    21 | 232.9 / 116.9 | 253.0 / 130.6 |             — | 325.0 / 113.6 |    246.5 / 32.4 |
|  100,001 | Paged, disjoint  |    21 | 315.6 / 151.5 | 337.9 / 164.7 |             — | 432.4 / 147.3 |    303.0 / 44.0 |
|  300,000 | Paged, sparse    |    21 | 703.0 / 414.3 | 820.6 / 444.0 |             — | 944.4 / 407.5 |   578.7 / 111.4 |

For unpinned inputs without a separate catalog the native revision showed no consistent gain. The sparse 100,001-subject median moved from 58.7 to 59.2 ms in 21 pairs with equal peak memory. On the 10,000-subject dense pinned case the native median fell from 14.3 to 13.9 ms, while p99 rose from 18.5 to 27.1 ms. Keep the native command for offline reconciliation of exported files. Keep online calculations in process and let PostgreSQL own transactional counts. These paired trials cannot predict hosted request latency.

## Earlier pinned file measurements

On 26 December 2026 the shared 12-core Apple M6 ran the release build at `a9671e6c` with Rust 1.95.0 and Node 24.24.0. Each pair ran both commands in alternating order. The table shows Node followed by Rust. CPU is median process CPU time. RSS is the median process peak. Elapsed times include startup, reading, digest checks, comparison and writing the complete report. Node also loaded the local network guard. These synthetic inputs do not measure live imports, network costs or PostgreSQL.

| Subjects | Changed subjects |        p50 ms |        p95 ms |        p99 ms |        CPU ms |      RSS MiB |
| -------: | ---------------: | ------------: | ------------: | ------------: | ------------: | -----------: |
|        7 |                1 |    64.1 / 2.7 |    79.5 / 5.9 |    86.9 / 6.4 |    86.3 / 1.7 |   81.5 / 1.8 |
|   10,000 |              589 |   90.7 / 17.1 |  134.0 / 26.0 |  185.4 / 29.7 |  134.0 / 15.2 |  101.8 / 6.9 |
|   10,000 |           10,000 |   69.8 / 14.5 |   89.9 / 19.8 |   99.9 / 21.8 |  101.9 / 13.3 |  107.2 / 6.9 |
|  100,001 |            5,883 | 258.7 / 135.4 | 336.9 / 199.7 | 362.8 / 215.2 | 349.0 / 132.1 | 297.5 / 37.9 |
|  100,001 |                0 | 220.6 / 117.6 | 243.8 / 138.4 | 251.8 / 142.8 | 294.9 / 113.2 | 291.4 / 37.8 |

The benchmark checked 1,030 exit codes and reports against independently generated answers, including two warm-up pairs per case. Rust finished first in all 505 measured pairs. With 101 observations per engine and case, nearest-rank p99 is the second slowest observation. Shared load varied across cases. Compare engines within a case.

A separate 21-pair comparison against Rust at `895d466b` covered six unpinned cases. With 100,001 subjects and a separate inventory, median time fell from 109.4 to 69.9 ms and median peak RSS from 49.5 to 37.9 MiB. The revised reader borrows fields from bounded files and keeps source counts and candidate differences in one table. The maximum benefit depends on how much of the result must be serialized. Keep the in-process TypeScript path for data already loaded by the application.

## Reject ambiguous pages in a single Rust pass

On 26 December 2026 the previous command at `1a6130a3` accepted two different star arrays in a single approved row when the last array matched. The [regression](../test/domain/rating-files.test.ts) pins the ambiguous file itself and requires exit 2 with no report. The Rust reader at `7fb33b62` decodes each field once and refuses repeats. Node also checks the count of fields in the original JSON against the required flat schema. Use the corrected Node command as the fallback if the native binary is unavailable. Keep a rejection blocked across both commands.

The Mini ran the same release benchmark against the two Rust builds, with Rust 1.95.0, 12 Apple M6 cores available, alternating order, two warm-ups and 21 timed pairs per case. Each process read local files, checked pins and wrote a complete byte-checked report. The six long-ID receipt scopes reuse synthetic subjects. Across their 126 pairs the median fell from 201.69 to 174.34 ms, p95 from 237.37 to 210.53 ms and p99 from 246.53 to 216.10 ms. Median CPU fell from 199.04 to 169.97 ms. Median peak RSS remained near 36 MiB. The new reader won 125 pairs. At seven subjects the median increased from 2.28 to 2.32 ms. The paged 300,000-subject median fell from 389.72 to 302.07 ms. These are shared-machine observations, excluding export collection, database work and approval time.

Build both releases with the locked manifests. Run the following from the corrected checkout with `PREVIOUS` pointing to the trusted earlier binary.

```sh
python3 tools/reviews-ratings/benchmark.py --receipts --pairs 21 --baseline-native "$PREVIOUS"
python3 tools/reviews-ratings/benchmark.py --full-pages --pairs 21 --baseline-native "$PREVIOUS"
python3 tools/reviews-ratings/benchmark.py --paged --pairs 21 --baseline-native "$PREVIOUS"
```

### Exact integer follow-up

The measurements at `7fb33b62` predate exact decimal validation. At `619d5242`, both file readers reject nonintegral JSON numbers before a floating-point conversion can hide a fraction. This includes underflow to zero, a rounded large star count and a fractional cutoff timestamp. Integer equivalents such as `1.0`, `10e-1` and negative zero still work for counts. The cutoff must be positive. Rust borrows each numeric token for this check. Use the checked reader for all new comparisons and rerun earlier results if a file contains unusual number forms. Work from the approved bytes before any conversion to JavaScript values.

At `619d5242`, the exact Rust reader finished first in all 126 pairs against the corrected Node 24.24.0 reader. On the same Mini, the six `--full-pages --pairs 21` cases pooled to 181.66 / 214.49 / 253.94 ms p50 / p95 / p99 for Rust and 359.78 / 400.44 / 406.80 ms for Node. Median CPU was 177.03 versus 478.81 ms and median peak RSS was 35.98 versus 291.16 MiB. The binary SHA-256 was `27c0779eda2e5d85f0a2b6e9c416e3b434a9e85643e14beb98a015e33efcd0f9`. These are offline process measurements. Both commands had to return the complete expected differences, including the approved receipt digest.

## Count discrepancies without exporting identifiers

For initial triage with the Rust tool, put `--summary` immediately after the approved digest. Keep the part flags in the same order. The command still verifies the complete inventory and all receipt pins. It skips building and sorting the detailed discrepancy list.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json first.json --inventory catalog.json --receipt reviewed.json "$APPROVED_RECEIPT_SHA256" --summary --candidate-part second.json
```

Check the schema `archway.reviews.rating-summary.v1`, the approved `receiptSha256`, the exit code and `matched`. Keep the result private. The digest can link it to a migration. A failure to read or verify the complete export is still exit 2. A discrepancy is still exit 1. To investigate, open a few [private examples](#find-examples-before-exporting-a-full-report) or run the detailed comparison on the same approved files. A summary grants no authority to switch stores.

- `subjects` counts the observed union. `inventorySubjects` counts the separate catalog. `missingFromBoth` and `unexpected` count coverage gaps.
- `missingInCandidate` and `onlyInCandidate` count one-sided subjects. A one-sided subject outside the catalog also counts as unexpected.
- `ratingDelta` counts subjects present on both sides with at least one changed bucket. Each entry in `changedSubjectsByStar` counts those subjects whose corresponding bucket changed. The array runs from one to five stars. Opposite changes count twice. A subject can affect several buckets, so never sum these numbers to count subjects.

Run `python3 tools/reviews-ratings/benchmark.py --summaries --pairs 21` with a release build. It checks the full and summary bytes against generated expectations, alternates run order, and measures elapsed time, CPU, peak RSS and output size separately. A clean comparison can produce a shorter full report. The summary is most useful for widespread differences or when a report should omit subject keys.

## Check independently collected star counts

The source export and imported review file can agree on the same incorrect distribution. Collect a separate five-bucket distribution for every subject in the approved selection at the same cutoff. Include explicit zero rows. Keep the evidence for how those counts were collected. Recomputing them from the export cannot establish independence.

Prepare two separately approved [receipts](#bind-the-files-to-an-approved-migration). The first compares the export to the imported snapshot. The second uses the independent count pages as its source and the **exact export pages** from the first receipt as its candidate. The second receipt must repeat the same ordered inventory digests, tenant, installation generation, host, shop, vendor, account and cutoff. A one-page inventory can use v1 or v2. Both receipts need the same selection. If only product counts are available, use a complete product-only comparison and record which store and group checks are still outstanding.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json imported.json \
  --inventory catalog.json --receipt import.json "$IMPORT_RECEIPT_SHA256" \
  --control independent.json counts.json "$COUNTS_RECEIPT_SHA256"
```

Put `--control` immediately after the first digest. Append any extra pages with `--source-part`, `--candidate-part`, `--inventory-part` and `--control-part` in their respective receipt orders. Pass each export page once. Each stream has its own limits of 64 pages, 64 MiB and 300,000 subjects. Use a single reporting option per invocation. Keep all files, approvals and reports private to the tenant.

Require a complete `archway.reviews.rating-control.v1` report, both approved receipt digests and exit status 0. Inspect **top-level** `matched`. The nested `summary` is the original import comparison and can match even when the independent check fails. The second digest is `control.receiptSha256`.

- `control.subjects` counts the separately supplied subjects. `missingFromControl` counts export keys missing from those counts. `onlyInControl` counts keys missing from the export.
- `ratingDelta` counts shared subjects with any differing bucket. `changedSubjectsByStar` counts affected subjects separately for stars one through five. Opposite movements on two products cannot cancel.
- `control.matchesSource` requires exactly the same keys and buckets as the source export. The outer result also requires a matching imported snapshot and complete catalog coverage.

Exit 1 means a discrepancy. Exit 2 means no usable comparison. Keep the migration on hold in either case. To investigate, use the existing private triage report on the mismatched pair, using the corresponding approved receipt and pages. The control report exposes no subject keys. `independenceVerified` is always false. File agreement alone cannot verify the origin or completeness of the count data or authorize a switch. Older builds can run the two pinned comparisons separately.

### Measured cost of the control check

Build the Rust CLI in release mode, then run `python3 -B tools/reviews-ratings/benchmark_control.py --pairs 101`. The benchmark generates matching source, import and inventory files. It independently calculates the expected answers in Python. Every invocation must return the exact expected JSON and exit code. The second receipt covers matching counts, two products with offsetting differences or a completely separate key set. The two comparisons read six streams in total. The combined run reads four and starts one process.

For these fixtures the catalog exactly matches the source. On other inputs, a separate comparison using the second receipt also checks the catalog, while `control.matchesSource` only checks agreement with the export. Always require both comparisons to pass when using the separate commands.

The Mac mini ran `78429700` with two warmup pairs and 101 measured pairs per case, alternating order. Each line below covers 100,001 subjects. Time includes process launch and output. Sequential CPU is summed, and sequential peak memory is the larger process peak.

| Counts                            | Two runs p50 / p95 / p99 in ms | Combined p50 / p95 / p99 in ms | Median CPU in ms, two / combined | Median peak RSS in KiB, two / combined |
| --------------------------------- | ------------------------------ | ------------------------------ | -------------------------------- | -------------------------------------- |
| Match                             | 118.83 / 130.29 / 142.92       | 81.23 / 87.63 / 93.72          | 116.36 / 79.90                   | 23,344 / 23,344                        |
| Opposing errors, 64 control pages | 127.74 / 139.01 / 144.82       | 85.22 / 95.08 / 98.55          | 125.16 / 83.85                   | 31,056 / 23,392                        |
| Disjoint keys                     | 125.71 / 130.98 / 133.35       | 83.38 / 88.47 / 98.80          | 123.04 / 82.09                   | 52,368 / 32,832                        |

One run finished first in all 303 large pairs. Its report grew by 73 to 78 bytes relative to the two summaries together. Extra keys require duplicate tracking until the control stream finishes. The benchmark uses synthetic local files on a shared machine. It cannot predict remote storage time or merchant import throughput.

## Check Okendo product IDs

An earlier import may have kept `shopify-0042` while a later import used `0042`. Two snapshots can agree on every rating and still split a product across those keys. Run this separate check with the same approved Okendo receipt, inventory and page order used for the comparison.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json candidate.json \
  --inventory catalog.json --receipt reviewed.json "$APPROVED_RECEIPT_SHA256" \
  --okendo-aliases
```

Place the flag immediately after the receipt digest and before any additional page flags. Run other modes separately. Keep the report inside the store's access boundary because it includes product IDs. `--summary` omits identifiers and checks ordinary rating differences only. It can return exit 0 on a split product and cannot clear an alias hold.

Read the outer `matched` field of `archway.reviews.rating-okendo-aliases.v1` and verify `summary.receiptSha256` against the approved digest. The nested summary still compares each key separately. The outer result also requires zero pairs.

- `pairs` counts distinct pairs across the source, candidate and inventory, including inventory-only products and products with no ratings. Only the exact product prefix `shopify-` and one to twenty ASCII digits qualify. Leading zeros matter. Groups, stores and IDs such as `42` paired with `shopify-0042` do not count.
- `examples` lists at most eight pairs in byte order of the digit strings. Each spelling has its own `subject` and flags for presence in `source`, `candidate` and `inventory`. A missing flag value in the JSON makes the report incomplete. A value of `false` means the key was absent from that input.
- Exit 1 holds the comparison even when a pair has identical ratings. Check both keys against the authorized catalog and original import records. For example, rerun the same command with `--explain-batch 'product/0042,product/shopify-0042'` in place of the alias flag. If there are more than eight pairs, inspect the complete inputs for the remainder. Require an explicit mapping decision for each ambiguity. Never combine counts or change publication to obtain a match.
- Exit 2 gives no usable result. Check input access, the vendor, pins, ordered pages and output destination. An older binary cannot perform this check. Keep it on hold until a verified build can repeat it.

Exit 0 covers these files and this spelling rule only. Confirm the store's mapping decisions independently before continuing a migration. The command writes no catalog or review data.

### Cost of checking Okendo product IDs

After building the release binary, run `python3 -B tools/reviews-ratings/benchmark_aliases.py --host both --pairs 101`. This creates synthetic single-page Okendo receipts for both host labels. Each case has two warm-ups and 101 measured pairs. The first workflow alternates. The benchmark checks full report bytes and exit codes against a Python reference, including a bad receipt pin and a substituted file. No live host or database participates.

The separate workflow runs the native summary and then a Node projection that reopens the receipt and all three files, checks digests and reports the pairs. The integrated command reuses the existing observed keys and sorted inventory-only keys. Measurements include process startup, file reads and output. A separate workflow adds both process times and uses the larger peak RSS. The comparison measures the avoided second pass.

On an Apple silicon Mac with Node v24.24.0 and Rust 1.95.0, the integrated check finished first in 1,414 of 1,414 measured pairs with 100,001 subjects. Median wall time fell 65.07–72.60%, median CPU time fell 69.09–75.33% and median peak RSS fell 89.20–90.11% across the cases. Against an ordinary summary without alias detection, the median paired cost of the extra check was 1.41–5.89 ms. At seven subjects the integrated check finished first in 1,414 of 1,414 pairs, where process startup contributes heavily.

Each row below covers 100,001 subjects including catalog-only entries. Time columns give p50, p95 and p99 in milliseconds. CPU and RSS columns give medians for separate and integrated workflows in that order. The final column counts bytes in the integrated report.

| Host     | Case           | ID pairs |              Separate ms |          Integrated ms |         CPU ms |       Peak MiB | Bytes |
| -------- | -------------- | -------: | -----------------------: | ---------------------: | -------------: | -------------: | ----: |
| shopify  | no-pairs       |        0 | 158.97 / 191.92 / 221.65 |  54.71 / 67.99 / 73.09 | 173.71 / 53.47 | 166.72 / 18.00 |   553 |
| shopify  | sparse         |       10 | 161.87 / 193.24 / 201.68 |  55.41 / 71.50 / 75.83 | 179.21 / 54.13 | 170.22 / 18.00 |  2953 |
| shopify  | dense          |    50000 | 160.63 / 246.81 / 262.33 | 56.11 / 95.42 / 107.11 | 176.63 / 54.60 | 169.55 / 17.69 |  2958 |
| shopify  | inventory-only |    50000 |  87.24 / 110.25 / 116.28 |  23.91 / 30.18 / 34.70 |  90.65 / 22.37 |   92.72 / 9.19 |  2991 |
| shopify  | equal-zero     |        9 | 162.42 / 171.45 / 178.01 |  54.95 / 59.20 / 62.52 | 179.16 / 53.59 | 170.20 / 18.00 |  2948 |
| shopify  | mixed          |        9 | 162.86 / 173.54 / 178.56 |  55.42 / 62.44 / 66.14 | 178.96 / 53.96 | 170.16 / 18.00 |  2969 |
| shopify  | mismatch       |        0 | 163.46 / 185.58 / 189.84 |  56.26 / 64.17 / 67.98 | 177.69 / 54.75 | 166.72 / 18.00 |   555 |
| commerce | no-pairs       |        0 | 159.69 / 192.29 / 243.45 |  54.22 / 67.33 / 80.94 | 176.81 / 52.85 | 166.80 / 18.00 |   553 |
| commerce | sparse         |       10 | 169.37 / 178.73 / 184.12 |  57.30 / 62.43 / 64.50 | 188.39 / 55.93 | 170.25 / 18.00 |  2953 |
| commerce | dense          |    50000 | 152.20 / 163.31 / 172.90 |  49.94 / 58.57 / 59.77 | 168.00 / 48.68 | 169.58 / 17.69 |  2958 |
| commerce | inventory-only |    50000 |    66.89 / 68.60 / 69.60 |  19.73 / 20.05 / 20.11 |  69.79 / 18.66 |   92.94 / 9.19 |  2991 |
| commerce | equal-zero     |        9 | 152.52 / 159.03 / 165.56 |  50.30 / 53.05 / 54.67 | 167.07 / 49.01 | 170.19 / 18.00 |  2948 |
| commerce | mixed          |        9 | 161.53 / 165.66 / 168.56 |  55.28 / 57.35 / 58.49 | 177.96 / 53.99 | 170.22 / 18.00 |  2969 |
| commerce | mismatch       |        0 | 160.82 / 165.89 / 167.09 |  55.04 / 57.54 / 63.04 | 175.29 / 53.86 | 166.75 / 18.00 |   555 |

The inventory-only case has one shared rating row and 50,000 pairs found only in the catalog. The dense case includes all pairs in each file. The mismatch case has a rating difference and no pairs. The two hold reasons remain independent. Report size stays bounded by eight examples. Repeat the measurements for local hardware, larger inventories and multi-page exports before setting operational limits.

## Find products with few reviews

After reconciling the selection, an operator can count products below a chosen review count. This offline check uses the approved cutoff and catalog. Include an explicit five-zero row on each side for each product that truly has no reviews. Omitting it creates a discrepancy. Keep the results private.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json candidate.json \
  --inventory catalog.json --receipt reviewed.json "$APPROVED_RECEIPT_SHA256" \
  --coverage-below 10
```

Place this option immediately after the receipt digest, before any additional page flags. Choose a positive decimal integer from 1 through 9007199254740991 without a sign or leading zeros. The example counts products with zero through nine reviews. The threshold is a reporting choice. It has no effect on collection, publication, ranking or messaging.

Check the schema `archway.reviews.rating-coverage.v1`, the [summary](#count-discrepancies-without-exporting-identifiers) including its `receiptSha256`, and the exit status.

- On exit 0, require `summary.matched` to be true. The `coverage` object gives the threshold (`below`), the product denominator (`products`), products with zero reviews (`zero`) and the count strictly below the threshold (`belowThreshold`, including zero). All five star buckets contribute equally. Store and group rows must reconcile but never count as products.
- Up to eight `examples` show the smallest totals, breaking ties by exact ASCII subject key. Each exposes a product key and count. A catalog with no product rows has a denominator of zero. Check the selection before interpreting that result.
- On exit 1, any discrepancy withholds the entire product result (`coverage` is null). This includes a group disagreement or a catalog subject missing from both snapshots. Exit 2 indicates invalid input or an output error. Discard partial output. Keep the migration on hold in either case.

This report describes only the supplied inventory and review visibility rules at the cutoff. It cannot establish current catalog completeness or explain why a product has few reviews.

Run `python3 -B tools/reviews-ratings/benchmark_coverage.py --pairs 101` after building the release binary. The harness checks report bytes and exit codes against a separate Python calculation. It alternates the combined Rust pass with a native summary followed on success by a separate Node count over the same generated, pinned source. The comparison includes both process launches and a second file read for that alternative. The summary alone measures the cost of the original reconciliation. Peak memory for sequential processes uses the larger peak.

## Find examples before exporting a full report

Use `--summary` to keep identifiers out of the result. If the comparison is on hold and you need keys to investigate, run the Rust binary with `--triage` in a private workspace. Use the same inventory, receipt, approved digest and exact page sequence.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json first.json \
  --inventory catalog.json --receipt reviewed.json "$APPROVED_RECEIPT_SHA256" \
  --triage --candidate-part second.json
```

Look for `archway.reviews.rating-triage.v1` and verify `summary.receiptSha256`. The nested `summary` matches the identifier-free command. Exit 0 means the inputs match. Exit 1 holds the comparison for differences. Exit 2 means the command failed. Discard output on failure. Keep identifiers out of shared logs and tickets.

Each array in `examples` contains the first eight keys in the full report’s lexicographic order, or all keys when fewer exist. Selection ignores the size and direction of rating changes.

| Array                | Where to look                                                        |
| -------------------- | -------------------------------------------------------------------- |
| `missingFromBoth`    | Inventory subjects absent from both snapshots                        |
| `unexpected`         | Observed subjects outside the inventory, including identical ratings |
| `missingInCandidate` | Source subjects missing from the candidate                           |
| `onlyInCandidate`    | Candidate subjects missing from the source                           |
| `ratingDelta`        | Shared subjects whose star counts differ                             |

A key can be unexpected and have a rating difference. Remove duplicate keys before [batch lookup](#explain-a-group-of-discrepancies-in-one-pass). Use [one lookup](#explain-one-rating-difference) for a single key. The examples are deterministic and can favor early IDs. Use the full report to account for every discrepancy. Only the complete approved inputs determine the comparison result. No command authorizes a store switch.

After building the release binary, run `python3 -B tools/reviews-ratings/benchmark.py --triage --count 100001 --pairs 21`. The benchmark verifies each command’s output and status before comparing wall time, CPU, peak RSS and output size. In each case, `inputSubjects` counts one snapshot and `observedSubjects` counts the union. The union grows when one side replaces keys. Use at least 100 measured rounds for p99. For rollback, use `--summary` or the full report from the last verified binary with the original inputs.

## Explain one rating difference

Use the Rust release for a private investigation when you know the subject. Keep the exact approved inventory, receipt, digest and ordered page list from the full comparison. Place `--explain` immediately after the digest. Use the scope, a slash and the exact ID, including any slashes inside it. The Node command supports the original full report. Neither a full report nor an explanation changes a review.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json first.json \
  --inventory catalog.json --receipt receipt.json "$APPROVED_SHA256" \
  --explain group/g/42 --candidate-part second.json
```

The `archway.reviews.rating-explanation.v1` report includes the approved receipt digest and just the requested subject. Keep it inside the store's access boundary. The command still verifies every file and every subject. **`matched` and the exit status apply to the entire comparison.** An equal subject can coexist with exit 1 if it falls outside the inventory or another subject differs. Use the full report for the remaining differences. An ID absent from all three inputs, an invalid final page or a changed receipt fails with exit 2 and no usable report. The summary and explanation options are mutually exclusive.

Read the report in this order.

1. Locate `inventory`, `source` and `candidate` by one-based page and row within each ordered input. A null position means the subject is absent from that input. A missing inventory entry means an unexpected observed subject. Check store, catalog and cutoff before changing mappings.
2. Read `reason` for the two snapshots. A missing side has no count. `missing_from_both` identifies an inventory gap. A present row with five zeros represents an explicit empty distribution. `equal` refers only to equal observed buckets.
3. For `rating_delta`, read `byStar` as candidate minus source in one-to-five order. A negative value is a decrease. The array is null if either observation is absent. `reviews` and `weightedSum` are exact decimal strings because totals can exceed the safe integer range of a JavaScript number. The mean is the weighted sum divided by the count when the count is positive.
4. For example, changing `[1,0,0,0,1]` to `[0,1,0,1,0]` leaves two reviews and a mean of three. The delta `[-1,1,0,1,-1]` still requires investigation. For a group, check each member's own scope, shared reviews, membership dates and publication state. These files cannot tell which review or upstream action caused a movement. Do not add overlapping product buckets to recreate a group.

Run `python3 tools/reviews-ratings/benchmark.py --explanations --pairs 11` for an alternating comparison with the complete native report. For rollback, use the full command on the same pinned inputs with the previous verified binary. Never issue a new approval to work around a rejected file.

## Explain a group of discrepancies in one pass

For 2 to 64 distinct subjects from **one approved comparison**, replace the single lookup with `--explain-batch` and one comma-separated argument. Keep the same tenant, pinned receipt and ordered files. Use the full scope and ID for each subject. Do not insert spaces. Commas are outside the accepted ID alphabet.

```sh
tools/reviews-ratings/target/release/reviews-ratings source.json first.json \
  --inventory catalog.json --receipt receipt.json "$APPROVED_SHA256" \
  --explain-batch 'store/site,group/g/42,product/42' --candidate-part second.json
```

The output is a JSON array of the [single-subject reports](#explain-one-rating-difference) in request order. Every item carries the same receipt digest and comparison-wide result. An unknown or repeated key, invalid page or changed digest rejects the entire request before output. A valid comparison with differences still returns exit 1. Keep the reports and command arguments private. For rollback, run the individual explanations against the same approved files. Never combine requests for different stores.

Run `python3 tools/reviews-ratings/benchmark.py --explanation-batches --pairs 11` after building the release binary. Use `--baseline-native` with the trusted earlier executable to compare against its individual commands. Each trial compares the child process outputs and exit codes with independently generated expectations. For the sequential commands it adds elapsed and CPU times and takes the highest child peak RSS. It excludes parent overhead between invocations.

In five alternating pairs on a busy Apple M2 Max, eight lookups over 100,001 subjects took a median 914 ms individually and 115 ms together on the dense fixture. With 64 pages per input and long IDs, the medians were 2,627 and 411 ms. Median peak child RSS stayed below 36 MiB in each case. These local comparisons cover synthetic files. They do not estimate production tail latency.
