// Imported reviews must land on the shop's real products: vendor IDs, handles and SKUs resolve to
// Shopify product numbers through Admin GraphQL, and anything that does not resolve stays null.
import { describe, expect, it } from "vitest";
import { createShopifyProductIdResolver } from "../../src/service/catalog-and-media-import.ts";
import type { HostShopSession } from "../../src/service/host-rating-adapters.ts";

const TENANT = "00000000-0000-4000-8000-000000000001";
const session: HostShopSession = {
  graphqlEndpoint: "https://shop.example/admin/api/{version}/graphql.json",
  accessToken: "test-token",
};

interface Product {
  readonly id: string;
  readonly title: string;
  readonly handle: string;
  readonly skus: readonly string[];
}

const catalog: readonly Product[] = [
  { id: "101", title: "Blue Mug", handle: "blue-mug", skus: ["MUG-BLUE"] },
  { id: "102", title: "Red Mug", handle: "red-mug", skus: ["MUG-RED", 'Q"UOTE\\SKU'] },
  { id: "103", title: "Teapot", handle: "teapot", skus: ["SHARED"] },
  { id: "104", title: "Kettle", handle: "kettle", skus: ["SHARED"] },
];

const gid = (id: string) => `gid://shopify/Product/${id}`;
const summary = (p: Product) => ({ id: gid(p.id), title: p.title, handle: p.handle });

/** Values of `field:"…"` terms, unescaped the way Shopify search syntax reads them. */
function termValues(query: string, field: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`${field}:"((?:[^"\\\\]|\\\\.)*)"`, "g");
  for (const match of query.matchAll(re)) out.push(match[1]!.replace(/\\(.)/g, "$1"));
  return out;
}

type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };

function fakeShopify(options: { replies?: Reply[] } = {}) {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const queued = [...(options.replies ?? [])];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    calls.push({ query, variables });
    const reply = queued.shift();
    if (reply) {
      return new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json", ...reply.headers },
      });
    }
    let data: unknown;
    if (query.includes("nodes(ids:")) {
      const ids = variables.ids as string[];
      data = {
        nodes: ids
          .map((id) => catalog.find((p) => gid(p.id) === id) ?? null)
          .map((p) => (p ? summary(p) : null)),
      };
    } else if (query.includes("products(first:")) {
      const handles = termValues(String(variables.query), "handle");
      data = {
        products: { nodes: catalog.filter((p) => handles.includes(p.handle)).map(summary) },
      };
    } else if (query.includes("productVariants(")) {
      const skus = termValues(String(variables.query), "sku");
      data = {
        productVariants: {
          nodes: catalog.flatMap((p) =>
            p.skus.filter((sku) => skus.includes(sku)).map((sku) => ({ sku, product: summary(p) })),
          ),
        },
      };
    } else {
      throw new Error(`unexpected query ${query}`);
    }
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

