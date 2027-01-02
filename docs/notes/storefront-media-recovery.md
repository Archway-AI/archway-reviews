# Clearing an empty media filter

When no reviews include photos or videos, the all-reviews widget now says that no reviews match the filter. An unfiltered empty feed still says “No reviews yet.” The [product page](storefront-filters.md) and all-reviews widget share the translated message and Clear filters button.

To reproduce, load two text-only reviews, sort by lowest rating, then press Space on With photos & video. Tab past the sort menu to Clear filters and press Enter. Focus returns to the media button, which is no longer pressed. The first page comes back in the selected order. The global rating summary still describes both reviews.

## Local verification

The French regression in `packages/reviews-widgets/test/i18n.test.ts` failed on `fb89a219` because the filtered list had no matching status message. The widget, theme and public filter selection passed 390 tests after the media fix. The core artifact grew from 24,545 to 24,573 bytes with default gzip and from 24,481 to 24,513 at level 9 under Node 24.22.2. Both must remain below 25,000 bytes.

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

The [browser check](../../packages/reviews-widgets/scripts/verify-media-recovery.mjs) loads the shipped script with a local theme dictionary. It intercepts every request and serves two synthetic reviews one at a time. Each keyboard path requires exactly four reads for initial load, sorting, filtering and clearing. The final query must match the sorted query before filtering. Every subsequent pair of actions requires two reads.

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

The Shopify block offers all and store scopes. The web component also accepts a product ID. Headless hosts must provide the localized dictionary and select `theme="auto"` or `theme="dark"` on dark backgrounds. A dark page with the default light widget can leave the heading hard to read. Screen reader announcements, physical devices and installed Shopify Plus and Archway Commerce storefronts remain unverified.

## Rating labels and counts

The product and all-reviews summaries, cards, rating filter chips, badges and floating tab use the page dictionary. Counts pair the translated Reviews or Verified buyers label with the number. This avoids guessing the correct noun form for a changing count. Each of the five histogram levels has a fixed translated label from the theme's plural forms. For example, the Arabic two-star row uses the dual form. The single-star row, filter chip and accessible removal label now agree.

Shopify supplies these strings through the existing app embed. On a headless page, merge `widgetTrustLabels(locale)` into the `data-archway-i18n` JSON before initializing the elements. Apply any merchant overrides last. The standalone `renderRatingHistogramHtml(summary, locale)` accepts the same optional locale. Hosts that omit the dictionary still get English defaults.

The locale check compares the headless dictionary, the page dictionary and the original theme phrases across 20 files. [The layout check](../../packages/reviews-widgets/scripts/verify-sort-layout.mjs) renders the translated breakdown, accessible star label and five rows at 320 px with large type. A French regression exercises a one-star selection, removal, card, floating tab and badge. Review-writing prompts and adjectives, loading announcements and decimal formatting are outside this change.

```sh
repo-run pnpm exec vitest run --maxWorkers=2 packages/reviews-widgets/test \
  test/domain/*widget*.test.ts test/domain/theme*.test.ts test/api/w1b-public-filters.test.ts
repo-run node packages/reviews-widgets/scripts/verify-trust.mjs
```

The expanded local suite passed 796 tests. The localized core measured 24,709 bytes with default gzip and 24,652 at level 9. Both the theme assets and offline showcase matched the rebuild. A repeat of the media check on the localized build yielded the following times in milliseconds from 100 samples per action, after the same ten warm-up cycles. These single runs cannot establish a speed change.

| Fixture          | Filter p50 | p95 |  p99 | Clear p50 | p95 |  p99 |
| ---------------- | ---------: | --: | ---: | --------: | --: | ---: |
| English, 1440 px |        2.5 | 6.9 | 14.7 |       2.3 | 8.2 | 16.5 |
| French, 390 px   |        1.9 | 4.7 |  7.3 |       2.1 | 5.2 |  8.0 |
| Arabic, 320 px   |        1.4 | 2.6 |  3.0 |       1.6 | 3.0 |  4.8 |
