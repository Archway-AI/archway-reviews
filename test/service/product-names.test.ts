// Imports bring product names along. The Studio shows them on reviews and finds products by them.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import type { Actor } from "../../src/domain/actor.ts";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
import type { NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { saveProductNames } from "../../src/store/product-names.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const APP = "https://reviews.example";

interface Given {
  readonly id: string;
  readonly product: string;
  readonly name?: string | null;
  readonly day?: number;
  readonly year?: number;
  readonly status?: "approved" | "rejected";
}

const record = (given: Given): CanonicalReviewRecord => ({
  contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
  entity_type: "review",
  source_system: "okendo",
  external_id: given.id,
  source_updated_at: `${given.year ?? 2026}-10-${String(given.day ?? 1).padStart(2, "0")}T12:00:00Z`,
  source_created_at: "2026-09-01T12:00:00Z",
  is_deleted: false,
  product_external_id: given.product,
  product_name: given.name ?? null,
  reviewer_display_name: "Ada L.",
  reviewer_email: null,
  rating: 5,
  title: "Sturdy",
  body: `Made-up review ${given.id}.`,
  status: given.status ?? "approved",
  sentiment: null,
  verified_buyer: false,
  tags_json: null,
  payload_json: null,
});

const csv = (columns: string, ...rows: string[]) => [columns, ...rows].join("\n");
const day = (d: number) => new Date(Date.UTC(2026, 9, d));

describe("product names", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const canonical = () => createCanonicalImportService({ pool: w.pool, clock: w.clock, keyring });
  const file = () =>
    createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: ({ productId, handle, sku }) => productId ?? handle ?? sku,
    });

  const send = (tenantId: string, records: readonly Given[], dryRun = false) =>
    canonical().importCanonicalItems(tenantId, {
      items: records.map((given, index) => ({ index, ok: true, value: record(given) })),
      dryRun,
    });

  function api(tenantId: string, actor: Actor | null = lead, core: ReviewCore = w.core) {
    const handler = createAdminModerationHandler({
      core,
      requests: {} as never,
      authenticate: async () => (actor ? { tenantId, actor } : null),
    });
    return async (path: string) => {
      const response = await handler(new Request(APP + path));
      // eslint-disable-next-line typescript/no-explicit-any
      return { status: response.status, body: (await response.json()) as any };
    };
  }

  const products = async (tenantId: string, query = "") =>
    (await api(tenantId)(`/v1/admin/products${query}`)).body.items;

  /** Most published reviews: two, one, one (no name), none. */
  async function store() {
    const { id } = await w.tenant();
    await send(id, [
      { id: "mug-1", product: "90001", name: "Blue mug" },
      { id: "mug-2", product: "90001", name: "Blue mug" },
      { id: "kettle-1", product: "shopify-90002", name: "Red kettle" },
      { id: "bare-1", product: "90004" },
      { id: "spoon-1", product: "90003", name: "100% steel_spoon", status: "rejected" },
    ]);
    return id;
  }

  it("lists the store's products, most published reviews first", async () => {
    const id = await store();

    expect(await products(id)).toEqual([
      { productId: "90001", name: "Blue mug", reviewCount: 2 },
      { productId: "90002", name: "Red kettle", reviewCount: 1 },
      { productId: "90004", name: null, reviewCount: 1 },
      { productId: "90003", name: "100% steel_spoon", reviewCount: 0 },
    ]);
  });

  it.each([
    ["any case of the name", "bLUE m", ["90001"]],
    ["the whole product ID", "90004", ["90004"]],
    ["the old form of the ID", "shopify-90002", ["90002"]],
    ["only a whole ID", "9000", []],
    ["% as a plain character", "0%25", ["90003"]],
    ["_ as a plain character", "l_s", ["90003"]],
    ["% alone", "%25", ["90003"]],
  ])("searches by %s", async (_, search, found) => {
    const id = await store();

    const items = await products(id, `?search=${search}`);

    expect(items.map((item: { productId: string }) => item.productId)).toEqual(found);
  });

  it("answers 20 products unless asked for 1 to 50", async () => {
    const { id } = await w.tenant();
    await send(
      id,
      Array.from({ length: 21 }, (_, i) => ({ id: `r-${i}`, product: `${91000 + i}` })),
    );

    expect(await products(id)).toHaveLength(20);
    expect(await products(id, "?limit=1")).toHaveLength(1);
    expect(await products(id, "?limit=50")).toHaveLength(21);
    for (const query of ["?limit=0", "?limit=51", "?limit=x", "?limit=1&limit=2"]) {
      expect((await api(id)(`/v1/admin/products${query}`)).status).toBe(400);
    }
  });

  it("answers only a signed-in person", async () => {
    const { id } = await w.tenant();

    expect((await api(id, null)("/v1/admin/products")).status).toBe(401);
    expect((await api(id, agent)("/v1/admin/products")).status).toBe(403);
  });

  it("puts the name on the reviews in the list and on one review", async () => {
    const id = await store();
    const get = api(id);

    const named = (await get("/v1/admin/reviews?productId=90001")).body.items;
    const bare = (await get("/v1/admin/reviews?productId=90004")).body.items;

    expect(named.map((item: { productName: string }) => item.productName)).toEqual([
      "Blue mug",
      "Blue mug",
    ]);
    expect(bare[0].productName).toBeNull();
    expect((await get(`/v1/admin/reviews/${named[0].id}`)).body.productName).toBe("Blue mug");
    expect((await get(`/v1/admin/reviews/${bare[0].id}`)).body.productName).toBeNull();
  });

  it("fills a missing name when the same records are sent again", async () => {
    const { id } = await w.tenant();
    await send(id, [{ id: "again-1", product: "92001" }]);

    const summary = await send(id, [{ id: "again-1", product: "92001", name: "Green bowl" }]);

    expect(summary).toMatchObject({ created: 0, updated: 0 });
    expect(await products(id)).toEqual([
      { productId: "92001", name: "Green bowl", reviewCount: 1 },
    ]);
  });

  it("writes no name on a dry run", async () => {
    const { id } = await w.tenant();
    await send(id, [{ id: "dry-1", product: "92002" }]);

    await send(id, [{ id: "dry-1", product: "92002", name: "Grey cup" }], true);

    expect(await products(id)).toEqual([{ productId: "92002", name: null, reviewCount: 1 }]);
  });

  it("keeps the newest record's name, also inside one batch", async () => {
    const { id } = await w.tenant();
    const name = async () => (await products(id))[0].name;

    await send(id, [
      { id: "n-1", product: "93001", name: "Second name", day: 5 },
      { id: "n-2", product: "93001", name: "First name", day: 2 },
    ]);
    expect(await name()).toBe("Second name");

    await send(id, [{ id: "n-3", product: "93001", name: "Older still", day: 3 }]);
    expect(await name()).toBe("Second name");

    await send(id, [{ id: "n-4", product: "93001", name: "   ", day: 9 }]);
    expect(await name()).toBe("Second name");

    await send(id, [{ id: "n-5", product: "93001", name: " Third\u0000\n\t name\u0007 ", day: 9 }]);
    expect(await name()).toBe("Third name");

    await send(id, [{ id: "n-6", product: "93001", name: "😀".repeat(250), day: 10 }]);
    expect(await name()).toBe("😀".repeat(200));
  });

  it("lets a later import replace a name that came with a date in the future", async () => {
    const { id } = await w.tenant();
    await send(id, [{ id: "r1", product: "101", name: "Wrong year", year: 2099 }]);
    expect(await products(id)).toMatchObject([{ productId: "101", name: "Wrong year" }]);

    await send(id, [{ id: "r2", product: "101", name: "Mug", year: 2098 }]);

    expect(await products(id)).toMatchObject([{ productId: "101", name: "Mug" }]);
  });

  it("takes a name that shows nothing as no name", async () => {
    const { id } = await w.tenant();
    await send(id, [{ id: "r1", product: "101", name: "\u200b \u200f\u2060" }]);

    expect(await products(id)).toMatchObject([{ productId: "101", name: null }]);
  });

  it("takes names from the Okendo file, the newest row's for each product", async () => {
    const { id } = await w.tenant();

    await file().importOkendoCsv(
      id,
      csv(
        "reviewId,productId,productName,name,body,rating,dateCreated,status",
        "f-1,shopify-94001,New label,Bea,First made-up row.,4,2026-09-05T12:00:00Z,published",
        "f-2,shopify-94001,Old label,Cy,Second made-up row.,4,2026-09-01T12:00:00Z,published",
      ),
    );

    expect(await products(id)).toEqual([{ productId: "94001", name: "New label", reviewCount: 2 }]);
  });

  it("takes a name from a file whose rows only merge into stored reviews", async () => {
    const { id } = await w.tenant();
    const row = "f-3,94002,Dee,Third made-up row.,4,2026-09-01T12:00:00Z,published";
    await file().importOkendoCsv(
      id,
      csv("reviewId,productId,name,body,rating,dateCreated,status", row),
    );

    const report = await file().importOkendoCsv(
      id,
      csv(
        "reviewId,productId,name,body,rating,dateCreated,status,productName",
        `${row},Tin lantern`,
      ),
    );

    expect(report.counts).toMatchObject({ created: 0 });
    expect(await products(id)).toEqual([
      { productId: "94002", name: "Tin lantern", reviewCount: 1 },
    ]);
  });

  it("names a review that was stored in the old form", async () => {
    const { id } = await w.tenant();
    const row: NormalizedImportRow = {
      source: "import_okendo",
      sourceId: "old-1",
      subjectKind: "product",
      productId: "shopify-95001",
      productHandle: null,
      sku: null,
      title: null,
      body: "Stored before the plain number.",
      rating: 4,
      submittedAt: new Date("2026-09-01T12:00:00Z"),
      authorName: "Cy",
      authorEmail: "cy@example.com",
      sourceStatus: "published",
      replyBody: null,
      replyDate: null,
      replyIsPublic: true,
      imageUrls: [],
      vendorVerifiedClaim: false,
    };
    await file().importNormalizedRows(id, {
      source: "import_okendo",
      fileHash: "old-form",
      rows: [row],
    });
    await send(id, [{ id: "new-1", product: "95001", name: "Oak tray", status: "rejected" }]);
    const get = api(id);

    const [item] = (await get("/v1/admin/reviews?productId=shopify-95001")).body.items;

    expect(item.productName).toBe("Oak tray");
    expect((await get(`/v1/admin/reviews/${item.id}`)).body.productName).toBe("Oak tray");
    expect(await products(id, "?search=oak")).toEqual([
      { productId: "shopify-95001", name: "Oak tray", reviewCount: 1 },
    ]);
  });

  async function productUrl(tenantId: string, productId: string) {
    const { rows } = await w.pool.query<{ url: string | null }>(
      "select product_url as url from product_name where tenant_id = $1 and product_id = $2",
      [tenantId, productId],
    );
    return rows[0]?.url;
  }

  it("keeps the storefront URL with the name, unless a newer record names a different one", async () => {
    const { id } = await w.tenant();
    const save = (names: Parameters<typeof saveProductNames>[2]) =>
      withTenantTransaction(w.pool, id, (db) => saveProductNames(db, id, names));

    await save([{ productId: "97001", name: "Mug", namedAt: day(2), productUrl: "/products/mug" }]);
    expect(await productUrl(id, "97001")).toBe("/products/mug");
    await save([{ productId: "97001", name: "Mug", namedAt: day(1), productUrl: "/products/old" }]);
    expect(await productUrl(id, "97001")).toBe("/products/mug");
    await save([{ productId: "97001", name: "Blue mug", namedAt: day(3) }]);
    expect(await productUrl(id, "97001")).toBe("/products/mug");
    await save([{ productId: "97001", name: "Mug", namedAt: day(4), productUrl: "/products/new" }]);
    expect(await productUrl(id, "97001")).toBe("/products/new");
    await save([{ productId: "97002", name: "Tray", namedAt: day(1) }]);
    expect(await productUrl(id, "97002")).toBeNull();
  });

  it("stores the catalog's storefront URL for an imported product", async () => {
    const { id } = await w.tenant();
    await createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => null,
      resolveProductRefs: async (_tenantId, refs) =>
        refs.map(() => ({
          productId: "98001",
          productTitle: "Oak tray",
          productUrl: "/products/oak-tray",
        })),
    }).importOkendoCsv(
      id,
      csv(
        "reviewId,productId,name,body,rating,dateCreated,status",
        "u-1,shopify-98001,Bea,Made-up row.,4,2026-09-05T12:00:00Z,published",
      ),
    );
    expect(await productUrl(id, "98001")).toBe("/products/oak-tray");
  });

  it("lists no product of another store, also one that shares reviews with it", async () => {
    const owner = await store();
    const { id: target } = await w.tenant();
    const groups = createProductGroupService({ pool: w.pool, clock: w.clock });
    for (const tenantId of [owner, target]) {
      await groups.upsertGroup(tenantId, { groupKey: "mugs", scope: "sku_family", title: "Mugs" });
    }
    await groups.addMembers(owner, "mugs", [{ productId: "90001" }]);
    await groups.addMembers(target, "mugs", [{ productId: "96001" }]);
    const share = await groups.grantShare(owner, {
      groupKey: "mugs",
      targetTenantId: target,
      targetProductId: "96001",
    });
    await groups.acceptShare(target, share.id);
    const app = await reviewsAppPool(w.pool);
    try {
      const core = createReviewCore({ pool: app, clock: w.clock, keyring });

      const theirs = await api(target, lead, core)("/v1/admin/products");
      const own = await api(owner, lead, core)("/v1/admin/products?search=mug");

      expect(theirs.body.items).toEqual([]);
      expect(own.body.items).toEqual([{ productId: "90001", name: "Blue mug", reviewCount: 2 }]);
    } finally {
      await app.end();
    }
  });
});
