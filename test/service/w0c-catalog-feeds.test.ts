import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  catalogFeedFields,
  createGraphqlCatalogResolver,
  DEFAULT_CATALOG_CACHE_TTL_MS,
  MAX_CATALOG_CACHE_ENTRIES,
  resolveCatalogOrEmpty,
  type CatalogProductMeta,
  type CatalogResolver,
} from "../../src/service/catalog-and-media-import.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import {
  createRetailSyndicationDeliveryService,
  type SyndicationHttpRequest,
} from "../../src/service/retail-syndication-delivery.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

type FeedCatalog = Pick<CatalogResolver, "resolveProducts">;

const TENANT = "33333333-3333-4333-8333-333333333333";
const SESSION = {
  graphqlEndpoint: "https://shop.example.com/admin/api/{version}/graphql.json",
  accessToken: "test-token-not-a-secret",
};
const PUBLIC_IP = "93.184.216.34";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

function meta(productId: string, over: Partial<CatalogProductMeta> = {}): CatalogProductMeta {
  return {
    productId,
    title: "Cozy Mug",
    productUrl: "https://shop.example.com/products/cozy-mug",
    handle: "cozy-mug",
    brand: "Mug Co",
    sku: "SKU-MUG",
    gtin: "0123456789012",
    mpn: "MPN-MUG",
    ...over,
  };
}

/** A resolver stub that records every lookup it receives. */
function stubCatalog(
  known: Record<string, CatalogProductMeta>,
  onCall?: () => void,
): FeedCatalog & { readonly calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async resolveProducts(_tenantId, productIds) {
      calls.push([...productIds]);
      onCall?.();
      const found = new Map<string, CatalogProductMeta>();
      for (const id of productIds) {
        const hit = known[id];
        if (hit) found.set(id, hit);
      }
      return found;
    },
  };
}

