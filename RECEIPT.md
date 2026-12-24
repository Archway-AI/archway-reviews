# Wave 1-A receipt: storefront Web Components and Shopify theme blocks

## Result

`@archwayai/reviews-widgets` now ships seven Shadow-DOM Web Components. The Shopify theme app extension mounts them.

- Code HEAD: `e2da0b1feb3d3b077924ea63011d14d33a8ff2dc` on `feat/parity-w1a-storefront-widgets`. This receipt is one commit on top of it.
- Base: `3a629e8` (Wave 0 integrated).
- Storefront bundle: **24,942 bytes gzip** (78,407 raw). This covers `dist/widgets.iife.js`, `dist/archway-reviews.js` and `extensions/theme-app-extension/assets/archway-reviews.js`, which are byte-identical. The ESM bundle `dist/index.js` is 24,772 bytes gzip.
- The build fails above 25,000 bytes gzip. That is "25 KB" read in decimal, so it also passes the 25,600-byte reading. The margin is 58 bytes, so any growth will trip the gate.
- Nothing was pushed or merged.

## What was built

The elements live in `packages/reviews-widgets/src/elements/`. Each uses `attachShadow({ mode: "open" })` and registers through an idempotent `define()`.

| Element                      | What it does                                                                                                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<archway-star-badge>`       | Shows stars, average and count. With `rating` and `count` attributes it makes no network call. Otherwise every badge requested in one task shares one `POST /v1/:pk/products/ratings-batch` call, so a 48-product grid makes 1 request (tested). `hide-empty` hides it. |
| `<archway-reviews>`          | The product-page hub. See below.                                                                                                                                                                                                                                        |
| `<archway-reviews-carousel>` | 1 to 4 cards per view by width. Prev/next buttons and arrow keys. `media-only`. Product, store or all scope.                                                                                                                                                            |
| `<archway-ugc-gallery>`      | Grid or masonry wall of photos and videos. Each tile has stars, the reviewer and the disclosures, and opens the lightbox.                                                                                                                                               |
| `<archway-floating-tab>`     | Docked `left` or `right`. Opens a slide-over drawer with the summary and reviews. Esc, focus trap and focus return.                                                                                                                                                     |
| `<archway-all-reviews>`      | The "Happy customers" page: store summary and histogram, media filter, sort, appended pages, and a retry when a load fails.                                                                                                                                             |
| `<archway-media-lightbox>`   | Shows a photo, or an MP4 or HLS video, beside the review. Esc, ArrowLeft and ArrowRight, focus trap, focus return, and one live position counter.                                                                                                                       |

The hub has:

- a summary bar;
- 5★ to 1★ histogram bars that filter by star when clicked and clear on a second click;
- a product group pill;
- an AI summary card with the positive and critical themes and a balanced badge;
- attribute and fit bars that filter when clicked;
- a media strip;
- debounced search, a sort select and filter chips;
- Reviews and Q&A tabs with keyboard support;
- review cards with helpful votes and a report control;
- load more, which appends;
- a write-a-review dialog with a star picker, custom questions, and photo and video upload;
- an ask-a-question form;
- optional Product and FAQPage JSON-LD in the light DOM.

Shared core:

- `types.ts` and `api.ts`: one typed client. Responses are parsed at the boundary.
- `dom.ts`: builds DOM through text nodes only, with a URL guard.
- `card.ts`: the one review card.
- `base.ts`: the theme tokens.
- `mock-api.ts`: an in-memory API.

Theming:

- The tokens are `--ar-font-family`, `--ar-accent`, `--ar-star-color`, `--ar-star-empty`, `--ar-bg`, `--ar-surface`, `--ar-border`, `--ar-text`, `--ar-muted` and `--ar-radius`.
- The `theme` attribute takes `light`, `dark` or `auto`.
- Every major region has a `part="…"` name.

Shopify (`extensions/theme-app-extension/`):

- `reviews-core.liquid` is the head app embed. It loads `archway-reviews.js` with `defer`, writes the JSON config (public key, API origin, theme, optional floating tab) with `| json`, and sets the `--ar-*` variables.
- `reviews.liquid` and `star-rating.liquid` keep their full server-rendered HTML inside the element, so the page has no layout shift and crawlers see the same HTML.
- `reviews-carousel.liquid`, `ugc-gallery.liquid` and `all-reviews.liquid` are new section blocks.
- The product id is the numeric Shopify id, the same form the existing server-rendered HTML and `host-rating-adapters.ts` use.

Build:

- `pnpm build:widgets` runs `pnpm --filter @archwayai/reviews-widgets build`.
- It writes `dist/` and the theme asset, and regenerates `examples/widgets-showcase.html`.
- `node scripts/build.ts --check` fails when a committed output is stale. `bundle.test.ts` asserts the same.

## Compliance invariants, and how they are checked

- **FTC default sort.** The default sort is `most_recent`, and the client always sends it. No layout filters out low ratings. Tests check that a 1★ review renders by default.
- **FTC disclosures.** The insider and "Incentivized Review" badges render on every card, gallery tile, drawer card and lightbox. No toggle hides them. Only the Verified Buyer badge follows the merchant toggle. Tests cover this with the toggle off.
- **FTC Q&A.** An answer is badged "Verified Buyer" only when the API says `verified_buyer` and the toggle is on. A missing or unknown kind parses as a plain shopper answer.
- **JSON-LD.** It is Product and FAQPage only, never for store reviews, and never LocalBusiness or Organization. On Shopify only the server-rendered Liquid prints it. The block never sets `jsonld`, so nothing is printed twice.
- **XSS.** No element uses `innerHTML`. The bundle test asserts the shipped bundle has none. Every `src`, `href` and `poster` passes `safeUrl`. Tests render hostile strings and check they stay text.
- **Isolation.** All styles live inside the shadow roots, and nothing is written to `document.head` (tested). The showcase includes a hostile host stylesheet.
- **Dependencies.** The package has zero runtime dependencies. `esbuild` and `happy-dom` are dev dependencies at versions already in the lockfile.
- **Backward compatibility.** Every existing export in `src/index.ts` is kept. One addition: `buildProductQaJsonLd` now accepts a narrower `WidgetFaqItem`, which `WidgetQaItem` still satisfies. All the existing widget tests pass.

## Verification (run at the code HEAD)

| Command                 | Result                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `pnpm typecheck`        | pass (root, admin, widgets)                                                                                  |
| `pnpm lint`             | pass. 0 errors, 6 warnings; 4 are new in this lane, listed under "Not done", and 2 were already in the repo. |
| `pnpm boundaries:check` | `boundaries ok`                                                                                              |
| `pnpm build:admin`      | pass                                                                                                         |
| `pnpm build:widgets`    | pass. IIFE 24,942 bytes gzip. `--check` reports no stale output.                                             |
| `pnpm test`             | 3416 passed, **1 failed**, 33 skipped (173 files). Type errors: none.                                        |
| `pnpm test:admin`       | 1160 passed (38 files)                                                                                       |

Widget package tests: 99 tests in 5 files (`core`, `reviews`, `layouts`, `browser`, `bundle`). Theme tests: `w0c-widgets-theme`, `r4-widgets-importers-feed` and the new `widgets-w1a-theme` all pass.

**The one failure is not from this lane.** `test/service/security-hardening.test.ts` ("enforces Customer Account token isolation…") also failed on the base SHA before any change, with the same message. The test passes `process.env.TEST_DATABASE_URL` as `DATABASE_URL`, and this droplet does not set that variable. So config parsing stops at `DATABASE_URL` before it reaches the `CHECKOUT_SIGNING_SECRET` check the test expects.

## Showcase fixture

`examples/widgets-showcase.html` is self-contained: the bundle and a mock API are inlined, and it opens from `file://` with no network. It has:

