import { expect, it } from "vitest";
import { readAnalytics } from "../../src/store/analytics.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld } from "../support/world.ts";

it("counts a published review that came from an SMS request", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 1);
  try {
    const { id } = await w.tenant();
    const now = w.clock.now();
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at, delivered_at, submitted_at, scheduled_at)
       select $1::uuid, o, 'first'::request_step, 'submitted'::request_state, $2::timestamptz, $2, $2::timestamptz, $2
       from unnest(array['1', '2']) o`,
      [id, now],
    );
    for (const [order, source] of [
      ["1", "request_email"],
      ["2", "request_sms"],
    ]) {
      await w.pool.query(
        `insert into review (tenant_id, order_id, product_id, subject_kind, source, collection_method,
           app_verification_status, verification_method, verified_at, state, published_rating,
           current_revision, published_revision, submitted_at, published_at, created_at, updated_at)
         values ($1, $3, 'mug', 'product', $4, 'post_fulfillment', 'verified_buyer', 'signed_link',
           $2, 'published', 4, 1, 1, $2, $2, $2, $2)`,
        [id, now, order, source],
      );
    }
    const result = await withRepeatableReadTenantTransaction(pool, id, (db) =>
      readAnalytics(db, id, "30d", now),
    );
    expect(result.requestCohort?.published).toBe(2);
    expect(result.requestCohort?.products).toEqual([
      { productId: "mug", submitted: 2, published: 2 },
    ]);
  } finally {
    await pool.end();
    await w.close();
  }
}, 120000);
