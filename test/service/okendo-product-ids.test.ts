// Okendo exports a Shopify product ID as `shopify-<digits>`. The shop's product page asks with the
// digits alone, so both ways in must store the digits.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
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
});
