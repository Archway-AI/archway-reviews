import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import checkoutBlocks, {
  SLOTS_BY_TARGET,
  buildShopifyCheckoutViewModel,
  fetchShopifyCheckoutBlocks,
  slotForTarget,
} from "../../extensions/checkout-ui-extension/src/CheckoutBlocks.ts";
import orderStatusBlocks from "../../extensions/checkout-ui-extension/src/OrderStatusBlocks.ts";
import thankYouBlocks from "../../extensions/checkout-ui-extension/src/ThankYouBlocks.ts";
import { createShopifyCheckoutBlocksHandler } from "../../src/api/shopify-checkout-blocks.ts";
import { CHECKOUT_BLOCK_SLOTS } from "../../src/domain/checkout-cro-spec.ts";
import type { CheckoutBlockRenderRequest } from "../../src/domain/checkout-cro.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import type { CheckoutCroService } from "../../src/service/checkout-cro.ts";

const apiBaseUrl = "https://reviews.invalid";
const clientId = "test-client";
const clientSecret = "test-client-secret";
const signal = (value: unknown) => ({ value, subscribe: vi.fn() });

const EXPECTED = [
  ["purchase.checkout.block.render", "./src/CheckoutBlocks.ts"],
  ["purchase.thank-you.block.render", "./src/ThankYouBlocks.ts"],
  ["customer-account.order-status.block.render", "./src/OrderStatusBlocks.ts"],
] as const;

function parseTargeting(toml: string) {
  return [
    ...toml.matchAll(
      /\[\[extensions\.targeting\]\]\s*\ntarget\s*=\s*"([^"]+)"\s*\nmodule\s*=\s*"([^"]+)"/g,
    ),
  ].map((m) => [m[1], m[2]]);
}

afterEach(() => vi.unstubAllGlobals());

describe("checkout extension targets", () => {
  it("covers all 5 checkout slots across exactly the 3 targets", () => {
    const covered = Object.values(SLOTS_BY_TARGET).flat();
    expect(covered.toSorted()).toEqual(CHECKOUT_BLOCK_SLOTS.toSorted());
    expect(Object.keys(SLOTS_BY_TARGET).toSorted()).toEqual(EXPECTED.map(([t]) => t).toSorted());
  });

  it("maps each target to its slot, honoring the merchant choice only within the target", () => {
    expect(slotForTarget("purchase.checkout.block.render")).toBe("before_express_checkout");
    expect(slotForTarget("purchase.checkout.block.render", "before_pay_button")).toBe(
      "before_pay_button",
    );
    expect(slotForTarget("purchase.checkout.block.render", "thank_you_after_details")).toBe(
      "before_express_checkout",
    );
    expect(slotForTarget("purchase.thank-you.block.render", "before_pay_button")).toBe(
      "thank_you_after_details",
    );
    expect(slotForTarget("customer-account.order-status.block.render", 42)).toBe(
      "order_status_after_details",
    );
  });

  it("declares the 3 targets in the toml with modules that exist and export an entry", () => {
    const toml = readFileSync(
      new URL("../../extensions/checkout-ui-extension/shopify.extension.toml", import.meta.url),
      "utf8",
    );
    expect(parseTargeting(toml)).toEqual(EXPECTED.map((pair) => [...pair]));
    expect(toml).toContain('api_version = "2026-10"');
    expect(toml).toContain("network_access = true");
    expect(checkoutBlocks).toBeTypeOf("function");
    expect(thankYouBlocks).toBeTypeOf("function");
    expect(orderStatusBlocks).toBeTypeOf("function");
  });
});

