# Checking a Reviews export before upload

Studio, server preview, streamed imports and the offline comparison tools share the [streaming CSV parser](../../src/domain/streaming-import.ts). It advances by Unicode code point and installs the normalized header names once per file. Every row still gets its own object, including any column named `__proto__`. Reverting the parser change requires no schema or format change.

## Reproduce the comparison

Use Node 24.22.2 and rustc 1.95.0 with the `wasm32-unknown-unknown` target. The baseline argument must point to a trusted clean checkout at `4b3de66597b7a5836cfec353b90e6dcbda093540`. The [benchmark](../../scripts/benchmark-csv.mjs) loads executable code from that checkout. It generates its own files in memory and needs no store access. The harness reads the compiled module from the compiler’s standard output so an interrupted comparison leaves no benchmark directory to clean up.

```sh
node scripts/benchmark-csv.mjs /path/to/baseline 1000 15
node scripts/benchmark-csv.mjs /path/to/baseline 20000 15
node scripts/benchmark-csv.mjs /path/to/baseline 100001 15
```

The harness changes only the parser imported by [Studio's file check](../../apps/admin/src/studio/views/importing/file-check.ts). It rotates execution order, drops the two negative-numbered rounds from analysis and records each timing as JSON. Include conversion to the Rust buffer, normalized records, duplicate tracking, yields and warning generation. Compilation, module loading, file selection, upload, server preview and database writes are outside the timer. Peak RSS is shared across all arms in the process.

Before timing, compare the complete ordered record digest and ten malformed files and three valid prefixes before a quoting error. Each timed check must reproduce every count, star distribution, warning and example row. Rust must consume all input units and emit all expected records, with zero Rust work in either TypeScript run.

## Decision on 26 December 2026

Keep the shared TypeScript parser. On an Apple M2 Max, it finished first against the baseline in all 45 pairs at 20,000 rows. The baseline CPU profile showed character scanning and row construction among the largest costs. Both changes leave decoding, quote transitions and byte limits intact.

| Export   | Baseline median (range), ms | Updated median (range), ms | Rust/Wasm median (range), ms |
| -------- | --------------------------- | -------------------------- | ---------------------------- |
| Yotpo    | 127.53 (120.97–355.50)      | 97.24 (90.54–186.56)       | 94.81 (82.21–232.33)         |
| Judge.me | 129.93 (114.98–146.86)      | 94.61 (87.73–123.24)       | 89.13 (79.88–116.68)         |
| Okendo   | 117.25 (110.40–121.91)      | 85.41 (82.52–90.91)        | 81.29 (78.22–88.20)          |

The [Rust scanner](../../scripts/benchmark-csv.rs) also changed the algorithm. It scans one complete Studio string in blocks of 16,384 UTF-16 units. It returns delimiter offsets to JavaScript and avoids the streaming decoder. Only the benchmark calls it. Its extra 2.43–5.48 ms median reduction was small compared with the spread. The shared machine became heavily loaded during the 100,001-row trial. Repeat on isolated hardware before drawing conclusions about tail latency.

Any production Rust proposal still needs equivalent behavior for asynchronous byte streams, invalid UTF-8, caller-specific limits, cancellation and concurrent consumers. Measure browser startup, memory per consumer and the complete merchant workflow before adding a runtime dependency.

## Repeat after preserving error order

The first Wasm prototype could report a later quote error ahead of an earlier duplicate header in the same block. It now yields completed delimiters before the error. The benchmark checks both mixed errors and rows before an incomplete quote on either side of a block boundary.

On 26 December a shared 12-core Apple M6 ran Node 24.24.0 and Rust 1.95.0 against `3d5149dc`. Repeat the commands above with 9 measured rounds and two warm-ups. Each column gives median elapsed and CPU milliseconds for the same local Studio check.

| Export   |    Rows |      Baseline | Updated TypeScript |     Rust/Wasm |
| -------- | ------: | ------------: | -----------------: | ------------: |
| Yotpo    |  20,000 |  116.1 / 96.7 |        81.7 / 68.5 |   77.5 / 59.7 |
| Judge.me |  20,000 |  106.2 / 88.4 |        79.0 / 63.0 |   73.1 / 50.7 |
| Okendo   |  20,000 |  106.1 / 92.2 |        76.1 / 58.6 |   69.4 / 48.6 |
| Yotpo    | 100,001 | 536.9 / 422.5 |      403.1 / 298.0 | 413.4 / 304.9 |
| Judge.me | 100,001 | 497.9 / 392.3 |      414.4 / 315.1 | 421.5 / 307.3 |
| Okendo   | 100,001 | 523.4 / 430.0 |      383.5 / 283.1 | 378.8 / 276.3 |

The updated TypeScript parser reduced median elapsed time on every fixture. At 100,001 rows Wasm added 10.3 ms on Yotpo and 7.1 ms on Judge.me and saved 4.7 ms on Okendo. Keep the shared parser. The trial has too few rounds to estimate p95 or p99 reliably.
