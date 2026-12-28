// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  type AdminProductCoverage,
  createReviewsAdminClient,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { AnalyticsView } from "../src/studio/views/AnalyticsView.tsx";
import { ProductCoverageCard } from "../src/studio/views/analytics/ProductCoverageCard.tsx";
import { byText, deferred, mount, setValue, settle } from "./dom-harness.tsx";

const coverage = { below: 5, known: 7, zero: 2, belowThreshold: 4 };
const items = [
  { productId: "42", name: "Same title", reviewCount: 0 },
  { productId: "shopify-42", name: "Same title", reviewCount: 0 },
  // Byte order differs from UTF-16 string comparison here.
  { productId: "Cup \ue000", name: null, reviewCount: 4 },
  { productId: "Cup 🍵", name: "🍵".repeat(200), reviewCount: 4 },
];

it("checks the requested threshold, complete totals, byte order and exact product identities", async () => {
  let response: unknown = { items, coverage };
  const fetchImpl = vi.fn(async () => Response.json(response));
  const client = createReviewsAdminClient({ baseUrl: "https://admin.example.com", fetchImpl });
  for (const invalid of [0, -1, NaN, Infinity, 1.5, 1001]) {
    await expect(client.getProductCoverage(invalid)).rejects.toMatchObject({
      code: "invalid_command",
    });
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await client.getProductCoverage(5)).toEqual(response);
  for (response of [
    { items, coverage, tenantId: "private" },
    { items, coverage: null },
    ...[
      { below: 4 },
      { known: 3 },
      { known: Number.MAX_SAFE_INTEGER + 1 },
      { known: 7.5 },
      { zero: -1 },
      { zero: 1 },
      { zero: 3 },
      { belowThreshold: 5 },
      { belowThreshold: "4" },
      { orderId: "private" },
    ].map((change) => ({ items, coverage: { ...coverage, ...change } })),
    { coverage, items: items.toReversed() },
    { coverage, items: [...items.slice(0, 2), items[3], items[2]] },
    { coverage, items: items.slice(0, 3) },
    ...[
      { productId: "42" },
      { productId: "" },
      { productId: "x\0y" },
      { name: "x\ny" },
      { productId: "\ud800" },
      { name: "" },
      { name: "a".repeat(201) },
      { name: undefined },
      { reviewCount: 5 },
      { reviewCount: 2.5 },
      { reviewCount: -1 },
      { customer: "private" },
    ].map((change) => ({ coverage, items: [...items.slice(0, 3), { ...items[3], ...change }] })),
  ]) {
    await expect(client.getProductCoverage(5)).rejects.toMatchObject({ code: "invalid_response" });
  }
});

it("requires the first 20 matches even if the number of products without reviews exceeds 20", async () => {
  const products = Array.from({ length: 21 }, (_, i) => ({
    productId: String(i + 10),
    name: null,
    reviewCount: 0,
  }));
  const counts = { below: 1, known: 48, zero: 21, belowThreshold: 21 };
  const page = products.slice(0, 20);
  let response: unknown = { items: page, coverage: counts };
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: async () => Response.json(response),
  });
  expect(await client.getProductCoverage(1)).toEqual(response);
  for (response of [
    { items: products, coverage: counts },
    { items: page.slice(1), coverage: counts },
    { items: page, coverage: { ...counts, zero: 20 } },
  ]) {
    await expect(client.getProductCoverage(1)).rejects.toMatchObject({ code: "invalid_response" });
  }
});

const submit = (container: HTMLElement) =>
  act(() => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

it("waits for an explicit request and discards older snapshots when a threshold changes", async () => {
  const first = deferred<AdminProductCoverage>();
  const sample = createSampleReviewsAdminClient();
  const read = vi
    .fn<ReviewsAdminClient["getProductCoverage"]>(sample.getProductCoverage)
    .mockReturnValueOnce(first.promise);
  const view = mount(<AnalyticsView />, { client: { ...sample, getProductCoverage: read } });
  try {
    await settle();
    const { container, runtime } = view;
    const input = container.querySelector<HTMLInputElement>("input[type=number]")!;
    const table = () => container.querySelector('table[aria-label="Products below threshold"]');
    expect(input.value).toBe("5");
    expect(container.textContent).toContain("The period above does not apply.");
    expect(read).not.toHaveBeenCalled();
    for (const value of ["", "0", "5.5", "1001"]) {
      setValue(input, value);
      expect(byText<HTMLButtonElement>(container, "button", "Find products").disabled).toBe(true);
      submit(container);
    }
    expect(read).not.toHaveBeenCalled();
    setValue(input, "5");
    submit(container);
    submit(container);
    expect(read).toHaveBeenCalledTimes(1);
    setValue(input, "3");
    submit(container);
    await settle();
    expect(read).toHaveBeenLastCalledWith(3);
    expect(table()?.querySelector("code")?.textContent).toBe("sku-walnut-tray");
    await act(async () => first.resolve({ items, coverage }));
    expect(table()?.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(table()?.querySelector("td")?.textContent).toBe("2");
    setValue(input, "1");
    expect(table()).toBeNull();
    submit(container);
    await settle();
    expect(container.textContent).toContain("Every known product meets this threshold.");
    expect(table()).toBeNull();
    expect(runtime.invalidate).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

it("keeps imported IDs exact and distinguishes controls from literal escape sequences", async () => {
  const ids = ["x\ty\n\u2028\u202e", "x\\u{9}y", "x\u200by"];
  const report = {
    coverage: { below: 5, known: 3, zero: 3, belowThreshold: 3 },
    items: ids.map((productId) => ({ productId, name: null, reviewCount: 0 })),
  };
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: async () => Response.json(report),
  });
  expect(await client.getProductCoverage(5)).toEqual(report);
  const view = mount(<ProductCoverageCard />, {
    client: { ...createSampleReviewsAdminClient(), getProductCoverage: client.getProductCoverage },
  });
  try {
    submit(view.container);
    await settle();
    expect(Array.from(view.container.querySelectorAll("code"), (node) => node.textContent)).toEqual(
      ["x\\u{9}y\\u{a}\\u{2028}\\u{202e}", "x\\\\u{9}y", "x\\u{200b}y"],
    );
    expect(view.container.textContent).toContain("escaped control characters");
  } finally {
    view.unmount();
  }
});

it("distinguishes older picker responses from missing, invalid and empty coverage", async () => {
  let response = Response.json({ items });
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: async () => response,
  });
  const view = mount(<ProductCoverageCard />, {
    client: { ...createSampleReviewsAdminClient(), getProductCoverage: client.getProductCoverage },
  });
  try {
    const { container } = view;
    for (const [status, message] of [
      [200, "Product coverage needs a newer Reviews server."],
      [404, "Product coverage is unavailable for this store."],
    ] as const) {
      response = Response.json({ items }, { status });
      submit(container);
      await settle();
      expect(container.textContent).toContain(message);
      expect(container.querySelector("table")).toBeNull();
      expect(container.textContent).not.toContain("Same title");
    }
    response = Response.json({ items, coverage: { ...coverage, below: 1 } });
    submit(container);
    await settle();
    expect(container.textContent).toContain("inconsistent product counts");
    response = Response.json({
      items: [],
      coverage: { below: 5, known: 0, zero: 0, belowThreshold: 0 },
    });
    submit(container);
    await settle();
    expect(container.textContent).toContain("Reviews has no known products yet.");
    expect(container.querySelector("table")).toBeNull();
  } finally {
    view.unmount();
  }
});
