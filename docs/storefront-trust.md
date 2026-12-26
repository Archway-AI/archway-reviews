# Storefront trust indicators

**S02 is partially implemented.** The review list explains existing public signals on each review. The work covers Shopify theme markup, the shared storefront Web Components and English and localized headless HTML renderers. It does not qualify the vendors' featured picks, pop-ups, video or testimonial layouts.

## What shoppers see

Each applicable badge stays visible in a native `summary`. Enter or Space opens its explanations. A review with no indicators has no disclosure control. A gallery tile stays a single button and grows to fit its labels. Its lightbox offers the same disclosure control as a review card. Escape returns focus to the tile.

| Public signal                                                       | Shopper presentation                                                                                                                                        |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verifiedBuyer` is true and `showVerifiedBadge` is enabled          | Verified Buyer. A purchase is linked to this review.                                                                                                        |
| `insiderLabel` is present                                           | Separate employee or affiliation badge. The reviewer is connected to the brand.                                                                             |
| `incentiveDisclosed` is true or `incentiveDisclosure` contains text | Separate incentive badge. The free product disclosure retains the explicit exchange for an honest review. A general incentive never implies a free product. |

The [public projection](../src/service/public-reads.ts) supplies the flags and labels. A purchase link can include a [matched imported order](../src/service/canonical-import.ts). The widget has no evidence of the issuing platform, verification method or rating conditions for a particular review. It makes no third-party certification claim. It reads no private order or identity fields. Hiding the verified badge leaves both disclosures in place. It never changes review selection, ratings, ordering or JSON-LD.

## Host setup

Shopify uses the Reviews Core embed and review block. All 20 theme dictionaries contain the new messages. Publish the corresponding locale files and both sibling scripts together when the release gate is cleared. The optional forms chunk remains lazy. The trust control itself loads no extra script or API response.

Headless callers pass `locale` and the merchant's `showVerifiedBadge` to `renderReviewListHtml`. For Web Components, merge `widgetTrustLabels(locale)` into the host's existing page dictionary before the widget starts. Assign JSON through a text node when constructing this in the browser.

```ts
import { widgetTrustLabels } from "@archwayai/reviews-widgets";

const labels = { ...widgetTrustLabels(locale), ...storefrontLabels };
const dictionary = document.createElement("script");
dictionary.type = "application/json";
dictionary.setAttribute("data-archway-i18n", "");
dictionary.textContent = JSON.stringify(labels);
document.head.append(dictionary);
```

Use only one dictionary per page. When embedding JSON in server-generated HTML, escape literal `<` and `>` as Unicode escapes before interpolation. Headless strings follow the existing 18-language resolution rules, including `nb` to `no` and English fallback. Shopify has separate Traditional Chinese and regional Portuguese files. The legacy `free_product` key is the general incentive label. The `sample` key describes an explicit free product. Known service labels are translated and other disclosure text stays escaped as supplied.

## Local evidence

The candidate built from `e704f0e` measured 24,922 gzip bytes at level 9 on Node 24.22.2, down from 24,927. Default gzip measured 24,978 bytes. The separate forms chunk measured 5,910 at level 9, down from 6,199. The first implementation measured 25,195. Reusing the DOM helpers, simplifying SVG paths and removing an unused locale set from the browser bundle kept the interactive core under 25,000 bytes.

The Chromium 159.0.8154.6 fixture loads the real theme asset with four synthetic reviews. Each product mount makes four local mock API reads for reviews, attributes and topics. Opening and closing the control adds zero requests. The route measurement starts with a fresh element, includes the intercepted API responses and ends at forced layout of the first trust control. The core is already loaded. The toggle measurement includes click and forced layout. Each distribution uses 100 sequential samples after 10 warmups, in milliseconds.

| Host fixture | Width, theme and language               | Route p50 |  p95 |  p99 | Toggle p50 / p95 / p99 | Card height closed / open |
| ------------ | --------------------------------------- | --------: | ---: | ---: | ---------------------: | ------------------------: |
| Theme        | 1440 light English                      |       7.4 | 14.4 | 19.0 |        0.1 / 0.2 / 0.2 |              143 / 206 px |
| Theme        | 390 dark French                         |       5.6 |  8.6 | 10.5 |        0.1 / 0.2 / 0.2 |              216 / 300 px |
| Theme        | 320 dark Arabic                         |       5.6 |  9.9 | 12.2 |        0.1 / 0.2 / 0.2 |              216 / 279 px |
| Headless     | 390 light German, verified badge hidden |       6.0 | 10.6 | 11.8 |        0.1 / 0.2 / 0.2 |              235 / 298 px |
| Headless     | 1440 dark English                       |       5.9 |  8.1 |  9.4 |        0.1 / 0.2 / 0.2 |              143 / 206 px |

The fixture checks keyboard activation, visible focus, escaped custom text, independent disclosures on a one-star review, RTL and gallery clipping. In a two-photo lightbox, moving from a focused disclosure with either arrow key must keep focus on the corresponding navigation button. The headless runs also exercise the server-rendered HTML. All five recorded zero horizontal overflow. The local Archway UI audit passed light and dark desktop and mobile checks.

Reproduce with the repository's Node and pnpm versions, an installed Playwright Core and its Chromium browser. Set `PLAYWRIGHT_CORE_PATH` to the package path if it is outside module resolution. Pass an optional output directory for screenshots.

```sh
pnpm build:widgets --check
pnpm exec vitest run --maxWorkers=1 packages/reviews-widgets/test test/domain/*widget*.test.ts test/domain/theme-check-static.test.ts test/service/w0c-widget-bundle.test.ts
node packages/reviews-widgets/scripts/verify-trust.mjs
node packages/reviews-widgets/scripts/verify-filters.mjs
```

These timings exclude production network, database and paint latency. Shopify Liquid coverage is static. Connected Shopify Plus and Archway Commerce stores, licensed reference vendors, screen readers, translated copy review and production performance remain unverified.
