# JPEG marker scan

The server sanitizer locates the end of each entropy-coded segment before it decides which metadata to discard. It still parses segments, validates dimensions and limits, strips metadata and hashes the output in TypeScript. Rust only returns a marker position. Neither the widget nor the merchant dashboard needs to load a separate binary.

The scanner checks 16 adjacent byte pairs per iteration. A stuffed zero, a restart code or another fill byte cannot terminate the scan. The caller rechecks the final byte of every nonterminal chunk to recognize split markers. Each isolate owns a synchronous WebAssembly instance with no imports. The first block is 4 KiB, the second 16 KiB and the rest 64 KiB to limit extra copies across short progressive scans. The caller clears all touched scratch bytes on return or exception. It never caches an image or a customer identifier.

The first JPEG scan compiles the embedded module. A runtime without WebAssembly or with a compile restriction uses the prior scalar loop. A failed scan is never retried with a different implementation. `jpegScanBackend()` reports the selected engine after a scan. A missing terminating marker still fails the upload.

## Reproduce

Use Node 24 and Rust 1.95.0 with the `wasm32-unknown-unknown` target. From the repository root run

```sh
RUSTUP_TOOLCHAIN=1.95.0 rustfmt --edition 2024 --check tools/reviews-jpeg/scan.rs
RUSTUP_TOOLCHAIN=1.95.0 node tools/reviews-jpeg/build.mjs
pnpm test test/domain/jpeg-marker.test.ts test/domain/pr42-media-sanitizers.test.ts
node tools/reviews-jpeg/benchmark.mjs 15
```

The static CI job checks the embedded bytes and source digest, then runs one rotation to require the default Rust path and the restricted runtime fallback. Runtime timings do not determine CI success. After editing the Rust source, run the same build with `--write` and review the generated change together with the source. The generated file allows the existing Node image to run without a compiler or a new download.

The benchmark rotates the public sanitizer across the default path, the original scalar loop and a bounded native byte search. It checks synthetic offset views, truncated scans, progressive metadata, byte output and checksums before timing. A separate instrumented run checks the exact loaded binary, entries, completions, scratch clearing and rejection before scanning oversized input. It also checks the fallback with compilation unavailable. Three warm-ups precede each workload. Each row records per-call wall and CPU time plus cumulative process peak RSS. Timings exclude startup, storage, transfer over the network and decoding. Synthetic streams exercise the parser and do not represent the distribution of real uploads.

To roll back, revert the scanner integration and its generated module together. No schema, accepted input size, public response or stored media format changes.
