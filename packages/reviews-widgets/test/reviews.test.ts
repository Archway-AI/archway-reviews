// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArchwayElement, define } from "../src/elements/base.ts";
import { formatDate } from "../src/elements/dom.ts";
import { overlapping } from "./overlap.ts";
import { resetVotes } from "../src/elements/card.ts";
import {
  createMockApi,
  type MockApi,
  type MockFixtures,
  type MockReview,
} from "../src/elements/mock-api.ts";
import { ArchwayReviews, REVIEWS_TAG } from "../src/elements/reviews.ts";

const XSS = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;

function review(id: string, overrides: Partial<MockReview> = {}): MockReview {
  return {
    id,
    subjectKind: "product",
    productId: "p1",
    rating: 4,
    title: `Title ${id}`,
    body: `Body ${id}`,
    authorName: "Sam",
    verifiedBuyer: true,
    insiderLabel: null,
    incentiveDisclosed: false,
    submittedAt: `2026-12-${String(30 - Number(id.replace(/\D/g, "") || 0)).padStart(2, "0")}T10:00:00.000Z`,
    replies: [],
    media: [],
    ...overrides,
  };
}

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label = "condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let mock: MockApi;

function setup(fixtures: Partial<MockFixtures> = {}, fetchImpl?: typeof fetch) {
  mock = createMockApi({
    publicKey: "pk_test",
    reviews: [review("r1", { rating: 1, title: "Broke fast" }), review("r2"), review("r3")],
    ...fixtures,
  });
  ArchwayElement.defaults = {
    publicKey: "pk_test",
    apiOrigin: "https://api.test",
    fetchImpl: fetchImpl ?? mock.fetch,
  };
}

async function mountHub(attrs: Record<string, string> = {}, light = ""): Promise<ArchwayReviews> {
  const el = document.createElement(REVIEWS_TAG) as ArchwayReviews;
  el.setAttribute("product-id", "p1");
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (light) {
    const p = document.createElement("p");
    p.id = "ssr";
    p.textContent = light;
    el.append(p);
  }
  document.body.append(el);
  return el;
}

async function ready(attrs: Record<string, string> = {}): Promise<ArchwayReviews> {
  const el = await mountHub(attrs);
  await until(() => !!el.shadowRoot?.querySelector(".ar-hub"), "first load");
  return el;
}

const q = <T extends Element = HTMLElement>(el: ArchwayReviews, sel: string) =>
  el.shadowRoot!.querySelector<T>(sel);
const qa = <T extends Element = HTMLElement>(el: ArchwayReviews, sel: string) =>
  Array.from(el.shadowRoot!.querySelectorAll<T>(sel));
const byText = (el: ArchwayReviews, sel: string, text: string) =>
  qa(el, sel).find((n) => n.textContent?.trim() === text);
const listCalls = () =>
  mock.calls.filter((c) => c.method === "GET" && c.path.endsWith("/products/p1/reviews"));
// The media strip makes its own limit=20 request; the list never does.
const lastList = () =>
  listCalls()
    .filter((c) => c.search.get("limit") !== "20")
    .at(-1)!.search;
const cardCount = (el: ArchwayReviews) => qa(el, ".ar-card").length;

beforeEach(() => {
  define(REVIEWS_TAG, ArchwayReviews);
});

afterEach(() => {
  document.body.replaceChildren();
  resetVotes();
});

describe("progressive upgrade", () => {
  it("shows the server-rendered light DOM through a slot until the first load completes", async () => {
    setup({ latencyMs: 40 });
    const el = await mountHub({}, "Server rendered reviews");
    expect(el.shadowRoot!.querySelector("slot")).not.toBeNull();
    expect(el.shadowRoot!.querySelector(".ar-hub")).toBeNull();
    expect(q(el, "[part=write-review]")).not.toBeNull();
    expect(el.querySelector("#ssr")?.textContent).toBe("Server rendered reviews");
    await until(() => !!q(el, ".ar-hub"));
    expect(el.shadowRoot!.querySelector("slot")).toBeNull();
    expect(el.querySelector("#ssr")).not.toBeNull();
  });

  it("keeps the open review and the draft when the first page arrives", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setup({}, async (input, init) => {
      await gate;
      return mock.fetch(input, init);
    });
    const el = await mountHub();
    expect(qa(el, ".ar-skeleton")).toHaveLength(2);
    const form = await openForm(el);
    release();
    await until(() => !!q(el, ".ar-hub"));
    expect(q(el, ".ar-dlg form")).toBe(form);
    expect(form.querySelector("textarea")?.value).toBe("Love these.");
    byText(el, "button", "Cancel")!.click();
    expect(el.shadowRoot!.activeElement).toBe(q(el, "[part=write-review]"));
  });
  it("keeps only the slot when no public key is configured", async () => {
    setup();
    ArchwayElement.defaults = {};
    const el = await mountHub();
    await wait(30);
    expect(el.shadowRoot!.querySelector("slot")).not.toBeNull();
    expect(mock.calls).toHaveLength(0);
  });

  it("keeps the slot when the first load fails", async () => {
    setup({}, (async () => new Response("{}", { status: 500 })) as typeof fetch);
    const el = await mountHub();
    await wait(50);
    expect(el.shadowRoot!.querySelector("slot")).not.toBeNull();
    expect(q(el, ".ar-hub")).toBeNull();
    expect(q(el, "[role=alert] strong")?.textContent).toBe("Reviews could not load");
    expect(q(el, "[part=write-review]")).not.toBeNull();
    expect(el.shadowRoot!.textContent).toContain("Try again");
    (q(el, "button") as HTMLButtonElement).click();
    expect(q(el, ".ar-skeleton")).not.toBeNull();
  });

  it("renders in an open shadow root and adds no style to document.head", async () => {
    setup();
    const before = document.head.querySelectorAll("style").length;
    const el = await ready();
    expect(el.shadowRoot).not.toBeNull();
    expect(q(el, "style")).not.toBeNull();
    expect(document.head.querySelectorAll("style").length).toBe(before);
  });
});