function nodesResponse(ids: readonly string[]): Response {
  const nodes = ids.map((gid) => {
    const n = gid.split("/").at(-1)!;
    return {
      id: gid,
      title: `Product ${n}`,
      handle: `handle-${n}`,
      onlineStoreUrl: null,
      vendor: `Vendor ${n}`,
      mpn: { value: `MPN-${n}` },
      variants: { nodes: [{ sku: `SKU-${n}`, barcode: `GTIN-${n}` }] },
    };
  });
  return new Response(JSON.stringify({ data: { nodes } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** A fetch stub for the Admin GraphQL endpoint that records the product GIDs of each call. */
function countingFetch(respond: (ids: string[]) => Response = nodesResponse) {
  const calls: string[][] = [];
  const fetchImpl = (async (_input: string | URL | Request, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body)) as { variables: { ids: string[] } };
    calls.push(body.variables.ids);
    return respond(body.variables.ids);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("catalog resolver cache policy", () => {
  it("defaults to a 15 minute TTL and 5,000 entries", async () => {
    expect(DEFAULT_CATALOG_CACHE_TTL_MS).toBe(15 * 60 * 1000);
    expect(MAX_CATALOG_CACHE_ENTRIES).toBe(5_000);

    let clock = 0;
    const { calls, fetchImpl } = countingFetch();
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://shop.example.com",
      fetchImpl,
      now: () => clock,
    });
    await resolver.resolveProduct(TENANT, "1");
    clock = 15 * 60 * 1000 - 1;
    await resolver.resolveProduct(TENANT, "1");
    expect(calls).toHaveLength(1);
    clock = 15 * 60 * 1000;
    await resolver.resolveProduct(TENANT, "1");
    expect(calls).toHaveLength(2);
  });

  it("evicts the least recently used product, so a hit protects an entry", async () => {
    const { calls, fetchImpl } = countingFetch();
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://shop.example.com",
      fetchImpl,
    });
    const ids = Array.from({ length: MAX_CATALOG_CACHE_ENTRIES }, (_, i) => String(i + 1));
    await resolver.resolveProducts(TENANT, ids);

    // "1" is the oldest insert. Reading it makes "2" the coldest entry.
    await resolver.resolveProduct(TENANT, "1");
    const afterFill = calls.length;
    await resolver.resolveProduct(TENANT, String(MAX_CATALOG_CACHE_ENTRIES + 1));
    expect(calls).toHaveLength(afterFill + 1);

    await resolver.resolveProduct(TENANT, "1");
    expect(calls).toHaveLength(afterFill + 1);
    await resolver.resolveProduct(TENANT, "2");
    expect(calls).toHaveLength(afterFill + 2);
  });
});

describe("resolveCatalogOrEmpty", () => {
  it("returns an empty map at once without a catalog or product IDs", async () => {
    const stub = stubCatalog({});
    expect((await resolveCatalogOrEmpty(undefined, TENANT, ["1"])).size).toBe(0);
    expect((await resolveCatalogOrEmpty(stub, TENANT, [])).size).toBe(0);
    expect(stub.calls).toHaveLength(0);
  });

  it("looks distinct IDs up once and passes the result through", async () => {
    const stub = stubCatalog({ a: meta("a") });
    const result = await resolveCatalogOrEmpty(stub, TENANT, ["a", "b", "a"]);
    expect(stub.calls).toEqual([["a", "b"]]);
    expect(result.get("a")?.title).toBe("Cozy Mug");
    expect(result.has("b")).toBe(false);
  });

  it("never throws: errors, synchronous throws, hangs and a failing onError give an empty map", async () => {
    const errors: unknown[] = [];
    const onError = (error: unknown) => errors.push(error);
    const rejecting: FeedCatalog = {
      resolveProducts: async () => {
        throw new Error("No host session for tenant");
      },
    };
    const throwing: FeedCatalog = {
      resolveProducts: () => {
        throw new Error("sync boom");
      },
    };
    const hanging: FeedCatalog = { resolveProducts: () => new Promise(() => {}) };
    for (const catalog of [rejecting, throwing, hanging]) {
      const result = await resolveCatalogOrEmpty(catalog, TENANT, ["a"], {
        timeoutMs: 30,
        onError,
      });
      expect(result.size).toBe(0);
    }
    expect(errors).toHaveLength(3);
    expect((errors[2] as Error).message).toBe("Catalog lookup timed out");

    const loud = await resolveCatalogOrEmpty(rejecting, TENANT, ["a"], {
      onError: () => {
        throw new Error("logger down");
      },
    });
    expect(loud.size).toBe(0);
  });

  it("aborts the Admin GraphQL fetch on timeout and starts no further batch", async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl = ((_input: string | URL | Request, init: RequestInit = {}) => {
      const signal = init.signal!;
      signals.push(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://shop.example.com",
      fetchImpl,
    });
    // More IDs than one batch holds, so a loop that ignored the abort would fetch again.
    const ids = Array.from({ length: 600 }, (_, i) => String(i + 1));
    const errors: unknown[] = [];
    const result = await resolveCatalogOrEmpty(resolver, TENANT, ids, {
      timeoutMs: 30,
      onError: (error) => errors.push(error),
    });
    expect(result.size).toBe(0);
    expect((errors[0] as Error).message).toBe("Catalog lookup timed out");
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signals).toHaveLength(1);
  });
});

describe("catalog resolver input", () => {
  it("skips an ID that cannot be a Shopify product and resolves the rest of the batch", async () => {
    const { calls, fetchImpl } = countingFetch();
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://shop.example.com",
      fetchImpl,
    });
    const result = await resolver.resolveProducts(TENANT, ["1", "not-a-product", "2"]);
    expect(new Set(result.keys())).toEqual(new Set(["1", "2"]));
    expect(calls).toEqual([["gid://shopify/Product/1", "gid://shopify/Product/2"]]);
  });
});

