# Product review filters

The product widget starts with all variants and the latest reviews. Shoppers can combine one variant with rating, text search, media, verified purchase, topic and up to six different single-choice buyer answers. A second answer for the same question replaces the first. At six, other questions become unavailable until the shopper removes a selection. The All button clears filters and keeps the sort order. Counts in the rating summary and aggregate JSON-LD continue to describe the whole product.

The product and all-reviews controls distinguish sorting reviews with media first from showing only reviews with media. The theme supplies translated control names, search guidance and sort labels through its existing dictionary. Missing keys use the English defaults. The product search needs at least two characters including a letter or number. Clearing it preserves the selected order. The [rendered check](../packages/reviews-widgets/scripts/verify-filters.mjs) covers English, French and Arabic, including a multiword search and clearing it while sorted. The synthetic search fixture does not measure PostgreSQL relevance or native translation quality.

The product widget announces how many filtered reviews are visible so far. The all-reviews page announces just the newly loaded batch. The Shopify embed supplies both messages. Headless hosts can put `review_progress` (with `{shown}` and `{total}`) and `reviews_loaded` (with `{shown}`) in the page’s `script[data-archway-i18n]` JSON dictionary. Keep each placeholder once, in the order your language needs. If the product total is unknown, the widget uses the count-only message. It clears the announcement for an empty result. A change to the dictionary takes effect the next time the widget renders the message.

Signed invitation forms use the current verified order when a new review is submitted. The product gets a variant only when every line for that product identifies the same valid variant. A change to the buyer, eligible line or variant evidence during the write can invalidate the submission. An edit cannot reassign a review to a different variant. Unattributed on-site reviews remain product-only. The selected shopper filter never supplies purchase evidence.

## Bind a catalog

For a headless storefront, render a template inside the widget before mounting it. Escape catalog fields and use the product and variant IDs stored with Reviews. Include the complete set of choices. The widget copies only option values and text into its native select.

```html
<archway-reviews public-key="PUBLIC_KEY" product-id="hat">
  <template data-review-variants="hat">
    <option value="blue">Blue</option>
    <option value="red">Red</option>
  </template>
</archway-reviews>
```

Changing products requires matching template data for the next product. If the template is absent, empty or for a different product, the picker stays hidden. The picker makes no catalog request. Changing a filter restarts pagination. The first buyer answer retains the legacy `attributeKey` and `attributeValue` parameters. Additional answers use `attribute.<key>`. The list API combines these pairs with `variantId` and the other filters. The `filter-change` event retains `attribute` for the first pair and includes `attributes` for additional pairs.

The Shopify Reviews block emits escaped numeric IDs and variant titles for products with 2–50 variants. It checks [the product variant count](https://shopify.dev/docs/api/liquid/objects/product) before rendering to avoid an incomplete picker beyond the [Liquid loop limit](https://shopify.dev/docs/api/liquid/tags/for). Check imported IDs against the catalog before enabling the block. A host with a different ID scheme should supply the template with its own IDs. Products with more than 50 variants still have the other filters. No picker for those products has been verified on Shopify.

The theme app embed supplies filter labels, search guidance, sort choices and the report load error in 20 storefront locales. Both the product and all-reviews widgets start with the newest reviews. Choosing “Photos & videos first” moves reviews with media to the top and keeps text-only reviews. The “With photos & video” filter hides text-only reviews. Neither control changes the headline rating.

Headless hosts can supply [the widget dictionary](../extensions/theme-app-extension/locales/en.default.json) under `archway_reviews.widget` as a flat object in `script[type="application/json"][data-archway-i18n]` before mounting. Preserve the literal `{name}` in `filter_by` and `remove_filter`. Translate the five `sort_*` choices and the `sort_reviews` control label. Keep `sort_with_media` distinct from `with_media`. The optional `heading` attribute overrides the all-reviews heading. Set `locale` or the document language for text direction. Missing strings fall back to English. Some existing strings, including review counts, remain English.

## Verify locally

Use the pinned repository runtime and an installed Playwright Core with matching Chromium. Run at the repository root. Set `PLAYWRIGHT_CORE_PATH` to the installed module directory and `CHROMIUM_PATH` to the browser executable if the normal Playwright paths are unavailable.

```sh
repo-run pnpm build:widgets --check
repo-run pnpm --filter @archwayai/reviews-widgets typecheck
repo-run pnpm exec vitest run --maxWorkers=2 packages/reviews-widgets/test test/domain/theme-widget-i18n.test.ts test/domain/widgets-w1a-theme.test.ts test/domain/theme-check-static.test.ts test/domain/w0c-widgets-theme.test.ts test/api/w1b-public-filters.test.ts
repo-run node packages/reviews-widgets/scripts/verify-filters.mjs
repo-run node packages/reviews-widgets/scripts/verify-sort-layout.mjs
```

The sort layout script loads the all-reviews widget in each of the 20 theme locales at 320 px with 16 px page margins and 24 px inherited text. It checks the page width, the select bounds and the writing direction. Native picker menus and screen reader output still need device testing.

The filter script accepts an optional output directory for three screenshots. The script prints JSON lines with the browser version and raw timings. It intercepts every request, uses two synthetic reviews and checks the generated storefront scripts against the server query parser. It exercises keyboard selection, removal, reset, focus, RTL layout, the painted star fill bounds and stable structured data. After the timing samples it checks the localized search hint, tabs from the variant picker to the sort menu, and verifies both highest-first and lowest-first ordering against the two reviews. It fails the first report form download and verifies that a deliberate retry opens the form. No review or report is sent.

For each viewport the script alternates variants ten times to warm up, then records 100 changes. Times below are milliseconds from dispatch to the matching DOM update, including Playwright interception. Each run issued one list request per change. These local numbers exclude actual network, database and paint time.

| Chromium 161.0.8219.4 on macOS | p50 |  p95 |  p99 |
| ------------------------------ | --: | ---: | ---: |
| 1440 px, light, English        | 4.5 | 11.5 | 36.1 |
| 390 px, dark, French           | 3.3 |  7.2 | 16.2 |
| 320 px, dark, Arabic           | 3.4 |  6.1 |  8.6 |

In a separate Chromium 159.0.8154.6 run with the final event listeners, the same three p50 / p95 / p99 measurements were 1.8 / 2.4 / 8.1, 1.7 / 2.3 / 3.2 and 1.8 / 2.4 / 3.2 ms. Browser versions and host load differ across runs.

After the loader and translation corrections the level 9 gzip build on Node 24.22.2 measured 24,927 bytes for the core script, up from 24,716 at `402ddd3`. This leaves 73 bytes under the 25,000-byte gate. Default Node gzip measured 24,984 bytes. The optional forms script measured 6,199 bytes at level 9, up from 5,843. Serve both scripts in the same directory and update them together. The core fetches the shared forms script on first use of Write, Ask or Report. Existing cached form methods remain available if a newer method is missing.

Local evidence covers synthetic browser interactions, static Shopify markup and the PostgreSQL-backed public API suite. Live Shopify rendering, a connected Commerce catalog, actual assistive technology, native-language review, large variant catalogs and production latency remain unverified.

Form loading gives up after 15 seconds, releases all waiting controls and removes the script element. The next deliberate attempt may load it again. All 20 theme files cover report reasons, group and form labels, success and retry text. Chromium 159.0.8154.6 rechecked localized report labels and keyboard recovery after the change, with 119 list requests at each width. The 100-switch p50/p95/p99 measurements were 3.8/11.8/15.2 ms in English, 3.4/7.6/12.6 ms in French and 4.0/11.2/20.0 ms in Arabic. These are separate runs under different loads.
