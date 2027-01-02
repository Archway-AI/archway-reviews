import { ok } from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { request as nodeHttpsRequest, RequestOptions } from "node:https";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  createGraphqlCatalogResolver,
  createRemoteMediaImporter,
  MAX_CATALOG_CACHE_ENTRIES,
  MediaImportError,
} from "../../src/service/catalog-and-media-import.ts";
import {
  createHostGraphqlRatingAdapter,
  createStorefrontRevalidationAdapter,
  HostAdapterError,
  postAdminGraphql,
  toProductGid,
} from "../../src/service/host-rating-adapters.ts";
import { createInMemoryMediaStorage } from "../../src/service/media-storage.ts";
import type { RatingSyncServiceDeps } from "../../src/service/rating-sync.ts";
import {
  buildFlowTriggerPayload,
  createShopifyFlowSender,
} from "../../src/service/shopify-flow.ts";

const TENANT = "33333333-3333-4333-8333-333333333333";
const SESSION = {
  graphqlEndpoint: "https://shop.example.com/admin/api/{version}/graphql.json",
  accessToken: "test-token-not-a-secret",
};

interface Call {
  readonly url: string;
  readonly init: RequestInit;
  readonly body: { query?: string; variables?: Record<string, unknown>; tags?: string[] };
}

function recordingFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      init,
      body: typeof init.body === "string" ? JSON.parse(init.body) : {},
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function deferred() {
  const settle: { resolve?: () => void } = {};
  const promise = new Promise<void>((done) => {
    settle.resolve = done;
  });
  return { promise, resolve: () => settle.resolve?.() };
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const confirmSendAnswering = (wanted: boolean) => () => Promise.resolve(wanted);

function metafieldsInput(call: Call | undefined): Record<string, unknown>[] {
  ok(call);
  return call.body.variables?.metafields as Record<string, unknown>[];
}

describe("host resource IDs", () => {
  it.each([
    "gid://shopify/Order/123",
    "gid://shopify/Product/",
    "gid://shopify/Product/123/4",
    "gid://shopify/Product/123?a",
    "gid://commerce/Product/123",
    "123456789012345678901",
    "sku-9",
    "",
  ])("refuses an invalid Shopify product ID %s", (id) => {
    expect(() => toProductGid(id)).toThrow(HostAdapterError);
  });

  it("accepts only the selected resource prefix and a single ID for commerce", () => {
    const prefix = "gid://commerce/Product/";
    expect(toProductGid(prefix + "sku-9", prefix)).toBe(prefix + "sku-9");
    expect(() => toProductGid("123", "gid://shopify/Order/")).toThrow(HostAdapterError);
    for (const id of ["gid://shopify/Product/3", "gid://commerce/Order/3", "../3", prefix]) {
      expect(() => toProductGid(id, prefix)).toThrow(HostAdapterError);
    }
  });

  it("sends Flow reference fields as numeric legacy ids, from plain ids or GIDs", () => {
    const trigger = {
      handle: "review-submitted",
      productId: "gid://shopify/Product/123",
      customerId: "42",
      reviewId: "review-1",
      verifiedBuyer: true,
      incentiveDisclosed: false,
    } as const;
    expect(buildFlowTriggerPayload(trigger)).toMatchObject({ product_id: 123, customer_id: 42 });
    expect(
      buildFlowTriggerPayload({ ...trigger, handle: "review-published", hasMedia: true }),
    ).toMatchObject({ "Has media": true });
    expect(
      buildFlowTriggerPayload({
        handle: "checkout-experiment-converted",
        orderId: "gid://shopify/Order/5001",
        experimentKey: "e",
        variantKey: "v",
        orderSubtotalMinor: 1999,
        currencyCode: "USD",
      }),
    ).toMatchObject({ order_id: 5001, "Order subtotal": 19.99 });
    for (const customerId of [
      null,
      "gid://shopify/Product/123",
      "gid://shopify/Customer/",
      "42/1",
      "99999999999999999",
      " ",
    ]) {
      expect(buildFlowTriggerPayload({ ...trigger, customerId })).toBeNull();
    }
  });

  it("reports each Flow send failure with its code and whether a retry can help, and never throws", async () => {
    const answers: Array<() => Response> = [
      () => json({ data: { flowTriggerReceive: { userErrors: [{ message: "bad field" }] } } }),
      () => json({}, 500),
      () => json({}, 429),
      () => json({}, 404),
      () => {
        throw new TypeError("fetch failed");
      },
      () => json({ data: { flowTriggerReceive: { userErrors: [] } } }),
    ];
    const { calls, fetchImpl } = recordingFetch(() => answers.shift()!());
    const flow = createShopifyFlowSender({
      resolveShopSession: async (tenantId) => (tenantId === "none" ? null : SESSION),
      fetchImpl,
    });
    const payload = { product_id: 123, customer_id: 42 };

    const results = [await flow.send("none", "review-published", payload)];
    for (let i = 0; i < 6; i++) results.push(await flow.send(TENANT, "review-published", payload));
    expect(results).toEqual([
      { ok: false, code: "no_session", retryable: false },
      { ok: false, code: "user_errors", retryable: false },
      { ok: false, code: "http_error", retryable: true },
      { ok: false, code: "throttled", retryable: true },
      { ok: false, code: "http_error", retryable: false },
      { ok: false, code: "network_error", retryable: true },
      { ok: true },
    ]);
    expect(calls).toHaveLength(6);
    expect(calls[0]?.body.variables).toEqual({ handle: "review-published", payload });
  });

  it("refuses malformed API versions before sending the request", async () => {
    const { calls, fetchImpl } = recordingFetch(() => json({ data: {} }));
    await expect(
      postAdminGraphql(fetchImpl, SESSION, "2026-10/path", "query", {}),
    ).rejects.toBeInstanceOf(HostAdapterError);
    expect(calls).toHaveLength(0);
  });
});

describe("createHostGraphqlRatingAdapter", () => {
  it("writes reviews.rating + rating_count via metafieldsSet with compareDigest", async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      json({
        data: {
          metafieldsSet: {
            metafields: [
              { namespace: "reviews", key: "rating", compareDigest: "digest-2" },
              { namespace: "reviews", key: "rating_count", compareDigest: "digest-x" },
            ],
            userErrors: [],
          },
        },
      }),
    );
    const adapter = createHostGraphqlRatingAdapter({
      resolveShopSession: async () => SESSION,
      fetchImpl,
    });
    const ratingJson = JSON.stringify({ value: "4.5", scale_min: "1.0", scale_max: "5.0" });
    const out = await adapter.writeHostMetafields({
      tenantId: TENANT,
      productId: "123",
      ratingJson,
      ratingCount: 7,
      compareDigest: "digest-1",
    });
    expect(out).toEqual({ compareDigest: "digest-2" });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    ok(call);
    expect(call.url).toBe("https://shop.example.com/admin/api/2026-10/graphql.json");
    expect(new Headers(call.init.headers).get("x-shopify-access-token")).toBe(SESSION.accessToken);
    expect(call.body.query).toContain("metafieldsSet");
    expect(metafieldsInput(call)).toEqual([
      {
        ownerId: "gid://shopify/Product/123",
        namespace: "reviews",
        key: "rating",
        type: "rating",
        value: ratingJson,
        compareDigest: "digest-1",
      },
      {
        ownerId: "gid://shopify/Product/123",
        namespace: "reviews",
        key: "rating_count",
        type: "number_integer",
        value: "7",
      },
    ]);
  });

  it("deletes reviews.rating and writes a zero count when ratingJson is null", async () => {
    const { calls, fetchImpl } = recordingFetch((call) =>
      call.body.query?.includes("metafieldsDelete")
        ? json({ data: { metafieldsDelete: { deletedMetafields: [], userErrors: [] } } })
        : json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } }),
    );
    const adapter = createHostGraphqlRatingAdapter({
      resolveShopSession: async () => ({ ...SESSION, productGidPrefix: "gid://commerce/Product/" }),
      fetchImpl,
    });
    const out = await adapter.writeHostMetafields({
      tenantId: TENANT,
      productId: "sku-9",
      ratingJson: null,
      ratingCount: 0,
    });
    expect(out).toEqual({ compareDigest: null });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body.query).toContain("metafieldsDelete");
    expect(metafieldsInput(calls[0])).toEqual([
      { ownerId: "gid://commerce/Product/sku-9", namespace: "reviews", key: "rating" },
    ]);
    expect(calls[1]?.body.query).toContain("metafieldsSet");
    expect(metafieldsInput(calls[1])).toEqual([
      {
        ownerId: "gid://commerce/Product/sku-9",
        namespace: "reviews",
        key: "rating_count",
        type: "number_integer",
        value: "0",
      },
    ]);
    // Never an out-of-range "0.0" rating.
    expect(JSON.stringify(calls)).not.toContain("0.0");
  });

  it("asks confirmSend before each rating request and sends none after a refusal", async () => {
    const { calls, fetchImpl } = recordingFetch((call) =>
      call.body.query?.includes("metafieldsDelete")
        ? json({ data: { metafieldsDelete: { deletedMetafields: [], userErrors: [] } } })
        : json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } }),
    );
    const adapter = createHostGraphqlRatingAdapter({
      resolveShopSession: async () => SESSION,
      fetchImpl,
    });
    const rated = {
      tenantId: TENANT,
      productId: "42",
      ratingJson: JSON.stringify({ value: "4.0", scale_min: "1.0", scale_max: "5.0" }),
      ratingCount: 1,
    };
    const unrated = { ...rated, ratingJson: null, ratingCount: 0 };
    const skipped = { compareDigest: null, skipped: true };
    const refuse = confirmSendAnswering(false);

    expect(await adapter.writeHostMetafields(rated, { confirmSend: refuse })).toEqual(skipped);
    expect(await adapter.writeHostMetafields(unrated, { confirmSend: refuse })).toEqual(skipped);
    expect(
      await adapter.toRatingSyncDeps().writeHostMetafields(rated, { confirmSend: refuse }),
    ).toBe(false);
    expect(calls).toEqual([]);

    const answers = [true, false];
    const refuseSecond = () => Promise.resolve(answers.shift() === true);
    expect(await adapter.writeHostMetafields(unrated, { confirmSend: refuseSecond })).toEqual(
      skipped,
    );
    expect(calls.map((call) => call.body.query?.includes("metafieldsDelete"))).toEqual([true]);

    expect(
      await adapter
        .toRatingSyncDeps()
        .writeHostMetafields(rated, { confirmSend: confirmSendAnswering(true) }),
    ).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("writes the $app:reviews widget_payload JSON metafield (direct or via loader)", async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } }),
    );
    const adapter = createHostGraphqlRatingAdapter({
      resolveShopSession: async () => SESSION,
      fetchImpl,
      loadWidgetPayload: async ({ productId }) => ({ productId, loaded: true }),
    });
    await adapter.writeWidgetMetafield({
      tenantId: TENANT,
      productId: "gid://shopify/Product/55",
      payload: { average: 4.8, count: 12 },
    });
    // Outbox-shaped call: RatingSyncServiceDeps passes only (tenantId, productId).
    const outboxCallback: NonNullable<RatingSyncServiceDeps["writeWidgetMetafield"]> =
      adapter.toRatingSyncDeps().writeWidgetMetafield;
    await outboxCallback({ tenantId: TENANT, productId: "56" });

    expect(metafieldsInput(calls[0])).toEqual([
      {
        ownerId: "gid://shopify/Product/55",
        namespace: "$app:archway_reviews",
        key: "widget_data",
        type: "json",
        value: JSON.stringify({ average: 4.8, count: 12 }),
      },
    ]);
    expect(metafieldsInput(calls[1])[0]).toMatchObject({
      ownerId: "gid://shopify/Product/56",
      value: JSON.stringify({ productId: "56", loaded: true }),
    });
  });

  it("fails closed on userErrors, GraphQL errors, HTTP errors and missing sessions", async () => {
    const payload = {
      tenantId: TENANT,
      productId: "1",
      ratingJson: JSON.stringify({ value: "5.0", scale_min: "1.0", scale_max: "5.0" }),
      ratingCount: 1,
    };
    const userErrors = createHostGraphqlRatingAdapter({
      resolveShopSession: async () => SESSION,
      fetchImpl: recordingFetch(() =>
        json({
          data: {
            metafieldsSet: {
              metafields: [],
              userErrors: [{ field: ["metafields", "0"], message: "stale", code: "STALE_OBJECT" }],
            },
          },
        }),
      ).fetchImpl,
    });
    await expect(userErrors.writeHostMetafields(payload)).rejects.toMatchObject({
      code: "user_errors",
    });

    const gqlErrors = createHostGraphqlRatingAdapter({
      resolveShopSession: async () => SESSION,
      fetchImpl: recordingFetch(() => json({ errors: [{ message: "Throttled" }] })).fetchImpl,
    });
    await expect(gqlErrors.writeHostMetafields(payload)).rejects.toMatchObject({
      code: "graphql_errors",
    });

    const httpError = createHostGraphqlRatingAdapter({
      resolveShopSession: async () => SESSION,
      fetchImpl: recordingFetch(() => json({}, 401)).fetchImpl,
    });
    await expect(httpError.writeHostMetafields(payload)).rejects.toMatchObject({
      code: "http_error",
    });

    const { calls, fetchImpl } = recordingFetch(() => json({}));
    const noSession = createHostGraphqlRatingAdapter({
      resolveShopSession: async () => null,
      fetchImpl,
    });
    await expect(noSession.writeHostMetafields(payload)).rejects.toBeInstanceOf(HostAdapterError);
    expect(calls).toHaveLength(0);
  });
});