describe("catalogFeedFields", () => {
  const context = { storefrontBase: "https://store.example.com", publisherName: "Shop Name" };

  it("is the product ID fallback without catalog data", () => {
    expect(catalogFeedFields("p 1", undefined, context)).toEqual({
      productName: "p 1",
      productUrl: "https://store.example.com/products/p%201",
      sku: "p 1",
      brand: "Shop Name",
    });
  });

  it("uses the catalog title, handle, SKU, GTIN, MPN and brand", () => {
    expect(catalogFeedFields("p1", meta("p1", { handle: "a/b" }), context)).toEqual({
      productName: "Cozy Mug",
      productUrl: "https://store.example.com/products/a%2Fb",
      sku: "SKU-MUG",
      brand: "Mug Co",
      gtin: "0123456789012",
      mpn: "MPN-MUG",
    });
  });

  it("falls back per field when the catalog lacks it", () => {
    const sparse = meta("p1", {
      title: "  ",
      handle: null,
      sku: null,
      brand: null,
      gtin: null,
      mpn: null,
    });
    expect(catalogFeedFields("p1", sparse, context)).toEqual({
      productName: "p1",
      productUrl: "https://store.example.com/products/p1",
      sku: "p1",
      brand: "Shop Name",
    });
  });
});

describe("W0c: catalog data in syndication feeds", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function publish(tenantId: string, productId: string, rating: number, tag: string) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { title: `Title ${tag}`, body: `Body ${tag} for ${productId}.`, rating },
        author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}`, email: `${tag}@ex.com` },
        order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${tag}`);
    w.clock.advance(1000);
    return reviewId;
  }

  /** Pooled connections currently checked out; the catalog must be read while this is zero. */
  const checkedOut = () => w.pool.totalCount - w.pool.idleCount;

  async function seedMugsAndLamp(domain: string) {
    const { id: tenantId } = await w.tenant(domain);
    await publish(tenantId, "prod-mug", 1, `${domain}-1`);
    await publish(tenantId, "prod-mug", 5, `${domain}-2`);
    await publish(tenantId, "prod-lamp", 3, `${domain}-3`);
    return tenantId;
  }

  it("puts the real title, handle URL, SKU, GTIN, MPN and brand in every feed", async () => {
    const tenantId = await seedMugsAndLamp("w0c-all-feeds.example.com");
    let heldDuringLookup = -1;
    const catalog = stubCatalog({ "prod-mug": meta("prod-mug") }, () => {
      heldDuringLookup = checkedOut();
    });
    const google = createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      catalog,
    });
    const feeds = createSyndicationFeedService({ pool: w.pool, clock: w.clock, catalog });

    const { token } = await google.rotateToken(tenantId);
    const xml = (await google.generateFeedForToken(token))!;
    expect(heldDuringLookup).toBe(0);
    expect(catalog.calls).toHaveLength(1);
    expect(catalog.calls[0]!.toSorted()).toEqual(["prod-lamp", "prod-mug"]);
    expect(xml).toContain("<gtin>0123456789012</gtin>");
    expect(xml).toContain("<mpn>MPN-MUG</mpn>");
    expect(xml).toContain("<sku>SKU-MUG</sku>");
    expect(xml).toContain("<brand>Mug Co</brand>");
    expect(xml).toContain("<product_name>Cozy Mug</product_name>");
    expect(xml).toMatch(/<product_url>[^<]*\/products\/cozy-mug<\/product_url>/);
    // The product the catalog does not know keeps the product ID, and no review is dropped.
    expect(xml).toContain("<product_name>prod-lamp</product_name>");
    expect(xml).toMatch(/<product_url>[^<]*\/products\/prod-lamp<\/product_url>/);
    expect(xml).toContain("<sku>prod-lamp</sku>");
    expect(xml.match(/<review>/g)).toHaveLength(3);
    expect(xml).toContain('<overall min="1" max="5">1</overall>');

    const metaToken = (await feeds.rotateChannelToken(tenantId, "meta_commerce")).token;
    const metaFeed = JSON.parse((await feeds.generateFeedForToken(metaToken))!.body) as {
      reviews: Array<{
        product: {
          name: string;
          url: string;
          product_identifiers: {
            skus: string[];
            gtins: string[];
            mpns: string[];
            brand: string | null;
          };
        };
      }>;
    };
    expect(metaFeed.reviews).toHaveLength(3);
    const metaMug = metaFeed.reviews[0]!.product;
    expect(metaMug.name).toBe("Cozy Mug");
    expect(metaMug.url).toMatch(/\/products\/cozy-mug$/);
    expect(metaMug.product_identifiers).toEqual({
      skus: ["SKU-MUG"],
      gtins: ["0123456789012"],
      mpns: ["MPN-MUG"],
      brand: "Mug Co",
    });
    expect(metaFeed.reviews[2]!.product.name).toBe("prod-lamp");

    const tiktokToken = (await feeds.rotateChannelToken(tenantId, "tiktok_shop")).token;
    const tiktokFeed = JSON.parse((await feeds.generateFeedForToken(tiktokToken))!.body) as {
      reviews: Array<{
        product: {
          product_name: string;
          product_url: string;
          seller_sku: string;
          gtin: string | null;
          brand: string;
        };
      }>;
    };
    expect(tiktokFeed.reviews).toHaveLength(3);
    expect(tiktokFeed.reviews[0]!.product).toMatchObject({
      product_name: "Cozy Mug",
      seller_sku: "SKU-MUG",
      gtin: "0123456789012",
      brand: "Mug Co",
    });
    expect(tiktokFeed.reviews[0]!.product.product_url).toMatch(/\/products\/cozy-mug$/);
    expect(tiktokFeed.reviews[2]!.product).toMatchObject({
      product_name: "prod-lamp",
      seller_sku: "prod-lamp",
      gtin: null,
    });

    const retailToken = (await feeds.rotateChannelToken(tenantId, "retail_syndication")).token;
    const retail = (await feeds.generateFeedForToken(retailToken))!.body;
    expect(retail).toContain("<name>Cozy Mug</name>");
    expect(retail).toMatch(/<url>[^<]*\/products\/cozy-mug<\/url>/);
    expect(retail).toContain("<gtin>0123456789012</gtin>");
    expect(retail).toContain("<mpn>MPN-MUG</mpn>");
    expect(retail).toContain("<sku>SKU-MUG</sku>");
    expect(retail).toContain("<brand>Mug Co</brand>");
    expect(retail).toContain("<name>prod-lamp</name>");
  });

  it("puts the catalog fields in a retail partner push body", async () => {
    const tenantId = await seedMugsAndLamp("w0c-push.example.com");
    const catalog = stubCatalog({ "prod-mug": meta("prod-mug") });
    const requests: SyndicationHttpRequest[] = [];
    const svc = createRetailSyndicationDeliveryService({
      pool: w.pool,
      keyring,
      clock: w.clock,
      syndicationFeed: createSyndicationFeedService({ pool: w.pool, clock: w.clock, catalog }),
      resolveHostIps: async () => [PUBLIC_IP],
      transportImpl: async (request) => {
        requests.push(request);
        return { status: 202 };
      },
    });
    const target = await svc.upsertTarget(tenantId, {
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://walmart.example.com/reviews",
      credential: "partner-credential-1234",
    });
    await svc.enqueueDelivery(tenantId, target.id, { batchKey: "w0c-1" });
    expect(await svc.dispatchDueDeliveries(tenantId)).toMatchObject({ delivered: 1 });

    const body = JSON.parse(requests[0]!.body) as {
      reviews: Array<{
        rating: number;
        product: Record<string, string | null>;
      }>;
    };
    expect(body.reviews.map((r) => r.rating)).toEqual([1, 5, 3]);
    expect(body.reviews[0]!.product).toMatchObject({
      name: "Cozy Mug",
      sku: "SKU-MUG",
      gtin: "0123456789012",
      mpn: "MPN-MUG",
      brand: "Mug Co",
    });
    expect(body.reviews[0]!.product.url).toMatch(/\/products\/cozy-mug$/);
    expect(body.reviews[2]!.product).toMatchObject({ name: "prod-lamp", sku: "prod-lamp" });
  });

  it("looks each product up once across feed generations, using the real resolver cache", async () => {
    const { id: tenantId } = await w.tenant("w0c-cache-feeds.example.com");
    for (const [i, productId] of ["1001", "1001", "1002", "1001"].entries()) {
      await publish(tenantId, productId, (i % 5) + 1, `cache-${i}`);
    }
    const { calls, fetchImpl } = countingFetch();
    const resolver = createGraphqlCatalogResolver({
      resolveShopSession: async () => SESSION,
      storefrontBaseUrl: "https://shop.example.com",
      fetchImpl,
    });
    const google = createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      catalog: resolver,
    });
    const { token } = await google.rotateToken(tenantId);

    const first = (await google.generateFeedForToken(token))!;
    const second = (await google.generateFeedForToken(token))!;
    expect(first).toContain("<product_name>Product 1001</product_name>");
    expect(first).toMatch(/<product_url>[^<]*\/products\/handle-1001<\/product_url>/);
    expect(second).toBe(first);
    // Four reviews of two products, generated twice: one batch, each product once.
    expect(calls).toEqual([["gid://shopify/Product/1001", "gid://shopify/Product/1002"]]);

    // A fresh resolver streaming with pageSize 1 sees the same product on several pages.
    const pagedFetch = countingFetch();
    const paged = createSyndicationFeedService({
      pool: w.pool,
      clock: w.clock,
      catalog: createGraphqlCatalogResolver({
        resolveShopSession: async () => SESSION,
        storefrontBaseUrl: "https://shop.example.com",
        fetchImpl: pagedFetch.fetchImpl,
      }),
    });
    const names: string[] = [];
    for await (const record of paged.streamPublishedReviews(tenantId, "retail_syndication", 1)) {
      names.push(`${record.productName}:${record.gtin}`);
    }
    expect(names).toEqual([
      "Product 1001:GTIN-1001",
      "Product 1001:GTIN-1001",
      "Product 1002:GTIN-1002",
      "Product 1001:GTIN-1001",
    ]);
    expect(pagedFetch.calls).toEqual([
      ["gid://shopify/Product/1001"],
      ["gid://shopify/Product/1002"],
    ]);
  });

  it("reads the catalog between pages, never inside a page transaction", async () => {
    const tenantId = await seedMugsAndLamp("w0c-stream-pool.example.com");
    const held: number[] = [];
    const catalog = stubCatalog({ "prod-mug": meta("prod-mug") }, () => held.push(checkedOut()));
    const feeds = createSyndicationFeedService({ pool: w.pool, clock: w.clock, catalog });
    const seen: string[] = [];
    for await (const record of feeds.streamPublishedReviews(tenantId, "meta_commerce", 1)) {
      seen.push(record.productName);
    }
    expect(seen).toEqual(["Cozy Mug", "Cozy Mug", "prod-lamp"]);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((n) => n === 0)).toBe(true);
  });

  it("still renders every review when Shopify answers with an HTTP error", async () => {
    const { id: tenantId } = await w.tenant("w0c-http-error.example.com");
    await publish(tenantId, "2001", 1, "http-1");
    await publish(tenantId, "2001", 4, "http-2");
    const { calls, fetchImpl } = countingFetch(() => new Response("nope", { status: 500 }));
    let reported = 0;
    const google = createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      catalog: createGraphqlCatalogResolver({
        resolveShopSession: async () => SESSION,
        storefrontBaseUrl: "https://shop.example.com",
        fetchImpl,
      }),
      onCatalogError: () => {
        reported += 1;
      },
    });
    const { token } = await google.rotateToken(tenantId);
    const xml = (await google.generateFeedForToken(token))!;
    expect(calls).toHaveLength(1);
    expect(reported).toBe(1);
    expect(xml.match(/<review>/g)).toHaveLength(2);
    expect(xml).toContain("<product_name>2001</product_name>");
    expect(xml).not.toContain("<gtin>");
  });

  describe("a catalog failure never breaks a feed", () => {
    let failureCase = 0;
    // The last field: whether the failure reaches onCatalogError.
    const failures: Array<
      [string, (calls: { n: number }) => FeedCatalog, number | undefined, boolean]
    > = [
      [
        "a resolver that throws",
        (calls) => ({
          resolveProducts: async () => {
            calls.n += 1;
            throw new Error("GraphQL exploded");
          },
        }),
        undefined,
        true,
      ],
      [
        "a resolver that hangs past catalogTimeoutMs",
        (calls) => ({
          resolveProducts: () => {
            calls.n += 1;
            return new Promise(() => {});
          },
        }),
        40,
        true,
      ],
      [
        "a tenant with no host session",
        (calls) =>
          createGraphqlCatalogResolver({
            resolveShopSession: async () => {
              calls.n += 1;
              return null;
            },
            storefrontBaseUrl: "https://shop.example.com",
          }),
        undefined,
        true,
      ],
      [
        // "prod-mug" is not a Shopify product ID, so the resolver skips it and sends no request.
        "a product ID Shopify cannot address",
        (calls) =>
          createGraphqlCatalogResolver({
            resolveShopSession: async () => {
              calls.n += 1;
              return SESSION;
            },
            storefrontBaseUrl: "https://shop.example.com",
            fetchImpl: async () => {
              throw new Error("no request expected");
            },
          }),
        undefined,
        false,
      ],
    ];

    it.each(failures)(
      "renders full product-ID feeds for %s",
      async (_name, build, catalogTimeoutMs, reportsError) => {
        failureCase += 1;
        const tenantId = await seedMugsAndLamp(`w0c-fail-${failureCase}.example.com`);
        const calls = { n: 0 };
        let reported = 0;
        const options = {
          catalog: build(calls),
          ...(catalogTimeoutMs === undefined ? {} : { catalogTimeoutMs }),
          onCatalogError: () => {
            reported += 1;
          },
        };
        const google = createGoogleFeedService({
          pool: w.pool,
          clock: w.clock,
          core: w.core,
          ...options,
        });
        const feeds = createSyndicationFeedService({ pool: w.pool, clock: w.clock, ...options });
        const baseline = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
        const baselineGoogle = createGoogleFeedService({
          pool: w.pool,
          clock: w.clock,
          core: w.core,
        });

        const { token } = await google.rotateToken(tenantId);
        const xml = (await google.generateFeedForToken(token))!;
        expect(xml.match(/<review>/g)).toHaveLength(3);
        expect(xml).toContain("<product_name>prod-mug</product_name>");
        expect(xml).toContain("<sku>prod-mug</sku>");
        expect(xml).not.toContain("<gtin>");
        expect(xml).not.toContain("<mpn>");
        // Without catalog data the output is what the feed produced before enrichment.
        const { token: baselineToken } = await baselineGoogle.rotateToken(tenantId);
        expect(await baselineGoogle.generateFeedForToken(baselineToken)).toBe(xml);

        for (const channel of ["meta_commerce", "tiktok_shop", "retail_syndication"] as const) {
          const feedToken = (await feeds.rotateChannelToken(tenantId, channel)).token;
          const generated = (await feeds.generateFeedForToken(feedToken))!;
          const baselineToken2 = (await baseline.rotateChannelToken(tenantId, channel)).token;
          expect((await baseline.generateFeedForToken(baselineToken2))!.body).toBe(generated.body);
        }

        const streamed: string[] = [];
        for await (const r of feeds.streamPublishedReviews(tenantId, "retail_syndication", 1)) {
          streamed.push(`${r.productName}:${r.rating}`);
        }
        expect(streamed).toEqual(["prod-mug:1", "prod-mug:5", "prod-lamp:3"]);
        expect(calls.n).toBeGreaterThan(0);
        if (reportsError) expect(reported).toBeGreaterThan(0);
        else expect(reported).toBe(0);
      },
    );
  });
});
