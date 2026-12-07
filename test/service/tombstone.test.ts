// Review finding S4: finalizing an erasure frees the review's import key and vendor references,
// so a later import of the same vendor export would bring the erased review back. The fix keeps a
// tombstone of the key and the references (no text, no name) and refuses to reuse them. R10, the
// importer, is gated on this (README: "Gates for later units").
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, reviewInput, type World } from "../support/world.ts";

describe("erasure tombstones", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  async function erasedReviewWith(importKey: string, refs: [string, string][]): Promise<string> {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.pool.query("update review set import_key = $2 where id = $1", [reviewId, importKey]);
    for (const [source, sourceId] of refs) {
      await w.pool.query(
        `insert into review_external_ref (tenant_id, review_id, source, source_id) values ($1, $2, $3, $4)`,
        [tenantId, reviewId, source, sourceId],
      );
    }
    await w.core.eraseReview(tenantId, reviewId);
    await w.core.markOutboxDone(
      tenantId,
      (await w.core.outbox(tenantId)).map((j) => j.id),
    );
    await w.core.finalizeErasure(tenantId, reviewId);
    return reviewId;
  }

  it("P4: keeps the import key and every vendor reference after finalize, and nothing else", async () => {
    const id = await erasedReviewWith("K-derived-1", [
      ["judgeme", "jm-1"],
      ["okendo", "ok-1"],
    ]);
    const { rows } = await w.pool.query(
      "select import_key, source, source_id from erasure_tombstone where review_id = $1 order by source nulls first",
      [id],
    );
    expect(rows).toEqual([
      { import_key: "K-derived-1", source: null, source_id: null },
      { import_key: null, source: "judgeme", source_id: "jm-1" },
      { import_key: null, source: "okendo", source_id: "ok-1" },
    ]);
    const review = (await w.pool.query("select import_key from review where id = $1", [id]))
      .rows[0];
    expect(review.import_key).toBeNull();
    expect(
      (await w.pool.query("select 1 from review_external_ref where review_id = $1", [id])).rowCount,
    ).toBe(0);
  });

  it("refuses a later review that takes the erased import key", async () => {
    await erasedReviewWith("K-derived-2", []);
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await expect(
      w.pool.query("update review set import_key = 'K-derived-2' where id = $1", [reviewId]),
    ).rejects.toMatchObject({ code: "23P01" });
  });

  it("refuses a later vendor reference that an erased review held", async () => {
    await erasedReviewWith("K-derived-3", [["judgeme", "jm-3"]]);
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await expect(
      w.pool.query(
        `insert into review_external_ref (tenant_id, review_id, source, source_id) values ($1, $2, 'judgeme', 'jm-3')`,
        [tenantId, reviewId],
      ),
    ).rejects.toMatchObject({ code: "23P01" });
    // Another source's id, or another tenant, is not blocked.
    await w.pool.query(
      `insert into review_external_ref (tenant_id, review_id, source, source_id) values ($1, $2, 'okendo', 'jm-3')`,
      [tenantId, reviewId],
    );
  });

  it("answers the importer's question: does a key or reference belong to an erased review?", async () => {
    await erasedReviewWith("K-derived-4", [["judgeme", "jm-4"]]);
    const other = (await w.tenant()).id;
    expect(await w.core.tombstoneHits(tenantId, { importKey: "K-derived-4" })).toEqual({
      importKey: true,
      refs: [],
    });
    expect(
      await w.core.tombstoneHits(tenantId, {
        importKey: "K-other",
        refs: [
          { source: "judgeme", sourceId: "jm-4" },
          { source: "judgeme", sourceId: "jm-9" },
        ],
      }),
    ).toEqual({ importKey: false, refs: [{ source: "judgeme", sourceId: "jm-4" }] });
    expect(await w.core.tombstoneHits(other, { importKey: "K-derived-4" })).toEqual({
      importKey: false,
      refs: [],
    });
  });

  it("writes nothing for an erased review that never had an import key or reference", async () => {
    const { reviewId } = await w.core.submitReview(tenantId, reviewInput());
    await w.core.eraseReview(tenantId, reviewId);
    await w.core.finalizeErasure(tenantId, reviewId);
    expect(
      (await w.pool.query("select 1 from erasure_tombstone where review_id = $1", [reviewId]))
        .rowCount,
    ).toBe(0);
  });

  it("finalizing twice does not duplicate the tombstone or fail", async () => {
    const id = await erasedReviewWith("K-derived-5", [["judgeme", "jm-5"]]);
    await w.core.finalizeErasure(tenantId, id);
    expect(
      (await w.pool.query("select 1 from erasure_tombstone where review_id = $1", [id])).rowCount,
    ).toBe(2);
  });
});
