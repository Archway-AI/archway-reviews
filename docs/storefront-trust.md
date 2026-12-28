# Storefront trust indicators

**S02 is partially implemented.** The review list explains existing public signals on each review. The work covers Shopify theme markup, the shared storefront Web Components and English and localized headless HTML renderers. The opt-in carousel discloses the store’s selection. Provider video streaming, vendor equivalence, pop-ups and testimonial layouts still need qualification.

## What shoppers see

Each applicable badge stays visible in a native `summary`. Enter or Space opens its explanations. A review with no indicators has no disclosure control. A gallery tile stays a single button and grows to fit its labels. Its lightbox offers the same disclosure control as a review card. Escape returns focus to the tile.

| Public signal                                                       | Shopper presentation                                                                                                                                        |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verifiedBuyer` is true and `showVerifiedBadge` is enabled          | Verified Buyer. A purchase is linked to this review.                                                                                                        |
| `insiderLabel` is present                                           | Separate employee or affiliation badge. The reviewer is connected to the brand.                                                                             |
| `incentiveDisclosed` is true or `incentiveDisclosure` contains text | Separate incentive badge. The free product disclosure retains the explicit exchange for an honest review. A general incentive never implies a free product. |

The [public projection](../src/service/public-reads.ts) supplies the flags and labels. A purchase link can include a [matched imported order](../src/service/canonical-import.ts). The widget has no evidence of the issuing platform, verification method or rating conditions for a particular review. It makes no third-party certification claim. It reads no private order or identity fields. Hiding the verified badge leaves both disclosures in place. It never changes review selection, ratings, ordering or JSON-LD.

## Carousel selection

The carousel shows the first page of published reviews in most recent order. The element defaults to 12 and accepts a limit from 1 through 50. The Shopify theme editor offers 4 through 24. The carousel says “Recent reviews only” when a next page exists or when fewer reviews can be displayed than the published count. This includes a single page with a review missing its required disclosure. A media-filtered page says “Recent reviews with media only” even when all matches fit. These labels sit next to the merchant heading. A complete unfiltered page needs no selection notice. The full list and aggregate ratings stay unchanged. Merchants cannot pin or reorder individual reviews through this control.

Navigation respects the shopper’s current reduced-motion setting, including changes while the page is open. Use the [browser check](../packages/reviews-widgets/scripts/verify-carousel.mjs) to verify the selection labels, focus and final scroll position in both reading directions.

The Shopify embed supplies `recent_reviews`, `recent_media` and the carousel navigation labels in all 20 storefront dictionaries. Headless hosts receive them from `widgetTrustLabels(locale)`. Set the page or element direction before rendering and reload the element after a direction change. Previous and Next follow review order, while the left and right arrows follow the visual direction.

The merchant heading names the carousel when present. Otherwise the localized equivalent of “Customer reviews” names it. The buttons, carousel and slide role descriptions, and slide positions also use the page dictionary. Keep both `{index}` and `{total}` in any custom `carousel_position` translation. The total counts the slides in the carousel. An older dictionary without the new keys retains the English fallbacks.

## Store picks

Select the featured scope in the Shopify carousel block or mount `<archway-featured-reviews></archway-featured-reviews>` with the usual public key and API origin on a headless page. This is a store-wide selection. Product, media and limit settings apply only to the recent carousel. The selected carousel and its media dialog use `selected_by_store`, with the English fallback “Selected by the store”.

Enable this scope only after the store selection migrations, Studio controls and `GET /v1/:key/featured-reviews` are available. The endpoint returns up to 12 selected public reviews with `selection: "merchant"`. The component hides empty or unavailable selections and never substitutes recent reviews. An older core script leaves this element empty. Removing the element closes its dialog. When the element reconnects or changes keys, it clears the previous cards before fetching the new selection. The headline rating still covers the full public population.

Run `node packages/reviews-widgets/scripts/verify-selection.mjs` against the bundled assets. Its Shopify and Commerce pages use fixture responses. A live theme install, translations and host rollout need separate verification.

## Video in the dialog

The player uses native HLS when available. It offers a separate public MP4 only when the feed explicitly supplies one. Processed videos can have the same manifest in both URL fields. Never infer a public original or present a manifest as an MP4. If no source can play or the last source fails, a localized status replaces the player. A focused player returns focus to Close. The selection notice and disclosures stay visible.

Run `node packages/reviews-widgets/scripts/verify-featured-video.mjs` against the built assets. The script intercepts every request. It checks decoded frames, a keyboard seek of at least one second while paused, disclosure, focus and teardown. One fixture suppresses advertised HLS support. The other rejects the manifest if requested. It also injects a terminal error on a focused video. These checks do not prove provider HLS playback or Safari support.

Rebuild the 12-second silent MP4 test signal from the repository root using FFmpeg with libvpx. The clip uses VP9 so the local Chromium decoder can run without a provider. The script below writes to a new temporary file.

```sh
ffmpeg -n -f lavfi -i smptebars=size=160x90:rate=10:duration=12 -map_metadata -1 -an \
  -c:v libvpx-vp9 -threads 1 -g 10 -pix_fmt yuv420p -b:v 0 -crf 36 -movflags faststart \
  "${TMPDIR:-/tmp}/selection.mp4"
