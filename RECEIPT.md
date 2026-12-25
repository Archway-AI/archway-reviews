# Release candidate receipt: `parity/release-rc` (R6)

## Result

All 7 checks pass on `4040c6d`. There are 0 test failures. Nothing was pushed or merged. `main` is untouched (still `d5e9b42`).

- Branch: `parity/release-rc`.
- Checked HEAD: `4040c6d`. One later commit changes only this file and `REPORT.md`.
- I ran the checks on the committed tree, one at a time, in this order. No other process ran while a check ran.
- No check was piped. Check 6 ran as a background job. The harness captured its full output, and I read the summary lines from it afterwards.

## Checks

| #   | Command                                            | Exit | Result                                                                                               |
| --- | -------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`                                   | 0    | Root, admin and widgets packages: no errors.                                                         |
| 2   | `pnpm lint`                                        | 0    | oxlint: 0 errors, 78 warnings (before R6: 78). None is in an R6 file. Prettier: all files formatted. |
| 3   | `pnpm boundaries:check`                            | 0    | `boundaries ok`                                                                                      |
| 4   | `pnpm build:widgets && pnpm build:widgets --check` | 0, 0 | Every committed output matches a fresh build. Sizes are below.                                       |
| 5   | `pnpm build:admin`                                 | 0    | Only Vite's existing warning about chunks over 500 kB.                                               |
| 6   | `pnpm test --maxWorkers=2`                         | 0    | 289 files passed. 5,424 tests passed, 33 skipped, 0 failed. No type errors. 252 s.                   |
| 7   | `pnpm test:admin`                                  | 0    | 64 files passed. 1,546 tests passed, 0 failed. 42 s.                                                 |
| 8   | `git status`, refs, migration diffs                | —    | Clean tree. `main` is at `d5e9b42`. The remote lists no heads. All three protected diffs are empty.  |

### Notes

- **Lint warnings:** I counted the oxlint warning lines by hand. There are 78, the same as R5 and the `a287857` sync.
- **Test count:** 7 more root files than the `a287857` sync (282 → 289). PR #85 adds 2. R6 adds 5. 49 more root tests (5,375 → 5,424).
- **Admin tests:** 2 more than before (1,544 → 1,546). These are the two CSP cases. The tabular-nums check was added inside an existing test.
- **Remote:** `git ls-remote --heads origin` prints nothing.
- **Protected diffs:** each of these prints nothing:
  - `git diff origin-main-1a62469 -- migrations/0032_* migrations/0033_*`
  - `git diff 61ee21f -- migrations/`
  - `git status` (clean)

## Widget size

Measured with Node `gzipSync` at level 9 on the committed theme assets.

| File                       | Raw      | Gzip     | Before R6 (gzip) |
| -------------------------- | -------- | -------- | ---------------- |
| `archway-reviews.js`       | 75,329 B | 24,716 B | 24,705 B         |
| `archway-reviews-forms.js` | 13,537 B | 5,843 B  | 5,843 B          |

`archway-reviews.js` is 284 B under the 25,000 B limit.

## R6 red, then green

Commit `c91386d` adds the R6 regression tests alone, on top of the `e1cd7ee` merge. I ran them on that tree before any fix:

- Root: 3 files and 19 tests ran. 13 failed, and 6 control cases passed.
- Admin: 2 files and 38 tests ran. 3 failed: the two CSP cases and the tabular-nums check.

All of them pass after the `38de00c` fix. `REPORT.md` has the per-item detail.

## Commits on this branch

| Commit    | What                                                                            |
| --------- | ------------------------------------------------------------------------------- |
| `6d504ff` | Merge `origin/main` `b2c259a` (PR #81, #82, #83). Parity migrations renumbered. |
| `e3f4023` | R1: rollup watermark, inactive-tenant gates, storefront i18n, scale test        |
| `a19432f` | R1 receipt and report                                                           |
| `8378aa8` | R2: active-tenant fences on product groups, custom questions and QR             |
| `e2168b2` | R2 receipt and report                                                           |
| `baa0126` | R3 regression tests                                                             |
| `143946c` | R3 fixes                                                                        |
| `819c81e` | R3 receipt and report                                                           |
| `6cf7560` | Merge `origin/main` `d1391db` (PR #87). No conflicts.                           |
| `b6156c0` | R4 regression tests (fail on the `6cf7560` code)                                |
| `5b349bb` | R4 fixes: tenant fencing, lock order, shadow-mode fences                        |
| `1740272` | R4 receipt and report                                                           |
| `b1172aa` | R5 regression tests (fail on the `1740272` code)                                |
| `92a78ab` | R5 fixes: mail/SMS sender fencing, request worker lock order, advisories        |
| `ca9a0ee` | R5 receipt and report                                                           |
| `9614ad8` | Merge `origin/main` `a287857` (PR #84, PR #90). Two conflicts, resolved.        |
| `61ee21f` | `a287857` sync receipt and report                                               |
| `e1cd7ee` | Merge `origin/main` `1a62469` (PR #85). No conflicts.                           |
| `c91386d` | R6 regression tests (fail on the `e1cd7ee` code)                                |
| `38de00c` | R6 fixes: Studio CSP, JSON-LD disclosure parity, advisories                     |
| `4040c6d` | R6 PG18 load, shop/redact stress, reinstall and Klaviyo env proofs              |
| (next)    | This receipt and `REPORT.md`                                                    |
