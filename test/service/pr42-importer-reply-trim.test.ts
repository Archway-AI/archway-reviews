import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NormalizedImportRow } from "../../src/domain/import-key.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createWorld, type World } from "../support/world.ts";

const row = (extra: Partial<NormalizedImportRow>): NormalizedImportRow => ({
  source: "import_okendo",
  sourceId: null,
  subjectKind: "product",
  productId: "p",
  productHandle: null,
  sku: null,
  title: "T",
  body: "Imported body text",
  rating: 4,
  submittedAt: new Date("2026-12-01T10:00:00.000Z"),
  authorName: "Rae",
  authorEmail: null,
  sourceStatus: "published",
  replyBody: null,
  replyDate: null,
  replyIsPublic: true,
  imageUrls: [],
  vendorVerifiedClaim: false,
  ...extra,
});

describe("importer reply normalization", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup() {
    const { id } = await w.tenant();
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core: w.core,
      resolveProductId: () => "prod",
    });
    const run = (rows: NormalizedImportRow[], fileHash: string) =>
      importer.importNormalizedRows(id, { source: "import_okendo", fileHash, rows });
    const replies = async () =>
      (await w.pool.query<{ body: string }>("select body from reply where tenant_id = $1", [id]))
        .rows;
    return { run, replies };
  }

  const reply = "r".repeat(5000);

  it("persists a padded reply trimmed on create", async () => {
    const { run, replies } = await setup();
    const report = await run([row({ replyBody: `  \n${reply}\t  ` })], "create-padded");
    expect(report.counts.created).toBe(1);
    expect(await replies()).toEqual([{ body: reply }]);
  });

  it("persists a padded reply trimmed on merge", async () => {
    const { run, replies } = await setup();
    await run([row({})], "merge-first");
    const report = await run([row({ replyBody: `  ${reply}  ` })], "merge-second");
    expect(report.counts.merged).toBe(1);
    expect(await replies()).toEqual([{ body: reply }]);
  });

  it("treats a whitespace-only reply as no reply on create", async () => {
    const { run, replies } = await setup();
    const report = await run([row({ replyBody: " \t\n " })], "create-blank");
    expect(report.counts.created).toBe(1);
    expect(report.unmapped).toEqual([]);
    expect(await replies()).toEqual([]);
  });

  it("treats a whitespace-only reply as no reply on merge", async () => {
    const { run, replies } = await setup();
    await run([row({})], "merge-blank-first");
    const report = await run([row({ replyBody: "   " })], "merge-blank-second");
    expect(report.counts.merged).toBe(1);
    expect(await replies()).toEqual([]);
  });

  it("drops a reply over the limit once trimmed and still imports the review", async () => {
    const { run, replies } = await setup();
    const report = await run([row({ replyBody: ` ${reply}x ` })], "too-long");
    expect(report.counts).toMatchObject({ created: 1, repliesDropped: 1 });
    expect(report.unmapped).toEqual([]);
    expect(await replies()).toEqual([]);
  });
});
