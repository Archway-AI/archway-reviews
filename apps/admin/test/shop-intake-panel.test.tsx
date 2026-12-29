// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { ShopIntake } from "../../../src/domain/shop-intake.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import { TenantContext, type TenantBinding } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { SAMPLE_STORE, sampleStudioSession } from "../src/studio/session.ts";
import { ShopAppCard } from "../src/studio/views/catalog/ShopAppCard.tsx";
import { byText, click, deferred, mount, runtimeFor, setValue, settle } from "./dom-harness.tsx";

const mounted: (() => void)[] = [];
afterEach(() => {
  mounted.splice(0).forEach((unmount) => unmount());
  vi.restoreAllMocks();
});

const button = (root: ParentNode, name: string) => byText<HTMLButtonElement>(root, "button", name);
const sample = () =>
  createSampleReviewsAdminClient({ now: () => new Date("2026-03-03T18:00:00Z") });

async function mountShop(client: ReviewsAdminClient, live = false, shadowMode = false) {
  const runtime = {
    ...runtimeFor(client),
    session: sampleStudioSession({ mode: live ? "live" : "sample", shadowMode }),
  };
  const view = mount(<ShopAppCard />, { runtime });
  mounted.push(view.unmount);
  await settle();
  return view;
}

it("reads Shop history on demand, clears stale results on refresh and never sends a batch", async () => {
  const client = sample();
  const read = vi.spyOn(client, "getShopIntake");
  const sync = vi.spyOn(client, "syncShopApp");
  const ingest = vi.spyOn(client, "ingestShopApp");
  const { container } = await mountShop(client);
  expect(read).not.toHaveBeenCalled();
  expect(container.textContent).toContain(SAMPLE_STORE.domain);
  expect(container.textContent).toContain("cannot verify a Shop connection");
  click(button(container, "View Shop batches"));
  await settle();
  expect(read).toHaveBeenCalledTimes(1);
  const batches = container.querySelectorAll('ol[aria-label="Recent Shop batches"] li');
  expect(batches).toHaveLength(3);
  expect(batches[0]!.textContent).toContain("Running");
  expect(batches[0]!.textContent).toContain("Mar 3, 2026, 11:58 AM");
  expect(batches[0]!.querySelector("dl")).toBeNull();
  expect(batches[1]!.textContent).toContain("Completed");
  expect(batches[1]!.textContent).toContain("Finished Mar 3, 2026, 10:01 AM");
  expect(
    [...batches[1]!.querySelectorAll("dt")].map((label) => [
      label.textContent,
      label.nextElementSibling?.textContent,
    ]),
  ).toEqual([
    ["Created", "8"],
    ["Queued at intake", "8"],
    ["Matched existing", "2"],
    ["Skipped after erasure", "1"],
    ["Unmapped", "0"],
    ["Conflicts", "0"],
  ]);
  expect(batches[2]!.textContent).toContain("Failed");
  expect(batches[2]!.textContent).toContain("Some reviews may have been saved");
  expect(batches[2]!.querySelector("dl")).toBeNull();

  const pending = deferred<ShopIntake>();
  read.mockReturnValueOnce(pending.promise);
  click(button(container, "Refresh Shop batches"));
  expect(button(container, "Refresh Shop batches").disabled).toBe(true);
  expect(container.querySelector("ol")).toBeNull();
  pending.reject(new ReviewsAdminApiError(403, "actor_not_allowed", "private details"));
  await settle();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("store lead");
  expect(container.textContent).not.toContain("private details");
  expect(container.querySelector("ol")).toBeNull();
  read.mockResolvedValueOnce({ batches: [] });
  click(button(container, "Refresh Shop batches"));
  await settle();
  expect(container.textContent).toContain("No Shop batches recorded for this store.");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
  expect(sync).not.toHaveBeenCalled();
  expect(ingest).not.toHaveBeenCalled();
});

it("distinguishes a completed batch without trustworthy counts from a batch of zeroes", async () => {
  const client = sample();
  const batch = (await client.getShopIntake()).batches[1]!;
  vi.spyOn(client, "getShopIntake").mockResolvedValue({ batches: [{ ...batch, counts: null }] });
  const { container } = await mountShop(client);
  click(button(container, "View Shop batches"));
  await settle();
  expect(container.textContent).toContain("Completed");
  expect(container.textContent).toContain("Counts unavailable.");
  expect(container.querySelector("dl")).toBeNull();
});