describe("summary, list and filters", () => {
  it("filters by rating from the menu and resets the choice", async () => {
    setup();
    const el = await ready();
    const menu = () => q<HTMLSelectElement>(el, "[data-k=rating]")!;
    menu().value = "1";
    menu().dispatchEvent(new Event("change"));
    await until(() => cardCount(el) === 1);
    expect(lastList().get("rating")).toBe("1");
    expect(menu().value).toBe("1");
    expect(el.shadowRoot!.activeElement).toBe(menu());
    q(el, "[data-k=all]")!.click();
    await until(() => cardCount(el) === 3);
    expect(menu().value).toBe("");
  });
  it("sends the default sort explicitly and shows 1-star reviews", async () => {
    setup();
    const el = await ready({ "page-size": "10" });
    expect(lastList().get("sort")).toBe("most_recent");
    expect(lastList().get("limit")).toBe("10");
    expect(q(el, "[part=summary]")?.textContent).toContain("3.0");
    expect(q(el, "[part=summary]")?.textContent).toContain("3 reviews");
    // The product page summary has no verified count, so none is shown or guessed.
    expect(q(el, "[part=summary]")?.textContent).not.toContain("verified");
    expect(q(el, "[aria-label='Sort reviews']")).toHaveProperty("value", "most_recent");
    expect(qa(el, ".ar-card[data-rating='1']")).toHaveLength(1);
    expect(q(el, "[aria-live=polite]")?.textContent).toBe("Showing 3 of 3 reviews");
  });

  it("uses the rating breakdown and resets the active filter", async () => {
    setup();
    const el = await ready();
    expect(qa(el, ".ar-hist-head span").map((e) => e.textContent)).toEqual(["Rating", "Reviews"]);
    q(el, "[data-k=h1]")!.click();
    await until(() => lastList().get("rating") === "1");
    q(el, "[data-k=all]")!.click();
    await until(() => !lastList().has("rating"));
    expect(q(el, "[data-k=h1]")?.getAttribute("aria-pressed")).toBe("false");
  });

  it("sends the chosen sort", async () => {
    setup();
    const el = await ready();
    const select = q<HTMLSelectElement>(el, "[aria-label='Sort reviews']")!;
    select.value = "lowest_rating";
    select.dispatchEvent(new Event("change"));
    await until(() => lastList().get("sort") === "lowest_rating");
    await until(() => qa(el, ".ar-card").length === 3);
    expect(qa(el, ".ar-card")[0]?.getAttribute("data-rating")).toBe("1");
  });

  it("debounces search by 300 ms", async () => {
    setup();
    const el = await ready();
    const before = listCalls().length;
    const box = q<HTMLInputElement>(el, "input[type=search]")!;
    expect(box.getAttribute("aria-label")).toBe("Search reviews");
    box.value = "Broke";
    box.dispatchEvent(new Event("input"));
    await wait(120);
    expect(listCalls().length).toBe(before);
    await until(() => lastList().get("q") === "Broke");
    await until(() => cardCount(el) === 1);
  });

  it("sends media, verified and attribute filters, and All resets them but keeps the sort", async () => {
    setup({
      reviews: [
        review("r1", {
          media: [
            { id: "m1", kind: "image", url: "https://cdn.example/1.jpg", width: 1, height: 1 },
          ],
          attributes: [{ key: "fit", label: "Fit", valueText: "Small", numericScale: 1 }],
        }),
        review("r2", { verifiedBuyer: false }),
      ],
      attributeRollups: {
        p1: [
          {
            attributeKey: "fit",
            label: "Fit",
            kind: "single_choice",
            totalResponses: 4,
            averageScale: 2,
            optionCounts: [
              { option: "Small", count: 3 },
              { option: "Large", count: 1 },
            ],
          },
        ],
      },
    });
    const el = await ready({ "show-media-strip": "false" });
    expect(q(el, ".ar-track")).not.toBeNull();
    expect(q(el, ".ar-scale")?.textContent).toContain("Average 2.0 out of 5");

    byText(el, ".ar-chip", "Photos & videos")!.click();
    await until(() => lastList().get("withMedia") === "true");
    byText(el, ".ar-chip", "Verified buyers")!.click();
    await until(() => lastList().get("verifiedOnly") === "true");
    const sort = q<HTMLSelectElement>(el, "[aria-label='Sort reviews']")!;
    sort.value = "most_helpful";
    sort.dispatchEvent(new Event("change"));
    await until(() => lastList().get("sort") === "most_helpful");

    q(el, "[data-k='a:fit:Small']")!.click();
    await until(() => lastList().get("attributeKey") === "fit");
    expect(lastList().get("attributeValue")).toBe("Small");
    expect(q(el, "[data-k='a:fit:Small']")?.getAttribute("aria-pressed")).toBe("true");
    expect(q(el, "[aria-label='Remove Fit filter']")).not.toBeNull();
    await until(() => cardCount(el) === 1);
    // M7: the status counts what the filters keep (filteredCount), not the whole summary.
    expect(q(el, "[aria-live=polite]")?.textContent).toBe("Showing 1 of 1 review");

    byText(el, ".ar-chip", "Reset")!.click();
    await until(() => !lastList().has("withMedia") && !lastList().has("attributeKey"));
    expect(lastList().get("sort")).toBe("most_helpful");
    expect(lastList().has("verifiedOnly")).toBe(false);
    expect(q(el, "[aria-label='Remove Fit filter']")).toBeNull();
  });

  it("combines variants, two buyer attributes and verification across pages without changing ratings or JSON-LD", async () => {
    const fit = { key: "fit", label: "Fit", valueText: "Large", numericScale: null };
    const style = { key: "style", label: "Style", valueText: "A & B", numericScale: null };
    const blue = { variantId: "gid://shopify/ProductVariant/22", attributes: [fit, style] };
    setup({
      reviews: [
        review("r1", blue),
        review("r2", { ...blue, verifiedBuyer: false }),
        review("r3", { ...blue, variantId: "red" }),
        review("r4", { ...blue, attributes: [style] }),
        review("r5", { ...blue, attributes: [fit] }),
        review("r6", blue),
      ],
      attributeRollups: {
        p1: [fit, style].map((a) => ({
          attributeKey: a.key,
          label: a.label,
          kind: "single_choice",
          totalResponses: 5,
          optionCounts: [{ option: a.valueText, count: 5 }],
        })),
      },
    });
    const el = document.createElement(REVIEWS_TAG);
    el.setAttribute("product-id", "p1");
    el.setAttribute("page-size", "1");
    el.setAttribute("jsonld", "true");
    el.setAttribute("product-name", "Hat");
    el.setAttribute("product-url", "https://example.com/hat");
    const variants = document.createElement("template");
    variants.setAttribute("data-review-variants", "p1");
    for (const [id, name] of [
      [blue.variantId, "Blue"],
      ["red", "Red"],
      ["bad id", "Invalid"],
    ] as const) {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = name;
      variants.content.append(option);
    }
    el.append(variants);
    document.body.append(el);
    await until(() => cardCount(el) === 1);
    const jsonLd = el.querySelector("script")?.textContent;
    expect(jsonLd).toBeTruthy();
    const picker = q<HTMLSelectElement>(el, "select[aria-label='All variants']");
    expect(picker).not.toBeNull();
    expect(Array.from(picker!.options, (o) => o.textContent)).toEqual([
      "All variants",
      "Blue",
      "Red",
    ]);
    expect(lastList().has("variantId")).toBe(false);
    picker!.value = blue.variantId;
    picker!.dispatchEvent(new Event("change"));
    byText(el, ".ar-chip", "Verified buyers")!.click();
    q(el, "[data-k='a:fit:Large']")!.click();
    q(el, "[data-k='a:style:A & B']")!.click();
    await until(() => q(el, "[aria-live=polite]")?.textContent === "Showing 1 of 2 reviews");
    expect(lastList().get("variantId")).toBe(blue.variantId);
    expect(lastList().get("attributeKey")).toBe("fit");
    expect(lastList().get("attribute.style")).toBe("A & B");
    q(el, "[part=load-more]")!.click();
    await until(() => cardCount(el) === 2);
    expect(qa(el, ".ar-card").map((c) => c.id)).toEqual(["review-r1", "review-r6"]);
    expect(lastList().has("cursor")).toBe(true);
    expect(q(el, "#ar-panel-reviews")?.getAttribute("aria-label")).toBe("Reviews (6)");
    expect(el.querySelector("script")?.textContent).toBe(jsonLd);
    q(el, "[aria-label='Remove Fit filter']")!.click();
    await until(() => q(el, "[aria-live=polite]")?.textContent === "Showing 1 of 3 reviews");
    expect(lastList().has("cursor")).toBe(false);
    expect(lastList().get("attributeKey")).toBe("style");
    expect(el.shadowRoot!.activeElement).toBe(q(el, "[data-k=all]"));
    byText(el, ".ar-chip", "Reset")!.click();
    await until(() => q(el, "[aria-live=polite]")?.textContent === "Showing 1 of 6 reviews");
    expect(picker!.value).toBe("");
    expect(Object.fromEntries(lastList())).toEqual({ limit: "1", sort: "most_recent" });
    el.setAttribute("product-id", "p2");
    await until(() => !!q(el, ".ar-hub"));
    expect(q(el, "select[aria-label='All variants']")).toBeNull();
  });

  it("allows one value per question up to six, with replacement and individual removal at the limit", async () => {
    setup({
      attributeRollups: {
        p1: Array.from({ length: 7 }, (_, i) => ({
          attributeKey: "q" + i,
          label: "Q" + i,
          kind: "single_choice",
          totalResponses: 2,
          optionCounts: [
            { option: "first", count: 1 },
            { option: "second", count: 1 },
          ],
        })),
      },
    });
    const el = await ready();
    const choice = (i: number, value = "first") =>
      q<HTMLButtonElement>(el, `[data-k='a:q${i}:${value}']`)!;
    for (let i = 0; i < 6; i++) choice(i).click();
    expect(choice(6).disabled).toBe(true);
    expect(choice(3, "second").disabled).toBe(false);
    choice(3, "second").click();
    await until(() => lastList().get("attribute.q3") === "second");
    expect(choice(3).getAttribute("aria-pressed")).toBe("false");
    expect(choice(6).disabled).toBe(true);
    choice(3, "second").click();
    expect(choice(6).disabled).toBe(false);
    choice(6).click();
    await until(() => lastList().has("attribute.q6"));
    expect(lastList().has("attribute.q3")).toBe(false);
    await until(() => !!q(el, ".ar-empty button"));
    byText(el, ".ar-empty button", "Clear filters")!.click();
    await until(() => cardCount(el) === 3);
    expect(qa(el, "[part=attributes] [disabled]")).toHaveLength(0);
  });

  it("shows multi-choice attribute shares but offers no filter for them (M9)", async () => {
    setup({
      attributeRollups: {
        p1: [
          {
            attributeKey: "used_with",
            label: "Used with",
            kind: "multi_choice",
            totalResponses: 2,
            averageScale: null,
            optionCounts: [
              { option: "Toner", count: 2 },
              { option: "Mask", count: 1 },
            ],
          },
        ],
      },
    });
    const el = await ready();
    const section = q(el, "[part=attributes] .ar-attr")!;
    expect(section.textContent).toContain("Used with");
    expect(section.textContent).toContain("Toner");
    expect(section.querySelector("button")).toBeNull();
    expect(section.querySelector("[role=group]")).toBeNull();
  });

  it("shows a hint and fetches nothing for a search the API cannot run (M2)", async () => {
    setup();
    const el = await ready();
    const box = q<HTMLInputElement>(el, "input[type=search]")!;
    const hint = q(el, "#ar-search-hint")!;
    expect(box.getAttribute("aria-describedby")).toBe("ar-search-hint");
    const before = listCalls().length;
    for (const text of ["a", "!!"]) {
      box.value = text;
      box.dispatchEvent(new Event("input"));
      await until(
        () => hint.textContent === "Enter at least 2 characters, including a letter or number.",
        "hint",
      );
      await wait(350);
      expect(listCalls().length).toBe(before);
    }
    box.value = "Body";
    box.dispatchEvent(new Event("input"));
    await until(() => lastList().get("q") === "Body", "search sent");
    expect(hint.textContent).toBe("");
  });

  it("filters by rating from the histogram and clears on a second click", async () => {
    setup();
    const el = await ready();
    q(el, "[data-k='h1']")!.click();
    await until(() => lastList().get("rating") === "1");
    await until(() => cardCount(el) === 1);
    expect(q(el, "[data-k='h1']")?.getAttribute("aria-pressed")).toBe("true");
    expect(q(el, "[aria-live=polite]")?.textContent).toBe("Showing 1 of 1 review");
    q(el, "[data-k='h1']")!.click();
    await until(() => !lastList().has("rating"));
    await until(() => cardCount(el) === 3);
  });

  it("shows an empty state with Clear filters when filters hide everything", async () => {
    setup();
    const el = await ready();
    byText(el, ".ar-chip", "Photos & videos")!.click();
    await until(
      () => q(el, ".ar-empty")?.textContent?.includes("No reviews match these filters.") ?? false,
    );
    byText(el, "button", "Clear filters")!.click();
    await until(() => cardCount(el) === 3);
  });

  it("shows the no-reviews message when there are none", async () => {
    setup({ reviews: [] });
    const el = await ready();
    expect(q(el, ".ar-empty[role=status]")?.textContent).toBe(
      "No published reviews yet Be the first to review this product.",
    );
  });

  it("appends on load more and keeps the earlier cards", async () => {
    setup({ reviews: ["r1", "r2", "r3", "r4", "r5"].map((id) => review(id)) });
    const el = await ready({ "page-size": "2" });
    expect(cardCount(el)).toBe(2);
    const first = q(el, ".ar-card")!;
    const more = q<HTMLButtonElement>(el, "[part=load-more]")!;
    more.click();
    expect(more.disabled).toBe(true);
    await until(() => cardCount(el) === 4);
    expect(q(el, ".ar-card")).toBe(first);
    expect(lastList().get("cursor")).toBe("2");
    expect(q(el, "[aria-live=polite]")?.textContent).toBe("Showing 4 of 5 reviews");
    more.click();
    await until(() => cardCount(el) === 5);
    expect(q(el, "[part=load-more]")?.hasAttribute("hidden")).toBe(true);
  });

  it("does not repeat a card when load more pages overlap", async () => {
    setup({ reviews: ["r1", "r2", "r3", "r4", "r5"].map((id) => review(id)) });
    ArchwayElement.defaults = { ...ArchwayElement.defaults, fetchImpl: overlapping(mock.fetch) };
    const el = await ready({ "page-size": "2" });
    q<HTMLButtonElement>(el, "[part=load-more]")!.click();
    await until(() => cardCount(el) >= 3);
    await wait(30);
    const ids = qa(el, ".ar-card").map((c) => c.id);
    expect(ids).toEqual(["review-r1", "review-r2", "review-r3", "review-r4"]);
  });

  it("drops a slow response for an old query", async () => {
    setup();
    const slow: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("rating=5")) await wait(150);
      return mock.fetch(input, init);
    };
    ArchwayElement.defaults = { ...ArchwayElement.defaults, fetchImpl: slow };
    const el = await ready();
    q(el, "[data-k='h5']")!.click();
    await wait(10);
    q(el, "[data-k='h1']")!.click();
    await until(() => cardCount(el) === 1);
    await wait(200);
    expect(qa(el, ".ar-card[data-rating='1']")).toHaveLength(1);
    expect(cardCount(el)).toBe(1);
  });
});

