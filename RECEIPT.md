# Wave 2 integration receipt: `parity/wave2-integrated`

## R2 surgical patch

All seven checks pass on `5ba9338`. There are 0 test failures. Nothing was pushed or merged, and `main` is untouched (still `d5e9b42`).

- Checked HEAD: `5ba9338` (all code fixes and tests). One later commit changes only this file and `REPORT.md`.
- I ran the checks on the committed tree, one at a time, in this order, with nothing else running.

| #   | Command                      | Exit | Result                                                                                                                         |
| --- | ---------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `pnpm typecheck`             | 0    | Root, admin and widgets packages: no errors                                                                                    |
| 2   | `pnpm lint`                  | 0    | oxlint: 0 errors, 63 warnings (R1: 65). None in `lazy-forms-remote.ts`. Prettier: "All matched files use Prettier code style!" |
| 3   | `pnpm boundaries:check`      | 0    | `boundaries ok`                                                                                                                |
| 4   | `pnpm build:widgets`         | 0    | `archway-reviews.js` is 74,854 raw and 24,545 gzip bytes. The limit is 25,000.                                                 |
| 4b  | `pnpm build:widgets --check` | 0    | Every committed output matches a fresh build. `git status` was clean after both builds.                                        |
| 5   | `pnpm build:admin`           | 0    | Built. Only Vite's existing warning about chunks over 500 kB.                                                                  |
| 6   | `pnpm test --maxWorkers=2`   | 0    | 255 files passed. 5,036 tests passed, 33 skipped, 0 failed. No type errors. 229 s.                                             |
| 7   | `pnpm test:admin`            | 0    | 1,528 tests passed, 0 failed.                                                                                                  |
| 8   | `git status`, `git log main` | —    | Clean tree. No remote branch contains `5ba9338`. `main` is at `d5e9b42`, as before.                                            |

### New tests (15 backend and widget, 1 Studio)

| File                                                      | Tests | Red on the old code                                                                   |
| --------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------- |
| `packages/reviews-widgets/test/lazy-forms-remote.test.ts` | 11    | 6 failed (clobbered `currentScript`, http base, clobbered global in loader and entry) |
| `test/service/w2b-ai-topics.test.ts` (lock order)         | 1     | Failed: "no backend ever waited on a lock"                                            |
| `test/service/inactive-tenant-public-reads.test.ts`       | 2     | Both failed: topic page summary still `count: 4`                                      |
| `packages/reviews-widgets/test/showcase-mobile.test.ts`   | 1     | Failed: `overflow-wrap` was `''`                                                      |
| `apps/admin/test/r1-reviews-views.test.tsx`               | 1     | Failed: rejected review showed "Translate into"                                       |

R1 had 5,021 backend tests and 1,527 Studio tests. 5,021 + 15 = 5,036 and 1,527 + 1 = 1,528.

### Widget bundle (check 4)

| File                                                             | Raw     | Gzip   |
| ---------------------------------------------------------------- | ------- | ------ |
| `extensions/theme-app-extension/assets/archway-reviews.js`       | 74,854  | 24,545 |
| `extensions/theme-app-extension/assets/archway-reviews-forms.js` | 13,299  | 5,726  |
| `examples/widgets-showcase.html`                                 | 131,760 | 42,752 |

Headroom under the 25,000-byte limit is 455 bytes (R1: 582).

## R1: Wave 2 integration

### Result

All seven checks in §8 pass on `5bcdbc6`. There are 0 test failures. Nothing was pushed or merged, and `main` is untouched.

- Branch: `parity/wave2-integrated`
- Base: `parity/wave1-integrated`
- Checked HEAD: `5bcdbc6`. One later commit adds only this file and `REPORT.md`.

### Checks

I ran these on the tree committed as `5bcdbc6`, one at a time and in this order, with nothing else running. Logs are in `coverage/s8-*.log` (not committed).

