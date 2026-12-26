import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createImportService } from "../../src/service/importers.ts";
import { reviewWorkspace } from "../../src/service/review-workspace.ts";
import { createWorld, lead, type World } from "../support/world.ts";
import { parseDecidedReviewQuery } from "../../src/api/admin-moderation.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { decidedReviewPage } from "../../src/store/decided-reviews.ts";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
describe("Review migrations and operator views", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());
  const verifyOrderMatch = vi.fn(async () => false);
  const importer = () =>
    createImportService({
      pool: w.pool,
      core: w.core,
      clock: w.clock,
      keyring,
      resolveProductId: ({ productId }) => productId,
      verifyOrderMatch,
    });
  const file = [
    "Review ID,Product ID,Review Score,Review Content,Review Creation Date,Published,Comment Content,Reviewer Email,Gifted,Variant ID",
    "a,101,5,Good fit,2025-01-01,true,Private note,a@example.org,false,22",
    "a,101,5,Good fit,2025-01-01,true,,a@example.org,false,22",
    "b,102,1,Not my size,2025-01-01,true,,b@example.org,true,23",
    "c,103,2,,2025-01-01,true,,,false,",
    "a,104,3,Other product,2025-01-01,true,,,false,",
  ].join("\n");
  it("accounts for every source record without writing reviews, contacting buyers or storing their text", async () => {
    const { id } = await w.tenant();
    const svc = importer();
    const res = await svc.previewCsv!(id, "yotpo_csv", file);
    expect(res.rows.map((r) => r.action)).toEqual(["create", "merge", "hold", "reject", "reject"]);
    expect(res.rows.map((r) => r.reason)).toEqual([
      "published",
      "external_id",
      "disclosure",
      "rating_only",
      "product_conflict",
    ]);
    expect(res.rows[0]).toMatchObject({
      row: 1,
      privateReply: true,
      productId: "101",
      sourceVariantId: "22",
    });
    expect(verifyOrderMatch).not.toHaveBeenCalled();
    expect(await svc.listImports(id)).toHaveLength(0);
    expect(await svc.readPreview!(id, res.id)).toEqual(res);
    expect(await svc.readPreview!((await w.tenant()).id, res.id)).toBeNull();
    expect(JSON.stringify(res)).not.toMatch(/Private note|example.org|Good fit/);
    expect(
      (await w.pool.query("select id from review where tenant_id=$1", [id])).rows,
    ).toHaveLength(0);
    const run = await svc.importYotpoCsv(id, file);
    expect(run.counts).toMatchObject({ created: 2, merged: 1, unmapped: 1, publishedOnImport: 1 });
    expect(
      (await w.pool.query("select shown_on_site,emailed from reply where tenant_id=$1", [id])).rows,
    ).toEqual([{ shown_on_site: false, emailed: false }]);
    const repeat = await svc.previewCsv!(id, "yotpo_csv", file);
    expect(repeat.rows.map((r) => r.action)).toEqual([
      "merge",
      "merge",
      "merge",
      "reject",
      "reject",
    ]);
    const options = parseDecidedReviewQuery(
      new URLSearchParams(
        "products=101,103&from=2025-01-01&through=2025-01-01&media=without&source=import_yotpo",
      ),
    );
    const page = await withTenantTransaction(w.pool, id, (db) =>
      decidedReviewPage(db, id, { ...options, limit: 20, offset: 0 }),
    );
    expect(page.total).toBe(1);
    expect(page.items).toHaveLength(1);
  });
  it.each([
    "source=oops",
    "from=2025-02-29",
    "media=private",
    "through=2025-01-01&from=2025-01-02",
    "products=a,b&productId=a",
    "products=a,,b",
  ])("rejects invalid filter %s", (query) => {
    expect(() => parseDecidedReviewQuery(new URLSearchParams(query))).toThrow();
  });
  it("keeps saved views per person and store, rejects stale writes and never persists search strings", async () => {
    const { id } = await w.tenant();
    const one = {
      name: "Mine",
      shared: false,
      pinned: true,
      layout: "table",
      filters: {
        rating: 5,
        reply: "without",
        subject: "all",
        state: "published",
        productId: "",
        source: "import_yotpo",
      },
    };
    const two = { ...one, name: "Team", shared: true };
    const change = { version: 0, views: [one, two] };
    const saved = await reviewWorkspace(w.pool, id, lead, change);
    expect(saved).toEqual({ version: 1, views: change.views, shared: [] });
    expect(await reviewWorkspace(w.pool, id, lead)).toEqual(saved);
    expect(
      await reviewWorkspace(w.pool, id, { kind: "person", id: "second", role: "moderator" }),
    ).toEqual({ version: 0, views: [], shared: [two] });
    expect(await reviewWorkspace(w.pool, (await w.tenant()).id, lead)).toEqual({
      version: 0,
      views: [],
      shared: [],
    });
    await expect(reviewWorkspace(w.pool, id, lead, change)).rejects.toThrow();
    await expect(
      reviewWorkspace(w.pool, id, lead, {
        version: 1,
        views: [{ ...one, filters: { ...one.filters, search: "buyer" } }],
      }),
    ).rejects.toThrow();
    expect(await reviewWorkspace(w.pool, id, lead, { version: 1, views: [] })).toEqual({
      version: 2,
      views: [],
      shared: [],
    });
  });
});