it("requires a fresh confirmation for the chosen product and keeps sample writes explicit", async () => {
  const client = sample();
  const read = vi.spyOn(client, "getShopIntake");
  const sync = vi.spyOn(client, "syncShopApp").mockResolvedValue({
    productId: "sku-ceramic-mug-12oz",
    reviewCount: 137,
  });
  const { container } = await mountShop(client);
  const input = container.querySelector("input")!;
  const review = button(container, "Review product sync");
  expect(container.querySelector('[aria-label="Product: Choose a product"]')).not.toBeNull();
  expect(review.disabled).toBe(true);
  setValue(input, "sku-pour-over-kettle");
  click(review);
  expect(container.textContent).toContain("Simulate a sync without writing to Shopify");
  click(button(container, "Cancel"));
  expect(container.textContent).not.toContain("Confirm product sync");
  expect(document.activeElement).toBe(review);
  click(review);
  setValue(input, "sku-ceramic-mug-12oz");
  expect(container.textContent).not.toContain("Confirm product sync");
  click(review);
  expect(sync).not.toHaveBeenCalled();
  click(button(container, "Confirm product sync"));
  await settle();
  expect(sync).toHaveBeenCalledExactlyOnceWith({ productId: "sku-ceramic-mug-12oz" });
  expect(container.textContent).toContain("Sample sync complete. No Shopify data changed.");
  expect(container.textContent).not.toContain("137 reviews");
  expect(read).not.toHaveBeenCalled();
});

const panel = (tenant: TenantBinding) => (
  <TenantContext value={tenant}>
    <ShopAppCard />
  </TenantContext>
);

it("drops pending data and confirmation when a store changes", async () => {
  const client = sample();
  const pending = deferred<ShopIntake>();
  const result = await client.getShopIntake();
  vi.spyOn(client, "getShopIntake").mockReturnValueOnce(pending.promise);
  const sync = vi.spyOn(client, "syncShopApp");
  const { container, rerender, unmount } = mount(panel({ state: "sample", store: SAMPLE_STORE }), {
    runtime: { ...runtimeFor(client), session: sampleStudioSession() },
  });
  mounted.push(unmount);
  await settle();
  click(button(container, "View Shop batches"));
  setValue(container.querySelector("input")!, "sku-pour-over-kettle");
  click(button(container, "Review product sync"));
  const store = { ...SAMPLE_STORE, domain: "other.example.com" };
  rerender(panel({ state: "sample", store }));
  pending.resolve(result);
  await settle();
  expect(container.textContent).toContain(store.domain);
  expect(container.textContent).not.toContain(SAMPLE_STORE.domain);
  expect(container.querySelector("ol")).toBeNull();
  expect(container.textContent).not.toContain("Confirm product sync");
  expect(container.querySelector("input")!.value).toBe("");
  expect(sync).not.toHaveBeenCalled();
});

it("keeps history readable without offering manual writes during live shadow operation", async () => {
  const client = sample();
  const read = vi.spyOn(client, "getShopIntake");
  const sync = vi.spyOn(client, "syncShopApp");
  const { container } = await mountShop(client, true, true);
  click(button(container, "View Shop batches"));
  await settle();
  expect(read).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("Manual product sync is unavailable in shadow mode");
  expect(container.textContent).not.toContain("Review product sync");
  expect(container.querySelector("input")).toBeNull();
  expect(sync).not.toHaveBeenCalled();
});

it("uses the verified Shopify store, checks the product ID and explains the write", async () => {
  const client = sample();
  const sync = vi.spyOn(client, "syncShopApp").mockResolvedValue({
    productId: "20",
    reviewCount: 137,
  });
  const { container } = await mountShop(client, true);
  const input = container.querySelector("input")!;
  setValue(input, "sku-not-a-shopify-id");
  expect(button(container, "Review product sync").disabled).toBe(true);
  setValue(input, "gid://shopify/Product/20");
  click(button(container, "Review product sync"));
  expect(container.textContent).toContain("Replace the Shopify review metafield");
  expect(container.textContent).toContain("fieldworkgoods.myshopify.com");
  expect(container.textContent).toContain("up to 100 recent published reviews");
  expect(sync).not.toHaveBeenCalled();
  click(button(container, "Confirm product sync"));
  await settle();
  expect(sync).toHaveBeenCalledExactlyOnceWith({ productId: "gid://shopify/Product/20" });
  expect(container.textContent).toContain("Sync request accepted for gid://shopify/Product/20");
  expect(container.textContent).toContain("does not confirm display in Shop");
  expect(container.textContent).not.toContain("137 reviews");
});

it.each(["commerce", "inactive", "mismatch"] as const)(
  "keeps both Shop controls unavailable for a %s store",
  async (kind) => {
    const client = sample();
    const setup = await client.getSetupStatus();
    const read = vi.spyOn(client, "getShopIntake");
    const sync = vi.spyOn(client, "syncShopApp");
    vi.spyOn(client, "getSetupStatus").mockResolvedValue({
      ...setup,
      host: {
        ...setup.host,
        kind: kind === "commerce" ? "commerce" : "shopify",
        connected: kind !== "inactive",
      },
    });
    const runtime = {
      ...runtimeFor(client),
      session: sampleStudioSession({ mode: "live", shopifyEmbedded: kind === "mismatch" }),
    };
    const { container, unmount } = mount(<ShopAppCard />, { runtime });
    mounted.push(unmount);
    await settle();
    expect(container.textContent).toContain("Shop app");
    expect(container.textContent).not.toContain("View Shop batches");
    expect(container.textContent).not.toContain("Review product sync");
    expect(read).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  },
);