| #   | Command                      | Exit | Result                                                                                |
| --- | ---------------------------- | ---- | ------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`             | 0    | Root, admin and widgets packages: no errors                                           |
| 2   | `pnpm lint`                  | 0    | oxlint: 0 errors, 65 warnings. Prettier: "All matched files use Prettier code style!" |
| 3   | `pnpm boundaries:check`      | 0    | `boundaries ok`                                                                       |
| 4   | `pnpm build:widgets`         | 0    | `archway-reviews.js` is 74,422 raw and 24,418 gzip bytes. The limit is 25,000.        |
| 4b  | `pnpm build:widgets --check` | 0    | Every committed output matches a fresh build, including the new forms chunk.          |
| 5   | `pnpm build:admin`           | 0    | Built. Only Vite's existing warning about chunks over 500 kB.                         |
| 6   | `pnpm test --maxWorkers=2`   | 0    | 253 files passed. 5,021 tests passed, 33 skipped, 0 failed. No type errors. 210 s.    |
| 7   | `pnpm test:admin`            | 0    | 62 files passed. 1,527 tests passed, 0 failed.                                        |

The 33 skipped tests were skipped before this work, too. The count is the same as on the Wave 1 receipt.

#### Earlier runs that failed

- Lint failed once on Prettier formatting in two files (`src/api/webhooks.ts`, `test/service/w0d-qa-answers.test.ts`). I formatted them and restarted the sequence.
- `pnpm test` failed twice with 1 failure in `moderation-alerts` ("reads the time after the tenant lock"). The cause was a background integration enqueue that locked the tenant row. I fixed it in `planForEvent` (see `REPORT.md`) and restarted the whole sequence from check 1. The run above is that restart.

#### Lint warnings

None of the 65 warnings are errors. W1 had 21. Most of the new ones are in W2 lane test files (`consistent-function-scoping`, `no-shadow`). Outside tests, the new ones are:

- `lazy-forms-remote.ts`: `onload` and `onerror` instead of `addEventListener` (2);
- `sampling.ts`: `consistent-function-scoping` on three helpers;
- `integration-delivery.ts`: `no-shadow` on `leaseUntil`.

#### Widget bundle (check 4)

| File                                                             | Raw     | Gzip   |
| ---------------------------------------------------------------- | ------- | ------ |
| `extensions/theme-app-extension/assets/archway-reviews.js`       | 74,422  | 24,418 |
| `extensions/theme-app-extension/assets/archway-reviews-forms.js` | 13,301  | 5,728  |
| `examples/widgets-showcase.html`                                 | 131,593 | 42,704 |

- Headroom under the 25,000-byte limit is 582 bytes.
- The forms chunk loads only when a shopper opens a form. It is not counted against the limit, because the page does not load it up front.
- `git status` showed no new changes after the build, so the committed outputs match a fresh build.

### Migrations

`0032` to `0040`, in order with no gaps. 0037 to 0040 are the Wave 2 migrations. Each new table has row-level security and inline grants to `reviews_app`. 0035 gained an inline grant for `custom_question_definition`. `scripts/grant-app-role.sql` grants on every table and refuses to run when `reviews_app` is a superuser or has BYPASSRLS.

### Commits on this branch

| Commit    | What                                                                           |
| --------- | ------------------------------------------------------------------------------ |
| `c049329` | Merge `feat/studio-reviews-ia-overhaul`                                        |
| `b1ee96b` | Merge W2-A (0037)                                                              |
| `ba44d07` | Hosted form script and custom-question messages after W2-A; Studio IA polish   |
| `7673d2e` | Merge W2-B (0038)                                                              |
| `eb2fd7b` | Merge W2-C (0039)                                                              |
| `5fa9c0b` | Merge W2-D (0040)                                                              |
| `5bcdbc6` | Gate fixes, storefront Wave 2 features, Studio IA, W1 advisories, review fixes |
| `7b2b7be` | R1 receipt and report                                                          |
| `5ba9338` | R2: forms loader clobbering, erasure lock order, inactive-tenant reads, polish |