- all seven elements;
- a 12-badge collection grid that shows its own `ratings-batch` call count;
- a product-page hub with a server-rendered fallback;
- a light, dark and auto switcher and color pickers;
- a hostile host stylesheet.

A browser verifier can read `window.__archwayMock.calls`.

What I checked: the build worker loaded the generated showcase in happy-dom. Every element upgraded with no errors, and the 12-badge grid made exactly 1 batch call.

What I did not check: I did not render it in a real browser at 1440 px or 390 px. Running headless Chromium on this droplet needs a permission approval, and I may not approve prompts myself. So the visual layout, native `<dialog>` top-layer behavior, smooth-scroll carousel timing and video playback still need a real browser or Playwright pass.

## Contracts assumed (W1-B and W1-C)

The brief said to use the W1-B and W1-C documented contracts, but no contract document was available in this lane. I used the paths the brief names and wrote down the assumed shapes in the header comment of `packages/reviews-widgets/src/elements/api.ts`. Optional features (AI summary, group rollup, custom questions, attribute summary) treat a 404 as "off".

Assumed and not yet served by this repo:

- the `sort`, `rating`, `media`, `verified`, `q`, `attribute_key` and `attribute_value` query parameters on the product reviews route;
- `GET /v1/:pk/reviews?scope=store|all`;
- `POST …/ratings-batch`, `…/vote`, `…/report` and `…/reviews/:id/media`;
- `GET …/custom-questions` and `…/attribute-summary`. The client falls back to the existing `/attributes` route.

These shapes need confirming against the W1-B and W1-C receipts when the lanes are integrated.

## Not done, or known limits

- No real-browser screenshots (see above).
- The size margin is 58 bytes under the 25,000-byte gate.
- The widget text is English only. The Liquid server-rendered output still uses the theme locales.
- If you change `label` or `position` on an open floating-tab drawer, it rebuilds and focus drops. This is minor and was left as is.
- Four lint warnings in this lane's files are left:
  - `__archwayMock` and `__archwayShowcase` names in `showcase.ts`;
  - an empty `export {}` in `types/archway-reviews.d.ts`;
  - a nested helper in `widgets-w1a-theme.test.ts`.