describe("rich sections", () => {
  it("renders the AI summary with both sides, and the group rollup", async () => {
    setup({
      aiSummaries: {
        p1: {
          summaryText: XSS,
          sourceReviewCount: 12,
          minRatingSeen: 1,
          maxRatingSeen: 5,
          positiveThemes: ["Comfortable"],
          criticalThemes: [],
        },
      },
      groupRollups: {
        p1: {
          publishedCount: 142,
          verifiedCount: 100,
          averageRating: 4.8,
          groupKeys: ["a"],
          includesCrossStoreShares: true,
        },
      },
    });
    const el = await ready();
    const ai = q(el, "[part=ai-summary]")!;
    expect(ai.textContent).toContain("Customers like");
    expect(ai.textContent).toContain("Comfortable");
    expect(ai.textContent).toContain("Things to consider");
    expect(ai.textContent).toContain("None mentioned");
    expect(ai.textContent).toContain("Balanced · covers 1–5★ reviews");
    expect(ai.textContent).toContain("AI-generated from 12 reviews");
    expect(ai.textContent).toContain(XSS);
    expect(ai.querySelector("img, script")).toBeNull();
    expect(q(el, "[part=group-rollup]")?.textContent).toContain(
      "4.8 ★ · 142 reviews across this product family",
    );
    expect(q(el, "[part=group-rollup]")?.textContent).toContain(
      "Includes reviews shared from our other stores",
    );
  });

  it("hides sections when their attribute is false", async () => {
    setup({
      aiSummaries: {
        p1: { summaryText: "x", sourceReviewCount: 1, positiveThemes: [], criticalThemes: [] },
      },
    });
    const el = await ready({
      "show-ai-summary": "false",
      "show-histogram": "false",
      "show-qa": "false",
      "show-write-review": "false",
    });
    expect(q(el, "[part=ai-summary]")).toBeNull();
    expect(q(el, "[part=histogram]")).toBeNull();
    expect(q(el, "#ar-panel-qa")).toBeNull();
    expect(q(el, "[part=write-review]")).toBeNull();
  });

  it("opens the lightbox from the media strip", async () => {
    setup({
      reviews: [
        review("r1", {
          media: [
            { id: "m1", kind: "image", url: "https://cdn.example/1.jpg", width: 1, height: 1 },
          ],
        }),
        review("r2"),
      ],
    });
    const el = await ready({ locale: "fr_CA", translate: "false" });
    const expectedDate = new Date("2026-12-29").toLocaleDateString("fr-CA", {
      dateStyle: "medium",
      timeZone: "UTC",
    });
    expect(q(el, ".ar-card-date")?.textContent).toBe(expectedDate);
    const strip = q(el, "[part=media-strip]")!;
    const stripCall = listCalls().find((c) => c.search.get("limit") === "20");
    expect(stripCall?.search.get("withMedia")).toBe("true");
    strip.querySelector<HTMLButtonElement>("button")!.click();
    const box = document.querySelector("archway-media-lightbox")!;
    expect(box.shadowRoot!.querySelector("[role=dialog]")).not.toBeNull();
    expect(box.shadowRoot!.querySelector("time")).toBeNull();
    expect(box.shadowRoot!.querySelector("img")?.getAttribute("src")).toBe(
      "https://cdn.example/1.jpg",
    );
  });

  it("hides the media strip when merchants turn photos off", async () => {
    setup({
      reviews: [
        review("r1", {
          media: [
            { id: "m1", kind: "image", url: "https://cdn.example/1.jpg", width: 1, height: 1 },
          ],
        }),
      ],
      config: {
        showVerifiedBadge: true,
        showPhotos: false,
        pageSize: 5,
        richSnippetsProductJsonLd: true,
      },
    });
    const el = await ready();
    expect(q(el, "[part=media-strip]")).toBeNull();
    expect(q(el, ".ar-thumb")).toBeNull();
  });
});

