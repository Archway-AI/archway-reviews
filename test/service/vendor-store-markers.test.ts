import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStoreReviewsHandler } from "../../src/api/store-reviews.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { createStoreReviews } from "../../src/service/store-reviews.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, type World } from "../support/world.ts";

const formats = [
  {
    source: "yotpo_csv",
    header:
      "Review ID,Review Score,Review Content,Review Creation Date,Review Status,Product ID,Review Type,Product SKU,Variant ID",
    marker: "Site review",
    product: "42",
  },
  {
    source: "judgeme_csv",
    header: "id,rating,body,review_date,curated,product_id,review_type,sku,variant_id",
    marker: "store_review",
    product: "42",
  },
  {
    source: "okendo_csv",
    header: "reviewId,rating,body,dateCreated,status,productId,handle,sku,variantId",
    marker: "site_review",
    product: "shopify-42",
  },
] as const;

describe.each(formats)("$source store markers", ({ source, header, marker, product }) => {
  let w: World;
  let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
  beforeAll(async () => {
    w = await createWorld();
    pool = await reviewsAppPool(w.pool);
  });
  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  it.each(["shopify", "commerce"] as const)(
    "keeps store and product ratings separate through conflicting imports on %s",
    async (host) => {
      const deps = {
        pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      };
      const core = createReviewCore(deps);
      const importer = createImportService({
        ...deps,
        core,
        resolveProductId: ({ productId }) => productId,
      });
      const reads = createPublicReads(pool);
      const store = createStoreReviewsHandler({
        reads,
        storeReviews: createStoreReviews(pool, core),
      });
      const page = async (key: string) => {
        const response = await store(
          new Request(`https://reviews.example.org/v1/${key}/store-reviews`),
        );
        expect(response.status).toBe(200);
        return response.json();
      };
      const { id, publicKey } = await core.createTenant({ host, shopKey: host + ".example.org" });
      const other = await core.createTenant({ host, shopKey: "other-" + host + ".example.org" });
      const receive = (tenantId: string, csv: string) =>
        importer.importCsvStream(tenantId, {
          source,
          ...csvImportHashes(source, csv),
          chunks: [csv.slice(0, 11), csv.slice(11)],
          batchSize: 2,
        });
      await receive(
        other.id,
        [header, `s,4,Other shop,2026-11-01,published,,${marker},,`].join("\n"),
      );

      const storeRow = `s,1,Late delivery,2026-11-01,published,,${marker},,`;
      const heldRow = `held,5,Private,2026-11-02,hidden,,${marker},,`;
      const baseline = [
        header,
        storeRow,
        `stars,3,,2026-11-03,published,,${marker},,`,
        heldRow,
        `unknown,5,No status,2026-11-04,,,${marker},,`,
        `p,2,Loose lid,2026-11-05,published,${product},,,`,
        `bad-id,1,Wrong ID,2026-11-06,published,${product},${marker},,`,
        `bad-sku,5,Wrong SKU,2026-11-07,published,,${marker},MUG,`,
        `bad-variant,4,Wrong variant,2026-11-08,published,,${marker},,33`,
      ].join("\r\n");
      const conflict = { action: "reject", reason: "product_conflict" };
      expect((await importer.previewCsv!(id, source, baseline)).rows).toMatchObject([
        { action: "create", productId: null },
        { action: "create", reason: "rating_only", productId: null },
        { action: "hold", reason: "hidden", productId: null },
        { action: "hold", reason: "unconfirmed_visibility", productId: null },
        { action: "create", productId: "42" },
        conflict,
        conflict,
        { action: "reject", reason: "variant_conflict" },
      ]);
      expect(await page(publicKey)).toMatchObject({ reviews: [], summary: { count: 0 } });
      expect(await importer.listImports(id)).toEqual([]);
      const first = await receive(id, baseline);
      expect(first.counts).toMatchObject({
        total: 8,
        created: 5,
        publishedOnImport: 3,
        unmapped: 3,
      });
      expect(first.unmapped.map((r) => r.reason)).toEqual([
        "product_conflict",
        "product_conflict",
        "variant_conflict",
      ]);
      const ratings = () => core.exportReviewRatings(id, { state: "published" });
      const expected = [
        { scope: "product", id: "42", stars: [0, 1, 0, 0, 0] },
        { scope: "store", id: "site", stars: [1, 0, 1, 0, 0] },
      ];
      expect(await ratings()).toEqual(expected);
      const overlap = [
        header,
        storeRow,
        heldRow.replace("hidden", "published"),
        `p,2,Loose lid,2026-11-05,published,,${marker},,`,
        `s,1,Late delivery,2026-11-01,published,${product},,,`,
      ].join("\n");
      expect((await importer.previewCsv!(id, source, overlap)).rows).toMatchObject([
        { action: "merge" },
        { action: "merge" },
        conflict,
        conflict,
      ]);
      const result = await receive(id, overlap);
      expect(result.counts).toMatchObject({ created: 0, merged: 2, unmapped: 2 });
      await expect(receive(id, overlap)).rejects.toMatchObject({ code: "command_conflict" });
      w.clock.advance(30 * DAY);
      expect(await core.sweepDeadlines(id)).toEqual([]);
      const stored = await withTenantTransaction(pool, id, (db) =>
        db.query({
          rowMode: "array",
          text: `select f.source_id, r.subject_kind, r.product_id, r.variant_id, r.held_back_as
                 from review r join review_external_ref f on f.tenant_id=r.tenant_id and f.review_id=r.id
                 where r.tenant_id=$1 order by f.source_id`,
          values: [id],
        }),
      );
      expect(stored.rows).toEqual([
        ["held", "store", null, null, "hidden"],
        ["p", "product", "42", null, null],
        ["s", "store", null, null, null],
        ["stars", "store", null, null, null],
        ["unknown", "store", null, null, "hidden"],
      ]);
      expect(await page(publicKey)).toMatchObject({
        reviews: [
          { subjectKind: "store", productId: null, body: "", rating: 3 },
          { subjectKind: "store", productId: null, body: "Late delivery", rating: 1 },
        ],
        summary: { count: 2, average: 2, histogram: { 1: 1, 2: 0, 3: 1, 4: 0, 5: 0 } },
      });
      expect(await reads.productPage(id, "42", {})).toMatchObject({
        reviews: [{ subjectKind: "product", body: "Loose lid", rating: 2 }],
        summary: { count: 1, average: 2 },
      });
      expect(await ratings()).toEqual(expected);
      expect(await page(other.publicKey)).toMatchObject({
        reviews: [{ body: "Other shop", rating: 4 }],
        summary: { count: 1, average: 4 },
      });
      expect(await core.exportReviewRatings(other.id, { state: "published" })).toEqual([
        { scope: "store", id: "site", stars: [0, 0, 0, 1, 0] },
      ]);
    },
  );
});
