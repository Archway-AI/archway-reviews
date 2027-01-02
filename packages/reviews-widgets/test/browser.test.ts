// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { field, focusFirst } from "../src/elements/form.ts";
import { ArchwayElement, readPageConfig } from "../src/elements/index.ts";
import { createMockApi, type MockApi } from "../src/elements/mock-api.ts";
// Loading the storefront entry registers every element and sets `window.ArchwayReviews`.
import "../src/browser.ts";

const settle = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls instead of sleeping a fixed time, so a busy machine cannot make a test flaky. */
async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await settle(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function mountEl(tag: string, attrs: Record<string, string> = {}): HTMLElement {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  document.body.append(el);
  return el;
}

const review = (id: string) => ({
  id,
  subjectKind: "product" as const,
  productId: "p1",
  rating: 5,
  title: `Title ${id}`,
  body: `Body ${id}`,
  authorName: "Sam",
  verifiedBuyer: true,
  insiderLabel: null,
  incentiveDisclosed: false,
  submittedAt: "2026-12-01T10:00:00.000Z",
  replies: [],
  media: [],
});

let mock: MockApi;
let urls: string[];

function setup(key: string): void {
  // Each test owns its mock and URL list, so a late request from an earlier test lands there.
  const own = createMockApi({ publicKey: key, reviews: [review("r1"), review("r2")] });
  const seen: string[] = [];
  mock = own;
  urls = seen;
  ArchwayElement.defaults = {
    fetchImpl: (async (input, init) => {
      seen.push(String(input));
      return own.fetch(input, init);
    }) as typeof fetch,
  };
}

beforeEach(() => {
  ArchwayElement.defaults = {};
});

afterEach(() => {
  document.body.replaceChildren();
  document.getElementById("archway-reviews-config")?.remove();
  delete window.ArchwayReviewsConfig;
});

describe("storefront form accessibility", () => {
  it.each(["radio", "checkbox"])("describes the fieldset when focusing a %s", (type) => {
    const choices = document.createElement("div");
    const input = document.createElement("input");
    input.type = type;
    input.id = "choice";
    input.setAttribute("aria-describedby", "choice-help");
    choices.append(input);
    const group = field("Fit", choices, { group: true, hint: "How did the size feel?" });
    document.body.append(group.el);
    const fieldset = input.closest("fieldset")!;
    const hint = fieldset.querySelector(".ar-hint")!;
    expect(fieldset.getAttribute("aria-describedby")).toBe(hint.id);

    group.error("Answer this question.");
    focusFirst(group.control);
    expect(document.activeElement).toBe(input);
    const error = fieldset.querySelector("[role=alert]")!;
    expect(fieldset.getAttribute("aria-describedby")).toBe(`${error.id} ${hint.id}`);
    expect(fieldset.getAttribute("aria-invalid")).toBe("true");

    group.error(null);
    expect(error.isConnected).toBe(false);
    expect(fieldset.hasAttribute("aria-invalid")).toBe(false);
    expect(fieldset.getAttribute("aria-describedby")).toBe(hint.id);
    expect(input.id).toBe("choice");
    expect(input.getAttribute("aria-describedby")).toBe("choice-help");
  });

  it("restores the rating picker's ARIA state after a correction", () => {
    const picker = document.createElement("div");
    picker.setAttribute("role", "radiogroup");
    picker.setAttribute("aria-invalid", "false");
    const rating = field("Rating", picker, { group: true });
    rating.error("Select a rating.");
    const error = rating.el.querySelector("[role=alert]")!;
    expect(picker.getAttribute("aria-describedby")).toBe(error.id);
    expect(picker.getAttribute("aria-invalid")).toBe("true");
    rating.error(null);
    expect(picker.hasAttribute("aria-describedby")).toBe(false);
    expect(picker.getAttribute("aria-invalid")).toBe("false");
  });

  it("keeps an existing label target and descriptions when clearing a field error", () => {
    const input = document.createElement("input");
    input.id = "shop-email";
    input.setAttribute("aria-describedby", "shop-policy");
    const email = field("Email", input, { hint: "Optional" });
    expect(email.el.querySelector("label")?.htmlFor).toBe("shop-email");
    const hint = email.el.querySelector(".ar-hint")!;
    email.error("Invalid email");
    const error = email.el.querySelector("[role=alert]")!;
    expect(input.getAttribute("aria-describedby")).toBe(`${error.id} shop-policy ${hint.id}`);
    email.error(null);
    expect(input.getAttribute("aria-describedby")).toBe(`shop-policy ${hint.id}`);
  });
});

describe("window.ArchwayReviews.configure", () => {
  it("loads every connected element once when the config arrives after they upgraded", async () => {
    setup("pk_late");
    const carousel = mountEl("archway-reviews-carousel", { "product-id": "p1" });
    const badge = mountEl("archway-star-badge", { "product-id": "p1" });
    const all = mountEl("archway-all-reviews");
    await settle();
    expect(mock.calls).toHaveLength(0);
    expect(carousel.shadowRoot?.querySelector("slot")).not.toBeNull();

    window.ArchwayReviews!.configure({ publicKey: "pk_late", apiOrigin: "https://api.test" });
    await until(() => mock.calls.length >= 3, "the three loads");
    await settle(60); // a duplicate fetch, if there were one, would land by now

    const paths = mock.calls.map((c) => c.path);
    expect(paths.filter((p) => p === "/v1/pk_late/products/p1/reviews")).toHaveLength(1);
    expect(paths.filter((p) => p === "/v1/pk_late/products/ratings-batch")).toHaveLength(1);
    expect(paths.filter((p) => p === "/v1/pk_late/reviews")).toHaveLength(1);
    expect(carousel.shadowRoot?.querySelectorAll("[part=slide]")).toHaveLength(2);
    expect(badge.shadowRoot?.textContent).toContain("5.0");
    expect(all.shadowRoot?.querySelectorAll(".ar-card")).toHaveLength(2);
  });

  it("loads the hub once, with its own list request", async () => {
    setup("pk_late");
    const hub = mountEl("archway-reviews", { "product-id": "p1", "show-media-strip": "false" });
    await settle(60);
    expect(mock.calls).toHaveLength(0);

    const lists = () => mock.calls.filter((c) => c.path === "/v1/pk_late/products/p1/reviews");
    // A key alone is not enough: there is no default origin, so nothing is sent yet.
    window.ArchwayReviews!.configure({ publicKey: "pk_late" });
    await settle(60);
    expect(mock.calls).toHaveLength(0);
    window.ArchwayReviews!.configure({ apiOrigin: "https://api.test" });
    await until(() => hub.shadowRoot?.querySelectorAll(".ar-card").length === 2, "the hub cards");
    await settle(60);
    expect(lists()).toHaveLength(1);
    // Each configure call reloads the hub once more, never twice.
    window.ArchwayReviews!.configure({ publicKey: "pk_late" });
    await until(() => lists().length >= 2, "the second load");
    await settle(60);
    expect(lists()).toHaveLength(2);
  });
});

describe("config sources", () => {
  it("reads window.ArchwayReviewsConfig between the page JSON and ArchwayElement.defaults", async () => {
    setup("pk_page");
    ArchwayElement.defaults = {
      ...ArchwayElement.defaults,
      publicKey: "pk_default",
      apiOrigin: "https://default.test",
    };
    window.ArchwayReviewsConfig = { publicKey: "pk_window", apiOrigin: "https://window.test" };

    mountEl("archway-reviews-carousel", { "product-id": "p1" });
    await settle();
    expect(urls[0]).toMatch(/^https:\/\/window\.test\/v1\/pk_window\//);

    const script = document.createElement("script");
    script.type = "application/json";
    script.id = "archway-reviews-config";
    script.textContent = JSON.stringify({ publicKey: "pk_page" });
    document.body.append(script);
    mountEl("archway-reviews-carousel", { "product-id": "p1" });
    await settle();
    expect(urls.at(-1)).toMatch(/^https:\/\/window\.test\/v1\/pk_page\//);

    mountEl("archway-reviews-carousel", { "product-id": "p1", "public-key": "pk_attr" });
    await settle();
    expect(urls.at(-1)).toMatch(/^https:\/\/window\.test\/v1\/pk_attr\//);

    delete window.ArchwayReviewsConfig;
    script.remove();
    mountEl("archway-reviews-carousel", { "product-id": "p1" });
    await settle();
    expect(urls.at(-1)).toMatch(/^https:\/\/default\.test\/v1\/pk_default\//);
  });

  it("sends nothing anywhere without an API origin, and keeps the server-rendered HTML", async () => {
    setup("pk_page");
    ArchwayElement.defaults = { ...ArchwayElement.defaults, publicKey: "pk_default" };
    window.ArchwayReviewsConfig = { publicKey: "pk_window" };
    const hub = mountEl("archway-reviews", { "product-id": "p1", "public-key": "pk_attr" });
    mountEl("archway-reviews-carousel", { "product-id": "p1" });
    mountEl("archway-star-badge", { "product-id": "p1" });
    await settle(60);
    expect(urls).toEqual([]);
    expect(hub.shadowRoot?.querySelector("slot")).not.toBeNull();
  });

  it("parses the page JSON in one place and ignores bad JSON", () => {
    expect(readPageConfig(document)).toEqual({});
    const script = document.createElement("script");
    script.type = "application/json";
    script.id = "archway-reviews-config";
    script.textContent = "{not json";
    document.body.append(script);
    expect(readPageConfig(document)).toEqual({});
    script.textContent = JSON.stringify({ publicKey: "pk_x", floatingTab: { position: "left" } });
    expect(readPageConfig(document)).toEqual({
      publicKey: "pk_x",
      floatingTab: { position: "left" },
    });
  });
});