```

## Host setup

Shopify uses the Reviews Core embed and review block. All 20 theme dictionaries contain the new messages. Publish the corresponding locale files and both sibling scripts together when the release gate is cleared. The optional forms chunk loads when first needed, including direct calls to the element’s submission methods. Missing or incompatible form methods reject without sending a request. A subsequent explicit action may load the chunk again. The widget never replays a submission automatically. Check this with `node packages/reviews-widgets/scripts/verify-form-actions.mjs`. The trust control itself loads no extra script or API response.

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

Use only one dictionary per page. When embedding JSON in server-generated HTML, escape literal `<` and `>` as Unicode escapes before interpolation. Headless strings follow the existing 18-language resolution rules, including `nb` to `no` and English fallback. Shopify has separate Traditional Chinese and regional Portuguese files.

Pass the original locale tag to both the headless renderer and `widgetTrustLabels`. For a hydrated widget, also pass it as `config.locale`. Headless display uses Traditional Chinese for `zh-Hant`, `zh-TW`, `zh-HK` and `zh-MO`. An explicit script wins over the region. Plain `zh` and `zh-Hans` use Simplified Chinese. The Traditional Chinese labels follow the Taiwan theme dictionary. No regional copy review has been completed. The language service still resolves these tags to `zh`, so review translations may use a different script. The host still provides other controls such as Helpful and Report.

Run `pnpm test --maxWorkers=1 test/domain/theme-widget-i18n.test.ts test/domain/w2a-widgets-locales.test.ts test/domain/w2a-widgets-translation.test.ts test/domain/w2a-widgets-element.test.ts` for theme comparisons, rendering, hydration and translation requests. The browser checks below include Traditional Chinese disclosures at 320 and 1440 pixels and a keyboard carousel at 390 and 1440 pixels.

For topic filters, pass the same locale as the third argument of `renderTopicChipsHtml`. The section renderer and hydration already do this. Traditional and Simplified Chinese localize the navigation name, clear control, accessible sentiment and mention counts, and filtered empty state. Topic names keep their supplied text. Other languages retain the English controls. Negative topics stay in source order. The local Chromium check uses keyboard selection and clearing with intercepted reads. It measures rendering three topic buttons and forcing layout for 100 iterations after ten warmups, alternating filtered and unfiltered states.

The legacy `free_product` key is the general incentive label. The `sample` key describes an explicit free product. Known service labels are translated and other disclosure text stays escaped as supplied.

## Carousel evidence

The build and bundle test require fewer than 25,000 bytes at both Node's default gzip level and level 9. Grouping the shadow styles at the beginning of the bundle lets gzip reuse more repeated declarations. Each element mounts the same rules in the same order. The initial reviews page and its media are now reused without copying. The lazy forms script still loads only on demand.

| Core script on Node 24.22.2                      | Default gzip bytes | Level 9 bytes |
| ------------------------------------------------ | -----------------: | ------------: |
| Before changes at `3a1896f`                      |             24,999 |        24,942 |
| Styles grouped, original page handling           |             24,426 |        24,367 |
| Styles grouped and page data reused at `2d331ee` |             24,366 |        24,307 |
| With localized carousel controls                 |             24,442 |        24,384 |

The final build leaves 558 bytes at default compression and 616 at level 9. The separate forms script measures 5,916 and 5,910 bytes respectively. A local Chromium comparison mounted all seven elements from both assets and found byte-identical style text against `3a1896f`.

Chromium 159.0.8154.6 measured adjacent slide offsets of −316 px on the 320 px Arabic theme fixture and −386 px on the 390 px Hebrew headless fixture. The French theme and English headless fixtures both measured +479 px on desktop. All four opened with a one-star review, resolved localized accessible names and role descriptions, handled horizontal wheel scrolling, keyboard arrows and focus at both ends, and made one mock API read each. The Japanese regression checks a position template with the total first.

After a real wheel scroll, the fixture alternated the first two slides. It timed a dispatched scroll event through forced layout for 100 samples after 10 warmups. Across the four fixtures p50 fell below timer resolution, p95 was 0.1 ms and p99 ranged from 0.1 to 0.2 ms. These figures exclude browser painting, network and gesture animation. Physical touch devices and connected stores remain unverified.

## Earlier trust indicator evidence

The widget measured 24,939 gzip bytes at level 9 on Node 24.22.2, up from 24,927 at `e704f0e`. Default gzip measured 24,996 bytes. The mobile gallery and text direction fixes added 17 bytes at level 9 and 18 at the default level. The verified icon uses its existing SVG dimensions. Browser checks confirm it remains 12 by 12 pixels. The separate forms chunk measured 5,910 at level 9, down from 6,199. The first implementation measured 25,195. Reusing the DOM helpers, simplifying SVG paths and removing an unused locale set from the browser bundle kept the interactive core under 25,000 bytes.

The Chromium 159.0.8154.6 fixture loads the real theme asset with four synthetic reviews. Each product mount makes four local mock API reads for reviews, attributes and topics. Opening and closing the control adds zero requests. The route measurement starts with a fresh element, includes the intercepted API responses and ends at forced layout of the first trust control. The core is already loaded. The toggle measurement includes click and forced layout. Each distribution uses 100 sequential samples after 10 warmups, in milliseconds.

| Host fixture | Width, theme and language               | Route p50 | p95 | p99 | Toggle p50 / p95 / p99 | Card height closed / open |
| ------------ | --------------------------------------- | --------: | --: | --: | ---------------------: | ------------------------: |
| Theme        | 320 dark Arabic                         |       3.9 | 5.8 | 6.6 |        0.1 / 0.2 / 0.2 |              216 / 279 px |
| Headless     | 320 dark Arabic                         |       3.7 | 5.4 | 6.5 |        0.1 / 0.2 / 0.2 |              216 / 279 px |
| Theme        | 1440 light English                      |       3.3 | 4.3 | 6.7 |        0.1 / 0.2 / 0.2 |              143 / 206 px |
| Theme        | 390 dark French                         |       3.4 | 3.9 | 5.9 |        0.1 / 0.2 / 0.2 |              216 / 300 px |
| Headless     | 390 light German, verified badge hidden |       3.3 | 5.1 | 6.0 |        0.1 / 0.1 / 0.2 |              235 / 298 px |
| Headless     | 1440 dark English                       |       3.3 | 4.9 | 6.1 |        0.1 / 0.2 / 0.2 |              143 / 206 px |

The fixture checks keyboard activation, visible focus, escaped custom text, independent disclosures on a one-star review, RTL and gallery clipping. In a two-photo lightbox, moving from a focused disclosure with either arrow key must keep focus on the corresponding navigation button. The headless runs also exercise the server-rendered HTML. All six recorded zero horizontal overflow. The local Archway UI audit passed light and dark desktop and mobile checks.

The gallery reserves at least 5 rem for the photo above the gradient. Mobile retained 80 px and square desktop tiles retained 198 px in the fixture. The browser measured the placement of trailing punctuation in English and Arabic buyer text. Web Component review cards and lightboxes use `dir="auto"` on each title and body. Showing an original keeps its source language and direction, and switching back restores automatic direction. The headless HTML and Shopify fallback use automatic direction for untranslated titles and bodies in Arabic and Hebrew sections. The headless keyboard check opens English and Persian originals in the Arabic section. It measures trailing punctuation independently on a Latin-script title and a Persian body. Source languages can extend beyond the 18 widget languages. The headless renderer uses automatic direction on each original text element when the source language is outside that list. The Shopify fallback also isolates the original title and body. The corresponding Liquid checks are static.

Reproduce with the repository's Node and pnpm versions, an installed Playwright Core and its Chromium browser. Set `PLAYWRIGHT_CORE_PATH` to the package path if it is outside module resolution. Pass an optional output directory for screenshots.

```sh
pnpm build:widgets --check
pnpm exec vitest run --maxWorkers=1 packages/reviews-widgets/test test/domain/*widget*.test.ts test/domain/theme-check-static.test.ts test/service/w0c-widget-bundle.test.ts
node packages/reviews-widgets/scripts/verify-trust.mjs
node packages/reviews-widgets/scripts/verify-carousel.mjs
node packages/reviews-widgets/scripts/verify-headless-topics.mjs
node packages/reviews-widgets/scripts/verify-filters.mjs
```

These timings exclude production network, database and paint latency. Shopify Liquid coverage is static. Connected Shopify Plus and Archway Commerce stores, licensed reference vendors, screen readers, translated copy review and production performance remain unverified.
