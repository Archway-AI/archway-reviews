import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { withTenantTransaction, type Db } from "../../src/store/db.ts";
import { orderRewardStatus, unfinishedOrderReward } from "../../src/store/incentives.ts";
import { reviewsAppPool } from "../support/db.ts";
import { seedDecidedReviews, seedTable } from "../support/decided-reviews-fixture.ts";
import { createWorld, reviewInput } from "../support/world.ts";

interface Plan {
  readonly "Actual Loops": number;
  readonly "Index Name"?: string;
  readonly Plans?: Plan[];
}

function usedOrderIndex(node: Plan): boolean {
  return (
    node["Actual Loops"] > 0 &&
    (node["Index Name"] === "review_order_lookup" || !!node.Plans?.some(usedOrderIndex))
  );
}

it("takes a long native order ID without conflating another order with the same prefix", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 1);
  try {
    const { id } = await w.tenant();
    const prefix = randomBytes(8192).toString("hex");
    const submit = (orderId: string, productId: string) =>
      w.core.submitReview(
        id,
        reviewInput({ subject: { kind: "product", productId }, order: { orderId } }),
      );
    const first = await submit(prefix + "A", "p1");
    const sibling = await submit(prefix + "A", "p2");
    const other = await submit(prefix + "B", "p3");
    await w.pool.query(
      `insert into incentive_issuance
       (tenant_id,review_id,reward_type,reward_value,provider,state,issued_at,expires_at)
       values ($1,$2,'free_shipping',0,'memory','pending',$3,$3::timestamptz + interval '1 day')`,
      [id, first.reviewId, w.clock.now()],
    );
    await withTenantTransaction(pool, id, async (db) => {
      expect(await orderRewardStatus(db, id, prefix + "A", sibling.reviewId, undefined)).toBe(
        "consumed",
      );
      expect(await orderRewardStatus(db, id, prefix + "B", other.reviewId, undefined)).toBe(
        "available",
      );
    });
  } finally {
    await pool.end();
    await w.close();
  }
});

it.each([
  ["wrong column", "(tenant_id, id)"],
  ["missing predicate", "using hash (order_id)"],
  ["wrong collation", 'using hash (order_id collate "C") where order_id is not null'],
  ["unbounded key", "(tenant_id,order_id) where order_id is not null"],
] as const)("accepts the expected prebuild but refuses a %s", async (_kind, definition) => {
  const w = await createWorld();
  const db = await w.pool.connect();
  try {
    const migration = readFileSync(
      new URL("../../migrations/0066_review_order_lookup.sql", import.meta.url),
      "utf8",
    );
    await db.query("begin");
    await db.query(migration);
    await db.query("alter index review_order_lookup rename to existing_lookup");
    await db.query(`create index review_order_lookup on review ${definition}`);
    await expect(db.query(migration)).rejects.toThrow(
      "review_order_lookup is incomplete or incompatible",
    );
  } finally {
    await db.query("rollback");
    db.release();
    await w.close();
  }
});

it("looks up both present and absent order rewards using the order index under reviews_app", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 1);
  try {
    const { id } = await w.tenant();
    const now = w.clock.now();
    const table = seedTable(id);
    await seedDecidedReviews(w.pool, id, now, 10_000);
    // Two native reviews per order. Every other order has one pending claim.
    await w.pool.query(
      `update review r set order_id = 'order-' || ((s.g + 1) / 2),
          incentive = '{"kind":"coupon","disclosed":true,"offerRef":"fixture"}'
       from ${table} s where r.id = s.id and r.tenant_id = $1`,
      [id],
    );
    await w.pool.query(
      `insert into incentive_issuance
         (tenant_id, review_id, reward_type, reward_value, provider, state, issued_at, expires_at)
       select $1, id, 'free_shipping', 0, 'memory', 'pending', $2, $2::timestamptz + interval '1 day'
       from ${table} where g % 4 = 1`,
      [id, now],
    );
    await w.pool.query("analyze review");
    await w.pool.query("analyze incentive_issuance");
    const { rows } = await w.pool.query<{ id: string }>(
      `select id from ${table} where g in (9997,9998,10000) order by g`,
    );
    const [sibling, matched, missing] = rows;
    await withTenantTransaction(pool, id, async (client) => {
      const plans: Plan[] = [];
      const db = {
        async query(text: string, values: unknown[]) {
          const result = await client.query<{ "QUERY PLAN": [{ Plan: Plan }] }>(
            `explain (analyze, format json) ${text}`,
            values,
          );
          plans.push(result.rows[0]!["QUERY PLAN"][0].Plan);
          return client.query(text, values);
        },
      } as Db;
      for (const [review, order, expected] of [
        [matched!, "order-4999", sibling!.id],
        [missing!, "order-5000", null],
      ] as const) {
        expect(await orderRewardStatus(db, id, order, review.id, undefined)).toBe(
          expected ? "consumed" : "available",
        );
        expect(usedOrderIndex(plans.at(-1)!)).toBe(true);
        expect(await unfinishedOrderReward(db, id, review.id, now)).toBe(expected);
        expect(usedOrderIndex(plans.at(-1)!)).toBe(true);
      }
    });
  } finally {
    await pool.end();
    await w.close();
  }
}, 60_000);
