# @archwayai/reviews-widgets

Storefront review widgets for Shopify themes, Hydrogen, Next.js and plain HTML. They ship as Shadow
DOM Web Components, so your theme CSS cannot break them and they cannot break your theme.

- **Small.** The storefront script is under 25 kB gzip (24.5 kB today). The review, question and
  report forms load on first use from a separate 13.2 kB gzip chunk.
- **No framework runtime.** Zero dependencies. The same elements work in React, Preact, Vue, Svelte,
  Liquid and hand-written HTML.
- **18 locales.** English, Spanish, French, German, Italian, Portuguese, Dutch, Swedish, Danish,
  Norwegian, Finnish, Polish, Japanese, Korean, Chinese, Turkish, plus Arabic and Hebrew with full
  right-to-left layout.
- **SEO that stays safe.** Product and AggregateRating JSON-LD is serialized so review text can
  never close the `<script>` tag or inject markup.
- **SSR renderers.** Render the full review section to HTML on the server, then let the elements
  take over in the browser.
- **Typed.** DOM element types, JSX intrinsic elements for React 19, Preact and Solid, and full
  declarations for every export.

Try it live in the [storefront playground](https://github.com/Archway-AI/archway-reviews/tree/main/examples/playground) with
`pnpm demo:playground`, or open the static build in [`docs/demo/`](https://github.com/Archway-AI/archway-reviews/tree/main/docs/demo).

## Install

```sh
npm install @archwayai/reviews-widgets
```

You can also skip npm. Copy `dist/archway-reviews.js` and `dist/archway-reviews-forms.js` into the
same folder on your site and load the first one.

```html
<script src="/assets/archway-reviews.js" defer></script>
```

The script fetches `archway-reviews-forms.js` from the folder it was loaded from. Set `formsUrl` in
the page config if the chunk lives somewhere else.

## Quickstart

Every example needs two values from Archway Reviews Studio. The `publicKey` starts with `pk_` and is
safe to expose in the browser. The `apiOrigin` is the URL of your Reviews API, for example
`http://localhost:3000` for the local Docker stack.

### Plain HTML

```html
<script>
  window.ArchwayReviewsConfig = {
    publicKey: "pk_your_public_key",
    apiOrigin: "https://reviews.example.com",
  };
</script>
<script src="/assets/archway-reviews.js" defer></script>

<!-- Near the product title -->
<archway-star-badge product-id="nw-mug" href="#reviews"></archway-star-badge>

<!-- The full review section with histogram, filters, photos, Q&A and the write-a-review form -->
<archway-reviews
  id="reviews"
  product-id="nw-mug"
  product-name="Stoneware Pour-Over Mug"
  product-url="https://shop.example.com/products/stoneware-pour-over-mug"
  jsonld="true"
></archway-reviews>

<!-- Store-wide social proof -->
<archway-reviews-carousel scope="all" per-view="3"></archway-reviews-carousel>
<archway-ugc-gallery scope="all" layout="masonry"></archway-ugc-gallery>

<!-- A dedicated reviews page -->
<archway-all-reviews scope="all" page-size="10"></archway-all-reviews>

<!-- A tab pinned to the side of every page -->
<archway-floating-tab position="right"></archway-floating-tab>
```

The Shopify theme app extension writes the same config as JSON, which also works on any page.

```html
<script type="application/json" id="archway-reviews-config">
  { "publicKey": "pk_your_public_key", "apiOrigin": "https://reviews.example.com" }
</script>
```

Each element resolves `publicKey` and `apiOrigin` in this order. First its own `public-key` and
`api-origin` attributes, then the `#archway-reviews-config` script, then
`window.ArchwayReviewsConfig`, then `ArchwayElement.defaults`. There is no default origin. Without
both values an element keeps its server-rendered HTML and makes no request.

### React 19 and Shopify Hydrogen

Custom elements only exist in the browser, so register them inside `useEffect`. The dynamic import
keeps the element code out of your server bundle, and the type import adds the tags to
`React.JSX.IntrinsicElements`.

```tsx
import { useEffect } from "react";
import type {} from "@archwayai/reviews-widgets/react";

export function ProductReviews({ productId, title }: { productId: string; title: string }) {
  useEffect(() => {
    void import("@archwayai/reviews-widgets/elements").then(
      ({ ArchwayElement, defineArchwayElements }) => {
        ArchwayElement.defaults = {
          publicKey: "pk_your_public_key",
          apiOrigin: "https://reviews.example.com",
        };
        defineArchwayElements();
      },
    );
  }, []);

  return (
    <section>
      <archway-star-badge product-id={productId} href="#reviews" />
      <archway-reviews id="reviews" product-id={productId} product-name={title} page-size="5" />
    </section>
  );
}
```

`defineArchwayElements()` is idempotent, so calling it from several components is safe. In Hydrogen,
pass the Shopify product ID (the numeric part of the GID) or whatever ID you sync to Archway.

For Preact, Solid or React 18, import `@archwayai/reviews-widgets/jsx` instead. It types the global
`JSX` namespace.

### Next.js App Router

Put the widgets in a client component. Server components can render it like any other component.

```tsx
// app/products/[handle]/product-reviews.tsx
"use client";

import { useEffect } from "react";
import type {} from "@archwayai/reviews-widgets/react";

export function ProductReviews({ productId }: { productId: string }) {
  useEffect(() => {
    void import("@archwayai/reviews-widgets/elements").then(
      ({ ArchwayElement, defineArchwayElements }) => {
        ArchwayElement.defaults = {
          publicKey: process.env.NEXT_PUBLIC_ARCHWAY_PUBLIC_KEY ?? "",
          apiOrigin: process.env.NEXT_PUBLIC_ARCHWAY_API_ORIGIN ?? "",
        };
        defineArchwayElements();
      },
    );
  }, []);

  return (
    <>
      <archway-star-badge product-id={productId} href="#reviews" />
      <archway-reviews id="reviews" product-id={productId} locale="en" />
      <archway-reviews-carousel scope="all" per-view="3" />
    </>
  );
}
```

```tsx
// app/products/[handle]/page.tsx
import { ProductReviews } from "./product-reviews";

export default async function Page({ params }: { params: Promise<{ handle: string }> }) {
  const { handle } = await params;
  return <ProductReviews productId={handle} />;
}
```

Attribute names stay kebab-case in JSX. TypeScript checks every attribute and its allowed values.

### Server-side rendering and Product JSON-LD

The root entry has no DOM dependency, so it runs in Node, Hydrogen, Remix, Next.js route handlers
and edge runtimes. Render the section on the server for instant paint and crawlable reviews.

```ts
import { fetchProductReviews, renderReviewsWidgetSectionHtml } from "@archwayai/reviews-widgets";

const apiOrigin = "https://reviews.example.com";
const publicKey = "pk_your_public_key";
const productId = "nw-mug";

const page = await fetchProductReviews({ apiOrigin, publicKey, productId, limit: 10 });

const html = renderReviewsWidgetSectionHtml({
  subjectKind: "product",
  summary: page.summary,
  reviews: page.reviews,
  page: { pageSize: 10, nextCursor: page.nextCursor },
  locale: "en",
  theme: page.config?.theme ?? null,
  config: { publicKey, productId },
  jsonLd: {
    productId,
    productName: "Stoneware Pour-Over Mug",
    productUrl: "https://shop.example.com/products/stoneware-pour-over-mug",
  },
});
```

The output is one `<section>` with the star summary, the review list, verified buyer and material
connection disclosures, and at most one Product JSON-LD block. Store reviews never emit Product
markup. To make the server HTML interactive, call `hydrateReviewsWidgets({ root: document, apiOrigin })`
in the browser.

If your page already has a Product JSON-LD node, pass its `@id` as `jsonLd.existingProductIdRef`
so the reviews attach to it. For JSON-LD on its own, use `buildProductReviewsJsonLd()` and
`serializeSafeJsonLd()`, or `renderProductJsonLdScript()` for a ready `<script>` tag.

Smaller renderers are exported too, including `renderStarBadgeHtml`, `renderReviewListHtml`,
`renderRatingHistogramHtml`, `renderProductQaHtml` and `buildProductQaJsonLd`.

## Package entry points

| Import                                                | What you get                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------ |
| `@archwayai/reviews-widgets`                          | SSR renderers, JSON-LD, API client, hydration and telemetry (ESM)  |
| `@archwayai/reviews-widgets/elements`                 | The custom element classes and `defineArchwayElements()` (ESM)     |
| `@archwayai/reviews-widgets/react`                    | Types only. Adds the tags to React 19 `React.JSX`                  |
| `@archwayai/reviews-widgets/jsx`                      | Types only. Adds the tags to the global `JSX` namespace            |
| `@archwayai/reviews-widgets/archway-reviews.js`       | The self-registering storefront script (IIFE) for a `<script>` tag |
| `@archwayai/reviews-widgets/archway-reviews-forms.js` | The on-demand forms, lightbox and JSON-LD chunk the script loads   |

Both ESM entries import cleanly in bare Node with no DOM globals. The storefront script also exposes
`window.ArchwayReviews.configure({ publicKey, apiOrigin })` for headless pages that learn their
config late.

## Elements

Booleans are on unless the value is `"false"`, except `jsonld` and `allow-video`, which are off
unless the value is `"true"`.

### Attributes on every element

| Attribute    | Values                    | Default                                                      |
| ------------ | ------------------------- | ------------------------------------------------------------ |
| `public-key` | `pk_...`                  | Page config, then `window.ArchwayReviewsConfig`              |
| `api-origin` | URL                       | Page config, then `window.ArchwayReviewsConfig`              |
| `theme`      | `light`, `dark`, `auto`   | Page config `theme`, then the Studio theme                   |
| `star-style` | `star`, `heart`, `circle` | Page config `starStyle`, then the Studio theme               |
| `locale`     | BCP 47 tag                | The page's `<html lang>`. Sets `dir="rtl"` for `ar` and `he` |

### `<archway-star-badge>`

| Attribute         | Notes                                                 |
| ----------------- | ----------------------------------------------------- |
| `product-id`      | The product to summarize                              |
| `rating`, `count` | Render from known values with no network request      |
| `href`            | Makes the badge a link, usually to `#reviews`         |
| `show-count`      | Show the review count. Default on                     |
| `show-value`      | Show the numeric average. Default on                  |
| `hide-empty`      | Hide the badge when there are no reviews. Default off |

### `<archway-reviews>`

| Attribute                           | Notes                                                              |
| ----------------------------------- | ------------------------------------------------------------------ |
| `product-id`                        | Required                                                           |
| `product-name`, `product-url`       | Used by the write-a-review form and JSON-LD                        |
| `product-sku`, `product-image`      | Added to the Product JSON-LD. `product-image` must be an https URL |
| `product-schema-id`                 | JSON-LD `@id`. Defaults to `product-url` plus `#product`           |
| `store-name`                        | Shown in the form and disclosures                                  |
| `page-size`                         | Reviews per page                                                   |
| `layout`                            | `list`, `grid` or `cards`. Defaults to the Studio theme            |
| `show-histogram`, `show-ai-summary` | Rating breakdown and the disclosed AI summary                      |
| `show-attributes`, `show-topics`    | Attribute rollups and topic filter chips                           |
| `show-qa`, `show-media-strip`       | Questions and answers, and the photo strip                         |
| `show-write-review`, `show-group`   | The write button and the product family badge                      |
| `allow-video`                       | Offer video uploads in the form. Off unless `"true"`               |
| `jsonld`                            | Append Product and FAQPage JSON-LD. Off unless `"true"`            |
| `translate`                         | Ask for disclosed machine translations. Default on                 |
| `telemetry`                         | Engagement beacons. Set `"false"` to turn them off                 |

For a variant picker, add a child `<template data-review-variants="PRODUCT_ID">` holding one
`<option value="VARIANT_ID">Name</option>` per variant. A `#review-<id>` URL hash scrolls to that
review once the list loads.

### `<archway-reviews-carousel>`

| Attribute    | Notes                                                         |
| ------------ | ------------------------------------------------------------- |
| `scope`      | `product`, `store` or `all`. Defaults to `product` with an ID |
| `product-id` | Required for `scope="product"`                                |
| `per-view`   | Cards visible at once, 1 to 4. Default 3                      |
| `limit`      | Reviews to load, 1 to 50. Default 12                          |
| `media-only` | Only reviews with photos or videos. Default off               |
| `heading`    | Optional heading text                                         |

### `<archway-ugc-gallery>`

| Attribute    | Notes                               |
| ------------ | ----------------------------------- |
| `scope`      | `product`, `store` or `all`         |
| `product-id` | Required for `scope="product"`      |
| `layout`     | `grid` or `masonry`. Default `grid` |
| `columns`    | 2 to 6. Default 4                   |
| `limit`      | Tiles to load, 1 to 50. Default 24  |
| `heading`    | Optional heading text               |

### `<archway-all-reviews>`

| Attribute   | Notes                                      |
| ----------- | ------------------------------------------ |
| `scope`     | `product`, `store` or `all`. Default `all` |
| `page-size` | Reviews per page, 1 to 50. Default 10      |
| `heading`   | Defaults to the localized "All reviews"    |

### `<archway-floating-tab>`

| Attribute    | Notes                               |
| ------------ | ----------------------------------- |
| `position`   | `left` or `right`. Default `right`  |
| `label`      | Defaults to the localized "Reviews" |
| `product-id` | Open on this product's reviews      |

`<archway-media-lightbox>` is registered too. The other elements open it, and so does
`window.ArchwayReviews.openLightbox(items, index)`.

## Theming

Set `--ar-*` custom properties on `:root`, any ancestor, or the element itself. They pass through
the shadow root. The merchant's Studio theme from the API applies underneath, so your CSS always
wins.

```css
:root {
  --ar-accent: #7c3a1d;
  --ar-star-color: #b5651d;
  --ar-radius: 4px;
  --ar-font-family: "Iowan Old Style", Georgia, serif;
}
```

| Property                          | Controls                 | Light default  |
| --------------------------------- | ------------------------ | -------------- |
| `--ar-font-family` or `--ar-font` | Font stack               | `inherit`      |
| `--ar-text` or `--ar-fg`          | Body text                | `#1c1917`      |
| `--ar-muted`                      | Secondary text           | `#57534e`      |
| `--ar-bg`                         | Widget background        | `#fff`         |
| `--ar-surface`                    | Cards and panels         | `#fafaf9`      |
| `--ar-border`                     | Borders and dividers     | `#e7e5e4`      |
| `--ar-accent`                     | Buttons and links        | `#44403c`      |
| `--ar-accent-text`                | Text on the accent color | `#fff`         |
| `--ar-star-color` or `--ar-star`  | Filled stars             | The text color |
| `--ar-star-empty`                 | Empty stars              | `#d6d3d1`      |
| `--ar-radius`                     | Corner radius            | `10px`         |

When both names of a pair are set, the first one wins. `theme="dark"` swaps the defaults for a dark
palette and keeps any token you set. `theme="auto"` follows `prefers-color-scheme`.

## Translations

Element chrome defaults to English. To translate it, put the strings for one locale in a JSON
script on the page. The Shopify theme app extension ships all 18 in
`extensions/theme-app-extension/locales/`, under `archway_reviews.widget`.

```html
<script type="application/json" data-archway-i18n>
  { "reviews": "Avis", "write_review": "Rédiger un avis" }
</script>
```

The SSR renderers localize on their own through the `locale` option.

## Security

- Review text is always set as text, never as HTML.
- JSON-LD output escapes `<`, `>`, `&`, U+2028 and U+2029, so no review can end the script block.
- Media and link URLs must be `https:` or same-origin paths. Other schemes are dropped.
- The forms chunk loads with the storefront script's CSP nonce.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
