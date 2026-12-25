# Release candidate receipt: `parity/release-rc`

## Result

All checks in §6 pass on `e3f4023`. There are 0 test failures. Nothing was pushed or merged. `main` is untouched (still `d5e9b42`).

- Branch: `parity/release-rc`, from `parity/wave2-integrated` (`d3299d8`).
- Checked HEAD: `e3f4023` (all code and tests). One later commit changes only this file and `REPORT.md`.
- I ran the checks on the committed tree, one at a time, in this order, with nothing else running.

## Checks

| #   | Command                      | Exit | Result                                                                                                |
| --- | ---------------------------- | ---- | ----------------------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`             | 0    | Root, admin and widgets packages: no errors                                                           |
| 2   | `pnpm lint`                  | 0    | oxlint: 0 errors, 67 warnings (R2: 63). All new warnings are in tests. Prettier: all files formatted. |
| 3   | `pnpm boundaries:check`      | 0    | `boundaries ok`                                                                                       |
| 4   | `pnpm build:widgets`         | 0    | `archway-reviews.js` is 75,538 raw and 24,758 gzip bytes. The limit is 25,000.                        |
| 4b  | `pnpm build:widgets --check` | 0    | Every committed output matches a fresh build. `git status` was clean after both builds.               |
| 5   | `pnpm build:admin`           | 0    | Built. Only Vite's existing warning about chunks over 500 kB.                                         |
| 6   | `pnpm test --maxWorkers=2`   | 0    | 261 files passed. 5,130 tests passed, 33 skipped, 0 failed. No type errors. 228 s.                    |
| 7   | `pnpm test:admin`            | 0    | 64 files passed. 1,543 tests passed, 0 failed.                                                        |
| 8   | `git status`, refs           | —    | Clean tree. `parity/release-rc` is not on the remote. `main` is at `d5e9b42`, as before.              |

The 33 skipped tests were skipped before this work too. R2 had the same count.

Before committing, I ran checks 1–7 once on the same files as a pre-check. They gave the same results.

## Widget bundle

| File                                                             | Raw     | Gzip   |
| ---------------------------------------------------------------- | ------- | ------ |
| `extensions/theme-app-extension/assets/archway-reviews.js`       | 75,538  | 24,758 |
| `extensions/theme-app-extension/assets/archway-reviews-forms.js` | 13,560  | 5,852  |
| `examples/widgets-showcase.html`                                 | 132,483 | 42,993 |

Headroom under the 25,000-byte limit is 242 bytes (R2: 455). The brief aimed for at least 300. See `REPORT.md`.

## Commits on this branch

| Commit    | What                                                                                      |
| --------- | ----------------------------------------------------------------------------------------- |
| `6d504ff` | Merge `origin/main` `b2c259a` (PR #81, #82, #83). Parity migrations renumbered 0034–0042. |
| `e3f4023` | Rollup watermark, inactive-tenant gates, regression tests, storefront i18n, scale test    |
| (next)    | This receipt and `REPORT.md`                                                              |

## Diff against `origin-main-b2c259a`

`git diff origin-main-b2c259a --stat`: 436 files changed, 94,907 insertions, 1,948 deletions. That is the whole parity line (Waves 0–2) plus this work, because main has none of it.

- Unchanged from main: `0032`, `0033`, and the PR #81 and #83 test files.
- `test/store/security-audit-hardening.test.ts` has 4 more lines than main. They come from earlier parity commits (W1-B, W2-B). The merge kept them next to PR #81's lines.
- Changed PR #82 test: only `apps/admin/test/w15-studio-ux-passthrough.test.tsx`. It checked the old "Decided" tab label and `defaultReviewsTab`. See `REPORT.md`.