function recordingHttps(
  statusCode: number,
  headers: IncomingMessage["headers"] = {},
  bytes: Uint8Array = new Uint8Array(),
) {
  const response = Readable.from([bytes]) as unknown as IncomingMessage;
  response.statusCode = statusCode;
  response.headers = headers;
  const requests: unknown[] = [];
  const httpsRequestImpl = ((opts: RequestOptions, onResponse: (res: IncomingMessage) => void) => {
    const req = new EventEmitter() as ClientRequest;
    req.end = ((body?: string) => {
      opts.lookup?.(opts.hostname ?? "", { all: true }, (_err, pinnedAddresses) => {
        requests.push({
          hostname: opts.hostname,
          servername: opts.servername,
          pinnedAddresses,
          ...(body ? { body } : {}),
        });
      });
      queueMicrotask(() => onResponse(response));
      return req;
    }) as ClientRequest["end"];
    return req;
  }) as typeof nodeHttpsRequest;
  return { requests, response, httpsRequestImpl };
}

describe("createStorefrontRevalidationAdapter", () => {
  it("pins a public address for the POST and refuses redirects", async () => {
    const { requests, httpsRequestImpl } = recordingHttps(302);
    const adapter = createStorefrontRevalidationAdapter({
      allowPrivateEndpoint: false,
      resolveTarget: async () => ({
        revalidateUrl: "https://store.example.org/revalidate",
        secret: "test",
        allowPrivateEndpoint: true,
      }),
      resolveHostIps: publicDns,
      httpsRequestImpl,
      fetchImpl: vi.fn<typeof fetch>(),
    });
    await expect(adapter.revalidate(TENANT, ["a"])).rejects.toMatchObject({
      code: "http_error",
      details: { status: 302 },
    });
    expect(requests).toEqual([
      {
        hostname: "store.example.org",
        servername: "store.example.org",
        pinnedAddresses: [{ address: "93.184.216.34", family: 4 }],
        body: JSON.stringify({ tags: ["a"] }),
      },
    ]);
  });

  it("refuses loopback destinations and mixed DNS answers before connecting", async () => {
    const { requests, httpsRequestImpl } = recordingHttps(204);
    const { calls, fetchImpl } = recordingFetch(() => new Response(null, { status: 204 }));
    const resolveHostIps = vi.fn(async () => ["93.184.216.34", "10.0.0.1"]);
    for (const revalidateUrl of [
      "http://127.0.0.1/revalidate",
      "https://localhost/revalidate",
      "https://store.example.org/revalidate",
    ]) {
      const adapter = createStorefrontRevalidationAdapter({
        resolveTarget: async () => ({ revalidateUrl, secret: "test" }),
        resolveHostIps,
        httpsRequestImpl,
        fetchImpl,
      });
      await expect(adapter.revalidate(TENANT, ["a"])).rejects.toMatchObject({
        code: "invalid_endpoint",
      });
    }
    expect(resolveHostIps).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it.each([
    "http://localhost:3030/revalidate",
    "http://10.0.0.7/revalidate",
    "https://store.internal/revalidate",
  ])("posts to an operator endpoint without following redirects at %s", async (revalidateUrl) => {
    const { calls, fetchImpl } = recordingFetch(() => new Response(null, { status: 204 }));
    const adapter = createStorefrontRevalidationAdapter({
      allowPrivateEndpoint: true,
      resolveTarget: async () => ({ revalidateUrl, secret: "test" }),
      fetchImpl,
    });
    expect(await adapter.revalidate(TENANT, ["a"])).toBe(1);
    expect(calls[0]?.url).toBe(revalidateUrl);
    expect(calls[0]?.init.redirect).toBe("error");
  });

  it.each(["file:///tmp/revalidate", "ftp://store.internal/", "http://user@localhost/"])(
    "refuses an invalid operator endpoint %s",
    async (revalidateUrl) => {
      const { calls, fetchImpl } = recordingFetch(() => new Response(null, { status: 204 }));
      const adapter = createStorefrontRevalidationAdapter({
        resolveTarget: async () => ({ revalidateUrl, secret: "test", allowPrivateEndpoint: true }),
        fetchImpl,
      });
      await expect(adapter.revalidate(TENANT, ["a"])).rejects.toMatchObject({
        code: "invalid_endpoint",
      });
      expect(calls).toHaveLength(0);
    },
  );

  it("splits 45 tags into batches of 20, 20, 5 with the secret header", async () => {
    const { calls, fetchImpl } = recordingFetch(() => new Response(null, { status: 204 }));
    const adapter = createStorefrontRevalidationAdapter({
      resolveTarget: async () => ({
        revalidateUrl: "https://storefront.example.com/api/revalidate",
        secret: "revalidate-placeholder",
        allowPrivateEndpoint: true,
      }),
      fetchImpl,
    });
    const tags = Array.from({ length: 45 }, (_, i) => `product:${i}`);
    expect(await adapter.revalidate(TENANT, tags)).toBe(3);
    expect(calls.map((c) => c.body.tags?.length)).toEqual([20, 20, 5]);
    expect(calls.flatMap((c) => c.body.tags)).toEqual(tags);
    for (const call of calls) {
      expect(call.init.method).toBe("POST");
      expect(new Headers(call.init.headers).get("x-revalidate-secret")).toBe(
        "revalidate-placeholder",
      );
    }

    const bound: NonNullable<RatingSyncServiceDeps["revalidateStorefront"]> =
      adapter.forTenant(TENANT);
    await bound(["review:1"]);
    expect(calls).toHaveLength(4);
  });

  it("fails closed on non-2xx and on a missing target", async () => {
    const failing = createStorefrontRevalidationAdapter({
      resolveTarget: async () => ({
        revalidateUrl: "https://s.example.com/r",
        secret: "x",
        allowPrivateEndpoint: true,
      }),
      fetchImpl: recordingFetch(() => new Response("nope", { status: 500 })).fetchImpl,
    });
    await expect(failing.revalidate(TENANT, ["a"])).rejects.toMatchObject({ code: "http_error" });
    const missing = createStorefrontRevalidationAdapter({ resolveTarget: async () => null });
    await expect(missing.revalidate(TENANT, ["a"])).rejects.toMatchObject({ code: "no_target" });
  });
});

describe("createGraphqlCatalogResolver", () => {
  const nodes = [
    {
      id: "gid://shopify/Product/1",
      title: "Hardcover Book",
      handle: "hardcover-book",
      onlineStoreUrl: "https://store.example.com/products/hardcover-book",
      vendor: "Example Brand",
      mpn: { value: "MPN-1" },
      variants: { nodes: [{ sku: "SKU-1", barcode: "0123456789012" }] },
    },
    {
      id: "gid://shopify/Product/2",
      title: "Unpublished Book",
      handle: "unpublished-book",
      onlineStoreUrl: null,
      vendor: "",
      mpn: null,
      variants: { nodes: [{ sku: "", barcode: null }] },
    },
    null,
  ];

  it("builds canonical productUrl, gtin/sku/brand/mpn, falls back to /products/{handle}, and caches", async () => {
    let clock = 1_000;
    const { calls, fetchImpl } = recordingFetch(() => json({ data: { nodes } }));
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://store.example.com/",
      fetchImpl,
      cacheTtlMs: 60_000,
      now: () => clock,
    });
    const result = await resolver.resolveProducts(TENANT, ["1", "2", "3"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.query).toContain("nodes(ids: $ids)");
    expect(calls[0]?.body.variables?.ids).toEqual([
      "gid://shopify/Product/1",
      "gid://shopify/Product/2",
      "gid://shopify/Product/3",
    ]);
    expect(result.get("1")).toEqual({
      productId: "1",
      title: "Hardcover Book",
      productUrl: "https://store.example.com/products/hardcover-book",
      handle: "hardcover-book",
      brand: "Example Brand",
      sku: "SKU-1",
      gtin: "0123456789012",
      mpn: "MPN-1",
    });
    expect(result.get("2")).toEqual({
      productId: "2",
      title: "Unpublished Book",
      productUrl: "https://store.example.com/products/unpublished-book",
      handle: "unpublished-book",
      brand: null,
      sku: null,
      gtin: null,
      mpn: null,
    });
    expect(result.has("3")).toBe(false);

    // Within TTL: served from cache, including the confirmed-missing product.
    clock += 59_000;
    expect((await resolver.resolveProduct(TENANT, "1"))?.sku).toBe("SKU-1");
    expect(await resolver.resolveProduct(TENANT, "3")).toBeNull();
    expect(calls).toHaveLength(1);

    // Per-tenant cache: another tenant fetches independently.
    await resolver.resolveProduct("44444444-4444-4444-8444-444444444444", "1");
    expect(calls).toHaveLength(2);

    // After TTL: refetched.
    clock += 2_000;
    await resolver.resolveProduct(TENANT, "1");
    expect(calls).toHaveLength(3);
    expect(calls[2]?.body.variables?.ids).toEqual(["gid://shopify/Product/1"]);
  });

  it("resolves and caches both raw ID and normalized GID when both appear in one batch", async () => {
    const { calls, fetchImpl } = recordingFetch(() => json({ data: { nodes: nodes.slice(0, 1) } }));
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://store.example.com",
      fetchImpl,
    });
    const result = await resolver.resolveProducts(TENANT, ["1", "gid://shopify/Product/1"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body.variables?.ids).toEqual(["gid://shopify/Product/1"]);
    expect(result.get("1")?.sku).toBe("SKU-1");
    expect(result.get("gid://shopify/Product/1")?.sku).toBe("SKU-1");
    // Both IDs are cached as present (not missing).
    expect((await resolver.resolveProduct(TENANT, "1"))?.sku).toBe("SKU-1");
    expect(calls).toHaveLength(1);
  });

  it("never serves an entry that expired while it was fetching, and evicts the coldest at capacity", async () => {
    let clock = 0;
    const slowStarted = deferred();
    const slowGate = deferred();
    const { calls, fetchImpl } = recordingFetch(async (call) => {
      const ids = call.body.variables?.ids as string[];
      if (ids.includes("gid://shopify/Product/900001") && clock === 0) {
        slowStarted.resolve();
        await slowGate.promise;
      }
      return json({ data: { nodes: ids.map((id) => ({ id, title: id })) } });
    });
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://store.example.com",
      fetchImpl,
      cacheTtlMs: 60_000,
      now: () => clock,
    });

    const slow = resolver.resolveProduct(TENANT, "900001");
    await slowStarted.promise;
    clock = 50_000;
    const ids = Array.from({ length: MAX_CATALOG_CACHE_ENTRIES - 1 }, (_, i) => String(i + 1));
    await resolver.resolveProducts(TENANT, ids);
    clock = 59_000;
    slowGate.resolve();
    await slow;

    clock = 61_000;
    await resolver.resolveProduct(TENANT, "900002");
    const fetched = calls.length;
    await resolver.resolveProducts(TENANT, ["2", "900002"]);
    expect(calls).toHaveLength(fetched);
    await resolver.resolveProduct(TENANT, "900001");
    expect(calls).toHaveLength(fetched + 1);
  });

  it("never serves an entry that expired during the fetch that fills the cache", async () => {
    let clock = 0;
    const slowStarted = deferred();
    const slowGate = deferred();
    const { calls, fetchImpl } = recordingFetch(async (call) => {
      const ids = call.body.variables?.ids as string[];
      if (ids.includes("gid://shopify/Product/900001") && clock === 0) {
        slowStarted.resolve();
        await slowGate.promise;
      }
      if (ids.includes("gid://shopify/Product/900002")) clock = 61_000;
      return json({ data: { nodes: ids.map((id) => ({ id, title: id })) } });
    });
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://store.example.com",
      fetchImpl,
      cacheTtlMs: 60_000,
      now: () => clock,
    });

    const slow = resolver.resolveProduct(TENANT, "900001");
    await slowStarted.promise;
    clock = 50_000;
    const ids = Array.from({ length: MAX_CATALOG_CACHE_ENTRIES - 1 }, (_, i) => String(i + 1));
    await resolver.resolveProducts(TENANT, ids);
    clock = 59_000;
    slowGate.resolve();
    await slow;

    await resolver.resolveProduct(TENANT, "900002");
    expect(clock).toBe(61_000);
    const fetched = calls.length;
    await resolver.resolveProducts(TENANT, ["2", "900002"]);
    expect(calls).toHaveLength(fetched);
    await resolver.resolveProduct(TENANT, "900001");
    expect(calls).toHaveLength(fetched + 1);
  });

  it("keeps at most MAX_CATALOG_CACHE_ENTRIES products, evicting the oldest first", async () => {
    const { calls, fetchImpl } = recordingFetch((call) => {
      const ids = call.body.variables?.ids as string[];
      return json({ data: { nodes: ids.map((id) => ({ id, title: id })) } });
    });
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://store.example.com",
      fetchImpl,
    });
    const other = "44444444-4444-4444-8444-444444444444";
    await resolver.resolveProduct(other, "1");
    const ids = Array.from({ length: MAX_CATALOG_CACHE_ENTRIES }, (_, i) => String(i + 1));
    await resolver.resolveProducts(TENANT, ids);
    const fetched = calls.length;

    await resolver.resolveProducts(TENANT, ["2", String(MAX_CATALOG_CACHE_ENTRIES)]);
    expect(calls).toHaveLength(fetched);
    await resolver.resolveProduct(other, "1");
    expect(calls).toHaveLength(fetched + 1);
    await resolver.resolveProduct(TENANT, "3");
    expect(calls).toHaveLength(fetched + 1);
    await resolver.resolveProduct(TENANT, "1");
    expect(calls).toHaveLength(fetched + 2);

    resolver.clearCache(TENANT);
    await resolver.resolveProduct(other, "1");
    expect(calls).toHaveLength(fetched + 2);
    await resolver.resolveProduct(TENANT, "3");
    expect(calls).toHaveLength(fetched + 3);
  });

  it("evicts only the coldest entry at capacity, without sweeping the others", async () => {
    let clock = 0;
    const { calls, fetchImpl } = recordingFetch((call) => {
      const ids = call.body.variables?.ids as string[];
      return json({ data: { nodes: ids.map((id) => ({ id, title: id })) } });
    });
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://store.example.com",
      fetchImpl,
      cacheTtlMs: 60_000,
      now: () => clock,
    });
    const ids = Array.from({ length: MAX_CATALOG_CACHE_ENTRIES }, (_, i) => String(i + 1));
    await resolver.resolveProducts(TENANT, ids);
    clock = 61_000;
    await resolver.resolveProduct(TENANT, "900001");
    const fetched = calls.length;

    clock = 0;
    await resolver.resolveProducts(TENANT, ["2", String(MAX_CATALOG_CACHE_ENTRIES)]);
    expect(calls).toHaveLength(fetched);
    await resolver.resolveProduct(TENANT, "1");
    expect(calls).toHaveLength(fetched + 1);
  });
});