describe("review cards", () => {
  it("shows insider and incentive disclosures even when the verified badge is off", async () => {
    setup({
      reviews: [review("r1", { insiderLabel: "Employee", incentiveDisclosed: true })],
      config: {
        showVerifiedBadge: false,
        showPhotos: true,
        pageSize: 5,
        richSnippetsProductJsonLd: true,
      },
    });
    const el = await ready();
    const text = q(el, ".ar-card")!.textContent;
    expect(text).toContain("Employee");
    expect(text).toContain("Incentivized Review");
    expect(text).not.toContain("Verified Buyer");
  });

  it("keeps hostile review and question text as text", async () => {
    setup({
      reviews: [review("r1", { title: XSS, body: XSS, authorName: XSS })],
      questions: {
        p1: [
          {
            id: "q1",
            body: XSS,
            authorDisplayName: XSS,
            answers: [{ authorKind: "merchant", authorDisplayName: XSS, body: XSS }],
          },
        ],
      },
    });
    const el = await ready();
    expect(q(el, ".ar-card")!.textContent).toContain(XSS);
    expect(q(el, "#ar-panel-qa")!.textContent).toContain(XSS);
    expect(el.shadowRoot!.querySelector("img[src=x], .ar-hub script")).toBeNull();
  });

  it("sends helpful votes and reports to the API", async () => {
    setup();
    const el = await ready();
    q<HTMLButtonElement>(el, "[part=vote-up]")!.click();
    await until(() => mock.calls.some((c) => c.path.endsWith("/vote")));
    const vote = mock.calls.find((c) => c.path.endsWith("/vote"))!;
    expect(vote.body).toEqual({ vote: "yes" });
    await until(() => q(el, "[part=vote-up]")?.textContent === "Yes 1");
    q(el, "[part=report]")!.click();
    q(el, "[part=report-cancel]")!.click();
    expect(el.shadowRoot!.activeElement).toBe(q(el, "[part=report]"));
    expect(mock.reports.length).toBe(0);
    q(el, "[part=report]")!.click();
    const reasons = qa<HTMLOptionElement>(el, ".ar-report option");
    expect(q(el, ".ar-report label")?.textContent).toContain("Why are you reporting this?");
    expect(reasons.map((o) => [o.value, o.textContent])).toEqual([
      ["spam", "Spam or advertising"],
      ["abusive", "Abusive or offensive"],
      ["personal_info", "Shares personal information"],
      ["fake", "Fake or misleading"],
      ["unrelated", "Not about this product or store"],
    ]);
    q<HTMLSelectElement>(el, ".ar-report select")!.value = reasons[2]!.value;
    q(el, "[part=report-submit]")!.click();
    await until(() => mock.reports.length === 1);
    expect(mock.reports[0]).toEqual({ reviewId: "r1", reason: "personal_info" });
  });
});

describe("tabs and Q&A", () => {
  const questions = {
    p1: [
      {
        id: "q1",
        body: "Does it run small?",
        authorDisplayName: "Ana",
        answers: [
          { authorKind: "merchant", authorDisplayName: "Shop", body: "True to size." },
          { authorKind: "verified_buyer", authorDisplayName: "Lee", body: "Runs a bit small." },
        ],
      },
    ],
  };

  it("shows questions below the reviews without a tab switch", async () => {
    setup({ questions });
    const el = await ready();
    expect(q(el, "[role=tablist]")).toBeNull();
    expect(q(el, "#ar-panel-reviews")?.hasAttribute("hidden")).toBe(false);
    expect(q(el, "#ar-panel-qa")?.hasAttribute("hidden")).toBe(false);
    expect(q(el, "#ar-panel-qa h2")?.textContent).toBe("Questions and answers");
  });

  it("shows answers with Seller and Buyer badges", async () => {
    setup({ questions });
    const el = await ready();
    const text = q(el, "#ar-panel-qa")!.textContent!;
    expect(text).toContain("Does it run small?");
    expect(text).toContain("Seller");
    expect(text).toContain("Buyer");
    expect(text).toContain("Runs a bit small.");
  });

  it("badges only the store and explicit verified buyers, and honors the badge toggle (FTC)", async () => {
    const mixed = {
      p1: [
        {
          id: "q1",
          body: "Does it run small?",
          authorDisplayName: "Ana",
          answers: [
            { authorKind: "merchant", authorDisplayName: "Shop", body: "True to size." },
            { authorKind: "verified_buyer", authorDisplayName: "Lee", body: "A bit small." },
            { authorDisplayName: "Kim", body: "No kind sent." },
            { authorKind: "shopper", authorDisplayName: null, body: "Plain shopper." },
          ],
        },
      ],
    };
    setup({ questions: mixed });
    const on = await ready();
    expect(qa(on, ".ar-ans")).toHaveLength(4);
    expect(qa(on, ".ar-ans .ar-badge").map((b) => b.textContent)).toEqual(["Seller", "Buyer"]);
    expect(qa(on, ".ar-ans strong").map((n) => n.textContent)).toEqual([
      "Shop",
      "Lee",
      "Kim",
      "Anonymous",
    ]);
    on.remove();

    setup({
      questions: mixed,
      config: {
        showVerifiedBadge: false,
        showPhotos: true,
        pageSize: 5,
        richSnippetsProductJsonLd: true,
      },
    });
    const off = await ready();
    expect(qa(off, ".ar-ans .ar-badge").map((b) => b.textContent)).toEqual(["Seller"]);
  });

  it("shows No questions yet when there are none", async () => {
    setup();
    const el = await ready();
    expect(q(el, "#ar-panel-qa")!.textContent).toContain("No questions yet.");
  });

  it("submits a question and confirms it", async () => {
    setup();
    const el = await ready();
    const events: unknown[] = [];
    el.addEventListener("archway:question-submitted", (e) =>
      events.push((e as CustomEvent).detail),
    );
    byText(el, "#ar-panel-qa button", "Ask a question")!.click();
    const form = q(el, "#ar-panel-qa form")!;
    const hint = (field: string) => {
      const ids = form.querySelector(field)!.getAttribute("aria-describedby")!.split(" ");
      return ids.map((id) => form.querySelector("#" + id)!.textContent);
    };
    expect(hint("input[autocomplete=name]")).toEqual([
      "Leave this blank to hide your name from shoppers.",
    ]);
    expect(hint("input[type=email]")).toEqual(["Optional. It is kept private and never shown."]);
    const publicHint =
      "Up to 1,000 characters. Your question may be public. Leave out personal details.";
    expect(hint("textarea")).toEqual([publicHint]);
    const area = form.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(area.getAttribute("maxlength")).toBe("1000");
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => form.textContent!.includes("Write your question."));
    expect(mock.submittedQuestions).toHaveLength(0);
    expect(hint("textarea")).toEqual(["Write your question.", publicHint]);
    area.value = "Is it machine washable?";
    form.querySelector<HTMLInputElement>("input[type=email]")!.value = "invalid";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(hint("textarea")).toEqual([publicHint]);
    expect(hint("input[type=email]")[0]).toBe("Enter a valid email address.");
    form.querySelector<HTMLInputElement>("input[type=email]")!.value = "ana@example.com";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => mock.submittedQuestions.length === 1);
    expect(mock.submittedQuestions[0]).toMatchObject({
      productId: "p1",
      body: "Is it machine washable?",
      email: "ana@example.com",
      website: "",
    });
    await until(() =>
      q(el, "#ar-panel-qa")!.textContent!.includes(
        "Question received. The store checks it before it can appear.",
      ),
    );
    expect(events).toEqual([{ productId: "p1" }]);
    expect(mock.submittedQuestions[0]).not.toHaveProperty("authorDisplayName");
    expect(q(el, "#ar-panel-qa")!.textContent).not.toContain("ana@example.com");
  });

  it("formats the UTC publication date in the theme language and tolerates invalid tags", () => {
    const root = document.documentElement;
    const initial = root.getAttribute("lang");
    try {
      const instant = "2025-04-21T23:59:59-06:00";
      root.lang = "es";
      expect(formatDate(instant)).toBe(
        new Date("2025-04-22").toLocaleDateString("es", { dateStyle: "medium", timeZone: "UTC" }),
      );
      expect(formatDate("invalid")).toBe("");
      for (const invalid of ["", "en-x", "unusable tag"]) {
        root.lang = invalid;
        expect(formatDate(instant)).toBe("Apr 22, 2025");
      }
    } finally {
      if (initial === null) root.removeAttribute("lang");
      else root.lang = initial;
    }
  });

  it("localizes anonymous questions and treats names as literal text", async () => {
    const labels = document.createElement("script");
    labels.type = "application/json";
    labels.setAttribute("data-archway-i18n", "");
    labels.textContent = JSON.stringify({
      qa_asked: "Pregunta de {name}",
      qa_anonymous: "Anónimo",
      qa_store: "Tienda",
      qa_unanswered: "Sin respuestas",
      qa_name_hint: "Sin nombre público",
      qa_short: "Mínimo de {min} caracteres",
    });
    document.head.append(labels);
    try {
      setup({
        questions: {
          p1: [
            {
              id: "first",
              body: "¿Hay otro color?",
              authorDisplayName: " ",
              answers: [
                { authorKind: "merchant", body: "Pronto." },
                { authorKind: "verified_buyer", body: "Sí." },
              ],
            },
            {
              id: "second",
              body: "¿Es de algodón?",
              authorDisplayName: "$&<b>Ada</b>",
              answers: [],
            },
          ],
        },
      });
      const el = await ready();
      expect(q(el, "#question-first")!.textContent).toContain("Pregunta de Anónimo");
      expect(qa(el, "#question-first strong").map((node) => node.textContent)).toEqual([
        "Tienda",
        "Anónimo",
      ]);
      const second = q(el, "#question-second")!;
      expect(second.textContent).toContain("Pregunta de $&<b>Ada</b>");
      expect(second.querySelector("b")).toBeNull();
      expect(second.textContent).toContain("Sin respuestas");
      byText(el, "#ar-panel-qa button", "Ask a question")!.click();
      const form = q(el, "#ar-panel-qa form")!;
      expect(form.textContent).toContain("Sin nombre público");
      form.querySelector("textarea")!.value = "¿Sí?";
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      expect(form.textContent).toContain("Mínimo de 8 caracteres");
      expect(mock.submittedQuestions).toHaveLength(0);
    } finally {
      labels.remove();
    }
  });

  it("asks for 8 characters and sends nothing shorter (W1-A gate)", async () => {
    setup();
    const el = await ready();
    byText(el, "#ar-panel-qa button", "Ask a question")!.click();
    const form = q(el, "#ar-panel-qa form")!;
    form.querySelector<HTMLTextAreaElement>("textarea")!.value = "  Fits?  ";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => form.textContent!.includes("Your question needs at least 8 characters."));
    expect(form.querySelector("textarea")?.getAttribute("aria-invalid")).toBe("true");
    await wait(20);
    expect(mock.calls.some((c) => c.path.endsWith("/questions"))).toBe(false);
  });

  it("sends a question once on a double submit and leaves out a blank name and email", async () => {
    setup({ latencyMs: 30 });
    const el = await ready();
    byText(el, "#ar-panel-qa button", "Ask a question")!.click();
    const form = q(el, "#ar-panel-qa form")!;
    form.querySelector<HTMLTextAreaElement>("textarea")!.value = " Is it machine washable? ";
    form.querySelector<HTMLInputElement>("input[autocomplete=name]")!.value = "   ";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(form.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(true);
    await until(() => mock.submittedQuestions.length === 1);
    await wait(60);
    expect(mock.calls.filter((c) => c.path.endsWith("/questions"))).toHaveLength(1);
    expect(mock.submittedQuestions[0]).toEqual({
      productId: "p1",
      submissionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      body: "Is it machine washable?",
      website: "",
    });
  });

  it("opens a new blank question on the first activation after a successful post", async () => {
    setup();
    const el = await ready();
    const toggle = byText(el, "#ar-panel-qa button", "Ask a question")!;
    toggle.click();
    const form = q<HTMLFormElement>(el, "#ar-panel-qa form")!;
    form.querySelector("textarea")!.value = "Is it machine washable?";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => !form.isConnected);
    toggle.click();
    expect(q<HTMLTextAreaElement>(el, "#ar-panel-qa textarea")?.value).toBe("");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(mock.submittedQuestions).toHaveLength(1);
  });

  it("keeps one question open through a slow submit and allows edits on rejection", async () => {
    let respond!: (value: Response) => void;
    const reply = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    setup({}, ((input, init) =>
      init?.method === "POST" && String(input).endsWith("/questions")
        ? reply
        : mock.fetch(input, init)) as typeof fetch);
    const el = await ready();
    const toggle = byText(el, "#ar-panel-qa button", "Ask a question")!;
    toggle.click();
    const form = q<HTMLFormElement>(el, "#ar-panel-qa form")!;
    const area = form.querySelector("textarea")!;
    area.value = "Can I put this in the dryer?";
    const cancel = form.querySelector<HTMLButtonElement>("button[type=button]")!;
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    cancel.click();
    toggle.click();
    expect(q(el, "#ar-panel-qa form")).toBe(form);
    expect(area.readOnly).toBe(true);
    respond(new Response("{}", { status: 422 }));
    await until(() => !!form.querySelector("[role=alert]"));
    expect(area.readOnly).toBe(false);
    expect(form.querySelector("[role=alert]")?.textContent).toBe(
      "Check your question and name. Remove any email addresses from these fields.",
    );
    expect(area.value).toBe("Can I put this in the dryer?");
    cancel.click();
    expect(form.isConnected).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows the date a question was asked", async () => {
    setup({
      questions: {
        p1: [
          {
            id: "q1",
            body: "Does it run small?",
            authorDisplayName: "Ana",
            submittedAt: "2026-11-02T10:00:00.000Z",
            publishedAt: "2026-11-03T10:00:00.000Z",
            answers: [],
          },
        ],
      },
    });
    const el = await ready();
    expect(q(el, "#question-q1")?.textContent).toContain("Asked by Ana on Nov 2, 2026");
  });
});

