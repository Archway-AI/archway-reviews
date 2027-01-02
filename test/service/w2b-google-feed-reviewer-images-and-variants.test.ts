import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CatalogProductMeta } from "../../src/service/catalog-and-media-import.ts";
import {
  createFeedVariantCatalog,
  createGoogleFeedService,
  FEED_VARIANTS_QUERY,
} from "../../src/service/google-feed.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const SESSION = {
  graphqlEndpoint: "https://shop.example.com/admin/api/{version}/graphql.json",
  accessToken: "test-token-not-a-secret",
};

function meta(productId: string, over: Partial<CatalogProductMeta> = {}): CatalogProductMeta {
  return {
    productId,
    title: "Cozy Mug",
    productUrl: "https://shop.example.com/products/cozy-mug",
    handle: "cozy-mug",
    brand: "Mug Co",
    sku: "SKU-1",
    gtin: "0123456789012",
    mpn: "MPN-MUG",
    ...over,
  };
}

const mediaUrlFor = ({ publicKey, mediaId }: { publicKey: string; mediaId: string }) =>
  `https://reviews.example.com/v1/${publicKey}/media/${mediaId}`;

function reviewBlock(xml: string, reviewId: string): string {
  return xml.split("<review>").find((block) => block.includes(`<review_id>${reviewId}<`)) ?? "";
}

function variantCatalog(
  nodes: readonly { sku: string | null; barcode: string | null }[],
  calls: string[] = [],
) {
  const fetchImpl = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body)) as {
      query: string;
      variables: { ids: string[] };
    };
    calls.push(body.query);
    return new Response(
      JSON.stringify({
        data: { nodes: body.variables.ids.map((id) => ({ id, variants: { nodes } })) },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return createFeedVariantCatalog({
    base: { resolveProducts: async () => new Map([["1001", meta("1001")]]) },
    resolveShopSession: async () => SESSION,
    fetchImpl,
  });
}

describe("W2-B: Google feed reviewer images", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function publish(tenantId: string, tag: string) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "prod-mug" },
        content: { title: `Title ${tag}`, body: `Body ${tag}.`, rating: 5 },
        author: { customerId: `cust-${tag}`, displayName: `Buyer ${tag}`, email: `${tag}@ex.com` },
        order: { orderId: `order-${tag}`, lineItemId: `li-${tag}` },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${tag}`);
    w.clock.advance(1000);
    return reviewId;
  }

  async function addMedia(
    tenantId: string,
    reviewId: string,
    kind: "image" | "video",
    status: "pending" | "published" | "rejected",
  ) {
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into review_media (tenant_id, review_id, kind, storage_key, status)
       values ($1, $2, $3, $4, $5) returning id`,
      [tenantId, reviewId, kind, `key-${Math.random()}`, status],
    );
    return rows[0]!.id;
  }

  async function feedXml(tenantId: string, withMedia = true) {
    const google = createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      ...(withMedia ? { mediaUrlFor } : {}),
    });
    const { token } = await google.rotateToken(tenantId);
    return (await google.generateFeedForToken(token))!;
  }

  it("lists only published images of a published review", async () => {
    const { id: tenantId, publicKey } = await w.tenant("w2b-images.example.com");
    const withImages = await publish(tenantId, "a");
    const plain = await publish(tenantId, "b");
    const okImage = await addMedia(tenantId, withImages, "image", "published");
    const secondImage = await addMedia(tenantId, withImages, "image", "published");
    await addMedia(tenantId, withImages, "video", "published");
    await addMedia(tenantId, withImages, "image", "pending");
    const hidden = await addMedia(tenantId, withImages, "image", "published");
    await w.core.moderateMedia(tenantId, withImages, hidden, { action: "reject" }, lead);

    const xml = await feedXml(tenantId);
    const block = reviewBlock(xml, withImages);
    const urls = [...block.matchAll(/<reviewer_image><url>([^<]+)<\/url>/g)].map((m) => m[1]);
    expect(urls.toSorted()).toEqual(
      [okImage, secondImage].map((id) => mediaUrlFor({ publicKey, mediaId: id })).toSorted(),
    );
    expect(block.indexOf("<review_url")).toBeLessThan(block.indexOf("<reviewer_images>"));
    expect(block.indexOf("</reviewer_images>")).toBeLessThan(block.indexOf("<ratings>"));
    expect(reviewBlock(xml, plain)).not.toContain("reviewer_image");
  });

  it("writes no reviewer_images for video only, an unpublished review or an erased review", async () => {
    const { id: tenantId } = await w.tenant("w2b-no-images.example.com");
    const videoOnly = await publish(tenantId, "v");
    await addMedia(tenantId, videoOnly, "video", "published");
    const unpublished = await publish(tenantId, "u");
    await addMedia(tenantId, unpublished, "image", "published");
    await w.decide(
      tenantId,
      unpublished,
      { action: "unpublish", reason: "confidential", evidence: { kind: "span", quote: "Body" } },
      lead,
      "unpub-u",
    );
    const erased = await publish(tenantId, "e");
    await addMedia(tenantId, erased, "image", "published");
    await w.core.eraseReview(tenantId, erased);

    const xml = await feedXml(tenantId);
    expect(reviewBlock(xml, videoOnly)).not.toContain("reviewer_image");
    expect(xml).not.toContain(`<review_id>${unpublished}<`);
    expect(xml).not.toContain("reviewer_image");
  });

  it("writes no reviewer_images without a media URL builder", async () => {
    const { id: tenantId } = await w.tenant("w2b-no-builder.example.com");
    const reviewId = await publish(tenantId, "n");
    await addMedia(tenantId, reviewId, "image", "published");
    expect(await feedXml(tenantId, false)).not.toContain("reviewer_image");
  });
});

