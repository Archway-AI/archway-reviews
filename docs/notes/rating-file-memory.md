# Native rating comparison memory

The [rating comparison command](rating-files.md) retains the union of source and candidate keys. At 300,000 subjects, median peak memory fell from 113 MiB to 75 MiB in the 11-pair run. The improvement is largest when the source fits in one file. Memory still depends on the largest input page, the observed union, key lengths and the number of reported differences.

## Why the allocation changed

On the 300,000-subject paged fixture, the macOS profiler recorded 39 samples in the original hash table's `reserve_rehash` during source insertion. It recorded none there in the new command. Sampling identified where to look. All timings below come from separate, uninstrumented processes.

The command now reserves space per source file after checking the size and any supplied digest, before inserting its rows. A legal row contains one opening brace. The reader skips counting when the shortest legal rows would already fit. It ignores counts that exceed the remaining subject limit or cannot fit in the file. The hint never decides validity. The original parser still checks the complete byte slice, including trailing input, and the same hash table detects duplicate decoded keys across files. Candidate and inventory files often revisit every key. Only the source reserves space up front. New candidate keys still grow the table as needed.

Each immutable key uses a boxed string. On this 64-bit build that saves one machine word per stored key and per string slot in the report vectors. The command retains Rust's standard randomized hash table. Receipt pins, limits, ordering, output and exit codes are unchanged.

## Studio comparison on 26 December 2026

We built `fb89a219` and the changes committed as `f47b6237` with Rust 1.95.0 in locked release mode on the same 12-core M2 Max Mac Studio. These are local synthetic runs. They do not exercise PostgreSQL, validate a merchant export, or establish production latency.

A reservation-only trial used nine measured pairs per paged case. At 300,000 subjects it cut median peak RSS by 29.9%, but elapsed medians rose 2.8% and 9.6% on the two 100,001-subject cases. We added compact keys and skipped the extra pass over pages that fit. The tables below compare the original binary with that final combination.

### Full command results

All 424 invocations matched the independently generated report bytes and exit status. The benchmark alternates which binary runs first and excludes two warm-up pairs per case from the medians. Each cell gives the baseline median followed by the candidate median. The candidate wins a pair when its elapsed time is lower. Elapsed time includes startup, file reads, receipt checks when requested, comparison, sorting and output. CPU includes user and kernel time. Peak memory is maximum resident set size per process.

The shared host's sampled one-minute load ranged from 32.8 to 60.5. Small differences may be scheduling noise. The new command took longer on seven pinned subjects, 10,000 dense pinned subjects, the Shopify Okendo 64-part fixture and 100,001 sparse unpinned subjects. CPU time rose on the first two cases and the Commerce Yotpo 64-part fixture.

Sparse changes affect one subject in 17. Dense changes affect every subject. The disjoint catalog lists none of the observed keys. The 64-part cases use 64 files on each side and for inventory, with 128-byte product IDs. Host and vendor labels select receipt metadata on synthetic inputs.

| Input                      | Subjects | Pairs won |         Wall ms |          CPU ms |         Peak KiB |
| :------------------------- | -------: | --------: | --------------: | --------------: | ---------------: |
| v1 sparse                  |        7 |      3/11 |     4.81 / 5.04 |     2.47 / 2.62 |    2,112 / 2,096 |
| v1 sparse                  |   10,000 |      9/11 |   19.91 / 19.04 |   17.46 / 17.18 |    6,656 / 4,560 |
| v1 sparse                  |  100,001 |      8/11 | 174.18 / 172.84 | 167.27 / 163.97 |  34,288 / 23,776 |
| v1 dense                   |   10,000 |      4/11 |   26.81 / 27.58 |   23.10 / 23.30 |    6,656 / 5,312 |
| v1 matched                 |  100,001 |      7/11 | 161.19 / 158.27 | 158.34 / 155.65 |  34,208 / 24,480 |
| v2 sparse                  |  100,001 |      7/11 | 182.82 / 182.10 | 172.63 / 170.38 |  34,096 / 24,576 |
| v2 disjoint catalog        |  100,001 |      8/11 | 231.90 / 225.53 | 219.93 / 206.72 |  43,024 / 38,032 |
| v2 sparse                  |  300,000 |     10/11 | 589.28 / 547.04 | 545.73 / 516.34 | 115,792 / 76,800 |
| Shopify Yotpo 64 parts     |  100,001 |       5/7 | 300.27 / 298.00 | 296.39 / 295.13 |  37,440 / 35,280 |
| Shopify Judge.me 64 parts  |  100,001 |       3/7 | 303.04 / 297.88 | 298.42 / 294.69 |  37,456 / 35,280 |
| Shopify Okendo 64 parts    |  100,001 |       4/7 | 357.93 / 364.58 | 310.67 / 310.27 |  37,744 / 35,552 |
| Commerce Yotpo 64 parts    |  100,001 |       2/7 | 322.64 / 314.26 | 299.15 / 305.03 |  37,712 / 35,440 |
| Commerce Judge.me 64 parts |  100,001 |       3/7 | 297.91 / 297.32 | 294.78 / 294.47 |  37,440 / 35,280 |
| Commerce Okendo 64 parts   |  100,001 |       5/7 | 302.29 / 300.76 | 298.97 / 296.59 |  37,696 / 35,280 |
| Unpinned matched           |        7 |       6/7 |     5.24 / 4.49 |     2.69 / 2.55 |    2,096 / 2,080 |
| Unpinned sparse            |   10,000 |       5/7 |   13.30 / 12.29 |    10.43 / 9.77 |    6,672 / 5,312 |
| Unpinned dense             |   10,000 |       5/7 |   23.34 / 21.67 |   17.60 / 16.50 |    6,640 / 5,328 |
| Unpinned matched           |  100,001 |       6/7 |   76.93 / 74.72 |   74.27 / 71.70 |  33,424 / 22,880 |
| Unpinned sparse            |  100,001 |       3/7 |   80.88 / 81.44 |   77.82 / 77.08 |  33,472 / 23,440 |
| Unpinned catalog           |  100,001 |       4/7 |  102.86 / 97.34 |   99.17 / 94.42 |  34,272 / 24,496 |

