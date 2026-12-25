# Release candidate receipt: `parity/release-rc` (upstream sync `a287857`)

## Result

All checks pass on the merge commit `9614ad8`. There are 0 test failures. Nothing was pushed or merged. `main` is untouched (still `d5e9b42`).

- Branch: `parity/release-rc`.
- Checked HEAD: `9614ad8`, the merge of `origin/main` `a287857` (PR #84 and PR #90). One later commit changes only this file and `REPORT.md`.
- I ran the checks on the committed tree, one at a time, in this order. No other process ran.
- No check was piped. Checks 6 and 7 ran as background jobs. The harness captured their full output, and I read the summary lines from it afterwards.
- `@archwayai/ui` `0.14.0` was installed (`pnpm install --frozen-lockfile --ignore-scripts`) before the checks. The install changed no tracked file.

## Checks

| #   | Command                                            | Exit | Result                                                                                              |
| --- | -------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`                                   | 0    | Root, admin and widgets packages: no errors.                                                        |
| 2   | `pnpm lint`                                        | 0    | oxlint: 0 errors, 78 warnings (R5: 78). Prettier: all files formatted.                              |
| 3   | `pnpm boundaries:check`                            | 0    | `boundaries ok`                                                                                     |
| 4   | `pnpm build:widgets && pnpm build:widgets --check` | 0, 0 | Every committed output matches a fresh build. `git status` showed no tracked change.                |
| 5   | `pnpm build:admin`                                 | 0    | Built against `@archwayai/ui@0.14.0`. Only Vite's existing warning about chunks over 500 kB.        |
| 6   | `pnpm test --maxWorkers=2`                         | 0    | 282 files passed. 5,375 tests passed, 33 skipped, 0 failed. No type errors. 261 s.                  |
| 7   | `pnpm test:admin`                                  | 0    | 64 files passed. 1,544 tests passed, 0 failed. 45 s.                                                |
| 8   | `git status`, refs, migration diffs                | —    | Clean tree. `main` is at `d5e9b42`. The remote lists no heads. All three protected diffs are empty. |

### Notes

- **Lint warnings:** I counted the oxlint warning lines by hand. There are 78, the same as R5. None is in the edited test file.
- **Test count:** the same as R5 (5,375). The PR #84 check was added inside an existing test, so no test was added.
- **Admin tests:** the same as R5 (1,544), now running against `@archwayai/ui@0.14.0`.
- **Remote:** `git ls-remote --heads origin` prints nothing.
- **Protected diffs:** each of these prints nothing:
  - `git diff origin-main-a287857 -- migrations/0032_* migrations/0033_*` (the globs match `0032_harden_definer_search_path_and_temp.sql` and `0033_decided_reviews_indexes.sql`)
  - `git diff ca9a0ee -- migrations/ extensions/ packages/reviews-widgets/`

## The PR #84 check fails when it should

The ported check must fail if the form pre-checks a star. To prove it:

1. I changed `renderHostedForm` to `pickRating(query.get("rating")) ?? 5`, so 5 stars are checked by default.
2. I ran `test/api/wave5-integration.test.ts`. It failed at the new assertion. It received the `rating-5` radio with `checked`.
3. I restored the file and confirmed `git status` was clean.

## Widget size

No widget code changed. The build reports the same sizes as R5.

| File                       | Raw      | Gzip     |
| -------------------------- | -------- | -------- |
| `archway-reviews.js`       | 75,276 B | 24,705 B |
| `archway-reviews-forms.js` | 13,537 B | 5,843 B  |

## R5 red, then green (from the R5 receipt)

Commit `b1172aa` adds the R5 tests alone. On the unfixed `1740272` code, 4 files and 57 tests ran: 40 failed and 17 passed. After the `92a78ab` fix, all pass. `REPORT.md` has the per-file detail.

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
| (next)    | This receipt and `REPORT.md`                                                    |
