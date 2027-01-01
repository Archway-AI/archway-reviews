import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCustomQuestionService } from "../../src/service/custom-questions.ts";
import {
  createImportService,
  csvImportHashes,
  type ImportServiceDeps,
  type ProductRef,
} from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { storedProductNames } from "../../src/store/product-names.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const header = "reviewId,productId,rating,body,status,dateCreated";

let w: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let core: ReturnType<typeof createReviewCore>;
let reads: ReturnType<typeof createPublicReads>;
let questions: ReturnType<typeof createCustomQuestionService>;

beforeAll(async () => {
  w = await createWorld();
  pool = await reviewsAppPool(w.pool);
  core = createReviewCore({ pool, clock: w.clock, keyring });
  reads = createPublicReads(pool);
  questions = createCustomQuestionService({ pool, clock: w.clock, keyring });
});
afterAll(async () => {
  await pool.end();
  await w.close();
});

function importer(extra: Partial<ImportServiceDeps> = {}) {
  return createImportService({
    pool,
    clock: w.clock,
    keyring,
    core,
    resolveProductId: ({ productId }) => productId,
    ...extra,
  });
}

async function store() {
  return (
    await core.createTenant({ host: "shopify", shopKey: crypto.randomUUID() + ".example.org" })
  ).id;
}

function upload(tenantId: string, lines: readonly string[], service = importer()) {
  const csv = lines.join("\n");
  return service.importCsvStream(tenantId, {
    source: "okendo_csv",
    chunks: [csv],
    ...csvImportHashes("okendo_csv", csv),
  });
}

async function attributesByReview(tenantId: string, productId: string) {
  const { reviews } = await reads.productPage(tenantId, productId, {});
  return Object.fromEntries(
    reviews.map((r) => [
      r.body,
      Object.fromEntries(r.attributes.map((a) => [a.key, [a.label, a.valueText]])),
    ]),
  );
}

describe("imported custom attributes", () => {
  it("shows buyer answers and gives Studio a turned-off question for each key", async () => {
    const id = await store();
    await upload(id, [
      header + ",attribute_fit,isRecommended",
      "a,7,5,First,approved,2026-03-01,True to size,true",
      "b,7,4,Second,approved,2026-03-02,Runs small,true",
      "c,7,3,Third,approved,2026-03-03,True to size,true",
    ]);
    expect(await attributesByReview(id, "7")).toEqual({
      First: { fit: ["Fit", "True to size"], recommended: ["Would recommend", "Yes"] },
      Second: { fit: ["Fit", "Runs small"], recommended: ["Would recommend", "Yes"] },
      Third: { fit: ["Fit", "True to size"], recommended: ["Would recommend", "Yes"] },
    });
    // One answer so far fits no question, so `recommended` waits for a second one.
    expect(await questions.list(id)).toMatchObject([
      {
        attributeKey: "fit",
        kind: "single_choice",
        label: "Fit",
        enabled: false,
        options: ["Runs small", "True to size"],
      },
    ]);

    await upload(id, [
      header + ",attribute_fit,isRecommended",
      "d,7,2,Fourth,approved,2026-03-04,Runs large,false",
    ]);
    const after = await questions.list(id);
    expect(after.map((q) => q.attributeKey).toSorted()).toEqual(["fit", "recommended"]);
    expect(after.find((q) => q.attributeKey === "recommended")).toMatchObject({
      kind: "single_choice",
      enabled: false,
      options: ["No", "Yes"],
    });
    expect(after.find((q) => q.attributeKey === "fit")).toMatchObject({
      options: ["Runs small", "True to size"],
    });
  });

  it("leaves a question the merchant already made as it was", async () => {
    const id = await store();
    const own = await questions.create(
      id,
      { attributeKey: "fit", kind: "single_choice", label: "How it fits", options: ["S", "L"] },
      lead,
    );
    await upload(id, [
      header + ",attribute_fit",
      "a,7,5,First,approved,2026-03-01,Snug",
      "b,7,5,Second,approved,2026-03-01,Loose",
    ]);
    expect(await questions.list(id)).toEqual([own]);
    expect(await attributesByReview(id, "7")).toMatchObject({
      First: { fit: ["Fit", "Snug"] },
      Second: { fit: ["Fit", "Loose"] },
    });
  });

  it("adds answers to a review an earlier file already brought in", async () => {
    const id = await store();
    await upload(id, [header, "a,7,5,First,approved,2026-03-01"]);
    expect(await attributesByReview(id, "7")).toEqual({ First: {} });
    const report = await upload(id, [
      header + ",attribute_fit",
      "a,7,5,First,approved,2026-03-01,True to size",
    ]);
    expect(report.counts).toMatchObject({ created: 0, merged: 1 });
    expect(await attributesByReview(id, "7")).toEqual({ First: { fit: ["Fit", "True to size"] } });
  });
});

describe("resolveProductRefs", () => {
  it("asks once per slice, maps known products and reports the rest", async () => {
    const id = await store();
    const calls: (readonly ProductRef[])[] = [];
    const service = importer({
      resolveProductId: () => {
        throw new Error("the batch resolver replaces the single one");
      },
      resolveProductRefs: async (tenantId, refs) => {
        expect(tenantId).toBe(id);
        calls.push(refs);
        return refs.map((ref) =>
          ref.productId === "7"
            ? { productId: "gid-7", productTitle: "Catalog Mug", productUrl: null }
            : null,
        );
      },
    });
    const report = await upload(
      id,
      [
        header + ",productName",
        "a,7,5,First,approved,2026-03-01,Old Mug",
        "b,7,4,Second,approved,2026-03-02,Old Mug",
        "c,9,4,Third,approved,2026-03-02,Gone",
      ],
      service,
    );
    expect(calls).toEqual([
      [
        { productId: "7", handle: null, sku: null },
        { productId: "9", handle: null, sku: null },
      ],
    ]);
    expect(report.counts).toMatchObject({ created: 2, unmapped: 1 });
    expect(report.unmapped).toEqual([{ rowIndex: 2, reason: "product_unmatched" }]);
    expect(
      (await reads.productPage(id, "gid-7", {})).reviews.map((r) => r.body).toSorted(),
    ).toEqual(["First", "Second"]);
    const names = await withTenantTransaction(pool, id, (db) =>
      storedProductNames(db, id, ["gid-7"]),
    );
    expect(names.get("gid-7")).toBe("Catalog Mug");
  });
});

describe("secondary importer dates", () => {
  it("keeps the export's day and refuses a date it cannot read", async () => {
    const id = await store();
    const csv = [
      "id,status,rating,review,date,productId",
      "l1,active,5,Kept,03/04/2026,7",
      "l2,active,5,Refused,31/31/2026,7",
    ].join("\n");
    const report = await importer().importLooxCsv(id, csv);
    expect(report.counts).toMatchObject({ created: 1, unmapped: 1 });
    expect(report.unmapped).toEqual([{ rowIndex: 1, reason: "invalid_date" }]);
    expect((await reads.productPage(id, "7", {})).reviews).toMatchObject([
      { body: "Kept", submittedAt: "2026-03-04T00:00:00.000Z" },
    ]);
  });
});
