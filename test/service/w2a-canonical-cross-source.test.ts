import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  type CanonicalReviewRecord,
} from "../../src/domain/canonical-migration.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

const judgemeCsv = [
  "id,product_id,rating,title,body,reviewer_name,review_date,status",
  "jm-1,41,5,Warm,Keeps tea warm all day,Ana,2026-09-01T10:00:00Z,published",
].join("\n");

const record = (overrides: Partial<CanonicalReviewRecord>): CanonicalReviewRecord => ({
  contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
  entity_type: "review",
  source_system: "judgeme",
  external_id: "jm-1",
  source_updated_at: "2026-10-01T12:00:00Z",
  source_created_at: "2026-09-01T10:00:00Z",
  is_deleted: false,
  product_external_id: "41",
  product_name: null,
  reviewer_display_name: "Ana",
  reviewer_email: null,
  rating: 5,
  title: "Warm",
  body: "Keeps tea warm all day, and the lid seals.",
  status: "approved",
  sentiment: null,
  verified_buyer: false,
  tags_json: null,
  payload_json: null,
  ...overrides,
});

describe("canonical NDJSON matches earlier CSV imports by vendor and ID", () => {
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
        resolveProductId: ({ productId }) => productId,
      }),
    };
  }

  const bring = (tenantId: string, value: CanonicalReviewRecord) =>
    importers().canonical.importCanonicalItems(tenantId, {
      items: [{ index: 0, ok: true, value }],
    });

  async function reviewCount(tenantId: string) {
    const { rows } = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review where tenant_id = $1 and state <> 'erased'",
      [tenantId],
    );
    return rows[0]!.n;
  }

  async function importJudgeme(tenantId: string) {
    await importers().file.importCsvStream(tenantId, {
      source: "judgeme_csv",
      chunks: [judgemeCsv],
      ...csvImportHashes("judgeme_csv", judgemeCsv),
    });
    const { rows } = await w.pool.query<{ id: string }>(
      "select id from review where tenant_id = $1",
      [tenantId],
    );
    return rows[0]!.id;
  }

  it("updates the Judge.me review instead of creating a second one", async () => {
    const tenantId = (await w.tenant()).id;
    await importJudgeme(tenantId);
    expect(await reviewCount(tenantId)).toBe(1);

    const summary = await bring(tenantId, record({}));
    expect(summary).toMatchObject({ created: 0, rejected: 0 });
    expect(await reviewCount(tenantId)).toBe(1);
  });

  it("keeps the same ID from another vendor as a separate review", async () => {
    const tenantId = (await w.tenant()).id;
    await importJudgeme(tenantId);

    const summary = await bring(tenantId, record({ source_system: "okendo" }));
    expect(summary).toMatchObject({ created: 1, rejected: 0 });
    expect(await reviewCount(tenantId)).toBe(2);
  });

  it("does not bring back an erased Judge.me review", async () => {
    const tenantId = (await w.tenant()).id;
    const reviewId = await importJudgeme(tenantId);
    await w.core.eraseReview(tenantId, reviewId);
    const jobs = await w.core.outbox(tenantId);
    await w.core.markOutboxDone(
      tenantId,
      jobs.map((job) => job.id),
    );
    await w.core.finalizeErasure(tenantId, reviewId);

    const summary = await bring(tenantId, record({}));
    expect(summary.created).toBe(0);
    expect(await reviewCount(tenantId)).toBe(0);
  });
});
