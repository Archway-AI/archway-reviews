// @vitest-environment happy-dom
// The storefront loader for the forms chunk (src/elements/lazy-forms-remote.ts) and the chunk's
// entry (src/forms-entry.ts). A page can clobber `document.currentScript` and
// `window.ArchwayReviewsForms` with named elements, so neither is trusted. Appended scripts are
// captured, not run: each test fires their `load` or `error` event itself.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let appended: HTMLScriptElement[];

beforeEach(() => {
  appended = [];
  vi.spyOn(document.head, "append").mockImplementation((...nodes) => {
    for (const node of nodes) if (node instanceof HTMLScriptElement) appended.push(node);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete window.ArchwayReviewsForms;
});

/** A fresh copy of the loader that ran while `current` was `document.currentScript`. */
async function loaderWith(current: unknown) {
  vi.resetModules();
  Object.defineProperty(document, "currentScript", { configurable: true, get: () => current });
  try {
    return await import("../src/elements/lazy-forms-remote.ts");
  } finally {
    Reflect.deleteProperty(document, "currentScript");
  }
}

function scriptAt(src: string | null): HTMLScriptElement {
  const script = document.createElement("script");
  if (src !== null) script.src = src;
  return script;
}

type WithForms = (use: () => void, failed: () => void) => void;
const open = (withForms: WithForms) =>
  new Promise<"used" | "failed">((resolve) =>
    withForms(
      () => resolve("used"),
      () => resolve("failed"),
    ),
  );

const STOREFRONT = "https://cdn.shop.example/assets/archway-reviews.js";

describe("forms chunk loader", () => {
  it.each([
    [
      "a named <img>",
      () => Object.assign(document.createElement("img"), { src: "https://evil.example/x.js" }),
    ],
    ["a plain object", () => ({ src: "https://evil.example/x.js" })],
    [
      "a script from another document",
      () => {
        const other = document.implementation.createHTMLDocument("other");
        const script = other.createElement("script");
        script.src = "https://evil.example/x.js";
        return script;
      },
    ],
  ])(
    "refuses a currentScript clobbered by %s and adds no script, on every try",
    async (_, make) => {
      const { withForms } = await loaderWith(make());
      for (const attempt of [1, 2]) {
        const result = open(withForms);
        expect(appended, `attempt ${attempt}`).toEqual([]);
        expect(await result).toBe("failed");
      }
    },
  );

  it.each([
    ["an http script on another origin", "http://evil.example/assets/archway-reviews.js"],
    ["a javascript: URL", "javascript:alert(1)"],
    ["a data: URL", "data:text/javascript,alert(1)"],
    ["an inline script", null],
  ])("refuses %s as the base and adds no script, on every try", async (_, src) => {
    const { withForms } = await loaderWith(scriptAt(src));
    for (const attempt of [1, 2]) {
      const result = open(withForms);
      expect(appended, `attempt ${attempt}`).toEqual([]);
      expect(await result).toBe("failed");
    }
  });

  it.each([
    ["an https script", STOREFRONT, "https://cdn.shop.example/assets/archway-reviews-forms.js"],
    [
      "a same-origin script",
      `${location.origin}/a/archway-reviews.js`,
      `${location.origin}/a/archway-reviews-forms.js`,
    ],
  ])("loads the chunk beside %s and retries after a failed load", async (_, src, chunk) => {
    const { withForms } = await loaderWith(scriptAt(src));
    const first = open(withForms);
    expect(appended.map((s) => s.src)).toEqual([chunk]);
    appended[0]?.dispatchEvent(new Event("error"));
    expect(await first).toBe("failed");

    const second = open(withForms);
    expect(appended.map((s) => s.src)).toEqual([chunk, chunk]);
    const { FORMS } = await import("../src/elements/lazy-forms.ts");
    window.ArchwayReviewsForms = FORMS;
    appended[1]?.dispatchEvent(new Event("load"));
    expect(await second).toBe("used");
  });

  it("ignores a window.ArchwayReviewsForms clobbered by an element", async () => {
    window.ArchwayReviewsForms = document.createElement("div");
    const { withForms } = await loaderWith(scriptAt(STOREFRONT));
    const used = vi.fn();
    const result = new Promise<void>((resolve) => withForms(used, resolve));
    // The element is not taken for the forms: the chunk is fetched instead.
    expect(appended).toHaveLength(1);
    appended[0]?.dispatchEvent(new Event("load"));
    await result;
    expect(used).not.toHaveBeenCalled();
  });
});

describe("forms chunk entry", () => {
  it("replaces a window.ArchwayReviewsForms clobbered by an element", async () => {
    const clobber = document.createElement("div");
    clobber.id = "ArchwayReviewsForms";
    window.ArchwayReviewsForms = clobber;
    vi.resetModules();
    await import("../src/forms-entry.ts");
    const { FORMS } = await import("../src/elements/lazy-forms.ts");
    expect(window.ArchwayReviewsForms).toBe(FORMS);
  });
});