function resolver(fetchImpl: typeof fetch, sleeps: number[] = [], hasSession = true) {
  return createShopifyProductIdResolver({
    resolveShopSession: async () => (hasSession ? session : null),
    apiVersion: "2026-10",
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
}

const ref = (
  productId: string | null,
  handle: string | null = null,
  sku: string | null = null,
) => ({
  productId,
  handle,
  sku,
});

describe("Shopify product ID resolver", () => {
  it("answers each ref in place with the shop's product number, title and storefront path", async () => {
    const shopify = fakeShopify();
    const resolve = resolver(shopify.fetchImpl);
    const result = await resolve(TENANT, [
      ref(gid("101")),
      ref("102"),
      ref("shopify-103"),
      ref(null, "kettle"),
      ref(null, null, "MUG-BLUE"),
      ref(null, "no-such-handle"),
      ref(null, null, "NO-SUCH-SKU"),
      ref(null),
      ref("yotpo-internal-7", "red-mug"),
    ]);
    expect(result).toEqual([
      { productId: "101", productTitle: "Blue Mug", productUrl: "/products/blue-mug" },
      { productId: "102", productTitle: "Red Mug", productUrl: "/products/red-mug" },
      { productId: "103", productTitle: "Teapot", productUrl: "/products/teapot" },
      { productId: "104", productTitle: "Kettle", productUrl: "/products/kettle" },
      { productId: "101", productTitle: "Blue Mug", productUrl: "/products/blue-mug" },
      null,
      null,
      null,
      { productId: "102", productTitle: "Red Mug", productUrl: "/products/red-mug" },
    ]);
    // One batched lookup per kind, not one request per row.
    expect(shopify.calls).toHaveLength(3);
    const handleQuery = String(shopify.calls[1]!.variables.query);
    expect(termValues(handleQuery, "handle").toSorted()).toEqual([
      "kettle",
      "no-such-handle",
      "red-mug",
    ]);
    expect(handleQuery).toContain(" OR ");
  });

  it("remembers answers, unresolved ones too, for the life of the resolver", async () => {
    const shopify = fakeShopify();
    const resolve = resolver(shopify.fetchImpl);
    const refs = [ref("101"), ref(null, "missing-handle"), ref(null, null, "MUG-RED")];
    const first = await resolve(TENANT, refs);
    const callsAfterFirst = shopify.calls.length;
    expect(await resolve(TENANT, refs)).toEqual(first);
    expect(shopify.calls).toHaveLength(callsAfterFirst);
    // A new resolver (a new import) asks again.
    await resolver(shopify.fetchImpl)(TENANT, refs);
    expect(shopify.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it("returns all nulls and asks nothing when the tenant has no shop session", async () => {
    const shopify = fakeShopify();
    const result = await resolver(
      shopify.fetchImpl,
      [],
      false,
    )(TENANT, [ref("101"), ref(null, "blue-mug")]);
    expect(result).toEqual([null, null]);
    expect(shopify.calls).toHaveLength(0);
  });

  it("quotes quotes and backslashes so a SKU cannot change the search", async () => {
    const shopify = fakeShopify();
    const result = await resolver(shopify.fetchImpl)(TENANT, [
      ref(null, null, 'Q"UOTE\\SKU'),
      ref(null, null, 'x" OR sku:"MUG-BLUE'),
    ]);
    expect(result).toEqual([
      { productId: "102", productTitle: "Red Mug", productUrl: "/products/red-mug" },
      null,
    ]);
    expect(String(shopify.calls[0]!.variables.query)).toContain('sku:"Q\\"UOTE\\\\SKU"');
  });

  it("leaves a SKU that two products share unresolved instead of guessing", async () => {
    const shopify = fakeShopify();
    expect(await resolver(shopify.fetchImpl)(TENANT, [ref(null, null, "SHARED")])).toEqual([null]);
  });

  it("keeps a numeric ID Shopify no longer returns, without a title", async () => {
    const shopify = fakeShopify();
    expect(await resolver(shopify.fetchImpl)(TENANT, [ref("999")])).toEqual([
      { productId: "999", productTitle: null, productUrl: null },
    ]);
  });

  it("waits and retries after HTTP 429 and GraphQL THROTTLED, then gives up", async () => {
    const sleeps: number[] = [];
    const shopify = fakeShopify({
      replies: [
        { status: 429, headers: { "retry-after": "2" } },
        { body: { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] } },
      ],
    });
    expect(await resolver(shopify.fetchImpl, sleeps)(TENANT, [ref(null, "teapot")])).toEqual([
      { productId: "103", productTitle: "Teapot", productUrl: "/products/teapot" },
    ]);
    expect(shopify.calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBe(2000);

    const throttled = { status: 429, headers: { "retry-after": "60" } };
    const stuck = fakeShopify({ replies: [throttled, throttled, throttled, throttled] });
    const stuckSleeps: number[] = [];
    await expect(
      resolver(stuck.fetchImpl, stuckSleeps)(TENANT, [ref(null, "teapot")]),
    ).rejects.toMatchObject({ throttled: true });
    expect(stuck.calls).toHaveLength(4);
    // Each wait is capped, so a throttled import never stalls for Shopify's full hint.
    expect(stuckSleeps.every((ms) => ms <= 10_000)).toBe(true);
  });
});
