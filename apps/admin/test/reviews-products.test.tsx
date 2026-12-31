// @vitest-environment happy-dom
import { EvidenceForm } from "../src/studio/views/reviews/EvidenceDialog.tsx";
import { chooseOption } from "./dom-harness.tsx";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AdminDecidedReviewListOptions,
  type AdminDecidedReviewPage,
  type AdminProduct,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { DecidedTab } from "../src/studio/views/reviews/DecidedTab.tsx";
import { byText, click, deferred, mount, setValue } from "./dom-harness.tsx";

type Item = AdminDecidedReviewPage["items"][number];

const item = (id: string, patch: Partial<Item> = {}): Item => ({
  id,
  subjectKind: "product",
  productId: "849400000001",
  authorDisplayName: id,
  state: "published",
  verifiedBuyer: false,
  affiliation: "none",
  incentiveDisclosed: false,
  submittedAt: new Date("2026-12-01T12:00:00Z"),
  revisionN: 1,
  rating: 5,
  title: null,
  body: `Body of ${id}`,
  decision: {
    id: `decision-${id}`,
    kind: "publish",
    reason: null,
    at: new Date("2026-12-02T12:00:00Z"),
    actorRole: "owner",
  },
  replyCount: 0,
  mediaCount: 0,
  attributes: [],
  flags: [],
  ...patch,
});

const PRODUCTS: readonly AdminProduct[] = [
  { productId: "849400000001", name: "Stoneware Mug", reviewCount: 1204 },
  { productId: "shopify-849400000002", name: "Sticker sheet", reviewCount: 1 },
  { productId: "849400000003", name: null, reviewCount: 3 },
];

const notFound = () => new ReviewsAdminApiError(404, "not_found", "not found");

