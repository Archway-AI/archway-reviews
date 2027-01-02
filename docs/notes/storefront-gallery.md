# Storefront gallery keyboard navigation and empty lists

The gallery keeps focus on its pagination button while the next page loads. Repeated activation makes one request. If the shopper stays on the button, focus moves to the first new tile. If the last page contains only reviews already shown, the last tile receives focus before the button disappears. Leaving the gallery while waiting keeps focus outside. On a failed request, the existing button retries the same cursor. The gallery uses the theme's `show_more` label when available.

A gallery with no media stays hidden. Empty product, all-reviews and floating drawer lists expose the `no_reviews` message as a status. The [filtered list](storefront-media-recovery.md) still offers a separate way to clear filters.

## Reproduction

Run from the repository root with the pinned Node runtime and installed dependencies. The [browser verifier](../../packages/reviews-widgets/scripts/verify-gallery.mjs) needs Playwright Core and Chromium. If needed, supply the installed locations through `PLAYWRIGHT_CORE_PATH` and `CHROMIUM_PATH`. An optional output directory argument saves focused gallery screenshots.

```sh
repo-run pnpm build:widgets --check
repo-run pnpm --filter @archwayai/reviews-widgets typecheck
repo-run pnpm exec vitest run --maxWorkers=2 packages/reviews-widgets/test \
  test/domain/theme-widget-i18n.test.ts test/domain/w2a-widgets-locales.test.ts \
  test/domain/w0c-widgets-theme.test.ts test/domain/theme-check-static.test.ts \
  test/domain/widgets-w1a-theme.test.ts test/api/w1b-public-filters.test.ts
repo-run node packages/reviews-widgets/scripts/verify-gallery.mjs
```

The verifier loads the shipped script with the Shopify JSON embed and French dictionary, then the Archway Commerce headless window configuration and Spanish labels resolved from es-MX. Each configuration runs at 320, 390 and 1440 pixels in light and dark modes. The check holds the second page open during a second keypress, follows focus to a one-star photo, opens its disclosure, wraps through the lightbox with arrow keys, cycles focus in both directions and closes with Escape. Each case requires four local API reads, two for the paged gallery and two for the empty gallery and list. All requests are intercepted. The verifier also checks the review heading, media filter, active sort order and empty message. Theme and headless labels for sorting and filtering are checked across 20 storefront dictionaries, including Portuguese regional terms. The dialog controls still use English.

On the starting revision `7bc09955`, keyboard pagination in Chromium moved focus to the page body. A further Tab skipped the new photo. The change fixes that workflow and increases the storefront asset from 24,710 to 24,786 bytes with default gzip, under the 25,000-byte limit. Level nine measured 24,730 bytes.

These synthetic checks cover the public widget configuration, keyboard behavior and status markup. Installed themes, physical devices, translated lightbox controls, screen reader announcements and video playback require separate verification.
