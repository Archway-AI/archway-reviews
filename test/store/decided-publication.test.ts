import { expect, it } from "vitest";
import { withTenantTransaction } from "../../src/store/db.ts";
import {
  decidedRatingSnapshot,
  decidedReviewExport,
  decidedReviewPage,
  followUpSelection,
  type DecidedReviewFilter,
} from "../../src/store/decided-reviews.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";

it("exports and selects only the published revision in the current tenant despite rating drift", async () => {
  const w = await createWorld();
  const app = await reviewsAppPool(w.pool);
  try {
    const published = { state: "published", limit: 50, offset: 0 } as const;
    const mine = { ...published, assignment: "mine", operatorId: lead.id, tag: "fit" } as const;
    const seed = async (rating: number) => {
      const { id } = await w.tenant();
      const { reviewId } = await w.core.submitReview(
        id,
        reviewInput({
          subject: { kind: "product", productId: "mug" },
          content: { body: "Initial review.", rating: 1 },
        }),
      );
      await w.decide(id, reviewId, { action: "publish" }, lead, "first");
      await w.core.submitRevision(id, reviewId, { body: "After a week.", rating });
      await w.decide(id, reviewId, { action: "publish" }, lead, "second");
      await w.core.submitRevision(id, reviewId, { body: "Pending edit.", rating: 2 });
      await withTenantTransaction(app, id, async (db) => {
        await db.query(
          `insert into review_follow_up(tenant_id,review_id,version,owner_id,escalated,tags,note,history)
           values ($1,$2,1,$3,false,'{fit}','Private note','[]')`,
          [id, reviewId, lead.id],
        );
      });
      return { id, reviewId };
    };
    const a = await seed(5);
    const b = await seed(4);

    await withTenantTransaction(app, a.id, async (db) => {
      const checkEmpty = async (id: string, filter: DecidedReviewFilter) => {
        expect(await decidedReviewExport(db, id, filter)).toEqual([]);
        expect(await followUpSelection(db, id, filter)).toEqual([]);
        expect(await decidedRatingSnapshot(db, id, filter)).toEqual([]);
      };
      await db.query("savepoint drift");
      // Simulate a valid but stale projection, with a newer edit still pending.
      const drift = await db.query(
        `update review set published_rating=3 where tenant_id=$1 and id=$2
         returning published_revision,current_revision,published_rating`,
        [a.id, a.reviewId],
      );
      expect(drift.rows).toEqual([
        { published_revision: 2, current_revision: 3, published_rating: 3 },
      ]);
      for (const filter of [published, mine, { ...mine, rating: 5 } as const]) {
        expect(await decidedReviewExport(db, a.id, filter)).toEqual([
          {
            id: a.reviewId,
            productId: "mug",
            subjectKind: "product",
            state: "published",
            revisionN: 2,
            rating: 5,
            submittedAt: w.clock.now(),
          },
        ]);
        expect(await followUpSelection(db, a.id, filter)).toEqual([
          {
            id: a.reviewId,
            state: "published",
            revision: 2,
            tags: ["fit"],
            version: 1,
            escalated: false,
          },
        ]);
        expect(await decidedRatingSnapshot(db, a.id, filter)).toEqual([
          { scope: "product", id: "mug", stars: [0, 0, 0, 0, 1] },
        ]);
        await checkEmpty(b.id, filter);
      }
      expect(await decidedReviewPage(db, a.id, { ...mine, rating: 5 })).toMatchObject({
        total: 1,
        items: [{ id: a.reviewId, rating: 5, revisionN: 2 }],
      });
      expect(await decidedReviewPage(db, a.id, { ...mine, rating: 3 })).toMatchObject({
        total: 0,
        items: [],
      });
      await checkEmpty(a.id, { ...mine, rating: 3 });
      await checkEmpty(a.id, { ...mine, operatorId: "other" });
      await checkEmpty(a.id, { ...mine, tag: "other" });

      // A dangling pointer must not fall back to a cached rating or the last decision.
      const missing = await db.query(
        "update review set current_revision=4,published_revision=4 where tenant_id=$1 and id=$2",
        [a.id, a.reviewId],
      );
      expect(missing.rowCount).toBe(1);
      await checkEmpty(a.id, published);
      await checkEmpty(a.id, mine);
      for (const options of [published, mine]) {
        await expect(decidedReviewPage(db, a.id, options)).rejects.toThrow(
          "Decided review page does not match the selected window",
        );
      }
      await db.query("rollback to savepoint drift");
    });
    await withTenantTransaction(app, b.id, async (db) => {
      expect(await decidedReviewPage(db, b.id, { ...mine, offset: 2 })).toMatchObject({
        items: [],
        total: 1,
      });
      expect(await decidedReviewExport(db, b.id, mine)).toMatchObject([
        { id: b.reviewId, rating: 4, revisionN: 2 },
      ]);
      expect(await followUpSelection(db, b.id, mine)).toMatchObject([
        { id: b.reviewId, revision: 2 },
      ]);
      expect(await decidedRatingSnapshot(db, b.id, mine)).toEqual([
        { scope: "product", id: "mug", stars: [0, 0, 0, 1, 0] },
      ]);
    });
  } finally {
    await app.end();
    await w.close();
  }
});