let unmount = () => {};
let listed: AdminDecidedReviewListOptions[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  listed = [];
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

const pass = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** Longer than the pause the search waits for before it asks. */
const pause = () => pass(250);

async function open(
  listProducts: ReviewsAdminClient["listProducts"] = async () => PRODUCTS,
  items: readonly Item[] = [item("Ana", { productName: "Stoneware Mug" })],
) {
  const view = mount(<DecidedTab />, {
    client: {
      listDecidedReviews: async (options = {}) => {
        listed.push(options);
        return { items, total: items.length, limit: 25, offset: 0 };
      },
      listProducts,
    },
  });
  unmount = view.unmount;
  await pass();
  click(byText(document.body, "button", "Filter"));
  await pass();
  return view;
}

const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Product:"]')!;
const picker = () =>
  document.querySelector<HTMLElement>(
    '[role="dialog"]:not(.aui-side-panel), .aui-side-panel:has([data-review-drawer])',
  );
const search = () => document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const highlighted = () =>
  document.getElementById(search().getAttribute("aria-activedescendant") ?? "");
const said = () => picker()?.querySelector('[role="status"]')?.textContent;
const clearButton = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Clear product filter"]');

async function openPicker() {
  click(trigger());
  await pass();
}

async function press(key: string) {
  act(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  await pass();
}

const rowText = (author: string) =>
  byText(document.body, "tr[data-row-id]", new RegExp(author)).textContent;

describe("the product on a published review", () => {
  it("is named, or numbered without the old shopify- form, or the whole store", async () => {
    await open(undefined, [
      item("Ana", { productName: "Stoneware Mug" }),
      item("Ben", { productId: "shopify-849400000002", productName: null }),
      item("Cleo", { productId: "849400000003" }),
      item("Dev", { productId: null, subjectKind: "store", productName: null }),
    ]);
    expect(rowText("Ana")).toContain("Stoneware Mug");
    expect(rowText("Ben")).toContain("Product 849400000002");
    expect(rowText("Ben")).not.toContain("shopify-");
    expect(rowText("Cleo")).toContain("Product 849400000003");
    expect(rowText("Dev")).toContain("Whole store");
  });

  it("drops a title that only repeats the stars, and keeps every other title", async () => {
    await open(undefined, [
      item("Ana", { title: "5 Stars" }),
      item("Ben", { title: " 5 stars " }),
      item("Cleo", { title: "1 Star", rating: 1 }),
      item("Dev", { title: "5 stars for the binding" }),
      item("Eli", { title: "5 Stars", rating: 3 }),
    ]);
    for (const [author, title] of [
      ["Ana", "5 Stars"],
      ["Ben", "5 stars"],
      ["Cleo", "1 Star"],
    ] as const)
      expect(rowText(author)).not.toContain(title);
    expect(rowText("Dev")).toContain("5 stars for the binding");
    expect(rowText("Eli")).toContain("5 Stars");
  });

  it("is named in the open review too", async () => {
    const view = mount(<DecidedTab />, { client: createSampleReviewsAdminClient() });
    unmount = view.unmount;
    await pass();
    click(document.querySelector<HTMLElement>('[data-slot="table-open"]')!);
    await pass();
    expect(picker()?.textContent).toContain("Pour-over kettle");
    expect(picker()?.textContent).not.toContain("sku-pour-over-kettle");
  });
});

describe("the date on a published review", () => {
  it("is the day it was written, in the row and in the open review", async () => {
    const items = [item("Ana", { submittedAt: new Date("2023-05-04T12:00:00Z") })];
    const view = mount(<DecidedTab />, {
      client: {
        ...createSampleReviewsAdminClient(),
        listDecidedReviews: async () => ({ items, total: 1, limit: 25, offset: 0 }),
      },
    });
    unmount = view.unmount;
    await pass();
    expect(rowText("Ana")).toContain("4\u00a0May\u00a02023");
    click(document.querySelector<HTMLElement>('[data-slot="table-open"]')!);
    await pass();
    expect(picker()?.textContent).toContain("4\u00a0May\u00a02023");
    expect(picker()?.textContent).not.toContain("2\u00a0Dec");
  });
});

describe("the product filter", () => {
  it("lists names with review counts and filters by the stored ID from the keyboard", async () => {
    await open();
    expect(trigger().textContent).toBe("All products");
    await openPicker();
    expect(document.activeElement).toBe(search());
    expect(options().map((option) => option.textContent)).toEqual([
      "Stoneware Mug1,204 reviews",
      "Sticker sheet1 review",
      "Product 8494000000033 reviews",
    ]);
    expect(said()).toBe("3 products");

    await press("ArrowDown");
    await press("ArrowDown");
    await press("ArrowDown");
    await press("ArrowUp");
    expect(highlighted()?.textContent).toContain("Sticker sheet");
    expect(highlighted()?.getAttribute("aria-selected")).toBe("true");
    await press("Enter");

    expect(picker()).toBeNull();
    expect(listed.at(-1)?.productId).toBe("shopify-849400000002");
    expect(trigger().textContent).toBe("Sticker sheet");
    expect(trigger().getAttribute("aria-label")).toBe("Product: Sticker sheet");
    expect(document.activeElement).toBe(trigger());
  });

  it("tells products of the same name apart by their stored ID", async () => {
    await open(async () => [
      { productId: "849400000001", name: "Stoneware Mug", reviewCount: 5 },
      { productId: "shopify-849400000001", name: "Stoneware Mug", reviewCount: 2 },
      { productId: "849400000003", name: "Sticker sheet", reviewCount: 1 },
    ]);
    await openPicker();
    expect(options().map((option) => option.textContent)).toEqual([
      "Stoneware Mug8494000000015 reviews",
      "Stoneware Mugshopify-8494000000012 reviews",
      "Sticker sheet1 review",
    ]);
  });

  it("is chosen with the mouse and cleared again", async () => {
    await open();
    expect(clearButton()).toBeNull();
    await openPicker();
    click(options()[0]!);
    await pass();
    expect(listed.at(-1)?.productId).toBe("849400000001");

    // A browser focuses the button it is about to remove.
    clearButton()!.focus();
    click(clearButton()!);
    await pass();
    expect(listed.at(-1)?.productId).toBeUndefined();
    expect(trigger().textContent).toBe("All products");
    expect(clearButton()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes on Escape or a second click and gives the focus back", async () => {
    await open();
    await openPicker();
    await press("Escape");
    expect(picker()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    await openPicker();
    click(trigger());
    await pass();
    expect(picker()).toBeNull();
    expect(listed.every((request) => request.productId === undefined)).toBe(true);
  });

  it("says it is searching, then that nothing matches", async () => {
    const answer = deferred<readonly AdminProduct[]>();
    const listProducts = vi.fn(() => answer.promise);
    await open(listProducts);
    await openPicker();
    expect(said()).toBe("Searching…");
    await act(async () => answer.resolve([]));
    expect(said()).toBe("No product has a published review yet.");

    listProducts.mockImplementation(async () => []);
    setValue(search(), "zebra");
    expect(said()).toBe("Searching…");
    await pause();
    expect(listProducts).toHaveBeenLastCalledWith({ search: "zebra", limit: 20 });
    expect(said()).toBe("No product matches “zebra”.");
    expect(options()).toEqual([]);
  });

  it("does not pick an earlier result while a new search is waiting", async () => {
    await open();
    await openPicker();
    setValue(search(), "sticker");
    await press("Enter");
    expect(picker()).not.toBeNull();
    expect(options()).toEqual([]);
    expect(listed.at(-1)?.productId).toBeUndefined();
  });

  it("never replaces a newer answer with a late one", async () => {
    const answers = new Map<string, ReturnType<typeof deferred<readonly AdminProduct[]>>>();
    await open((request) => {
      const answer = deferred<readonly AdminProduct[]>();
      answers.set(request?.search ?? "", answer);
      return answer.promise;
    });
    await openPicker();
    setValue(search(), "st");
    await pause();
    setValue(search(), "sticker");
    await pause();
    await act(async () => answers.get("sticker")!.resolve([PRODUCTS[1]!]));
    await act(async () => answers.get("st")!.resolve([PRODUCTS[0]!]));
    await act(async () => answers.get("")!.resolve(PRODUCTS));
    expect(options().map((option) => option.textContent)).toEqual(["Sticker sheet1 review"]);
  });

  it("says when products could not be loaded and tries again", async () => {
    const listProducts = vi
      .fn<ReviewsAdminClient["listProducts"]>()
      .mockRejectedValueOnce(new ReviewsAdminApiError(500, "internal", "boom"))
      .mockResolvedValue(PRODUCTS);
    await open(listProducts);
    await openPicker();
    const alert = picker()!.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("We couldn't load your products.");
    click(byText(alert, "button", "Try again"));
    await pass();
    expect(options()).toHaveLength(3);
    expect(picker()!.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(search());
  });

  it("takes a product ID that no search result covers", async () => {
    await open(async (request) => (request?.search ? [] : PRODUCTS));
    await openPicker();
    setValue(search(), "849400000009");
    await pause();
    expect(said()).toBe("No product matches “849400000009”.");
    await press("Enter");
    expect(listed.at(-1)?.productId).toBe("849400000009");
    expect(trigger().textContent).toBe("Product 849400000009");
  });
});

describe("the product filter with an API that has no product search", () => {
  const rows = [
    item("Ana", { productId: "849400000001" }),
    item("Ben", { productId: "shopify-849400000002" }),
    item("Cleo", { productId: "849400000001" }),
  ];

  it("offers the products of the reviews on the page, asking the API only once", async () => {
    const listProducts = vi.fn<ReviewsAdminClient["listProducts"]>().mockRejectedValue(notFound());
    await open(listProducts, rows);
    await openPicker();
    expect(options().map((option) => option.textContent)).toEqual([
      "Product 849400000001",
      "Product 849400000002",
    ]);
    expect(picker()?.textContent).toContain("Only products of the reviews on this page");
    expect(picker()!.querySelector('[role="alert"]')).toBeNull();

    setValue(search(), "shopify-849400000002");
    await pause();
    expect(options().map((option) => option.textContent)).toEqual(["Product 849400000002"]);
    await press("Enter");
    expect(listed.at(-1)?.productId).toBe("shopify-849400000002");

    await openPicker();
    await pause();
    expect(listProducts).toHaveBeenCalledTimes(1);
  });

  it("still filters by an ID typed in full, as before", async () => {
    await open(async () => Promise.reject(notFound()), rows);
    await openPicker();
    setValue(search(), "849400000077");
    expect(said()).toBe("No product on this page matches “849400000077”.");
    await press("Enter");
    expect(listed.at(-1)?.productId).toBe("849400000077");
  });
});

it("shows the rule and clause outside developer details", () => {
  const view = mount(
    <EvidenceForm
      open
      title="Reject"
      description=""
      submitLabel="Reject"
      reviewTitle={null}
      reviewBody="Sample"
      flags={[]}
      pending={false}
      onOpenChange={vi.fn()}
      onSubmit={vi.fn()}
    />,
  );
  unmount = view.unmount;
  chooseOption(view.container.querySelector<HTMLElement>('[role="combobox"]')!, "Fake review");
  const rule = [...view.container.querySelectorAll("p")].find((p) =>
    p.textContent.includes("Rule on fake review: 16 CFR"),
  );
  expect(rule?.textContent).toMatch(/465/);
  expect(rule?.closest("details")).toBeNull();
});

it("keeps long review titles in two lines with their full accessible text", async () => {
  const title = "Å長".repeat(120);
  const view = await open(undefined, [item("Ana", { title })]);
  const row = view.container.querySelector<HTMLElement>("[data-decided-row]")!;
  expect(row.title).toBe(title);
  expect(row.closest("button")?.getAttribute("aria-label") ?? row.textContent).toContain(title);
  expect(row.querySelector(".line-clamp-2")?.textContent).toBe(title);
});
