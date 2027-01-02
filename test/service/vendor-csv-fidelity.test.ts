import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, type World } from "../support/world.ts";

const formats = [
  {
    source: "judgeme_csv",
    header:
      "id,product_id,variant_id,rating,body,review_date,reviewer_email,verified,curated,gifted,reply,reply_is_public",
    claim: "verified-buyer",
    product: "101,902",
  },
  {
    source: "okendo_csv",
    header:
      "reviewId,productId,variantId,rating,body,dateCreated,email,isVerifiedBuyer,status,gifted,reply,replyIsPublic",
    claim: "true",
    product: "shopify-101,shopify-902",
  },
  {
    source: "yotpo_csv",
    header:
      "Review ID,Product ID,Variant ID,Review Score,Review Content,Review Creation Date,Reviewer Email,Verified Buyer,Review Status,Gifted,Comment Content,Comment Public",
    claim: "true",
    product: "101,902",
  },
] as const;

const buyer = "kettle@example.org";
const first = 'Gasket says "tight", but it leaks.\r\nCafé ☕ on the table.';
const privateNote = "Refund reference 0091";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

describe.each(formats)("$source review history", ({ source, header, product, claim }) => {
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
    "reconciles source text, dates, holds and purchase claims on %s",
    async (host) => {
      w.clock.set("2026-12-01T09:00:00.000Z");
      const deps = { pool, clock: w.clock, keyring };
      const core = createReviewCore(deps);
      const importer = createImportService({
        ...deps,
        core,
        resolveProductId: ({ productId }) => productId,
      });
      const { id } = await core.createTenant({ host, shopKey: host + ".example.org" });
      const reads = createPublicReads(pool);
      await withTenantTransaction(pool, id, (db) =>
        db.query(
          `insert into review_request_order
             (tenant_id,order_id,email_key_id,email_hmac,items,fulfilled_at,created_at,updated_at)
           values ($1,'order-1','k1',$2,'[{"productId":"101","lineItemId":"42"}]',
             '2026-02-28 23:00:00Z','2026-02-01','2026-03-01')`,
          [id, emailHmac(keyring, id, buyer).hmac],
        ),
      );
      const csv = [
        header,
        `after,${product},1,"Gasket says ""tight"", but it leaks.\r\nCafé ☕ on the table.",2026-03-01T00:30:00.123+01:00,${buyer},${claim},published,false,${privateNote},false`,
        `before,${product},5,Fast,2026-02-28T17:59:59-0500,${buyer},${claim},published,false,,`,
        `invalid,${product},3,Average,2026-02-29T12:00:00Z,${buyer},${claim},published,false,,`,
        `gift,${product},5,Free sample,2026-03-03 09:15:00 UTC,${buyer},,published,true,,`,
        `hidden,${product},1,Not visible,2026-02-28 21:30:00-05,${buyer},,hidden,false,,`,
        `unknown,${product},4,Fits my kitchen,2026-04-05 14:00:00,unknown@example.org,${claim},published,false,,`,
      ].join("\r\n");
      const preview = await importer.previewCsv!(id, source, csv);
      expect(preview.rows[0]).toMatchObject({
        action: "create",
        privateReply: true,
        sourceVariantId: "902",
      });
      expect(preview.rows[3]).toMatchObject({ action: "hold", reason: "disclosure" });
      expect(preview.rows[4]).toMatchObject({ action: "hold", reason: "hidden" });
      expect((await reads.productPage(id, "101", {})).reviews).toEqual([]);

      const bytes = Buffer.from(csv);
      const upload = () =>
        importer.importCsvStream(id, {
          source,
          ...csvImportHashes(source, csv),
          chunks: Array.from(bytes, (_, i) => bytes.subarray(i, i + 1)),
          batchSize: 2,
        });
      const result = await upload();
      expect(result.counts).toMatchObject({
        total: 6,
        created: 5,
        publishedOnImport: 3,
        queuedForModeration: 2,
        unmapped: 1,
      });
      // A date that does not exist is refused at its place in the file, not dated now.
      expect(result.unmapped).toEqual([{ rowIndex: 2, reason: "invalid_date" }]);
      await expect(upload()).rejects.toMatchObject({ code: "command_conflict" });
      w.clock.advance(30 * DAY);
      expect(await core.sweepDeadlines(id)).toEqual([]);

      const stored = await withTenantTransaction(pool, id, (db) =>
        db.query({
          rowMode: "array",
          text: `select f.source_id, r.variant_id, r.submitted_at, r.held_back_as, v.body
                 from review_external_ref f join review r on r.tenant_id=f.tenant_id and r.id=f.review_id
                 join review_revision v on v.tenant_id=r.tenant_id and v.review_id=r.id and v.n=r.current_revision
                 where f.tenant_id=$1 order by f.source_id`,
          values: [id],
        }),
      );
      expect(stored.rows).toEqual([
        ["after", "902", new Date("2026-02-28T23:30:00.123Z"), null, first],
        ["before", "902", new Date("2026-02-28T22:59:59.000Z"), null, "Fast"],
        ["gift", "902", new Date("2026-03-03T09:15:00.000Z"), "hidden", "Free sample"],
        ["hidden", "902", new Date("2026-03-01T02:30:00.000Z"), "hidden", "Not visible"],
        ["unknown", "902", new Date("2026-04-05T14:00:00.000Z"), null, "Fits my kitchen"],
      ]);
      const page = await reads.productPage(id, "101", {});
      expect(page.reviews.map((r) => r.body).toSorted()).toEqual([
        "Fast",
        "Fits my kitchen",
        first,
      ]);
      expect(page.reviews.filter((r) => r.verifiedBuyer)).toEqual([
        expect.objectContaining({
          body: first,
          rating: 1,
          submittedAt: "2026-02-28T23:30:00.123Z",
          replies: [],
        }),
      ]);
      const output = JSON.stringify([preview, result, page]);
      expect(output).not.toContain(buyer);
      expect(output).not.toContain(privateNote);
    },
  );
});