async function open(el: ArchwayReviews) {
  const opener = q<HTMLButtonElement>(el, "[part=write-review]")!;
  opener.focus();
  opener.click();
  await until(() => !!q(el, "[role=dialog]"));
  await until(() => !!q(el, ".ar-dlg input[name^='cq-']"));
  return opener;
}

/** Ticks the custom question inputs named `cq-<key>` with these values. */
function answer(el: ArchwayReviews, key: string, ...values: string[]) {
  for (const value of values) {
    q<HTMLInputElement>(el, `.ar-dlg input[name='cq-${key}'][value='${value}']`)!.checked = true;
  }
}

function fill(el: ArchwayReviews, rating = 4) {
  q(el, `[role=radio][aria-label^='${rating} star']`)!.click();
  const form = q(el, ".ar-dlg form")!;
  const set = (sel: string, value: string) => {
    form.querySelector<HTMLInputElement>(sel)!.value = value;
  };
  set("input[maxlength='120']", "Great fit");
  set("textarea", "Love these.");
  set("input[autocomplete=name]", "Pat");
  set("input[type=email]", "pat@example.com");
  answer(el, "fit", "True");
  return form;
}

describe("write a review", () => {
  // W1-C `PublicQuestion`s, one per kind.
  const customQuestions = {
    p1: [
      {
        attributeKey: "fit",
        label: "Fit",
        helpText: "How did the size feel?",
        kind: "single_choice",
        required: true,
        options: ["Small", "True", "Large"],
      },
      {
        attributeKey: "softness",
        label: "Softness",
        helpText: "",
        kind: "scale_1_5",
        required: false,
        lowLabel: "Scratchy",
        midLabel: "Fine",
        highLabel: "Very soft",
      },
      {
        attributeKey: "used_with",
        label: "Worn with",
        helpText: "",
        kind: "multi_choice",
        required: false,
        options: ["Jeans", "Shorts", "Skirt"],
        maxSelections: 2,
      },
      {
        attributeKey: "height",
        label: "Your height",
        helpText: "",
        kind: "profile_attribute",
        required: false,
        options: ["Short", "Average", "Tall"],
      },
    ],
  };

  it("renders each custom question kind as radios or checkboxes", async () => {
    setup({ customQuestions });
    const el = await ready();
    await open(el);
    const group = (key: string) => q(el, `.ar-dlg input[name='cq-${key}']`)!.closest("fieldset")!;
    expect(group("fit").querySelector("legend")?.textContent).toBe("Fit");
    expect(group("fit").textContent).toContain("How did the size feel?");
    expect(qa<HTMLInputElement>(el, "input[name='cq-fit']").map((i) => i.type)).toEqual([
      "radio",
      "radio",
      "radio",
    ]);
    // A scale reads as the API stores it, and sends 1 to 5.
    expect(group("softness").textContent).toContain(
      "ScratchyScratchy – FineFineFine – Very softVery soft",
    );
    expect(qa<HTMLInputElement>(el, "input[name='cq-softness']").map((i) => i.value)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(qa<HTMLInputElement>(el, "input[name='cq-used_with']").map((i) => i.type)).toEqual([
      "checkbox",
      "checkbox",
      "checkbox",
    ]);
    expect(q(el, "select[name=cq-height]")?.textContent).toContain("Tall");
  });

  it("refuses more choices than a multi-choice question allows", async () => {
    setup({ customQuestions });
    const el = await ready();
    await open(el);
    const form = fill(el);
    answer(el, "used_with", "Jeans", "Shorts", "Skirt");
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => qa(el, "[role=alert]").some((a) => a.textContent === "Choose up to 2."));
    expect(mock.submittedReviews).toHaveLength(0);
  });

  it("is an accessible dialog that closes on Esc and overlay click and returns focus", async () => {
    setup({ customQuestions });
    const el = await ready();
    const opener = await open(el);
    const dialog = q(el, "[role=dialog]")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const labelled = dialog.getAttribute("aria-labelledby")!;
    expect(q(el, `#${labelled}`)?.textContent).toBe("Write a review");
    expect(dialog.getAttribute("part")).toBe("write-review-dialog");
    const radios = qa(el, "[role=radiogroup] [role=radio]");
    expect(radios.map((r) => r.getAttribute("aria-label"))).toContain("4 stars: Good");
    expect(radios).toHaveLength(5);
    radios[3]!.click();
    expect(dialog.querySelector("output")?.textContent).toBe("Good");
    radios[4]!.click();
    expect(dialog.querySelector("output")?.textContent).toBe("Excellent");
    const hp = q<HTMLInputElement>(el, "input[name=website]")!;
    expect(hp.getAttribute("tabindex")).toBe("-1");
    expect(hp.getAttribute("autocomplete")).toBe("off");
    expect(hp.closest("[aria-hidden=true]")).not.toBeNull();
    // Named types, so iOS converts HEIC photos to JPEG. Video only with allow-video.
    expect(q(el, "input[type=file]")?.getAttribute("accept")).toBe(
      "image/jpeg,image/png,image/webp",
    );

    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(q(el, "[role=dialog]")).toBeNull();
    expect(el.shadowRoot!.activeElement).toBe(opener);

    await open(el);
    q(el, ".ar-ov")!.click();
    expect(q(el, "[role=dialog]")).toBeNull();
    expect(el.shadowRoot!.activeElement).toBe(opener);
  });

  it("moves the star choice with arrow keys and traps Tab", async () => {
    setup({ customQuestions });
    const el = await ready();
    await open(el);
    const radios = qa(el, "[role=radio]");
    radios[0]!.click();
    radios[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
    expect(el.shadowRoot!.activeElement).toBe(radios[1]);

    const focusables = qa(
      el,
      ".ar-dlg button, .ar-dlg input, .ar-dlg select, .ar-dlg textarea",
    ).filter((n) => n.getAttribute("tabindex") !== "-1" && !(n as HTMLButtonElement).disabled);
    focusables.at(-1)!.focus();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    focusables.at(-1)!.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(el.shadowRoot!.activeElement).toBe(focusables[0]);
  });

  it("validates inline and requires a star rating", async () => {
    setup({ customQuestions });
    const el = await ready();
    await open(el);
    q(el, ".ar-dlg form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => qa(el, "[role=alert]").length >= 4);
    const alerts = qa(el, "[role=alert]").map((a) => a.textContent);
    expect(alerts).toContain("Choose a star rating.");
    expect(alerts).toContain("Write your review.");
    expect(alerts).toContain("Enter your email.");
    expect(alerts).toContain("Answer this question.");
    expect(mock.submittedReviews).toHaveLength(0);
  });

  it("refuses oversized and extra videos before upload and accepts the exact limit", async () => {
    setup({ customQuestions });
    const el = await ready({ "allow-video": "true" });
    await open(el);
    expect(q(el, "input[type=file]")?.getAttribute("accept")).toBe(
      "image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm",
    );
    const form = fill(el, 5);
    answer(el, "softness", "4");
    answer(el, "used_with", "Jeans");
    const input = form.querySelector<HTMLInputElement>("input[type=file]")!;
    const videos = ["large", "allowed", "extra"].map((name) => {
      const file = new File(["x"], name + ".mp4", { type: "video/mp4" });
      Object.defineProperty(file, "size", { value: 50 * 1024 * 1024 + Number(name === "large") });
      return file;
    });
    Object.defineProperty(input, "files", { value: videos });
    input.dispatchEvent(new Event("change"));
    expect(form.textContent).toContain("large.mp4 is too large. The limit is 50 MB.");
    expect(form.textContent).toContain("You can add up to 1 video. extra.mp4 was skipped.");
    expect(q(el, ".ar-files")!.textContent).toContain("allowed.mp4");
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => !!q(el, ".ar-dlg h2")?.textContent?.startsWith("Thank you"));
    expect(mock.uploads).toHaveLength(1);
  });

  it("adds each pick to the chosen photos, up to the limit, and refuses video unless allowed", async () => {
    setup({ customQuestions });
    const el = await ready();
    await open(el);
    const input = q<HTMLInputElement>(el, "input[type=file]")!;
    const pick = (...names: string[]) => {
      const files = names.map((name) =>
        name.endsWith(".mp4")
          ? new File(["x"], name, { type: "video/mp4" })
          : new File(["x"], name, { type: name.endsWith(".heic") ? "image/heic" : "image/jpeg" }),
      );
      Object.defineProperty(input, "files", { value: files, configurable: true });
      input.dispatchEvent(new Event("change"));
    };
    pick("a.jpg", "b.jpg");
    pick("c.jpg", "clip.mp4", "raw.heic");
    const chosen = () => qa(el, ".ar-files li").map((li) => li.querySelector("span")?.textContent);
    expect(chosen()).toEqual(["a.jpg", "b.jpg", "c.jpg"]);
    const form = q(el, ".ar-dlg form")!;
    expect(form.textContent).toContain("clip.mp4 is not a supported photo type.");
    expect(form.textContent).toContain("raw.heic is not a supported photo type.");
    pick("d.jpg", "e.jpg", "f.jpg");
    expect(chosen()).toEqual(["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg"]);
    expect(form.textContent).toContain("You can add up to 5 photos. f.jpg was skipped.");
  });

  it("submits the review, uploads media and shows the moderation notice", async () => {
    setup({ customQuestions });
    const el = await ready();
    const events: unknown[] = [];
    el.addEventListener("archway:review-submitted", (e) => events.push((e as CustomEvent).detail));
    await open(el);
    const form = fill(el, 5);
    answer(el, "softness", "4");
    answer(el, "used_with", "Jeans", "Skirt");
    const photo = new File(["x"], "me.png", { type: "image/png" });
    const huge = new File(["x"], "big.png", { type: "image/png" });
    Object.defineProperty(huge, "size", { value: 99_000_000 });
    const input = form.querySelector<HTMLInputElement>("input[type=file]")!;
    Object.defineProperty(input, "files", { value: [photo, huge], configurable: true });
    input.dispatchEvent(new Event("change"));
    expect(q(el, ".ar-dlg")!.textContent).toContain("big.png is too large");
    expect(q(el, ".ar-files")!.textContent).toContain("me.png");

    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => mock.submittedReviews.length === 1);
    expect(mock.submittedReviews[0]).toMatchObject({
      productId: "p1",
      rating: 5,
      title: "Great fit",
      body: "Love these.",
      authorDisplayName: "Pat",
      email: "pat@example.com",
      // M10: keyed by attributeKey; a scale is a number, a multi choice a list. Unanswered
      // questions (height) are left out.
      customAnswers: { fit: "True", softness: 4, used_with: ["Jeans", "Skirt"] },
      website: "",
    });
    expect(mock.submittedReviews[0]).not.toHaveProperty("customAnswers.height");
    await until(() => mock.uploads.length === 1);
    expect(mock.uploads[0]).toMatchObject({
      reviewId: "submitted-1",
      contentType: "image/png",
      uploadToken: "upload-submitted-1",
    });
    await until(() => !!q(el, ".ar-dlg h2")?.textContent?.startsWith("Thank you"));
    const text = q(el, ".ar-dlg")!.textContent!;
    expect(text).toContain("Thank you. We received your review.");
    expect(text).toContain("Reviews are checked before they are published.");
    expect(events).toEqual([{ state: "pending", reviewId: "submitted-1" }]);
  });

  it("keeps the form and shows an alert when the API fails, and still counts a review with a failed upload", async () => {
    setup({ customQuestions });
    let fail = true;
    const flaky: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (fail && init?.method === "POST" && url.endsWith("/reviews")) {
        return new Response("{}", { status: 500 });
      }
      if (url.endsWith("/media")) return new Response("{}", { status: 500 });
      return mock.fetch(input, init);
    };
    ArchwayElement.defaults = { ...ArchwayElement.defaults, fetchImpl: flaky };
    const el = await ready();
    await open(el);
    const form = fill(el);
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() =>
      (q(el, ".ar-dlg")?.textContent ?? "").includes("We could not send your review."),
    );
    expect(q(el, ".ar-dlg form")).not.toBeNull();
    expect(form.querySelector("textarea")?.value).toBe("Love these.");
    expect(form.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(false);

    fail = false;
    const input = form.querySelector<HTMLInputElement>("input[type=file]")!;
    Object.defineProperty(input, "files", {
      value: [new File(["x"], "a.png", { type: "image/png" })],
      configurable: true,
    });
    input.dispatchEvent(new Event("change"));
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await until(() => (q(el, ".ar-dlg")?.textContent ?? "").includes("Thank you."));
    expect(q(el, ".ar-dlg")!.textContent).toContain(
      "One attachment could not be added. Your review is already saved.",
    );
  });
});

