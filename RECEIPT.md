# Receipt: Studio Reviews IA overhaul

Branch `feat/studio-reviews-ia-overhaul`, base `02aca3a`. Nothing pushed.

## Commits

- `f3dbe7d` fix(studio): replace "decided" jargon in moderation copy
- `9f3be00` feat(studio): open Reviews on All reviews with a card feed and a Needs review count

## Gates

All runs were on this worktree on 2026-12-24. The shell here blocks `$?`, so "Exit 0" means the tool reported success. It reports a non-zero exit as a failure, as it did for the first failing test run.

| Command                     | Exit | Result                                                                                                                                                                                                         |
| --------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`            | 0    | No errors (root and admin).                                                                                                                                                                                    |
| `pnpm lint`                 | 0    | 0 errors, 15 warnings. All 15 are in root `test/` files this change does not touch. Prettier is clean.                                                                                                         |
| `pnpm run boundaries:check` | 0    | `boundaries ok`                                                                                                                                                                                                |
| `pnpm run build:admin`      | 0    | Built. Vite warns that the main chunk is over 500 kB (732.58 kB). I did not build the base, so I can't say if the warning is new. This change adds one small component, so it is unlikely to cause it (guess). |
| `pnpm test:admin`           | 0    | 45 files, 1273 tests passed. Baseline before the change: 44 files, 1255 tests.                                                                                                                                 |
| `pnpm test`                 | 0    | 180 files passed; 3461 tests passed, 33 skipped; no type errors.                                                                                                                                               |

`pnpm test` covers only root `test/**`. It ran before the last admin-only copy fixes. No backend file changed, so it was not rerun.

## What the new tests prove

`apps/admin/test/reviews-ia-overhaul.test.tsx` (18 tests):

- `/reviews` with no tab, or a bad tab, opens All reviews.
- `#moderation`, `/moderation`, `/replies`, `/qa`, `?tab=queue`, `?tab=published`, `?tab=all` and `?tab=qa` resolve to the right tab. `studioHref` turns `all` into `published`.
- Collect and Catalog & feeds keep their paths.
- Needs review shows the pending count pill. The queue panel has no `data-rating`, no star icon, no "out of 5" and no "5.0". `listDecidedReviews` is never called while the queue tab is open.
- The pill is hidden while the count loads and when it is zero.
- An empty queue offers "View all reviews", which switches to All reviews.
- All reviews is the default panel with the summary strip, the four status chips, and cards (no table). No "Decided" or "Unpublished" text.
- The Compact table toggle shows the table with the "Status" and "Reviewed" headers, and toggles back.
- A status chip on page 2 goes back to page 1. Clear filters resets every filter and the unsubmitted search text.
- Reply on a card opens the drawer with the "Your reply" box focused. The drawer shows no "Decided" or "Unpublish" text.
- "Review now" in the summary switches to Needs review.
- All four summary tiles show "-" while loading, never 0.
- Card content: stars, a tabular "5.0", Hidden, Verified buyer, Incentive disclosed, Anonymous, "Product 8123" for a GID, attribute and media pills, Reply, Details, no `font-mono`. Long bodies collapse behind "Read full review".
- No file in `apps/admin/src/studio` names Inter or Instrument Serif. KPI numbers use `font-sans tabular-nums`, not mono.

Existing tests changed: the tab order assertion, one hard-coded cache key that assumed 10 per page, and the Unpublish and "not decided" strings.

## Not checked

- No browser runs here, so I did not look at the pages at 1440 px or 390 px, or in dark mode. Overflow safety rests on the classes (`min-w-0`, `flex-wrap`, `truncate`, `overflow-wrap`), not on a screenshot.
- No live Shopify or Commerce store was used. All UI tests use the sample client.
