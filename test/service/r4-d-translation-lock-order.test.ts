// An erasure locks the review and then deletes its translation leases. A translation save that
// held its lease and then waited on that review would deadlock against it, so the save takes the
// review row before the lease row.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTranslationService } from "../../src/service/translation.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

async function waitForLockWaiter(pool: pg.Pool): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
    );
    if (rows[0]!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend ever waited on a lock");
}

describe("translation save lock order", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("a translation save waits on the review row before it locks its lease", async () => {
    const { id } = await w.tenant();
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        content: { title: "Muy bien", body: "La taza es muy buena.", rating: 5 },
        language: "es",
      }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);

    const holder = await w.pool.connect();
    try {
      const service = createTranslationService({
        pool: w.pool,
        // While the model works, take the review row as an erasure does.
        provider: async (input) => {
          await holder.query("begin");
          await holder.query("select 1 from review where tenant_id = $1 and id = $2 for update", [
            id,
            reviewId,
          ]);
          return {
            sourceLang: "es",
            title: input.title,
            body: `[en] ${input.body}`,
            modelId: "fake-model-1",
          };
        },
      });
      const translating = service.translateReview(id, reviewId, "en", lead);
      await waitForLockWaiter(w.pool);
      const took = await holder
        .query(
          "select 1 from review_translation_lease where tenant_id = $1 and review_id = $2 for update nowait",
          [id, reviewId],
        )
        .then(
          () => "took the lease",
          (error: unknown) => error,
        );
      await holder.query("commit");
      expect(took).toBe("took the lease");
      expect(await translating).toMatchObject({ status: "translated" });
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
  });
});
