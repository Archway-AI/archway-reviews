// Entry for the static showcase page (`examples/widgets-showcase.html`). It points every element
// at an in-memory mock API, so the page works from file:// with no network.

import { parseReview } from "./elements/api.ts";
import { ArchwayElement, defineArchwayElements, openLightbox } from "./elements/index.ts";
import { DEMO } from "./elements/demo-fixtures.ts";
import { createMockApi, type MockApi } from "./elements/mock-api.ts";
import { mediaItems } from "./elements/types.ts";

declare global {
  interface Window {
    /** The mock API behind the page. `calls` lists every request, for a browser verifier. */
    __archwayMock?: MockApi;
    /** Opens the lightbox on every demo photo and video. Used by the "Open lightbox" button. */
    __archwayShowcase?: { readonly openLightbox: (index?: number) => void };
  }
}

const mock = createMockApi({ ...DEMO, latencyMs: 150 });

ArchwayElement.defaults = {
  publicKey: DEMO.publicKey,
  apiOrigin: "https://mock.archway.test",
  fetchImpl: mock.fetch,
};

defineArchwayElements();

window.__archwayMock = mock;
window.__archwayShowcase = {
  openLightbox(index = 0) {
    const items = mediaItems(
      mock.reviews.flatMap((review) => {
        const parsed = review.media.length > 0 ? parseReview(review) : null;
        return parsed ? [parsed] : [];
      }),
    );
    openLightbox(items, Math.min(Math.max(index, 0), Math.max(items.length - 1, 0)));
  },
};
