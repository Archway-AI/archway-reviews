# Release candidate receipt: `parity/release-rc` (R4 patch)

## Result

All checks pass on `5b349bb`. There are 0 test failures. Nothing was pushed or merged. `main` is untouched (still `d5e9b42`).

- Branch: `parity/release-rc`.
- Checked HEAD: `5b349bb` (all code and tests). One later commit changes only this file and `REPORT.md`.
- I ran the checks on the committed tree, one at a time, in this order, with nothing else running.
- No check was piped through `grep` or `tail`. Long output went to a log file by redirect, which keeps the command's own exit code. I read the summary lines from the log afterwards.

## Checks

| #   | Command                                            | Exit | Result                                                                                                        |
| --- | -------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`                                   | 0    | Root, admin and widgets packages: no errors.                                                                  |
| 2   | `pnpm lint`                                        | 0    | oxlint: 0 errors, 67 warnings (R3: 67). Prettier: all files formatted.                                        |
| 3   | `pnpm boundaries:check`                            | 0    | `boundaries ok`                                                                                               |
| 4   | `pnpm build:widgets && pnpm build:widgets --check` | 0, 0 | Every committed output matches a fresh build. `git status` showed no tracked change.                          |
| 5   | `pnpm build:admin`                                 | 0    | Built. Only Vite's existing warning about chunks over 500 kB.                                                 |
| 6   | `pnpm test --maxWorkers=2`                         | 0    | 278 files passed. 5,318 tests passed, 33 skipped, 0 failed. No type errors. 239 s.                            |
| 7   | `pnpm test:admin`                                  | 0    | 64 files passed. 1,544 tests passed, 0 failed.                                                                |
| 8   | `git status`, refs, migration diff                 | —    | Clean tree. `main` is at `d5e9b42`. The remote lists no heads. `0032`/`0033` diff against `d1391db` is empty. |

### Notes

- **Test count:** 124 more than R3 (5,194), in 12 new files. The 33 skipped tests were skipped before this work too.
- **Admin tests:** 1 more than R3 (1,543). It is the Studio PATCH test.
- **Remote:** `origin` is a local bundle. `git ls-remote --heads origin` prints nothing, so it has no `release-rc` head.
- **Migrations:** `git diff origin-main-d1391db -- migrations/0032_* migrations/0033_*` prints nothing.

## Widget size

Measured on the committed files with Node `zlib.gzipSync` at level 9. This matches the build's own report.

| File                       | Raw      | Gzip (level 9) | Under 25,000 by |
| -------------------------- | -------- | -------------- | --------------- |
| `archway-reviews.js`       | 75,276 B | 24,705 B       | 295 B           |
| `archway-reviews-forms.js` | 13,537 B | 5,843 B        | —               |

No widget code changed in R4, so both sizes are the same as R3.

## Red, then green

Commit `b6156c0` adds the tests alone. To prove red, I checked out `src`, `migrations` and `apps/admin/src` from `b6156c0` (the unfixed code, with the new tests). I ran every new and changed test file, then restored `5b349bb` and confirmed the tree matched it.

**Root, on the unfixed code:** 18 files, 233 tests. 106 failed, 127 passed. After the fix, all pass.

| Test file                                    | Failed before | Passed before | What the failures showed                                                               |
| -------------------------------------------- | ------------- | ------------- | -------------------------------------------------------------------------------------- |
| `r4-a-sampling-fencing`                      | 7             | 1             | Address key used for an ended shop; live invite for a capture tenant; no Klaviyo event |
| `runtime/r4-a-shadow-fence`                  | 5             | 0             | Shadow mode called a live Shopify session or the video provider; no sampling event     |
| `r4-b-tenant-fencing`                        | 24            | 5             | Checkouts, updates, refresh jobs, programs and summaries for ended shops; no lock wait |
| `r4-c-request-fencing`                       | 13            | 3             | Request rows, sent emails, reminders and suppressions for ended shops; a deadlock      |
| `r4-d-tenant-fencing`                        | 23            | 0             | Merchant writes accepted for ended shops; `could not obtain lock` on `review`          |
| `r4-d-erasure-translation-lease`             | 4             | 0             | Lease rows left after erasure                                                          |
| `r4-d-translation-lock-order`                | 1             | 0             | `could not obtain lock` on the lease row                                               |
| `r4-e-video-lifecycle`                       | 6             | 5             | No lock wait on the tenant row; redacting shop's asset changed by a webhook            |
| `r4-e-feeds-lifecycle`                       | 8             | 1             | Tokens rotated and feeds served for ended shops                                        |
| `r4-e-checkout-cro-lifecycle`                | 4             | 1             | Attribution and rollup rows written for ended shops                                    |
| `r4-e-integration-delivery-lifecycle`        | 3             | 1             | Address decrypted for an ended shop; claim held after a crash                          |
| `api/r4-f-store-reviews`                     | 2             | 2             | 400 instead of 404; oversized body swallowed                                           |
| `api/w0d-store-reviews` (1 new test)         | 1             | 20            | 400 instead of 404 for a shop ended under a cached key                                 |
| `service/w0c-widget-bundle` (3 new tests)    | 3             | 26            | Widget refresh queued by customers/redact on an ended shop                             |
| `service/requests-and-host` ([5.9] changed)  | 1             | 28            | A request row created after uninstall                                                  |
| `store/decided-reviews-indexes` (1 new test) | 1             | 2             | `decision_reverts_target` still present                                                |
| `service/webhooks-and-billing` (types only)  | 0             | 17            | Not a behavior change. See `REPORT.md`.                                                |
| `service/security-hardening` (types only)    | 0             | 15            | Not a behavior change. See `REPORT.md`.                                                |

- **No crash counted as red:** I grouped all 106 failure messages. None is an import error, a missing export or a syntax error. Each is a refused-call check, a row count, a lock check or a status check.
- **Guards that pass both ways:** 19 tests in the new files pass on both trees by design. They check the active path still works, and that an uninstalled shop can still erase, scrub and take late billing webhooks. Workers broke the guard on purpose for the key ones and saw them fail. See `REPORT.md`.

**Admin, on the unfixed code:** `studio-server` › "proxies PATCH for one sampling campaign…" failed with `expected 405 to be 200`. The other 30 tests passed. After the fix, all 31 pass.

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
| (next)    | This receipt and `REPORT.md`                                                    |
