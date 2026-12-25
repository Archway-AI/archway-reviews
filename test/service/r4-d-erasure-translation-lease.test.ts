// R4 group D: erasing one review drops its translation leases, not only its cached translations.
// The lease table has no foreign key to the review, so nothing cascades.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, reviewInput, type World } from "../support/world.ts";

describe("single-review erasure and review_translation_lease", () => {
  let w: World;
  let appPool: pg.Pool;
  // The RLS-bound app role, as production runs: a delete that RLS hid would leave the lease.
  let core: ReviewCore;
  beforeAll(async () => {
    w = await createWorld();
    appPool = await reviewsAppPool(w.pool);
    core = createReviewCore({
      pool: appPool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
  });
  afterAll(async () => {
    await appPool.end();
    await w.close();
  });

  async function review(tenantId: string, orderId: string): Promise<string> {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ order: { orderId, lineItemId: "li-1" } }),
    );
    return reviewId;
  }

  /** A lease held by a worker that is still calling the model. */
  async function lease(tenantId: string, reviewId: string): Promise<void> {
    await w.pool.query(
      `insert into review_translation_lease
         (tenant_id, review_id, revision_n, target_lang, owner_token, expires_at)
       values ($1, $2, 1, 'fr', gen_random_uuid(), now() + interval '1 hour')`,
      [tenantId, reviewId],
    );
  }

  async function leasedReviews(tenantId: string): Promise<string[]> {
    const { rows } = await w.pool.query<{ reviewId: string }>(
      `select review_id as "reviewId" from review_translation_lease where tenant_id = $1
       order by review_id`,
      [tenantId],
    );
    return rows.map((row) => row.reviewId);
  }

  it("eraseReview drops the review's leases and keeps other reviews' leases", async () => {
    const { id } = await w.tenant();
    const erased = await review(id, "o-1");
    const kept = await review(id, "o-2");
    await lease(id, erased);
    await lease(id, kept);

    await core.eraseReview(id, erased);

    expect(await leasedReviews(id)).toEqual([kept]);
  });

  it("finalizeErasure drops a lease claimed after the erase", async () => {
    const { id } = await w.tenant();
    const erased = await review(id, "o-1");
    const kept = await review(id, "o-2");
    await core.eraseReview(id, erased);
    await lease(id, erased);
    await lease(id, kept);

    await core.finalizeErasure(id, erased);

    expect(await leasedReviews(id)).toEqual([kept]);
  });

  // What a process without the explicit delete writes: the state or the tombstone, nothing else.
  const ERASE = "update review set state = 'erased', erased_at = now() where id = $1";
  const SCRUB = `update review set author_customer_id = null, author_display_name = null,
    author_email_hmac = null, author_email_key_id = null, order_id = null, line_item_id = null,
    variant_id = null, scrubbed_at = now() where id = $1`;

  it("the trigger drops the leases when an older release erases the review with SQL alone", async () => {
    const { id } = await w.tenant();
    const erased = await review(id, "o-1");
    const kept = await review(id, "o-2");
    await lease(id, erased);
    await lease(id, kept);

    await w.pool.query(ERASE, [erased]);

    expect(await leasedReviews(id)).toEqual([kept]);
  });

  it("the trigger drops a lease claimed after the erase when an older release scrubs the review", async () => {
    const { id } = await w.tenant();
    const erased = await review(id, "o-1");
    const kept = await review(id, "o-2");
    await w.pool.query(ERASE, [erased]);
    await lease(id, erased);
    await lease(id, kept);

    await w.pool.query(SCRUB, [erased]);

    expect(await leasedReviews(id)).toEqual([kept]);
  });
});
