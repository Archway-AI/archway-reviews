// @vitest-environment happy-dom
// The browser half of the SSR story: server HTML already holds the custom element tags, then
// `defineArchwayElements()` upgrades them in place and they render from the API as before.
import { afterEach, describe, expect, it } from "vitest";
import {
  ArchwayElement,
  ArchwayReviews,
  ArchwayStarBadge,
  ELEMENTS,
  defineArchwayElements,
} from "../src/elements/index.ts";
import { createMockApi } from "../src/elements/mock-api.ts";

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("browser hydration", () => {
  it("upgrades server-rendered tags and renders them", async () => {
    const mock = createMockApi({
      publicKey: "pk_test",
      reviews: [
        {
          id: "r1",
          subjectKind: "product",
          productId: "p1",
          rating: 5,
          title: "Great",
          body: "Warm and sturdy.",
          authorName: "Sam",
          verifiedBuyer: true,
          insiderLabel: null,
          incentiveDisclosed: false,
          submittedAt: "2026-12-01T10:00:00.000Z",
          replies: [],
          media: [],
        },
      ],
    });
    ArchwayElement.defaults = {
      publicKey: "pk_test",
      apiOrigin: "https://api.test",
      fetchImpl: mock.fetch,
    };
    // What a server render leaves in the page before any script runs.
    document.body.innerHTML =
      '<archway-star-badge product-id="p1"></archway-star-badge>' +
      '<archway-reviews product-id="p1" show-media-strip="false"><p id="ssr">Server reviews</p></archway-reviews>';
    const badge = document.querySelector("archway-star-badge")!;
    const hub = document.querySelector("archway-reviews")!;
    expect(hub.shadowRoot).toBeNull();

    defineArchwayElements();
    defineArchwayElements();

    for (const [tag, ctor] of ELEMENTS) expect(customElements.get(tag)).toBe(ctor);
    expect(ArchwayElement.prototype).toBeInstanceOf(HTMLElement);
    expect(badge).toBeInstanceOf(ArchwayStarBadge);
    expect(hub).toBeInstanceOf(ArchwayReviews);
    await until(() => !!hub.shadowRoot?.querySelector(".ar-card"), "hub cards");
    expect(hub.shadowRoot!.querySelector("[part=review-body]")?.textContent).toBe(
      "Warm and sturdy.",
    );
    await until(() => !!badge.shadowRoot?.textContent?.includes("1"), "badge count");
  });
});
