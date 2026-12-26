// Entry for the static showcase page (`examples/widgets-showcase.html`). It points every element
// at an in-memory mock API, so the page works from file:// with no network. The build defines
// `__ARCHWAY_DEMO__` as true for this bundle only, so `safeUrl` accepts the `blob:` demo images.

import { parseReview } from "./elements/api.ts";
import { ArchwayElement, defineArchwayElements, openLightbox } from "./elements/index.ts";
import { DEMO, DEMO_ART } from "./elements/demo-fixtures.ts";
import { createMockApi, type MockApi, type MockReview } from "./elements/mock-api.ts";
import { mediaItems } from "./elements/types.ts";

declare global {
  interface Window {
    /** The mock API behind the page. `calls` lists every request, for a browser verifier. */
    __archwayMock?: MockApi;
    /** Opens the lightbox on every demo photo and video. Used by the "Open lightbox" button. */
    __archwayShowcase?: { readonly openLightbox: (index?: number) => void };
  }
}

/** Each demo art URL as a `blob:` URL of its SVG, made once. */
const blobs = new Map<string, string>();
function local(url: string | null | undefined): string | null {
  const svg = url ? DEMO_ART[url] : undefined;
  if (!url || svg === undefined) return url ?? null;
  let blob = blobs.get(url);
  if (!blob) {
    blob = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    blobs.set(url, blob);
  }
  return blob;
}

const reviews: MockReview[] = DEMO.reviews.map((review) => ({
  ...review,
  media: review.media.map((m) => ({ ...m, url: local(m.url), posterUrl: local(m.posterUrl) })),
}));

const mock = createMockApi({ ...DEMO, reviews, latencyMs: 150 });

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
