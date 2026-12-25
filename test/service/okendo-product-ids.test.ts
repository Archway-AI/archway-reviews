// Okendo exports a Shopify product ID as `shopify-<digits>`. The shop's product page asks with the
// digits alone, so both ways in must store the digits.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
import { okendoProductId, type NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

const record: CanonicalReviewRecord = {
  contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
  entity_type: "review",
  source_system: "okendo",
  external_id: "rev-canonical-1",
  source_updated_at: "2026-10-01T12:00:00Z",
  source_created_at: "2026-09-01T12:00:00Z",
  is_deleted: false,
  product_external_id: "shopify-81001",
  product_name: null,
  reviewer_display_name: "Ada L.",
  reviewer_email: null,
  rating: 5,
  title: "Sturdy",
  body: "The canonical import brought this one in.",
  status: "approved",
  sentiment: null,
  verified_buyer: false,
  tags_json: null,
  payload_json: null,
};

const okendoCsv = [
  "reviewId,productId,name,body,rating,dateCreated,status",
  "rev-file-1,shopify-81002,Bea,The Okendo file brought this one in.,4,2026-09-01T12:00:00Z,published",
].join("\n");

/** The export row of the review that `storedInTheOldForm` holds. */
const sameReviewExportedAgain = (productId: string) =>
  [
    "productId,name,email,body,rating,dateCreated,status",
    `shopify-${productId},Cy,cy@example.com,Imported before the fix.,4,2026-09-01T12:00:00Z,published`,
  ].join("\n");

describe("Okendo product IDs", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  function importers() {
    const deps = { pool: w.pool, clock: w.clock, keyring };
    return {
      canonical: createCanonicalImportService(deps),
      file: createImportService({
        ...deps,
        core: w.core,
        resolveProductId: ({ productId, handle, sku }) => productId ?? handle ?? sku,
      }),
    };
  }

  /** A review without a vendor ID, stored as before the fix: only its `import_key` can match it. */
  async function storedInTheOldForm(tenantId: string, productId: string) {
    const row: NormalizedImportRow = {
      source: "import_okendo",
      sourceId: null,
      subjectKind: "product",
      productId: `shopify-${productId}`,
      productHandle: null,
      sku: null,
      title: null,
      body: "Imported before the fix.",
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
    await importers().file.importNormalizedRows(tenantId, {
      source: "import_okendo",
      fileHash: `old-${productId}`,
      rows: [row],
    });
    const { rows } = await w.pool.query<{ id: string }>(
      "select id from review where tenant_id = $1",
      [tenantId],
    );
    return rows[0]!.id;
  }

  async function bodiesOnProductPage(publicKey: string, productId: string): Promise<string[]> {
    const response = await createPublicReadHandler({ pool: w.pool })(
      new Request(`https://reviews.example/v1/${publicKey}/products/${productId}/reviews`),
    );
    const page = (await response.json()) as { reviews: { body: string }[] };
    return page.reviews.map((review) => review.body);
  }

  it("shows a canonically imported review on the page that asks with the plain number", async () => {
    const { id, publicKey } = await w.tenant();

    const summary = await importers().canonical.importCanonicalItems(id, {
      items: [{ index: 0, ok: true, value: record }],
    });

    expect(summary).toMatchObject({ created: 1, rejected: 0 });
    expect(await bodiesOnProductPage(publicKey, "81001")).toEqual([record.body]);
  });

  it("shows a review from the Okendo file on the page that asks with the plain number", async () => {
    const { id, publicKey } = await w.tenant();

    const report = await importers().file.importOkendoCsv(id, okendoCsv);

    expect(report.counts).toMatchObject({ created: 1, unmapped: 0 });
    expect(await bodiesOnProductPage(publicKey, "81002")).toEqual([
      "The Okendo file brought this one in.",
    ]);
  });

  it("merges a re-export into the review stored in the old form", async () => {
    const { id } = await w.tenant();
    await storedInTheOldForm(id, "81003");

    const report = await importers().file.importOkendoCsv(id, sameReviewExportedAgain("81003"));

    expect(report.counts).toMatchObject({ created: 0, merged: 1 });
  });

  it("does not bring back an erased review that was stored in the old form", async () => {
    const { id } = await w.tenant();
    const reviewId = await storedInTheOldForm(id, "81004");
    await w.core.eraseReview(id, reviewId);
    const jobs = await w.core.outbox(id);
    await w.core.markOutboxDone(
      id,
      jobs.map((job) => job.id),
    );
    await w.core.finalizeErasure(id, reviewId);

    const report = await importers().file.importOkendoCsv(id, sameReviewExportedAgain("81004"));

    expect(report.counts).toMatchObject({ created: 0, tombstoneSkipped: 1 });
  });

  it.each([
    ["shopify-81005", "81005"],
    ["shopify-12345678901234567890", "12345678901234567890"],
    ["shopify-123456789012345678901", "shopify-123456789012345678901"],
    ["shopify-", "shopify-"],
    ["shopify-81005a", "shopify-81005a"],
    ["shopify-810-05", "shopify-810-05"],
    ["Shopify-81005", "Shopify-81005"],
    ["gid://shopify/Product/81005", "gid://shopify/Product/81005"],
    ["81005", "81005"],
  ])("reads the Okendo product ID %s as %s", (written, stored) => {
    expect(okendoProductId(written)).toBe(stored);
  });
});
