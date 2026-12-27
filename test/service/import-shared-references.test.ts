import { afterAll, beforeAll, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService, csvImportHashes } from "../../src/service/importers.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, type World } from "../support/world.ts";

const headers = {
  yotpo_csv:
    "Review ID,Product ID,Review Score,Review Content,Review Status,Review Creation Date,Reviewer Display Name",
  judgeme_csv: "id,product_id,rating,body,curated,review_date,reviewer_name",
  okendo_csv: "reviewId,productId,rating,body,status,dateCreated,name",
};
const row = (id: string, score = 1, status = "published") =>
  [id, 17, score, "Private sample", status, "2026-01-01T12:00:00Z", "Anonymous"].join(",");
const conflict = (rowIndex: number) => ({ rowIndex, reason: "shared_source_review" });
let world: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
let core: ReturnType<typeof createReviewCore>;
let importer: ReturnType<typeof createImportService>;
let counter: ReturnType<typeof createQueryCounter>;
beforeAll(async () => {
  world = await createWorld();
  pool = await reviewsAppPool(world.pool);
  counter = createQueryCounter(pool);
  const deps = {
    pool: counter.pool,
    clock: world.clock,
    keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
  };
  core = createReviewCore(deps);
  importer = createImportService({ ...deps, core, resolveProductId: ({ productId }) => productId });
});
afterAll(async () => {
  await pool.end();
  await world.close();
});

function upload(
  id: string,
  rows: string[],
  source: keyof typeof headers = "judgeme_csv",
  batchSize = 500,
) {
  const csv = [headers[source], ...rows].join("\n");
  return importer.importCsvStream(id, {
    source,
    ...csvImportHashes(source, csv),
    chunks: [csv],
    batchSize,
  });
}

const vendors = ["judgeme_csv", "okendo_csv", "yotpo_csv"] as const;
const cases = vendors.flatMap((source) =>
  (["shopify", "commerce"] as const).map((host) => ({ source, host })),
);
it.each(cases)(
  "warns on distinct $source references for both pending and published reviews on $host",
  async ({ source, host }) => {
    for (const pending of [false, true]) {
      const { id } = await core.createTenant({ host, shopKey: [source, host, pending].join("-") });
      const status = pending ? "pending" : "published";
      const a = row("vendor-secret-a", pending ? 5 : 1, status);
      const b = row("vendor-secret-b", pending ? 1 : 5, status);
      const first = await upload(id, [a, b], source, pending ? 1 : 500);
      expect(first.counts).toMatchObject({
        created: 1,
        merged: 1,
        total: 2,
        conflicts: 1,
        queuedForModeration: pending ? 1 : 0,
        publishedOnImport: pending ? 0 : 1,
        remoderationOpened: 0,
      });
      expect(first.conflicts).toEqual([conflict(1)]);
      expect(JSON.stringify(first)).not.toMatch(/vendor-secret|Private sample|Anonymous|rating/i);
      const later = await upload(id, [b, a], source);
      expect(later.counts).toMatchObject({ created: 0, merged: 2, total: 2, conflicts: 2 });
      expect(later.conflicts).toEqual([conflict(0), conflict(1)]);
      await expect(upload(id, [b, a], source)).rejects.toMatchObject({ code: "command_conflict" });
      const history = await importer.listImports(id);
      expect(history.map((x) => x.counts?.conflicts).toSorted()).toEqual([1, 2]);
      const visible = await createPublicReads(pool).productPage(id, "17", {});
      expect(visible.reviews.map((r) => r.rating)).toEqual(pending ? [] : [1]);
      const queue = await core.moderationQueue(id);
      expect(queue).toHaveLength(pending ? 1 : 0);
      expect(JSON.stringify(queue)).not.toContain('"rating"');
    }
  },
);

it("distinguishes lone repeats and other vendors from same-source aliases across slices", async () => {
  for (const batchSize of [1, 500]) {
    const { id } = await world.tenant();
    const a = row("vendor-a");
    const b = row("vendor-b");
    await upload(id, [a], "yotpo_csv");
    const aliases = await upload(id, [a, a, b, a], "judgeme_csv", batchSize);
    expect(aliases.counts).toMatchObject({ created: 0, merged: 4, conflicts: 2 });
    expect(aliases.conflicts).toEqual([conflict(2), conflict(3)]);
    expect((await upload(id, [a, a], "yotpo_csv")).conflicts).toEqual([]);
    expect((await upload(id, [a], "okendo_csv")).conflicts).toEqual([]);
  }
});

it("serializes competing uploads and only warns on the shared target", async () => {
  const { id } = await world.tenant();
  const reports = await Promise.all([upload(id, [row("first")]), upload(id, [row("other")])]);
  expect(reports.map((r) => r.counts.conflicts).toSorted()).toEqual([0, 1]);
  expect(reports.map((r) => r.counts.created).toSorted()).toEqual([0, 1]);
  const other = await world.tenant();
  expect((await upload(other.id, [row("first")])).conflicts).toEqual([]);
});

it("bounds the warning details and SQL per slice while preserving complete counts", async () => {
  const { id } = await world.tenant();
  await upload(id, [row("original")]);
  for (const n of [2, 500, 502]) {
    const rows = Array.from({ length: n }, (_, i) => row(`private-${n}-${i}`));
    counter.reset();
    const start = performance.now();
    const report = await upload(id, rows);
    const ms = performance.now() - start;
    const statements = counter.sqlCount();
    const links = counter.statements.filter((s) =>
      s.includes("insert into review_external_ref"),
    ).length;
    console.info(JSON.stringify({ n, ms, statements, links }));
    expect(links).toBe(Math.ceil(n / 500));
    expect(statements).toBeLessThanOrEqual(30 * Math.ceil(n / 500));
    expect(report.counts).toMatchObject({ total: n, created: 0, merged: n, conflicts: n });
    expect(report.conflicts).toHaveLength(Math.min(n, 500));
    expect(report.conflicts.at(-1)).toEqual(conflict(Math.min(n, 500) - 1));
  }
});