### Repeated 300,000-subject comparison

A separate Studio run isolated the v2 sparse case using the benchmark's paged fixture, output check and timing functions. All 206 processes matched, including two warm-up pairs. The candidate finished first in 73 of 101 measured pairs. At each median elapsed time, throughput rose from 505,291 to 536,643 subjects per second. Median peak RSS fell 33.8%.

| Metric     |               p50 |                   p95 |                   p99 |                   Max |
| :--------- | ----------------: | --------------------: | --------------------: | --------------------: |
| Elapsed ms | 593.717 / 559.031 | 1,403.965 / 1,518.698 | 1,619.741 / 1,686.579 | 1,813.900 / 1,946.509 |
| CPU ms     | 546.705 / 514.743 |     605.780 / 570.806 |     632.886 / 591.545 |     650.791 / 620.788 |
| Peak KiB   |  115,952 / 76,800 |      116,624 / 77,008 |      116,624 / 77,024 |      116,656 / 77,056 |

**Elapsed p95 and p99 worsened** even though CPU time and peak RSS fell at both percentiles. At 101 observations, nearest-rank p99 is the second slowest run. The sampled one-minute host load ranged from 24.2 to 34.1. The slowest candidate took 1,946.509 ms elapsed and 557.343 ms of CPU. Other Studio tests could have contributed to this gap. Repeat on an idle target before setting a deadline. This run measures the local command only and is separate from the integrated Mini checks.

In 16 additional paired checks, both commands produced identical stdout, stderr and exit status. These covered count-only output, receipt and file drift, malformed input, decoded duplicates, the exact 300,000-subject limit, and a 300,001st subject split across source or candidate files.

## Reproduce

Build the trusted baseline in its own checkout and set `BASELINE` to the absolute path of its release binary. Run these commands from the candidate checkout with the same toolchain. The benchmark writes the binary digests, raw samples, peak memory and host load to standard output.

```sh
cargo build --locked --release --manifest-path tools/reviews-ratings/Cargo.toml
cargo test --locked --release --manifest-path tools/reviews-ratings/Cargo.toml
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --pairs 11 --paged
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --pairs 11 --receipts
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --pairs 7 --full-pages
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --pairs 7
# This runs the repeated 300,000-subject case alongside the two smaller paged cases.
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --pairs 101 --paged
```

The Studio builds had SHA-256 digests `cc1978b7db6530ac32b65bfbe8390ae00b1c16668d8bdaa8f1671f4a2ed62ec1` for the original and `363a0bc60ecdf1338fc7d820945be21d5d3dbef2255176f7957ecd1b57e69570` for the candidate. Compiler and platform changes may produce different binaries.

## Full reports at 300,000 subjects

The full report now borrows subject IDs and the five rating bucket deltas from the observation table and stores each reason as an enum. An unexpected subject can appear in both the differences and the inventory without a second string allocation. The observation table stays alive through serialization. The summary path still counts changes directly. The new regression test checks that 257 maximum-length IDs in both lists share storage and keep their own signed deltas after sorting.

