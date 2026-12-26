// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createReviewsAdminClient } from "../src/client.ts";
import { FitPanel } from "../src/studio/views/reviews/FitPanel.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { byText, click, deferred, mount, settle } from "./dom-harness.tsx";

const variantId = "gid://shopify/ProductVariant/123";
const counts = { sampled: 10, narrow: 3 };
const variant = { variantId, current: counts, previous: counts };

async function productEvidence() {
  const empty = await createSampleReviewsAdminClient().getFitEvidence("boots");
  const data = { sampled: 10, matched: 4, mentions: { narrow: 3, standard: 1, wide: 0 } };
  return {
    ...empty,
    current: { ...empty.current, ...data },
    previous: { ...empty.previous, ...data },
    status: "mixed" as const,
    narrowShareChangePoints: 0,
    recurringNarrowFit: true,
    recurringVariants: [variant],
    fallback: null,
  };
}

it("loads the chosen variant afresh and ignores a late response after returning to all variants", async () => {
  const client = createSampleReviewsAdminClient();
  const product = await productEvidence();
  const empty = await client.getFitEvidence("boots");
  const late = deferred<typeof empty>();
  const get = vi
    .spyOn(client, "getFitEvidence")
    .mockResolvedValueOnce(product)
    .mockImplementationOnce(() => late.promise)
    .mockResolvedValueOnce(empty);
  const view = mount(<FitPanel client={client} productId="boots" />);
  try {
    const press = (name: string) => click(byText(view.container, "button", name));
    press("Check published reviews");
    await settle();
    expect(view.container.textContent).toContain("Narrow fit came up in both periods.");
    expect(view.container.textContent).toContain("Reviewers describe different fits.");
    expect(view.container.textContent).toContain(variantId);
    press("View variant evidence");
    expect(get).toHaveBeenLastCalledWith("boots", variantId);
    press("All variants");
    await settle();
    expect(get).toHaveBeenLastCalledWith("boots");
    late.resolve(product);
    await settle();
    expect(view.container.textContent).toContain("Too few");
    expect(view.container.textContent).not.toContain(variantId);
  } finally {
    view.unmount();
  }
});

it("keeps the active store's results when another store's product request completes", async () => {
  const a = createSampleReviewsAdminClient();
  const b = createSampleReviewsAdminClient();
  const product = await productEvidence();
  const late = deferred<typeof product>();
  vi.spyOn(a, "getFitEvidence").mockImplementation(() => late.promise);
  const view = mount(<FitPanel client={a} productId="boots" />);
  try {
    click(byText(view.container, "button", "Check published reviews"));
    view.rerender(<FitPanel client={b} productId="boots" />);
    click(byText(view.container, "button", "Check published reviews"));
    await settle();
    late.resolve(product);
    await settle();
    expect(view.container.textContent).toContain("Too few");
    expect(view.container.textContent).not.toContain(variantId);
  } finally {
    view.unmount();
  }
});

it("accepts the optional variant breakdown and rejects malformed or undersized reports", async () => {
  const product = await productEvidence();
  const fetchImpl = vi.fn(async () => Response.json(product));
  const client = createReviewsAdminClient({ baseUrl: "https://admin.example.com", fetchImpl });
  expect(await client.getFitEvidence("boots")).toEqual(product);
  for (const invalid of [
    { ...product, recurringVariants: [variant, variant] },
    { ...product, recurringNarrowFit: false },
    { ...product, previous: { ...product.previous, truncated: true } },
    { ...product, current: { ...product.current, sampled: 9 } },
    { ...product, recurringVariants: [{ ...variant, previous: { sampled: 10, narrow: 4 } }] },
  ]) {
    fetchImpl.mockResolvedValueOnce(Response.json(invalid));
    await expect(client.getFitEvidence("boots")).rejects.toMatchObject({
      code: "invalid_response",
    });
  }
  for (const invalid of [
    { ...variant, variantId: "a buyer" },
    { ...variant, current: { sampled: 9, narrow: 4 } },
    { ...variant, previous: { sampled: 10, narrow: 2 } },
    { ...variant, previous: { sampled: 10, narrow: 11 } },
  ]) {
    fetchImpl.mockResolvedValueOnce(Response.json({ ...product, recurringVariants: [invalid] }));
    await expect(client.getFitEvidence("boots")).rejects.toMatchObject({
      code: "invalid_response",
    });
  }
});