/** Minimal valid JPEG with an APP1 EXIF GPS segment and a SOF0 16x12 header. */
function makeJpegWithExifGps(): Uint8Array {
  const soi = [0xff, 0xd8];
  const exifPayload = Buffer.from("Exif\0\0GPSLatitude=30.2672,-97.7431", "utf8");
  const app1Len = exifPayload.length + 2;
  const app1 = [0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff, ...exifPayload];
  const sof0 = [0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0c, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00];
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9];
  return new Uint8Array([...soi, ...app1, ...sof0, ...sos]);
}

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

const publicDns = async () => ["93.184.216.34"];

describe("createRemoteMediaImporter", () => {
  it("refuses an invalid tenant before resolving the URL", async () => {
    const resolveHostIps = vi.fn(publicDns);
    const importer = createRemoteMediaImporter({
      putMediaBlob: createInMemoryMediaStorage().putMediaBlob,
      resolveHostIps,
      fetchImpl: async () => new Response(makeJpegWithExifGps()),
    });
    await expect(
      importer.importFromUrl({ tenantId: "../tenant", rawUrl: "https://cdn.example.com/a.jpg" }),
    ).rejects.toMatchObject({ code: "invalid_tenant" });
    expect(resolveHostIps).not.toHaveBeenCalled();
  });

  it.each([
    [103, "http_error"],
    [600, "http_error"],
    [205, "empty_file"],
  ] as const)(
    "handles a pinned HTTP %i without constructing an invalid response",
    async (status, code) => {
      const { httpsRequestImpl, response } = recordingHttps(status);
      const importer = createRemoteMediaImporter({
        putMediaBlob: createInMemoryMediaStorage().putMediaBlob,
        resolveHostIps: publicDns,
        httpsRequestImpl,
      });
      await expect(
        importer.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/a.jpg" }),
      ).rejects.toMatchObject({ code });
      expect(response.destroyed).toBe(true);
    },
  );

  it("does not wait longer than its time limit for a name lookup", async () => {
    const importer = createRemoteMediaImporter({
      putMediaBlob: createInMemoryMediaStorage().putMediaBlob,
      resolveHostIps: () => new Promise(() => {}),
      timeoutMs: 20,
    });
    await expect(
      importer.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/a.jpg" }),
    ).rejects.toMatchObject({ code: "ssrf_rejected", reason: "dns_error" });
  });

  it("rejects malformed response headers and closes the stream", async () => {
    const { httpsRequestImpl, response } = recordingHttps(200, { "invalid header": "value" });
    const importer = createRemoteMediaImporter({
      putMediaBlob: createInMemoryMediaStorage().putMediaBlob,
      resolveHostIps: publicDns,
      httpsRequestImpl,
    });
    await expect(
      importer.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/a.jpg" }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(response.destroyed).toBe(true);
  });

  it("rejects unsafe initial URLs without fetching", async () => {
    const storage = createInMemoryMediaStorage();
    const { calls, fetchImpl } = recordingFetch(() => new Response(makeJpegWithExifGps()));
    const importer = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      fetchImpl,
      resolveHostIps: publicDns,
    });
    for (const rawUrl of [
      "http://cdn.example.com/a.jpg",
      "https://localhost/a.jpg",
      "https://10.0.0.5/a.jpg",
      "https://169.254.169.254/latest/meta-data",
      "https://[::ffff:127.0.0.1]/a.jpg",
      "https://user:pass@cdn.example.com/a.jpg",
    ]) {
      await expect(importer.importFromUrl({ tenantId: TENANT, rawUrl })).rejects.toMatchObject({
        code: "ssrf_rejected",
      });
    }
    expect(calls).toHaveLength(0);
    expect(storage.listKeys()).toEqual([]);
  });

  it.each(["http://169.254.169.254/latest/meta-data", "https://[::ffff:127.0.0.1]/secret"])(
    "rejects a 302 redirect to %s and never fetches it",
    async (target) => {
      const storage = createInMemoryMediaStorage();
      const { calls, fetchImpl } = recordingFetch(() => redirect(target));
      const importer = createRemoteMediaImporter({
        putMediaBlob: storage.putMediaBlob,
        fetchImpl,
        resolveHostIps: publicDns,
      });
      await expect(
        importer.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/a.jpg" }),
      ).rejects.toMatchObject({ code: "ssrf_rejected" });
      expect(calls.map((c) => c.url)).toEqual(["https://cdn.example.com/a.jpg"]);
      expect(calls[0]?.init.redirect).toBe("manual");
      expect(storage.listKeys()).toEqual([]);
    },
  );

  it("follows safe redirects up to maxRedirects and refuses beyond it", async () => {
    const storage = createInMemoryMediaStorage();
    const { calls, fetchImpl } = recordingFetch((call) => {
      const n = Number(new URL(call.url).searchParams.get("n") ?? "0");
      return redirect(`/hop?n=${n + 1}`, 301);
    });
    const importer = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      fetchImpl,
      resolveHostIps: publicDns,
      maxRedirects: 2,
    });
    await expect(
      importer.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/hop" }),
    ).rejects.toMatchObject({ code: "too_many_redirects" });
    expect(calls.map((c) => c.url)).toEqual([
      "https://cdn.example.com/hop",
      "https://cdn.example.com/hop?n=1",
      "https://cdn.example.com/hop?n=2",
    ]);
  });

  it("aborts streaming once the body exceeds 10 MiB and cancels the stream", async () => {
    const storage = createInMemoryMediaStorage();
    let pulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled++;
            controller.enqueue(chunk);
            if (pulled >= 64) controller.close();
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "image/jpeg" } },
      )) as typeof fetch;
    const importer = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      fetchImpl,
      resolveHostIps: publicDns,
    });
    const error = await importer
      .importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/huge.jpg" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaImportError);
    expect((error as MediaImportError).code).toBe("too_large");
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(16);
    expect(storage.listKeys()).toEqual([]);
  });

  it("rejects early on an oversized Content-Length", async () => {
    const storage = createInMemoryMediaStorage();
    const fetchImpl = (async () =>
      new Response("x", {
        headers: { "content-length": String(11 * 1024 * 1024) },
      })) as typeof fetch;
    const importer = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      fetchImpl,
      resolveHostIps: publicDns,
    });
    await expect(
      importer.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/big.jpg" }),
    ).rejects.toMatchObject({ code: "too_large" });
  });

  it("strips EXIF from a redirected JPEG and persists it via putMediaBlob", async () => {
    const storage = createInMemoryMediaStorage();
    const jpeg = makeJpegWithExifGps();
    const { calls, fetchImpl } = recordingFetch((call) =>
      call.url.endsWith("/start.jpg")
        ? redirect("https://images.example.net/final.jpg", 307)
        : new Response(jpeg, { status: 200, headers: { "content-type": "image/jpeg" } }),
    );
    const importer = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      fetchImpl,
      resolveHostIps: publicDns,
    });
    const out = await importer.importFromUrl({
      tenantId: TENANT,
      rawUrl: "https://cdn.example.com/start.jpg",
    });
    expect(calls).toHaveLength(2);
    expect(out.mimeType).toBe("image/jpeg");
    expect(out.width).toBe(16);
    expect(out.height).toBe(12);
    expect(out.strippedMetadata).toBe(true);
    expect(out.storageKey).toMatch(new RegExp(`^media/${TENANT}/[0-9a-f-]{36}\\.jpg$`));
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out.byteLength).toBeLessThan(jpeg.byteLength);

    const stored = storage.get(out.storageKey);
    expect(stored).toMatchObject({ tenantId: TENANT, mimeType: "image/jpeg" });
    expect(stored?.bytes.byteLength).toBe(out.byteLength);
    ok(stored);
    const text = Buffer.from(stored.bytes).toString("utf8");
    expect(text).not.toContain("Exif");
    expect(text).not.toContain("GPSLatitude");
  });

  it("refuses non-image bodies and non-2xx responses without persisting", async () => {
    const storage = createInMemoryMediaStorage();
    const pdf = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      fetchImpl: (async () => new Response("%PDF-1.7 not an image")) as typeof fetch,
      resolveHostIps: publicDns,
    });
    await expect(
      pdf.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/a.jpg" }),
    ).rejects.toMatchObject({ code: "unsupported_media_type" });
    const notFound = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      fetchImpl: (async () => new Response("", { status: 404 })) as typeof fetch,
      resolveHostIps: publicDns,
    });
    await expect(
      notFound.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/a.jpg" }),
    ).rejects.toMatchObject({ code: "http_error" });
    expect(storage.listKeys()).toEqual([]);
  });

  it("refuses public hostnames whose DNS resolves to private or link-local IPs without fetching", async () => {
    const storage = createInMemoryMediaStorage();
    for (const ips of [["127.0.0.1"], ["169.254.169.254"], ["93.184.216.34", "fe80::1"], []]) {
      const { calls, fetchImpl } = recordingFetch(() => new Response(makeJpegWithExifGps()));
      const importer = createRemoteMediaImporter({
        putMediaBlob: storage.putMediaBlob,
        fetchImpl,
        resolveHostIps: async () => ips,
      });
      await expect(
        importer.importFromUrl({ tenantId: TENANT, rawUrl: "https://cdn.example.com/a.jpg" }),
      ).rejects.toMatchObject({ code: "ssrf_rejected" });
      expect(calls).toHaveLength(0);
    }
    expect(storage.listKeys()).toEqual([]);
  });

  it("keeps DNS validation enabled even when fetchImpl is supplied without resolveHostIps", async () => {
    const storage = createInMemoryMediaStorage();
    const { calls, fetchImpl } = recordingFetch(() => new Response(makeJpegWithExifGps()));
    const importer = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      fetchImpl,
    });
    await expect(
      importer.importFromUrl({
        tenantId: TENANT,
        rawUrl: "https://nonexistent.example.invalid/a.jpg",
      }),
    ).rejects.toMatchObject({ code: "ssrf_rejected", reason: "dns_error" });
    expect(calls).toHaveLength(0);
  });

  it("pins default HTTPS transport sockets to the validated IP while preserving TLS SNI", async () => {
    const storage = createInMemoryMediaStorage();
    const jpeg = makeJpegWithExifGps();
    const { requests, httpsRequestImpl } = recordingHttps(
      200,
      { "content-type": "image/jpeg" },
      jpeg,
    );
    const importer = createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      resolveHostIps: async () => ["93.184.216.34"],
      httpsRequestImpl,
    });
    const out = await importer.importFromUrl({
      tenantId: TENANT,
      rawUrl: "https://cdn.example.com/pinned.jpg",
    });
    expect(requests).toEqual([
      {
        hostname: "cdn.example.com",
        servername: "cdn.example.com",
        pinnedAddresses: [{ address: "93.184.216.34", family: 4 }],
      },
    ]);
    expect(out.strippedMetadata).toBe(true);
    expect(storage.listKeys()).toEqual([out.storageKey]);
  });
});
