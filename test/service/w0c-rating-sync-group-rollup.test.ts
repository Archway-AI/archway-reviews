import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import {
  createRatingSyncService,
  type HostMetafieldWritePayload,
} from "../../src/service/rating-sync.ts";
import { createWorld, lead, MINUTE, reviewInput, type World } from "../support/world.ts";

const rating = (value: string) => JSON.stringify({ value, scale_min: "1.0", scale_max: "5.0" });

describe("Shopify rating sync scope: product or group rollup", () => {
  let w: World;
  let seq = 0;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function publish(tenantId: string, productId: string, stars: number) {
    seq += 1;
    w.clock.advance(MINUTE);
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: {
          title: `Title ${seq}`,
          body: `Review number ${seq} of ${productId}`,
          rating: stars,
        },
        author: {
          customerId: `cust-${seq}`,
          displayName: `Shopper ${seq}`,
          email: `s${seq}@example.com`,
        },
        order: { orderId: `order-${seq}`, lineItemId: `li-${seq}` },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${seq}`);
    return reviewId;
  }

  const closeAllJobs = (tenantId: string) =>
    w.pool.query("update outbox set done_at = $2 where tenant_id = $1 and done_at is null", [
      tenantId,
      w.clock.now(),
    ]);
  const openSyncJobs = async (tenantId: string) =>
    (
      await w.pool.query<{
        review_id: string;
        product_id: string;
        cause: string;
        payload: Record<string, unknown>;
      }>(
        `select review_id, product_id, cause, payload from outbox
         where tenant_id = $1 and kind = 'sync_rating' and done_at is null order by id`,
        [tenantId],
      )
    ).rows;
  function syncWith(ratingScope: "product" | "group_rollup" | undefined) {
    const written: HostMetafieldWritePayload[] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      ...(ratingScope ? { ratingScope } : {}),
      writeHostMetafields: async (payload) => {
        written.push(payload);
      },
    });
    return { sync, written };
  }
  async function twoOverlappingGroups(tenantId: string) {
    const groups = createProductGroupService({ pool: w.pool, clock: w.clock });
    // Both groups hold both members, so a sum over groups would count every review twice.
    for (const groupKey of ["family", "bundle-a-b"]) {
      await groups.upsertGroup(tenantId, { groupKey, scope: "sku_family", title: groupKey }, [
        { productId: "A" },
        { productId: "B" },
      ]);
    }
    return groups;
  }

  it("writes each product's own rating when the scope is not set or is `product`", async () => {
    const { id } = await w.liveTenant();
    await publish(id, "A", 5);
    await publish(id, "A", 5);
    await publish(id, "B", 1);
    await publish(id, "B", 2);
    await twoOverlappingGroups(id);
    for (const scope of [undefined, "product"] as const) {
      await w.pool.query("delete from product_rating_sync_state where tenant_id = $1", [id]);
      await w.pool.query(
        `update outbox set done_at = null where tenant_id = $1 and kind = 'sync_rating'`,
        [id],
      );
      const { sync, written } = syncWith(scope);
      await sync.drainOutbox(id);
      const byProduct = Object.fromEntries(written.map((p) => [p.productId, p]));
      expect(byProduct.A).toMatchObject({ ratingJson: rating("5.0"), ratingCount: 2 });
      expect(byProduct.B).toMatchObject({ ratingJson: rating("1.5"), ratingCount: 2 });
      expect(await openSyncJobs(id)).toEqual([]);
    }
  });

  it("writes the deduplicated rollup, fans one job out to the sibling, and the sibling does not fan back", async () => {
    const { id } = await w.liveTenant();
    await publish(id, "A", 5);
    await publish(id, "A", 5);
    await publish(id, "B", 1);
    await publish(id, "B", 2);
    await publish(id, "C", 4);
    const groups = await twoOverlappingGroups(id);
    await closeAllJobs(id);

    const triggering = await publish(id, "A", 3);
    const { sync, written } = syncWith("group_rollup");
    await sync.drainOutbox(id);

    // 5, 5, 3 from A and 1, 2 from B, each once, though both groups hold both products.
    const rollup = await groups.rollup(id, "A");
    expect(rollup).toMatchObject({ publishedCount: 5, averageRating: 3.2 });
    expect(written).toEqual([
      { tenantId: id, productId: "A", ratingJson: rating("3.2"), ratingCount: 5 },
    ]);
    const fanned = await openSyncJobs(id);
    expect(fanned).toHaveLength(1);
    expect(fanned[0]).toMatchObject({
      review_id: triggering,
      product_id: "B",
      payload: { productId: "B", reviewId: triggering, fanoutFrom: "A" },
    });

    await sync.drainOutbox(id);
    expect(written.at(-1)).toEqual({
      tenantId: id,
      productId: "B",
      ratingJson: rating("3.2"),
      ratingCount: 5,
    });
    expect(written).toHaveLength(2);
    expect(await openSyncJobs(id)).toEqual([]);

    await sync.drainOutbox(id);
    expect(written).toHaveLength(2);
  });

  it("counts a 1 star review like any other, and a product in no group reads as its own summary", async () => {
    const { id } = await w.liveTenant();
    await publish(id, "A", 1);
    await publish(id, "B", 1);
    await twoOverlappingGroups(id);
    await publish(id, "C", 4);
    await publish(id, "C", 1);
    await closeAllJobs(id);

    await publish(id, "A", 1);
    await publish(id, "C", 2);
    const { sync, written } = syncWith("group_rollup");
    await sync.drainOutbox(id);

    const byProduct = Object.fromEntries(written.map((p) => [p.productId, p]));
    expect(byProduct.A).toMatchObject({ ratingJson: rating("1.0"), ratingCount: 3 });
    // 4, 1 and 2 stars: the same as `product` scope would write.
    expect(byProduct.C).toMatchObject({ ratingJson: rating("2.3"), ratingCount: 3 });
    expect((await openSyncJobs(id)).map((j) => j.product_id)).toEqual(["B"]);
  });

  it("skips a sibling that already has an open sync job", async () => {
    const { id } = await w.liveTenant();
    await publish(id, "A", 4);
    await publish(id, "B", 2);
    await twoOverlappingGroups(id);
    await closeAllJobs(id);

    await publish(id, "A", 5);
    await publish(id, "B", 5);
    expect((await openSyncJobs(id)).map((j) => j.product_id)).toEqual(["A", "B"]);
    const { sync, written } = syncWith("group_rollup");
    await sync.drainOutbox(id);

    expect(written.map((p) => p.productId)).toEqual(["A", "B"]);
    expect(await openSyncJobs(id)).toEqual([]);
  });

  it("queues no fan-out in `product` scope", async () => {
    const { id } = await w.liveTenant();
    await publish(id, "A", 4);
    await publish(id, "B", 2);
    await twoOverlappingGroups(id);
    await closeAllJobs(id);

    await publish(id, "A", 5);
    const { sync, written } = syncWith("product");
    await sync.drainOutbox(id);
    expect(written.map((p) => p.productId)).toEqual(["A"]);
    expect(await openSyncJobs(id)).toEqual([]);
  });

  it("reads the scope from REVIEWS_RATING_SYNC_SCOPE and defaults to `product`", () => {
    const base = {
      DATABASE_URL: "postgresql://localhost/reviews",
      APP_BASE_URL: "https://reviews.example.org",
      KEYRING_JSON: JSON.stringify({ primary: Buffer.alloc(32, 7).toString("base64") }),
      KEYRING_PRIMARY_KEY_ID: "primary",
      CHECKOUT_SIGNING_SECRET: Buffer.alloc(32, 8).toString("base64"),
      SENDER_HMAC_SECRET: Buffer.alloc(32, 9).toString("base64"),
    };
    expect(parseRuntimeConfig(base).ratingSyncScope).toBe("product");
    expect(
      parseRuntimeConfig({ ...base, REVIEWS_RATING_SYNC_SCOPE: "group_rollup" }).ratingSyncScope,
    ).toBe("group_rollup");
    expect(() => parseRuntimeConfig({ ...base, REVIEWS_RATING_SYNC_SCOPE: "everything" })).toThrow(
      /REVIEWS_RATING_SYNC_SCOPE/,
    );
  });
});