const optionalQuestion = {
  p1: [{ id: "cq2", label: "Value", type: "scale", required: false, options: [] }],
};

const slowQuestions = (delay: number | "never"): typeof fetch =>
  (async (input, init) => {
    if (String(input).includes("/custom-questions")) {
      if (delay === "never") return new Promise<Response>(() => undefined);
      await wait(delay);
    }
    return mock.fetch(input, init);
  }) as typeof fetch;

/** Opens the Write-a-Review modal and fills every required field except the custom questions. */
async function openForm(el: ArchwayReviews): Promise<HTMLFormElement> {
  const opener = q<HTMLButtonElement>(el, "[part=write-review]")!;
  opener.focus();
  opener.click();
  await until(() => !!q(el, "[role=dialog]"));
  q(el, "[role=radio][aria-label^='4 star']")!.click();
  const form = q<HTMLFormElement>(el, ".ar-dlg form")!;
  const set = (sel: string, value: string) => {
    form.querySelector<HTMLInputElement>(sel)!.value = value;
  };
  set("textarea", "Love these.");
  set("input[autocomplete=name]", "Pat");
  set("input[type=email]", "pat@example.com");
  return form;
}

const submit = (form: HTMLFormElement) =>
  form.dispatchEvent(new Event("submit", { cancelable: true }));

