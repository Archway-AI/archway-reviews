// Every writer that meets shop/redact locks the tenant row before any review row. An erasure that
// took the review first and then waited on the tenant would deadlock against a redaction that
// holds the tenant and then reaches that review.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorld, reviewInput, type World } from "../support/world.ts";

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

describe("erasure lock order", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function reviewOn(tenantId: string, orderId: string): Promise<string> {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ order: { orderId, lineItemId: "li-1" } }),
    );
    return reviewId;
  }

  const stateOf = async (reviewId: string) =>
    (await w.pool.query<{ state: string }>("select state from review where id = $1", [reviewId]))
      .rows[0]?.state;

  /**
   * Holds the tenant row as shop/redact does, starts `erase`, and once it waits, takes the review
   * row without waiting. That only succeeds when the erasure is queued on the tenant row.
   */
  async function holdTenantThenTakeReview(
    tenantId: string,
    reviewId: string,
    erase: () => Promise<unknown>,
  ): Promise<void> {
    const holder = await w.pool.connect();
    let erasing: Promise<unknown> | undefined;
    try {
      await holder.query("begin");
      await holder.query("select 1 from tenant where id = $1 for update", [tenantId]);
      erasing = erase();
      await waitForLockWaiter(w.pool);
      await holder.query(
        "select 1 from review where tenant_id = $1 and id = $2 for update nowait",
        [tenantId, reviewId],
      );
      await holder.query("commit");
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    await erasing;
  }

  it("eraseReview waits on the tenant row before it locks the review", async () => {
    const { id } = await w.tenant();
    const reviewId = await reviewOn(id, "o-1");
    await holdTenantThenTakeReview(id, reviewId, () => w.core.eraseReview(id, reviewId));
    expect(await stateOf(reviewId)).toBe("erased");
  });

  it("a batch erasure (eraseUnlessErased) waits on the tenant row before it locks the review", async () => {
    const { id } = await w.tenant();
    const reviewId = await reviewOn(id, "o-1");
    await holdTenantThenTakeReview(id, reviewId, () => w.core.eraseReviewsForOrders(id, ["o-1"]));
    expect(await stateOf(reviewId)).toBe("erased");
  });

  it("a shop/redact erasure checks its cycle on the tenant row before it locks the review", async () => {
    const { id } = await w.tenant();
    const first = await reviewOn(id, "o-1");
    const second = await reviewOn(id, "o-2");
    const [earlier, later] = [first, second].toSorted();
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
    expect(await w.core.requestTenantRedaction(id)).toBe(true);

    const holder = await w.pool.connect();
    let took: Promise<unknown> | undefined;
    try {
      await w.core.processTenantRedaction(id, {
        onReviewErased: async (reviewId) => {
          // After the first erasure, hold the tenant row before the next one starts.
          if (reviewId !== earlier || took) return;
          await holder.query("begin");
          await holder.query("select 1 from tenant where id = $1 for update", [id]);
          took = (async () => {
            try {
              await waitForLockWaiter(w.pool);
              await holder.query(
                "select 1 from review where tenant_id = $1 and id = $2 for update nowait",
                [id, later],
              );
              await holder.query("commit");
            } finally {
              await holder.query("rollback").catch(() => {});
            }
          })().then(
            () => "took the review",
            (error: unknown) => error,
          );
        },
      });
      expect(await took).toBe("took the review");
    } finally {
      holder.release();
    }
    expect(await stateOf(later!)).toBe("erased");
  });
});
