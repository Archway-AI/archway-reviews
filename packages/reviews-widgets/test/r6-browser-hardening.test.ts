// @vitest-environment happy-dom
// R6 widget hardening:
// - an element with id="ArchwayReviews" (or two of them) is a named property of `window` in a
//   browser. It must not stop the loader from exposing `window.ArchwayReviews`. A second copy of
//   the script keeps the API object the first copy set.
// - the SSR renderer checks https URLs without `URL.canParse`, which Safari 15.4 lacks.
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderReviewListHtml, type WidgetReviewItem } from "../src/index.ts";

type Api = NonNullable<Window["ArchwayReviews"]>;

/** Loads a fresh copy of the storefront entry, as a second `<script>` tag would. */
async function loadEntry(): Promise<void> {
  vi.resetModules();
  await import("../src/browser.ts");
}

/** What a browser puts at `window.ArchwayReviews` for one or two elements with that id. */
function clobber(value: unknown): void {
  (window as unknown as { ArchwayReviews: unknown }).ArchwayReviews = value;
}

afterEach(() => {
  delete window.ArchwayReviews;
  document.body.replaceChildren();
});

describe("window.ArchwayReviews on a page that has an element with that id", () => {
  it("replaces a single clobbering element with the API", async () => {
    const div = document.createElement("div");
    div.id = "ArchwayReviews";
    document.body.append(div);
    clobber(div);

    await loadEntry();

    const api = window.ArchwayReviews as Api;
    expect(api).not.toBe(div);
    expect(typeof api.configure).toBe("function");
    expect(typeof api.openLightbox).toBe("function");
  });

  it("replaces a collection of clobbering elements with the API", async () => {
    for (let i = 0; i < 2; i++) {
      const a = document.createElement("a");
      a.id = "ArchwayReviews";
      document.body.append(a);
    }
    clobber(document.querySelectorAll("#ArchwayReviews"));

    await loadEntry();

    expect(typeof window.ArchwayReviews?.configure).toBe("function");
  });

  it("replaces a form whose `configure` is a field, not a function", async () => {
    const form = document.createElement("form");
    const field = document.createElement("input");
    field.name = "configure";
    form.append(field);
    document.body.append(form);
    clobber(Object.assign(form, { configure: field }));

    await loadEntry();

    expect(window.ArchwayReviews).not.toBe(form);
    expect(typeof window.ArchwayReviews?.configure).toBe("function");
  });

  it("keeps the first API object when the script loads twice", async () => {
    await loadEntry();
    const first = window.ArchwayReviews;
    expect(typeof first?.configure).toBe("function");

    await loadEntry();

    expect(window.ArchwayReviews).toBe(first);
  });
});

describe("SSR media URLs without URL.canParse", () => {
  const review: WidgetReviewItem = {
    id: "r1",
    subjectKind: "product",
    productId: "p1",
    rating: 5,
    title: "Great",
    body: "Loved it.",
    authorName: "Sam",
    verifiedBuyer: false,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: "en",
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [],
    media: [
      { id: "m1", kind: "image", url: "https://cdn.example/a.jpg", width: null, height: null },
      { id: "m2", kind: "image", url: "https://[bad", width: null, height: null },
    ],
  };

  it("keeps a valid https image and drops an unparsable one", () => {
    const original = Object.getOwnPropertyDescriptor(URL, "canParse");
    Object.defineProperty(URL, "canParse", { value: undefined, configurable: true });
    try {
      const html = renderReviewListHtml([review]);
      expect(html).toContain('src="https://cdn.example/a.jpg"');
      expect(html).not.toContain("[bad");
    } finally {
      if (original) Object.defineProperty(URL, "canParse", original);
      else delete (URL as { canParse?: unknown }).canParse;
    }
  });
});