On 26 December 2026, a 12-core M2 Max Studio ran the release build from `462c0280` against the changed command, both built with Rust 1.95.0. Each case used two warm-up pairs followed by 11 alternating measured pairs. Every process had to match an independently generated byte sequence and exit code. At 300,000 subjects the dense case wrote 55,080,223 bytes and changed every subject. The disjoint case included 300,000 absent catalog entries, 300,000 unexpected subjects and sparse rating changes. The sparse and matched controls used inventories covering every observed subject. Each cell lists the original and changed medians. Pairs won count how often the changed command finished first.

| Input               | Subjects | Pairs won |            Elapsed ms |            CPU ms |          Peak KiB |
| :------------------ | -------: | --------: | --------------------: | ----------------: | ----------------: |
| v1 sparse           |        7 |      7/11 |        11.127 / 7.991 |     3.039 / 3.087 |     2,112 / 2,064 |
| v1 sparse           |   10,000 |      8/11 |       30.861 / 20.676 |   17.772 / 17.577 |     4,544 / 4,544 |
| v1 sparse           |  100,001 |      8/11 |     789.644 / 649.775 | 173.179 / 173.772 |   24,544 / 24,528 |
| v1 dense            |   10,000 |      7/11 |       33.441 / 30.454 |   24.520 / 24.070 |     5,344 / 5,136 |
| v1 matched          |  100,001 |      6/11 |     512.034 / 443.244 | 163.503 / 168.751 |   23,696 / 24,464 |
| v1 dense            |  300,000 |      5/11 |     813.574 / 799.144 | 748.430 / 730.830 |   98,224 / 84,144 |
| v2 disjoint catalog |  300,000 |      4/11 | 1,813.834 / 1,785.517 | 723.377 / 692.132 | 117,024 / 100,528 |
| v2 sparse           |  300,000 |      8/11 | 1,759.568 / 1,805.087 | 534.401 / 540.531 |   76,768 / 75,040 |
| v1 matched          |  300,000 |      7/11 | 1,888.472 / 1,441.570 | 519.094 / 519.613 |   74,208 / 74,192 |

At 300,000 subjects median peak RSS fell 14.3% with dense differences and 14.1% with a disjoint inventory. The 300,000-subject matched control used roughly the same memory. At 100,001 matched subjects, median peak RSS and CPU time both rose 3.2%. The sparse 300,000-subject comparison took 1.1% more CPU time and 2.6% longer at the median. With sampled one-minute host load between 162.7 and 187.6 during the large runs and only 11 pairs per case, these trials support a memory improvement for large reports. They do not establish an elapsed-time or tail-latency improvement.

We also tried borrowing IDs and deltas while retaining string reasons. In five pairs, dense-report median peak RSS fell 11.9% but CPU time increased 3.1%. We kept the compact enum version. All 234 processes in the final comparison matched the expected report and status. Fifteen additional cases compared the original and changed command including count-only summaries, receipt drift, duplicate subjects and invalid JSON. Nine applicable cases also checked the Node command.

Rebuild the baseline at `462c0280` using the instructions above. Its digest starts with `363a0bc6`. The changed release had SHA-256 `b0eeb64a740b1cd1979e70fd12d5eeab049190f1d23d8b189961bdccf7bc3002`.

```sh
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --large-reports --pairs 11
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --receipts --pairs 11
```

## Receipt verification on Apple Silicon

For 100,001 matched subjects, the median time to verify and compare pinned files fell from 144.121 ms to 95.133 ms. Median CPU fell 34.3%, from 142.073 to 93.275 ms. Peak RSS stayed at 23,648 KiB. With sparse changes CPU fell 34.0% and peak RSS stayed at 23,920 KiB. Across 11 measured pairs per case, elapsed times ranged from 132.905–156.452 versus 84.241–106.673 ms for matched files and 136.341–149.265 versus 88.034–102.944 ms for sparse files.

The Rust command at `9c7cbe9e` uses RustCrypto `sha2` 0.11.3, which can select ARM SHA-256 instructions at runtime. The new digest type needs an explicit lowercase hex encoder. A fixed inventory pin from Python checks that a leading zero byte survives encoding. The command still hashes every approved byte. Separate 1 ms macOS profiles of 300,000 matched subjects found SHA-256 compression in 134 of 346 main samples before and 25 of 242 after. Parsing, matching and writing the report still take time.

These local runs compared `57e61e9a` with `9c7cbe9e` on 26 December 2026 on a shared 12-core M2 Max Studio using Rust 1.95.0. The table gives medians for the previous and updated releases. Wins count pairs with lower elapsed time. Each synthetic case alternated execution order after two warm-up pairs. All 474 invocations including warm-ups returned the expected bytes and exit status. The final six cases use the same 64-part, 128-byte-ID fixture with different receipt labels. The one-minute host load ranged from 3.3 to 7.4.