describe("W2-B: Google feed multi-variant identifiers", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function feedFor(domain: string, catalog: ReturnType<typeof createFeedVariantCatalog>) {
    const { id: tenantId } = await w.tenant(domain);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: "1001" },
        content: { title: "T", body: "Body.", rating: 4 },
        author: { customerId: "c1", displayName: "Buyer", email: "c1@ex.com" },
        order: { orderId: "o1", lineItemId: "l1" },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "pub-1");
    const google = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core, catalog });
    const { token } = await google.rotateToken(tenantId);
    return (await google.generateFeedForToken(token))!;
  }

  it("emits every variant's SKU and valid GTIN, deduped and sorted, keeping brand and MPN", async () => {
    const calls: string[] = [];
    const xml = await feedFor(
      "w2b-variants.example.com",
      variantCatalog(
        [
          { sku: "SKU-1", barcode: "0123456789012" },
          { sku: "SKU-3", barcode: "96385074" },
          { sku: "SKU-2", barcode: "not-a-gtin" },
          { sku: "SKU-1", barcode: "0123456789012" },
          { sku: null, barcode: null },
        ],
        calls,
      ),
    );
    expect(calls).toEqual([FEED_VARIANTS_QUERY]);
    expect(xml).toContain(
      "<product_ids>" +
        "<gtins><gtin>0123456789012</gtin><gtin>96385074</gtin></gtins>" +
        "<mpns><mpn>MPN-MUG</mpn></mpns>" +
        "<skus><sku>SKU-1</sku><sku>SKU-2</sku><sku>SKU-3</sku></skus>" +
        "<brands><brand>Mug Co</brand></brands>" +
        "</product_ids>",
    );
  });

  it("falls back to the first variant when the variant lookup fails", async () => {
    const errors: unknown[] = [];
    const catalog = createFeedVariantCatalog({
      base: { resolveProducts: async () => new Map([["1001", meta("1001")]]) },
      resolveShopSession: async () => SESSION,
      fetchImpl: (async () => new Response("nope", { status: 500 })) as typeof fetch,
      onError: (e) => errors.push(e),
    });
    const xml = await feedFor("w2b-variants-down.example.com", catalog);
    expect(errors).toHaveLength(1);
    expect(xml).toContain("<gtins><gtin>0123456789012</gtin></gtins>");
    expect(xml).toContain("<skus><sku>SKU-1</sku></skus>");
  });

  it("caches variants between feed reads", async () => {
    const calls: string[] = [];
    const catalog = variantCatalog([{ sku: "SKU-1", barcode: "0123456789012" }], calls);
    await catalog.resolveProducts("t1", ["1001"]);
    await catalog.resolveProducts("t1", ["1001"]);
    expect(calls).toHaveLength(1);
  });
});
