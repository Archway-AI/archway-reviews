# Release candidate receipt: `parity/release-rc` (R2 patch)

## Result

All checks pass on `8378aa8`. There are 0 test failures. Nothing was pushed or merged. `main` is untouched (still `d5e9b42`).

- Branch: `parity/release-rc`.
- Checked HEAD: `8378aa8` (all code and tests). One later commit changes only this file and `REPORT.md`.
- I ran the checks on the committed tree, one at a time, in this order, with nothing else running.

## Checks

| #   | Command                      | Exit     | Result                                                                                                                       |
| --- | ---------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`             | 0        | Root, admin and widgets packages: no errors.                                                                                 |
| 2   | `pnpm lint`                  | 0        | oxlint: 0 errors, 67 warnings (R1: 67). None is in a line this patch changed. Prettier: all files formatted.                 |
| 3   | `pnpm boundaries:check`      | 0        | `boundaries ok`                                                                                                              |
| 4   | `pnpm build:widgets --check` | 0        | Every committed output matches a fresh build. `archway-reviews.js` is 75,538 raw and 24,758 gzip bytes.                      |
| 5   | `pnpm build:admin`           | 0        | Built. Only Vite's existing warning about chunks over 500 kB.                                                                |
| 6   | `pnpm test --maxWorkers=2`   | see note | 261 files passed. 5,135 tests passed, 33 skipped, 0 failed. No type errors. 254 s.                                           |
| 7   | `pnpm test:admin`            | see note | 64 files passed. 1,543 tests passed, 0 failed.                                                                               |
| 8   | `git status`, refs, diff     | —        | Clean tree. `parity/release-rc` is not on the remote. `main` is at `d5e9b42`. `0032` and `0033` match `origin-main-b2c259a`. |

Note on 6 and 7: I piped the output through `grep` to keep only the summary, so the shell reported grep's exit, not vitest's. The summary lines show 0 failed files and 0 failed tests.

The test count is 5 higher than R1 (5,130). That matches the 5 new tests. The 33 skipped tests were skipped before this work too.

Widgets were not changed. Headroom under the 25,000-byte limit is still 242 bytes.

## Red, then green

Each new test failed on the code at `e3f4023` and passed after the fix. HEAD `a19432f` had the same code as `e3f4023`: `git diff --stat e3f4023 a19432f` lists only `RECEIPT.md` and `REPORT.md`.

| Test                                                                                             | Before the fix           | After  |
| ------------------------------------------------------------------------------------------------ | ------------------------ | ------ |
| `inactive-tenant-public-reads` › shows nothing after uninstall                                   | failed                   | passed |
| `inactive-tenant-public-reads` › shows nothing after shop/redact                                 | failed                   | passed |
| `custom-questions` › refuses to delete a question once the shop is uninstalled or being redacted | failed                   | passed |
| `qr` › stops redirecting at once after uninstall, while the key is still cached                  | failed                   | passed |
| `qr` › stops redirecting at once after shop/redact, while the key is still cached                | failed                   | passed |
| `w2b-attribution` › never moves the watermark back when a pass that started earlier saves last   | failed                   | passed |
| `release-migration-scale` › enables and forces row level security on every public table…         | passed (see `REPORT.md`) | passed |

## Commits on this branch

| Commit    | What                                                                                      |
| --------- | ----------------------------------------------------------------------------------------- |
| `6d504ff` | Merge `origin/main` `b2c259a` (PR #81, #82, #83). Parity migrations renumbered 0034–0042. |
| `e3f4023` | Rollup watermark, inactive-tenant gates, regression tests, storefront i18n, scale test    |
| `a19432f` | R1 receipt and report                                                                     |
| `8378aa8` | R2: active-tenant fences on product groups, custom questions and QR; hygiene; tests       |
| (next)    | This receipt and `REPORT.md`                                                              |