| Case               | Subjects |  Wins |           Wall ms |            CPU ms |         Peak KiB |
| :----------------- | -------: | ----: | ----------------: | ----------------: | ---------------: |
| v1 sparse          |        7 |  5/11 |     2.964 / 2.990 |     1.755 / 1.789 |    2,080 / 2,048 |
| v1 sparse          |   10,000 | 11/11 |   17.441 / 12.357 |   15.718 / 10.797 |    4,512 / 4,480 |
| v1 sparse          |  100,001 | 11/11 |  142.078 / 94.453 |  140.137 / 92.508 |  23,920 / 23,920 |
| v1 dense           |   10,000 | 11/11 |   20.068 / 14.918 |   18.548 / 13.408 |    4,512 / 4,480 |
| v1 matched         |  100,001 | 11/11 |  144.121 / 95.133 |  142.073 / 93.275 |  23,648 / 23,648 |
| v1 dense           |  300,000 | 11/11 | 587.290 / 438.635 | 582.785 / 433.585 |  84,880 / 84,864 |
| v2 disjoint        |  300,000 | 11/11 | 604.640 / 440.443 | 595.248 / 436.226 | 101,568 / 99,696 |
| v2 sparse          |  300,000 | 11/11 | 480.618 / 329.696 | 475.934 / 325.415 |  74,240 / 74,240 |
| v1 matched         |  300,000 |  9/11 | 493.628 / 331.738 | 488.702 / 327.537 |  74,144 / 74,128 |
| Unpinned match     |        7 |  5/11 |     2.668 / 2.676 |     1.574 / 1.577 |    2,064 / 2,048 |
| Unpinned sparse    |   10,000 |  6/11 |     9.007 / 8.945 |     7.737 / 7.603 |    4,496 / 4,480 |
| Unpinned dense     |   10,000 |  7/11 |   12.770 / 12.658 |   11.318 / 11.208 |    4,496 / 4,480 |
| Unpinned match     |  100,001 |  7/11 |   68.142 / 67.129 |   65.900 / 64.958 |  22,848 / 22,832 |
| Unpinned sparse    |  100,001 |  7/11 |   71.199 / 67.890 |   69.423 / 65.947 |  23,120 / 23,104 |
| Unpinned inventory |  100,001 |  5/11 |   91.806 / 91.533 |   89.938 / 88.874 |  24,480 / 24,464 |
| Shopify Yotpo      |  100,001 |   5/5 | 282.649 / 160.797 | 280.482 / 158.248 |  35,232 / 35,232 |
| Shopify Judge.me   |  100,001 |   5/5 | 265.675 / 147.877 | 263.201 / 145.823 |  35,216 / 34,944 |
| Shopify Okendo     |  100,001 |   5/5 | 294.678 / 169.577 | 291.127 / 167.611 |  35,232 / 35,232 |
| Commerce Yotpo     |  100,001 |   5/5 | 298.762 / 172.551 | 296.129 / 169.946 |  35,232 / 35,248 |
| Commerce Judge.me  |  100,001 |   5/5 | 293.581 / 168.834 | 290.961 / 165.272 |  35,232 / 35,232 |
| Commerce Okendo    |  100,001 |   5/5 | 280.827 / 163.690 | 278.408 / 161.154 |  35,232 / 35,216 |

The seven-subject pinned case took 0.026 ms longer at the median. Unpinned runs skipped hashing and had overlapping timing ranges. The slowest 300,000-subject matched run took 631.451 ms with the update versus 551.073 ms before. Other work on the shared host included running Clippy and tests. These samples support lower CPU cost for large pinned inputs on this Mac. They establish neither tail latency nor a memory improvement. Other processors may select a different backend.

A separate seven-pair prototype kept small counts inline and boxed larger ones. Against the updated library alone it reduced median peak RSS for 100,001 matched subjects from 24,416 to 21,616 KiB, but raised it from 26,160 to 28,912 KiB when every row had a count of 9,007,199,254,740,991. Median CPU rose 5.6% on the 10,000-subject dense receipt. We kept the existing 64-bit representation.

To reproduce, build each checkout with Rust 1.95.0 and the locked dependencies as above. The updated library declares Rust 1.88 as its minimum. Set `BASELINE` to the earlier release executable. The Studio binary digests were `b0eeb64a740b1cd1979e70fd12d5eeab049190f1d23d8b189961bdccf7bc3002` and `1472d69270e1ad95f4be85b89e89f6e28b622e347418ff56bf3dc70fdecaf803`. Rollback uses the earlier verified executable with the same receipt and inputs. A rejected file still requires investigation.

```sh
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --receipts --pairs 11
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --large-reports --pairs 11
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --pairs 11
python3 tools/reviews-ratings/benchmark.py --baseline-native "$BASELINE" --full-pages --pairs 5
```
