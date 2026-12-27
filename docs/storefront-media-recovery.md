# Clearing an empty media filter

When no reviews include photos or videos, the all-reviews widget now says that no reviews match the filter. An unfiltered empty feed still says “No reviews yet.” The [product page](storefront-filters.md) and all-reviews widget share the translated message and Clear filters button.

To reproduce, load two text-only reviews, sort by lowest rating, then press Space on With photos & video. Tab past the sort menu to Clear filters and press Enter. Focus returns to the media button, which is no longer pressed. The first page comes back in the selected order. The global rating summary still describes both reviews.

## Local verification

The French regression in `packages/reviews-widgets/test/i18n.test.ts` failed on `fb89a219` because the filtered list had no matching status message. The widget, theme and public filter selection passed 390 tests after the fix. The core artifact grew from 24,545 to 24,573 bytes with default gzip and from 24,481 to 24,513 at level 9 under Node 24.22.2. Both must remain below 25,000 bytes.

From the repository root, use the pinned Node runtime. The browser verifier needs Playwright Core and its Chromium build. Set `PLAYWRIGHT_CORE_PATH` if the package is outside the module search path. An optional output directory argument saves the focused button screenshots.

```sh
repo-run pnpm build:widgets --check
repo-run pnpm --filter @archwayai/reviews-widgets typecheck
repo-run pnpm exec vitest run --maxWorkers=2 packages/reviews-widgets/test \
  test/domain/theme-widget-i18n.test.ts test/domain/widgets-w1a-theme.test.ts \
  test/domain/theme-check-static.test.ts test/domain/w0c-widgets-theme.test.ts \
  test/api/w1b-public-filters.test.ts
repo-run node packages/reviews-widgets/scripts/verify-filters.mjs
repo-run node packages/reviews-widgets/scripts/verify-sort-layout.mjs
for run in 1 2 3; do
  repo-run node packages/reviews-widgets/scripts/verify-media-recovery.mjs || exit 1
done
```

The [browser check](../packages/reviews-widgets/scripts/verify-media-recovery.mjs) loads the shipped script with a local theme dictionary. It intercepts every request and serves two synthetic reviews one at a time. Each keyboard path requires exactly four reads for initial load, sorting, filtering and clearing. The final query must match the sorted query before filtering. Every subsequent pair of actions requires two reads.

## Local timings in milliseconds

Chromium 159.0.8154.6 on macOS. Each run warms up with ten filter and clear cycles, then records 100 more. The table pools three runs, using sorted samples 150, 285 and 297 of 300 for each action. Timings span a simulated click through the corresponding DOM change and include browser request interception. They exclude paint, real network and database work. The highest individual run p99 was 35.9 ms for clearing on the French fixture. These measurements vary with machine load.

| Scope and fixture            | Action | p50 |  p95 |  p99 |
| ---------------------------- | ------ | --: | ---: | ---: |
| All, English, 1440 px light  | Filter | 2.6 |  9.6 | 26.8 |
| All, English, 1440 px light  | Clear  | 2.8 | 10.0 | 20.7 |
| Store, French, 390 px dark   | Filter | 2.5 |  7.8 | 13.3 |
| Store, French, 390 px dark   | Clear  | 2.6 |  7.9 | 18.2 |
| Product, Arabic, 320 px dark | Filter | 1.9 |  6.4 |  8.8 |
| Product, Arabic, 320 px dark | Clear  | 2.2 |  5.7 |  8.5 |

The Shopify block offers all and store scopes. The web component also accepts a product ID. Headless hosts must provide the localized dictionary and select `theme="auto"` or `theme="dark"` on dark backgrounds. A dark page with the default light widget can leave the heading hard to read. Rating summary counts and star labels still use English. Screen reader announcements, physical devices and installed Shopify Plus and Archway Commerce storefronts remain unverified.
