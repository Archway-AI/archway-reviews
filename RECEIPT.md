# Release candidate receipt: `parity/release-rc` (R3 patch)

## Result

All checks pass on `143946c`. There are 0 test failures. Nothing was pushed or merged. `main` is untouched (still `d5e9b42`).

- Branch: `parity/release-rc`.
- Checked HEAD: `143946c` (all code and tests). One later commit changes only this file and `REPORT.md`.
- I ran the checks on the committed tree, one at a time, in this order, with nothing else running.
- No check was piped through `grep` or `tail`. Each exit code below is the command's own.

## Checks

| #   | Command                                            | Exit | Result                                                                                                     |
| --- | -------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`                                   | 0    | Root, admin and widgets packages: no errors.                                                               |
| 2   | `pnpm lint`                                        | 0    | oxlint: 0 errors, 67 warnings (R2: 67). None is in a file this patch added. Prettier: all files formatted. |
| 3   | `pnpm boundaries:check`                            | 0    | `boundaries ok`                                                                                            |
| 4   | `pnpm build:widgets && pnpm build:widgets --check` | 0, 0 | Every committed output matches a fresh build. `git status` stayed clean.                                   |
| 5   | `pnpm build:admin`                                 | 0    | Built. Only Vite's existing warning about chunks over 500 kB.                                              |
| 6   | `pnpm test --maxWorkers=2`                         | 0    | 266 files passed. 5,194 tests passed, 33 skipped, 0 failed. No type errors. 259 s.                         |
| 7   | `pnpm test:admin`                                  | 0    | 64 files passed. 1,543 tests passed, 0 failed.                                                             |
| 8   | `git status`, refs, migration diff                 | —    | Clean tree. `main` is at `d5e9b42`. The remote has no `parity/release-rc`. `0032`/`0033` diff is empty.    |

### Notes

- **Test count:** 59 more than R2 (5,135), in 5 new files. 15 are the CSS shrink test. 31 are the static Theme Check test (10 Liquid files × 3 rules, plus 1). 13 are the tenant tests: collection 4, incentives 4, erasure 3, test send 2. The 33 skipped tests were skipped before this work too.
- **Admin tests:** the count is the same as R2 (1,543). The admin change only adds one result reason.
- **Remote:** `origin` is the local bundle `archway-reviews-d5e9b42.bundle`. `git ls-remote --heads origin` lists no `release-rc` head.
- **Migrations:** `git diff origin-main-b2c259a -- migrations/0032_* migrations/0033_*` prints nothing.

## Widget size

| File                 | R2 gzip  | R3 gzip  | Under 25,000 by |
| -------------------- | -------- | -------- | --------------- |
| `archway-reviews.js` | 24,758 B | 24,705 B | 295 B           |

Measured with the build's own `gzipSync` level 9, the same method the CI budget test uses. The 24,700-byte target was missed by 5 bytes. See `REPORT.md`.

## Red, then green

Each test below failed on the `e2168b2` code and passes on `143946c`. Commit `baa0126` adds the tests alone, before the fix commit.

| Test                                                                              | Before the fix                                | After  |
| --------------------------------------------------------------------------------- | --------------------------------------------- | ------ |
| `collection-inactive-tenant` › refuses every token call after uninstall           | failed (8 assertions)                         | passed |
| `collection-inactive-tenant` › refuses every token call after shop/redact         | failed (8 assertions)                         | passed |
| `collection-inactive-tenant` › orphan blob, shop is redacted mid-upload           | failed with the guard removed (see report)    | passed |
| `incentives-inactive-tenant` › step 3 locks the tenant first… after uninstall     | failed: step 3 never waited on the tenant     | passed |
| `incentives-inactive-tenant` › step 3 locks the tenant first… after shop/redact   | failed: step 3 never waited on the tenant     | passed |
| `incentives-inactive-tenant` › sends no email after uninstall between the steps   | failed: the coupon email was sent             | passed |
| `incentives-inactive-tenant` › sends no email after shop/redact between the steps | failed: the coupon email was sent             | passed |
| `erasure-lock-order` › eraseReview waits on the tenant row first                  | failed: never waited on the tenant            | passed |
| `erasure-lock-order` › a batch erasure waits on the tenant row first              | failed: never waited on the tenant            | passed |
| `erasure-lock-order` › a shop/redact erasure checks its cycle first               | failed: `could not obtain lock` on `review`   | passed |
| `email-templates` › refuses a test send for a shop that is uninstalled            | failed: 200 instead of 409                    | passed |
| `email-templates` › refuses a test send for a shop that is asked to redact        | failed: 200 instead of 409                    | passed |
| `theme-check-static` › `blocks/reviews.liquid`, all three rules                   | failed on the `e2168b2` Liquid (subagent run) | passed |
| `css-shrink` › keeps every rule of each template                                  | new code; failed 6 templates under a mutation | passed |

## Commits on this branch

| Commit    | What                                                                                      |
| --------- | ----------------------------------------------------------------------------------------- |
| `6d504ff` | Merge `origin/main` `b2c259a` (PR #81, #82, #83). Parity migrations renumbered 0034–0042. |
| `e3f4023` | Rollup watermark, inactive-tenant gates, regression tests, storefront i18n, scale test    |
| `a19432f` | R1 receipt and report                                                                     |
| `8378aa8` | R2: active-tenant fences on product groups, custom questions and QR; hygiene; tests       |
| `e2168b2` | R2 receipt and report                                                                     |
| `baa0126` | R3 regression tests (fail on `e2168b2` code)                                              |
| `143946c` | R3 fixes: tenant fencing, erasure lock order, theme check, bundle headroom                |
| (next)    | This receipt and `REPORT.md`                                                              |
