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

Both inventory commands accept up to 64 regular files per side, one inventory file, 64 MiB per side and another 64 MiB for inventory. Each side and the inventory may have up to 300,000 subjects. The native two-file mode keeps those bounds. The original TypeScript two-file mode retains its historical behavior without these caps. Neither two-file mode can detect a subject omitted on both sides. Do not retry a rejected export through a more permissive path.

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
