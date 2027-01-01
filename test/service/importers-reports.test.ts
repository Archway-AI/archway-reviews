import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const HEADER = "id,product_id,rating,body,review_date,curated,reply,video_url";

let w: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let importer: ReturnType<typeof createImportService>;
let core: ReturnType<typeof createReviewCore>;

beforeAll(async () => {
  w = await createWorld();
  pool = await reviewsAppPool(w.pool);
  const deps = { pool, clock: w.clock, keyring };
  core = createReviewCore(deps);
  importer = createImportService({
    ...deps,
    core,
    resolveProductId: ({ productId }) => (productId === "unknown" ? null : productId),
  });
});
afterAll(async () => {
  await pool.end();
  await w.close();
});

async function store() {
  return (
    await core.createTenant({ host: "shopify", shopKey: crypto.randomUUID() + ".example.org" })
  ).id;
}

function upload(tenantId: string, lines: readonly string[]) {
  const csv = lines.join("\n");
  return importer.importCsvStream(tenantId, {
    source: "judgeme_csv",
    chunks: [csv],
    ...csvImportHashes("judgeme_csv", csv),
  });
}

describe("import reports", () => {
  it("imports a review whose old reply breaks today's rules, and counts the dropped reply", async () => {
    const tenantId = await store();
    const long = "Thanks ".repeat(800);
    const report = await upload(tenantId, [
      HEADER,
      "a,7,5,Lovely,2026-03-01,ok,We will take legal action,",
      `b,7,4,Fine,2026-03-02,ok,${long},`,
      "c,7,5,Great,2026-03-03,ok,Thank you,",
    ]);

    expect(report.counts).toMatchObject({ total: 3, created: 3, unmapped: 0, repliesDropped: 2 });
    const replies = await withTenantTransaction(
      pool,
      tenantId,
      async (db) =>
        (await db.query("select body from reply where tenant_id = $1", [tenantId])).rows,
    );
    expect(replies).toHaveLength(1);
  });

  it("refuses a review whose date cannot be read instead of dating it now", async () => {
    const tenantId = await store();
    const report = await upload(tenantId, [HEADER, "a,7,5,Lovely,next tuesday,ok,,"]);

    expect(report.counts).toMatchObject({ created: 0, unmapped: 1 });
    expect(report.unmapped).toEqual([{ rowIndex: 0, reason: "invalid_date" }]);
  });

  it("reports an unmapped row at its place in the file", async () => {
    const tenantId = await store();
    const report = await upload(tenantId, [
      HEADER,
      "a,7,0,Not a rating,2026-03-01,ok,,",
      "b,7,5,Fine,2026-03-02,ok,,",
      "c,unknown,5,Lost,2026-03-03,ok,,",
    ]);

    expect(report.counts).toMatchObject({ total: 3, created: 1, unmapped: 2 });
    expect(report.unmapped).toEqual([
      { rowIndex: 0, reason: "invalid_rating" },
      { rowIndex: 2, reason: "product_unmatched" },
    ]);
  });

  it("counts the video links it does not copy", async () => {
    const tenantId = await store();
    const report = await upload(tenantId, [
      HEADER,
      "a,7,5,Lovely,2026-03-01,ok,,https://videos.example.com/a.mp4",
      "b,7,5,Fine,2026-03-02,ok,,",
    ]);

    expect(report.counts.videosNotImported).toBe(1);
  });
});