describe("surface entry points", () => {
  const rendered: CheckoutBlockRenderRequest[] = [];
  const cro = {
    renderShopifyBlocks: async (_shop: string, request: CheckoutBlockRenderRequest) => {
      rendered.push(request);
      return {
        ok: true,
        blocks: [
          {
            id: "b1",
            slot: request.slot,
            order: 0,
            type: "callout_banner",
            tone: "success",
            title: "Free returns",
            body: "30 days",
          },
        ],
        meta: { slot: request.slot },
      };
    },
  } as unknown as CheckoutCroService;
  const handler = createShopifyCheckoutBlocksHandler({
    cro,
    pool: {} as pg.Pool,
    shopifyClientId: clientId,
    shopifyClientSecret: clientSecret,
  });

  function stubHost(globals: Record<string, unknown>) {
    const nodes: unknown[][] = [];
    const replaceChildren = vi.fn((...children: unknown[]) => nodes.push(children));
    const element = () => ({ append: vi.fn(), setAttribute: vi.fn(), textContent: "" });
    vi.stubGlobal("document", { body: { replaceChildren }, createElement: element });
    const now = Math.floor(Date.now() / 1000);
    const sessionToken = signShopifySessionToken(
      { aud: clientId, dest: "https://pilot.myshopify.com", exp: now + 120, iat: now },
      clientSecret,
    );
    vi.stubGlobal("shopify", {
      settings: signal({ api_base_url: apiBaseUrl }),
      sessionToken: { get: async () => sessionToken },
      ...globals,
    });
    vi.stubGlobal("fetch", (input: string, init: RequestInit) =>
      handler(
        new Request(input, {
          ...init,
          headers: { ...(init.headers as object), origin: "https://extensions.shopifycdn.com" },
        }),
      ),
    );
    return nodes;
  }

  it("thank-you requests thank_you_after_details keyed by the order id and renders the block", async () => {
    rendered.length = 0;
    const nodes = stubHost({
      orderConfirmation: signal({ order: { id: "gid://shopify/Order/9001" } }),
    });
    checkoutBlocks({ target: "purchase.thank-you.block.render", allowedOrigins: [apiBaseUrl] });
    await vi.waitFor(() => expect(nodes.at(-1)?.length).toBe(1));
    expect(rendered).toEqual([
      {
        slot: "thank_you_after_details",
        cartToken: "9001",
        cartLines: [],
        subtotal: 0,
        currencyCode: "USD",
      },
    ]);
  });

  it("order-status requests order_status_after_details keyed by the order id", async () => {
    rendered.length = 0;
    const nodes = stubHost({
      order: signal({ id: "gid://shopify/Order/77" }),
      localization: { currency: signal({ isoCode: "EUR" }) },
    });
    checkoutBlocks({
      target: "customer-account.order-status.block.render",
      allowedOrigins: [apiBaseUrl],
    });
    await vi.waitFor(() => expect(nodes.at(-1)?.length).toBe(1));
    expect(rendered[0]).toMatchObject({
      slot: "order_status_after_details",
      cartToken: "77",
      currencyCode: "EUR",
    });
  });

  it("order-status skips lines without merchandise or a product and still renders", async () => {
    rendered.length = 0;
    const nodes = stubHost({
      order: signal({ id: "gid://shopify/Order/78" }),
      lines: signal([
        { quantity: 1 },
        { quantity: 2, merchandise: { id: "gid://shopify/ProductVariant/5" } },
        {
          quantity: 3,
          merchandise: {
            id: "gid://shopify/ProductVariant/6",
            product: { id: "gid://shopify/Product/7" },
          },
        },
      ]),
    });
    checkoutBlocks({
      target: "customer-account.order-status.block.render",
      allowedOrigins: [apiBaseUrl],
    });
    await vi.waitFor(() => expect(nodes.at(-1)?.length).toBe(1));
    expect(rendered[0]?.cartLines).toEqual([{ productId: "7", variantId: "6", quantity: 3 }]);
  });

  it.each([
    ["JPY", 123, 123],
    ["USD", 12.34, 1234],
    ["KWD", 12.345, 12345],
  ] as const)(
    "passes the checkout subtotal in %s minor units",
    async (currencyCode, amount, subtotal) => {
      rendered.length = 0;
      const nodes = stubHost({
        checkoutToken: signal("co-1"),
        cost: { subtotalAmount: signal({ amount, currencyCode }) },
        lines: signal([]),
        attributes: signal([]),
        instructions: signal({ attributes: { canUpdateAttributes: false } }),
      });
      checkoutBlocks({ allowedOrigins: [apiBaseUrl] });
      await vi.waitFor(() => expect(nodes.at(-1)?.length).toBe(1));
      expect(rendered[0]).toMatchObject({ currencyCode, subtotal });
    },
  );

  it("checkout still uses the merchant's slot and the checkout token", async () => {
    rendered.length = 0;
    const nodes = stubHost({
      checkoutToken: signal("co-1"),
      cost: { subtotalAmount: signal({ amount: 10, currencyCode: "USD" }) },
      lines: signal([]),
      attributes: signal([]),
      instructions: signal({ attributes: { canUpdateAttributes: false } }),
      applyAttributeChange: vi.fn(),
    });
    (globalThis as unknown as { shopify: { settings: unknown } }).shopify.settings = signal({
      api_base_url: apiBaseUrl,
      slot: "after_order_summary",
    });
    checkoutBlocks({ allowedOrigins: [apiBaseUrl] });
    await vi.waitFor(() => expect(nodes.at(-1)?.length).toBe(1));
    expect(rendered[0]).toMatchObject({ slot: "after_order_summary", cartToken: "co-1" });
  });

  it("fails open on surfaces missing their ids or APIs, without throwing or fetching", async () => {
    for (const entry of [thankYouBlocks, orderStatusBlocks]) {
      const nodes = stubHost({});
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      expect(() => entry()).not.toThrow();
      await vi.waitFor(() => expect(nodes.length).toBeGreaterThan(0));
      expect(nodes.at(-1)).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  });

  it("keeps the 800ms cap and the origin allowlist for the new surfaces", async () => {
    const options = {
      slot: "thank_you_after_details",
      cartToken: "1",
      cartLines: [],
      subtotal: 0,
      currencyCode: "USD",
      apiBaseUrl,
      sessionToken: "fixture",
    } as const;
    const fallback = { ok: false, blocks: [], cartAttributes: {} };
    const hang = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const started = Date.now();
    const result = await fetchShopifyCheckoutBlocks({
      ...options,
      allowedOrigins: [apiBaseUrl],
      timeoutMs: 60_000,
      fetchImpl: hang,
    });
    expect(result).toEqual(fallback);
    expect(Date.now() - started).toBeLessThan(1100);

    const fetchSpy = vi.fn();
    expect(
      await fetchShopifyCheckoutBlocks({ ...options, fetchImpl: fetchSpy as typeof fetch }),
    ).toEqual(fallback);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

it("separates the check from the title of a single thank-you trust row", () => {
  const [row] = buildShopifyCheckoutViewModel({
    blocks: [
      {
        type: "trust_grid",
        id: "care",
        slot: "thank_you_after_details",
        order: 0,
        columns: 1,
        items: [
          { icon: "shield-check", title: "Packed with care", subtitle: "Returns within 30 days" },
        ],
      },
    ],
  });
  expect(row).toMatchObject({
    items: [{ title: "Packed with care", subtitle: "Returns within 30 days", trailingCheck: true }],
  });
});
