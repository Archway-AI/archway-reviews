// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderQrSvg } from "../../../src/domain/qr.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { sampleStudioSession } from "../src/studio/session.ts";
import { CollectView, QR_HELPER_COPY } from "../src/studio/views/CollectView.tsx";
import { byText, click, mount, runtimeFor, settle, setValue } from "./dom-harness.tsx";

const mounted: (() => void)[] = [];
afterEach(() => {
  mounted.splice(0).forEach((unmount) => unmount());
  vi.restoreAllMocks();
});

async function openQrTab(client: Partial<ReviewsAdminClient>) {
  const runtime = {
    ...runtimeFor({ listProducts: async () => [], ...client }),
    session: sampleStudioSession(),
    location: { route: "collect", tab: "qr", focus: false, embedded: false } as const,
  };
  const view = mount(<CollectView />, { runtime });
  mounted.push(view.unmount);
  await settle();
  return view.container;
}

const button = (root: ParentNode, text: string) => byText<HTMLButtonElement>(root, "button", text);
const preview = (root: ParentNode) => root.querySelector<HTMLImageElement>("img[data-qr-preview]");

function field(root: ParentNode, label: string): HTMLInputElement {
  const id = byText(root, "label", label).getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!(element instanceof HTMLInputElement)) throw new Error(`No field labelled ${label}`);
  return element;
}

function decodedSvg(img: HTMLImageElement): string {
  const src = img.getAttribute("src") ?? "";
  expect(src.startsWith("data:image/svg+xml;base64,")).toBe(true);
  const bytes = Uint8Array.from(atob(src.split(",")[1]!), (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

describe("QR codes tab in sample mode", () => {
  it("generates a store code with a preview, its link and a download", async () => {
    const root = await openQrTab(createSampleReviewsAdminClient());
    expect(byText(root, '[role="tab"]', "QR codes").getAttribute("aria-selected")).toBe("true");
    expect(root.textContent).toContain(QR_HELPER_COPY);
    expect(preview(root)).toBeNull();

    click(button(root, "Make code"));
    await settle();

    const img = preview(root)!;
    expect(img.getAttribute("alt")).toBe("QR code for your store");
    const svg = decodedSvg(img);
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg).toContain("<title>Share your honest review</title>");
    // The SVG reaches the page only as an image source, never as markup.
    expect(root.querySelector("svg path[d^='M']")).toBeNull();

    const link = field(root, "Link in the code").value;
    expect(link).toBe(
      "https://reviews.fieldworkgoods.example.com/v1/pk_sample_fieldwork/qr/store?utm_source=qr&utm_medium=packaging",
    );
    expect(svg).toBe(renderQrSvg(link, { title: "Share your honest review" }));

    const created: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      created.push(blob as Blob);
      return "blob:qr-test";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const downloads: { href: string; download: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push({ href: this.href, download: this.download });
    });
    click(button(root, "Download"));
    expect(downloads).toEqual([{ href: "blob:qr-test", download: "archway-reviews-qr-store.svg" }]);
    expect(created[0]?.type).toBe("image/svg+xml");
    expect(await created[0]?.text()).toBe(svg);
  });

  it("generates a product code from a product ID", async () => {
    const root = await openQrTab(createSampleReviewsAdminClient());
    click(root.querySelector('input[value="product"]')!);
    expect(button(root, "Make code").disabled).toBe(true);
    setValue(field(root, "Product ID or SKU"), "bad id");
    expect(root.textContent).toContain("Use up to 128 letters");
    expect(button(root, "Make code").disabled).toBe(true);

    setValue(field(root, "Product ID or SKU"), "sku-ceramic-mug-12oz");
    click(button(root, "Make code"));
    await settle();
    expect(preview(root)?.getAttribute("alt")).toBe("QR code for Ceramic mug, 12 oz");
    expect(field(root, "Link in the code").value).toContain(
      "/qr/sku-ceramic-mug-12oz?utm_source=qr",
    );
    expect(root.textContent).toContain("archway-reviews-qr-sku-ceramic-mug-12oz.svg");
  });

  it("carries an optional product page path and checks it inline", async () => {
    const root = await openQrTab(createSampleReviewsAdminClient());
    click(root.querySelector('input[value="product"]')!);
    setValue(field(root, "Product ID or SKU"), "sku-ceramic-mug-12oz");
    const path = field(root, "Product page (optional)");
    click(button(root, "Make code"));
    await settle();
    const last = preview(root)?.src;
    expect(last).toBeTruthy();
    expect(path.placeholder).toBe("/products/your-product");

    for (const bad of ["//evil.com", "/\\evil.com", "https://evil.com", "/a?b", "/a#b"]) {
      setValue(path, bad);
      expect(preview(root)?.src).toBe(last);
      expect(root.textContent, bad).toContain(
        "Enter a page on your store, such as /products/stone-mug.",
      );
      expect(root.textContent, bad).toContain("Start with /");
      expect(button(root, "Make code").disabled).toBe(true);
    }

    setValue(path, "/products/ceramic-mug");
    expect(root.textContent).not.toContain("Start with /");
    click(button(root, "Make code"));
    await settle();
    expect(field(root, "Link in the code").value).toBe(
      "https://reviews.fieldworkgoods.example.com/v1/pk_sample_fieldwork/qr/sku-ceramic-mug-12oz?p=/products/ceramic-mug&utm_source=qr&utm_medium=packaging",
    );
  });

  it("passes the page path to the client only when one is given", async () => {
    const calls: [string, string | undefined][] = [];
    const sample = createSampleReviewsAdminClient();
    const root = await openQrTab({
      getProductQrCode: async (productId, path) => {
        calls.push([productId, path]);
        return sample.getProductQrCode(productId, path);
      },
    });
    click(root.querySelector('input[value="product"]')!);
    setValue(field(root, "Product ID or SKU"), "mug");
    click(button(root, "Make code"));
    await settle();
    setValue(field(root, "Product page (optional)"), " /products/mug ");
    click(button(root, "Make code"));
    await settle();
    expect(calls).toEqual([
      ["mug", undefined],
      ["mug", "/products/mug"],
    ]);
  });

  it("refuses a bad page path in sample mode as the API does", async () => {
    const sample = createSampleReviewsAdminClient();
    await expect(sample.getProductQrCode("mug", "//evil.com")).rejects.toMatchObject({
      status: 400,
    });
    await expect(sample.getProductQrCode("mug", "/products/mug")).resolves.toMatchObject({
      targetUrl: expect.stringContaining("/qr/mug?p=/products/mug&utm_source=qr"),
    });
  });

  it("explains a missing storefront", async () => {
    const root = await openQrTab({
      getStoreQrCode: async () => {
        throw new ReviewsAdminApiError(409, "storefront_not_configured", "no storefront");
      },
    });
    click(button(root, "Make code"));
    await settle();
    expect(byText(root, '[role="alert"]', /^Add your storefront URL/)).toBeTruthy();
    expect(preview(root)).toBeNull();
  });
});