/** Replaces `HTMLDialogElement.prototype.showModal` and returns a function that puts it back. */
function stubShowModal(impl: unknown): () => void {
  const proto = HTMLDialogElement.prototype;
  const saved = Object.getOwnPropertyDescriptor(proto, "showModal");
  Object.defineProperty(proto, "showModal", { value: impl, configurable: true, writable: true });
  return () => {
    if (saved) Object.defineProperty(proto, "showModal", saved);
    else delete (proto as { showModal?: unknown }).showModal;
  };
}

describe("write a review: one send, top layer, blob URLs", () => {
  it("sends a review once however often Submit is pressed while questions load", async () => {
    setup({ customQuestions: optionalQuestion }, slowQuestions(120));
    const el = await ready();
    const form = await openForm(el);
    const send = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
    submit(form);
    expect(send.disabled).toBe(true); // locked before the first await
    submit(form);
    send.click();
    submit(form);
    await until(() => mock.submittedReviews.length >= 1);
    await wait(250);
    expect(mock.submittedReviews).toHaveLength(1);
  });

  it("still submits when the custom questions hang, after a short wait", async () => {
    setup({ customQuestions: optionalQuestion }, slowQuestions("never"));
    const el = await ready();
    const form = await openForm(el);
    const send = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      submit(form);
      submit(form);
      expect(send.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(3100);
    } finally {
      vi.useRealTimers();
    }
    await until(() => mock.submittedReviews.length === 1);
    await wait(30);
    expect(mock.submittedReviews).toHaveLength(1);
  });

  it("still submits when the custom questions fail, and re-enables Submit after a bad form", async () => {
    setup({ customQuestions: optionalQuestion }, (async (input, init) =>
      String(input).includes("/custom-questions")
        ? new Response("{}", { status: 500 })
        : mock.fetch(input, init)) as typeof fetch);
    const el = await ready();
    const form = await openForm(el);
    const send = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
    form.querySelector<HTMLInputElement>("input[type=email]")!.value = "";
    submit(form);
    await until(() => qa(el, "[role=alert]").length > 0);
    expect(send.disabled).toBe(false);
    expect(mock.submittedReviews).toHaveLength(0);
    form.querySelector<HTMLInputElement>("input[type=email]")!.value = "pat@example.com";
    submit(form);
    await until(() => mock.submittedReviews.length === 1);
  });

  it("opens a native modal dialog, closes it on cancel and returns focus", async () => {
    const shown: Element[] = [];
    const restore = stubShowModal(function (this: HTMLDialogElement) {
      shown.push(this);
      this.setAttribute("open", "");
    });
    try {
      setup();
      const el = await ready();
      const opener = q<HTMLButtonElement>(el, "[part=write-review]")!;
      opener.focus();
      opener.click();
      const native = q<HTMLDialogElement>(el, "dialog.ar-ov")!;
      expect(shown).toEqual([native]);
      expect(native.getAttribute("role")).toBe("dialog");
      expect(native.getAttribute("aria-modal")).toBe("true");
      expect(native.getAttribute("part")).toBe("write-review-dialog");
      expect(q(el, `#${native.getAttribute("aria-labelledby")}`)?.textContent).toBe(
        "Write a review",
      );
      expect(q(el, "div.ar-ov")).toBeNull();

      const cancel = new Event("cancel", { cancelable: true });
      native.dispatchEvent(cancel);
      expect(cancel.defaultPrevented).toBe(true);
      expect(q(el, "dialog")).toBeNull();
      expect(el.shadowRoot!.activeElement).toBe(opener);
    } finally {
      restore();
    }
  });

  it("falls back to a fixed overlay with its own focus trap when there is no showModal", async () => {
    const restore = stubShowModal(undefined);
    try {
      setup();
      const el = await ready();
      const opener = q<HTMLButtonElement>(el, "[part=write-review]")!;
      opener.focus();
      opener.click();
      expect(q(el, "dialog")).toBeNull();
      const dialog = q(el, "div.ar-ov > [role=dialog]")!;
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      const last = qa<HTMLButtonElement>(el, ".ar-dlg button").at(-1)!;
      last.focus();
      const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
      last.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(true);
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(q(el, ".ar-ov")).toBeNull();
      expect(el.shadowRoot!.activeElement).toBe(opener);
    } finally {
      restore();
    }
  });

  it("revokes each preview blob URL when the files change and when the dialog closes", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const saved = {
      create: Object.getOwnPropertyDescriptor(URL, "createObjectURL"),
      revoke: Object.getOwnPropertyDescriptor(URL, "revokeObjectURL"),
    };
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: () => {
        created.push(`blob:test/${created.length}`);
        return created.at(-1);
      },
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: (url: string) => revoked.push(url),
    });
    try {
      setup();
      const el = await ready();
      const form = await openForm(el);
      const input = form.querySelector<HTMLInputElement>("input[type=file]")!;
      const pick = (...names: string[]) => {
        const files = names.map((n) => new File(["x"], n, { type: "image/png" }));
        Object.defineProperty(input, "files", { value: files, configurable: true });
        input.dispatchEvent(new Event("change"));
      };
      pick("a.png");
      expect(created).toEqual(["blob:test/0"]);
      pick("a.png", "b.png");
      expect(created).toHaveLength(3);
      expect(revoked).toEqual(["blob:test/0"]);
      q(el, ".ar-dlg")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      expect(q(el, ".ar-ov")).toBeNull();
      expect(revoked.toSorted()).toEqual(created.toSorted());
    } finally {
      for (const [name, descriptor] of [
        ["createObjectURL", saved.create],
        ["revokeObjectURL", saved.revoke],
      ] as const) {
        if (descriptor) Object.defineProperty(URL, name, descriptor);
        else delete (URL as unknown as Record<string, unknown>)[name];
      }
    }
  });
});

describe("structured data", () => {
  it("emits Product and FAQPage JSON-LD in the light DOM and replaces it on reload", async () => {
    setup({
      questions: {
        p1: [
          {
            id: "q1",
            body: "Fits?",
            authorDisplayName: null,
            answers: [{ authorKind: "merchant", authorDisplayName: null, body: "Yes </script>" }],
          },
        ],
      },
    });
    const el = await ready({
      jsonld: "",
      "product-name": "Tee",
      "product-url": "https://shop.example/tee",
    });
    await until(() => el.querySelectorAll("script[type='application/ld+json']").length === 2);
    const docs = Array.from(el.querySelectorAll("script[type='application/ld+json']")).map(
      (s) => s.textContent!,
    );
    const product = JSON.parse(docs[0]!);
    expect(product["@type"]).toBe("Product");
    expect(product.name).toBe("Tee");
    expect(product.aggregateRating.ratingCount).toBe(3);
    expect(product.review).toHaveLength(3);
    expect(JSON.parse(docs[1]!)["@type"]).toBe("FAQPage");
    expect(docs[1]).not.toContain("</script>");
    expect(docs.join("")).not.toMatch(/LocalBusiness|Organization/);
    expect(el.shadowRoot!.querySelector("script")).toBeNull();

    el.setAttribute("product-id", "p1");
    el.setAttribute("api-origin", "https://api.test/");
    await until(() => el.querySelectorAll("script[type='application/ld+json']").length === 2);
    expect(el.querySelectorAll("script[type='application/ld+json']")).toHaveLength(2);
  });

  it("emits nothing without the attribute, and nothing for a store subject", async () => {
    setup();
    const plain = await ready({ "product-name": "Tee", "product-url": "https://shop.example/tee" });
    expect(plain.querySelector("script")).toBeNull();
    plain.remove();

    setup({ reviews: [review("s1", { subjectKind: "store", productId: null })] });
    const el = await ready({
      jsonld: "",
      "product-name": "Tee",
      "product-url": "https://shop.example/tee",
    });
    await wait(30);
    expect(el.querySelector("script")).toBeNull();
  });
});

