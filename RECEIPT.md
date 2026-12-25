# Release candidate receipt: `parity/release-rc` (R5 patch)

## Result

All checks pass on `92a78ab`. There are 0 test failures. Nothing was pushed or merged. `main` is untouched (still `d5e9b42`).

- Branch: `parity/release-rc`.
- Checked HEAD: `92a78ab` (all code and tests). One later commit changes only this file and `REPORT.md`.
- I ran the checks on the committed tree, one at a time, in this order. The only other process was a read-only reviewer, which ran no commands that build or test.
- No check was piped. Checks 6 and 7 ran as background jobs. The harness captured their full output, and I read the summary lines from it afterwards.
- I first ran `pnpm build:admin` piped through `tail`. I then ran it again without a pipe. The table shows the unpiped run.

## Checks

| #   | Command                                            | Exit | Result                                                                                              |
| --- | -------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`                                   | 0    | Root, admin and widgets packages: no errors.                                                        |
| 2   | `pnpm lint`                                        | 0    | oxlint: 0 errors, 78 warnings (R4: 67). Prettier: all files formatted.                              |
| 3   | `pnpm boundaries:check`                            | 0    | `boundaries ok`                                                                                     |
| 4   | `pnpm build:widgets && pnpm build:widgets --check` | 0, 0 | Every committed output matches a fresh build. `git status` showed no tracked change.                |
| 5   | `pnpm build:admin`                                 | 0    | Built. Only Vite's existing warning about chunks over 500 kB.                                       |
| 6   | `pnpm test --maxWorkers=2`                         | 0    | 282 files passed. 5,375 tests passed, 33 skipped, 0 failed. No type errors. 251 s.                  |
| 7   | `pnpm test:admin`                                  | 0    | 64 files passed. 1,544 tests passed, 0 failed.                                                      |
| 8   | `git status`, refs, migration diffs                | —    | Clean tree. `main` is at `d5e9b42`. The remote lists no heads. All three protected diffs are empty. |

### Notes

- **Lint warnings:** the 11 new warnings are all `consistent-function-scoping`, in the new test files: 2 in `r5-a-mail-sender-fencing` and 9 in `r5-d-advisories`. The R4 tests have the same warning.
- **Test count:** 57 more than R4 (5,318), in 4 new files. The 33 skipped tests were skipped before this work too.
- **Admin tests:** the same as R4 (1,544). No admin code changed.
- **Remote:** `git ls-remote --heads origin` prints nothing.
- **Protected diffs:** each of these prints nothing:
  - `git diff origin-main-d1391db -- migrations/0032_* migrations/0033_*`
  - `git diff 1740272 -- migrations/ extensions/ packages/reviews-widgets/`

## Widget size

No widget code changed in R5. The build reports the same sizes as R4.

| File                       | Raw      | Gzip     |
| -------------------------- | -------- | -------- |
| `archway-reviews.js`       | 75,276 B | 24,705 B |
| `archway-reviews-forms.js` | 13,537 B | 5,843 B  |

## Red, then green

Commit `b1172aa` adds the tests alone. Its `src` equals `1740272`'s, and `git diff 1740272 b1172aa -- src apps migrations` is empty. To prove red after the fixes were committed:

1. I checked out `src` from `b1172aa`.
2. I ran the four new files.
3. I restored `92a78ab` and confirmed `git status` was clean.

**On the unfixed code:** 4 files, 57 tests. 40 failed, 17 passed. After the fix, all pass.

| Test file                     | Failed before | Passed before | What the failures showed                                                            |
| ----------------------------- | ------------- | ------------- | ----------------------------------------------------------------------------------- |
| `r5-a-mail-sender-fencing`    | 23            | 5             | Webhooks answered `kind`, not `skipped`; rows inserted; no wait on the tenant row   |
| `r5-b-request-worker-fencing` | 8             | 4             | Phone and address decrypted for ended shops; `sent_at` stamped on a closed request  |
| `r5-d-advisories`             | 5             | 4             | Sibling fan-out and summary rows for ended shops; 404 not 401 for redacting shops   |
| `api/r5-d-payload-too-large`  | 4             | 4             | Each handler answered (400 or 500) instead of rejecting with `PayloadTooLargeError` |

- **No crash counted as red:** I grouped every failure message. Each one is an assertion on a count, status, response body or rejection, or the `no backend ever waited on a lock` check. None is an import error, a missing export or a syntax error.
- **Controls:** 17 tests pass on both trees by design. They check the active path, and that an uninstalled shop still records suppressions and claims dispatches.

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
| (next)    | This receipt and `REPORT.md`                                                    |
