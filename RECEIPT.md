# Wave 1 integration receipt: `parity/wave1-integrated`

## Result

All seven checks in §7 pass on `57869a3dddf7f5238b3a31012d98ef93733bc6c4`. There are 0 test failures. Nothing was pushed or merged, and `main` is untouched.

- Branch: `parity/wave1-integrated`
- Base: `parity/wave0-integrated` at `bdbe3ed`
- Checked HEAD: `57869a3`. One later commit adds only this file and `REPORT.md`.

## Checks

I ran these on `57869a3`, one at a time, with nothing else running.

| #   | Command                    | Exit | Result                                                                                |
| --- | -------------------------- | ---- | ------------------------------------------------------------------------------------- |
| 1   | `pnpm typecheck`           | 0    | Root, admin and widgets packages: no errors                                           |
| 2   | `pnpm lint`                | 0    | oxlint: 0 errors, 21 warnings. Prettier: "All matched files use Prettier code style!" |
| 3   | `pnpm boundaries:check`    | 0    | `boundaries ok`                                                                       |
| 4   | `pnpm build:widgets`       | 0    | `archway-reviews.js` is 76,608 raw and 24,775 gzip bytes. The limit is 25,000.        |
| 5   | `pnpm build:admin`         | 0    | Built. Only Vite's existing warning about chunks over 500 kB.                         |
| 6   | `pnpm test --maxWorkers=2` | 0    | 212 files passed. 4,096 tests passed, 33 skipped, 0 failed. No type errors. 199 s.    |
| 7   | `pnpm test:admin`          | 0    | 49 files passed. 1,332 tests passed, 0 failed.                                        |

The 33 skipped tests were skipped before this work, too. The count was the same on the Wave 1-B lane receipt.

### Lint warnings

None of the 21 warnings are errors. Two are new in Wave 1:

- the `__ARCHWAY_DEMO__` build flag in `dom.ts` (`no-underscore-dangle`);
- `shaped` in `public-reads.ts` (`consistent-function-scoping`).

The rest are in test helpers and older files.

### Widget bundle (check 4)

- `cmp packages/reviews-widgets/dist/archway-reviews.js extensions/theme-app-extension/assets/archway-reviews.js` printed nothing and exited 0. The two files are byte-identical. Both have SHA-256 prefix `c454dda13bd22993`.
- My own gzip check of the asset with Python gave 24,696 bytes at level 9 and 24,760 at level 6. The build script reports 24,775.
- Headroom under the 25,000-byte limit is 225 bytes by the build script's count.
- `git status` was clean after the build, so the committed asset and showcase match a fresh build.

## Migrations

`0032` (wave0), then `0033`, `0034`, `0035` and `0036` (Wave 1), in order with no gaps.

`test/store/w1-app-role-grants.test.ts` checks the `reviews_app` grants on the 7 new Wave 1 tables:

- every table allows select and insert, but not truncate;
- RLS is enabled and forced on every table;
- the abuse tables do not allow update;
- the SMS tables allow delete.

## End-to-end test

`test/runtime/w1-client-e2e.test.ts` has 11 tests. It drives the real W1-A client (`createApi` from `packages/reviews-widgets/src/elements/api.ts`) against `createNodeReviewsServer` over HTTP, with Postgres 18 behind it. Nothing in between is stubbed. It covers M1 to M10.

I checked that it can fail. I removed the client's `params.delete("q")` on the feed, and the M2 test failed with the server's 400. Then I put the line back.

## Commits after the merges

| Commit    | What                                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------- |
| `ed49ee6` | QR: refuse dot segments and `%2e`, keep subpath storefronts, 400 for a bad `p`, no `p` on `/qr/store` |
| `5f52e3a` | Perf hotfix: median bound 250 ms; `explainPage` runs as `reviews_app` with `app.tenant_id` set        |
| `26a0b82` | Grants test for the Wave 1 tables                                                                     |
| `bdd9930` | W1-C §5                                                                                               |
| `7f525d9` | M11 CORS                                                                                              |
| `533f307` | W1-B §4, M6, M7                                                                                       |
| `c2988f4` | W1-D §6 SMS and advisories                                                                            |
| `5d88aaa` | Liquid §2.2 and W1-D Liquid advisories                                                                |
| `f0333ac` | M8 and M10                                                                                            |
| `f9cc626` | W1-A client §2 and M1 to M10 (client side); bundle                                                    |
| `6cadc03` | End-to-end test                                                                                       |
| `57869a3` | Prettier fix in `app.ts`                                                                              |