describe("wave 2: language, topics, free product, beacons", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("lang");
  });

  const FREE = "Received free product in exchange for an honest review";

  it("shows the free-product disclosure text, and the generic label for other incentives (FTC 16 CFR 465)", async () => {
    setup({
      reviews: [
        review("r1", { incentiveDisclosed: true, incentiveDisclosure: FREE }),
        review("r2", { incentiveDisclosed: true, incentiveDisclosure: "Incentivized review" }),
      ],
    });
    const el = await ready();
    const badges = qa(el, ".ar-card").map((c) => c.querySelector("[part~=badge-incentive]"));
    expect(badges[0]?.textContent).toBe(FREE);
    expect(badges[1]?.textContent).toBe("Incentivized Review");
  });

  it("asks for translations into the page locale and lays Arabic out right to left", async () => {
    setup();
    document.documentElement.lang = "ar";
    const el = await ready();
    expect(lastList().get("translateTo")).toBe("ar");
    const hub = q(el, ".ar-hub[role=region]")!;
    expect(hub.getAttribute("lang")).toBe("ar");
    expect(hub.getAttribute("dir")).toBe("rtl");
  });

  it("prefers the locale attribute, sends no malformed tag, and never translates with translate=false", async () => {
    setup();
    document.documentElement.lang = "not a tag";
    let el = await ready();
    expect(lastList().has("translateTo")).toBe(false);
    expect(q(el, ".ar-hub[role=region]")!.hasAttribute("dir")).toBe(false);
    document.body.replaceChildren();

    el = await ready({ locale: "he-IL", translate: "false" });
    expect(lastList().has("translateTo")).toBe(false);
    expect(q(el, ".ar-hub[role=region]")!.getAttribute("dir")).toBe("rtl");
    document.body.replaceChildren();

    el = await ready({ locale: "fr-CA" });
    expect(lastList().get("translateTo")).toBe("fr-CA");
    expect(q(el, ".ar-hub[role=region]")!.getAttribute("dir")).toBe("ltr");
  });

  it("lets a Persian original use its own direction when toggled", async () => {
    setup({
      reviews: [
        review("r1", {
          title: "Hat",
          body: "Fits well.",
          isTranslated: true,
          translatedFrom: "fa",
          originalTitle: "A tall hat.",
          originalBody: "کلاه خوبی است.",
        }),
      ],
    });
    const el = await ready({ locale: "en" });
    const card = q(el, ".ar-card")!;
    card.querySelector<HTMLButtonElement>("[part=translation-toggle]")!.click();
    expect(card.querySelector("[part=review-body]")!.getAttribute("lang")).toBe("fa");
    expect(card.querySelector("[part=review-body]")!.getAttribute("dir")).toBe("auto");
    expect(card.querySelector("[part=review-title]")!.getAttribute("dir")).toBe("auto");
  });

  it("labels a machine translation and swaps in the original on request", async () => {
    setup({
      reviews: [
        review("r1", {
          title: "Great fit",
          body: "Fits well and the fabric is soft.",
          isTranslated: true,
          translatedFrom: "ar",
          originalTitle: "مقاس رائع",
          originalBody: "مقاسه مناسب والقماش ناعم.",
        }),
      ],
    });
    const el = await ready({ locale: "en" });
    const card = q(el, ".ar-card")!;
    const note = card.querySelector("[part=translation-note]")!;
    expect(note.textContent).toContain("Translated from Arabic by AI");
    const body = card.querySelector("[part=review-body]")!;
    expect(body.textContent).toBe("Fits well and the fabric is soft.");
    expect(body.hasAttribute("lang")).toBe(false);
    expect(body.getAttribute("dir")).toBe("auto");

    const toggle = card.querySelector<HTMLButtonElement>("[part=translation-toggle]")!;
    expect(toggle.textContent).toBe("Show original");
    toggle.click();
    expect(body.textContent).toBe("مقاسه مناسب والقماش ناعم.");
    expect(card.querySelector("[part=review-title]")!.textContent).toBe("مقاس رائع");
    expect(body.getAttribute("lang")).toBe("ar");
    expect(body.getAttribute("dir")).toBe("rtl");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    toggle.click();
    expect(body.textContent).toBe("Fits well and the fabric is soft.");
    expect(body.getAttribute("dir")).toBe("auto");
    expect(card.querySelector("[part=review-title]")!.getAttribute("dir")).toBe("auto");
    expect(body.hasAttribute("lang")).toBe(false);
    expect(toggle.textContent).toBe("Show original");
  });

  it("drops a review that claims a translation without its original (FTC 16 CFR 465)", async () => {
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await mock.fetch(input, init);
      if (!String(input).includes("/products/p1/reviews")) return res;
      const page = (await res.json()) as { reviews: Record<string, unknown>[] };
      page.reviews = page.reviews.map((r) =>
        r.id === "r2" ? { ...r, isTranslated: true, translatedFrom: "fr" } : r,
      );
      return new Response(JSON.stringify(page), { status: 200 });
    }) as typeof fetch;
    setup({}, fetchImpl);
    // No beacons: this wrapper reads `mock` late, so a delayed flush would land in the next test.
    const el = await ready({ telemetry: "false" });
    expect(qa(el, ".ar-card").map((c) => c.id)).toEqual(["review-r1", "review-r3"]);
  });

  it("filters by an AI topic chip and clears it with All", async () => {
    setup({
      reviews: [
        review("r1", { topics: ["shipping"] }),
        review("r2", { topics: ["fit"] }),
        review("r3", { topics: ["shipping", "fit"] }),
      ],
      topics: {
        p1: [
          { slug: "shipping", label: "Shipping", sentiment: "negative", mentionCount: 2 },
          { slug: "fit", label: "Fit", sentiment: "positive", mentionCount: 2 },
          { slug: "Bad Slug", label: "Dropped", sentiment: "positive", mentionCount: 1 },
        ],
      },
    });
    const el = await ready();
    const chips = qa(el, "[part=topics] .ar-chip");
    // Sentiment and mention count, like the server-rendered chips. The glyph is hidden from
    // screen readers, which hear the sentiment as a word instead.
    expect(chips.map((c) => c.textContent)).toEqual([
      "✗ Shipping (2), Negative",
      "✓ Fit (2), Positive",
    ]);
    expect(chips[0]!.querySelector("[aria-hidden=true]")?.textContent).toBe("✗");
    expect(chips[0]!.querySelector(".ar-sr")?.textContent).toBe(", Negative");
    expect(q(el, "[part=topics]")!.textContent).toContain("AI-suggested topics");
    chips[0]!.click();
    await until(() => cardCount(el) === 2, "topic filter");
    expect(lastList().get("topic")).toBe("shipping");
    expect(
      byText(el, "[part=topics] .ar-chip", "✗ Shipping (2), Negative")!.getAttribute(
        "aria-pressed",
      ),
    ).toBe("true");
    byText(el, ".ar-chip", "Reset")!.click();
    await until(() => cardCount(el) === 3, "cleared");
    expect(lastList().has("topic")).toBe(false);
  });

  it("hides the topic row when the plan has no topics or show-topics is false", async () => {
    // The row stays empty, and the stylesheet hides an empty row.
    setup();
    let el = await ready();
    expect(q(el, "[part=topics]")?.childNodes).toHaveLength(0);
    document.body.replaceChildren();
    setup({
      topics: { p1: [{ slug: "fit", label: "Fit", sentiment: "positive", mentionCount: 1 }] },
    });
    el = await ready({ "show-topics": "false" });
    expect(q(el, "[part=topics]")?.childNodes).toHaveLength(0);
    expect(mock.calls.some((c) => c.path.endsWith("/topics"))).toBe(false);
  });

  it("sends privacy-safe engagement beacons as one text/plain batch", async () => {
    // Read only what this test's fetch saw: other tests' wrappers forward late flushes to `mock`.
    const sent: { url: string; type: string | null; body: Record<string, unknown> }[] = [];
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/telemetry")) {
        sent.push({
          url: String(input),
          type: new Headers(init?.headers).get("content-type"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
      }
      return mock.fetch(input, init);
    }) as typeof fetch;
    setup(
      {
        topics: { p1: [{ slug: "fit", label: "Fit", sentiment: "positive", mentionCount: 1 }] },
        questions: { p1: [] },
      },
      fetchImpl,
    );
    const el = await ready();
    byText(el, "[part=topics] .ar-chip", "✓ Fit (1), Positive")!.click();
    byText(el, "#ar-panel-qa button", "Ask a question")!.click();
    const events = () => sent.flatMap((s) => s.body.events as unknown[]);
    await until(() => events().length >= 3, "beacons");
    expect(events()).toEqual([
      { type: "widget_viewed", productId: "p1" },
      { type: "filter_used", productId: "p1", topic: "fit" },
      { type: "qa_viewed", productId: "p1" },
    ]);
    for (const s of sent) {
      expect(s.url).toBe("https://api.test/v1/pk_test/telemetry");
      expect(s.type).toBe("text/plain");
      // Only a random session token and ids: no name, email, page URL or user agent.
      expect(Object.keys(s.body).sort()).toEqual(["events", "sessionToken"]);
      expect(s.body.sessionToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    }
  });

  it("sends no beacons with telemetry=false", async () => {
    setup();
    const el = await ready({ telemetry: "false" });
    byText(el, ".ar-chip", "Verified buyers")!.click();
    await wait(700);
    expect(mock.calls.some((c) => c.path.endsWith("/telemetry"))).toBe(false);
  });
});
