import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewOrderSource } from "../../src/service/review-orders.ts";
import type { SubmitReviewInput } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, installTestShop, lead, reviewInput, type World } from "../support/world.ts";

describe("private review order cohorts", () => {
  let w: World;
  let pool: pg.Pool;
  let read: ReturnType<typeof createReviewOrderSource>;
  const from = "2026-12-01T09:00:00.000Z";
  const until = "2026-12-01T09:00:01.000Z";

  beforeAll(async () => {
    w = await createWorld();
    pool = await reviewsAppPool(w.pool);
    read = createReviewOrderSource({ pool, clock: w.clock });
  });

  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  async function submit(
    tenantId: string,
    productId: string,
    rating: number,
    overrides: Partial<SubmitReviewInput> = {},
  ) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        order: { orderId: "998877665544332211", lineItemId: productId },
        source: "request_email",
        verification: {
          status: "verified_buyer",
          method: "signed_link",
          verifiedAt: w.clock.now(),
        },
        content: { body: "A useful mug.", rating },
        ...overrides,
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    return reviewId;
  }

  it("groups active, published product ratings by exact order and tenant over [from, until)", async () => {
    const { id } = await w.tenant();
    const sibling = await w.tenant();
    await installTestShop(w, id);
    await installTestShop(w, sibling.id);
    w.clock.set(from);
    const first = await submit(id, "a", 5);
    await submit(sibling.id, "a", 1);
    await submit(id, "store", 1, { subject: { kind: "store" } });
    await submit(id, "onsite", 1, { source: "onsite" });
    // A buyer's review through a texted request link is as verified as an emailed one.
    await submit(id, "texted", 4, { source: "request_sms" });
    await submit(id, "unverified", 1, {
      verification: { status: "unverified", method: "signed_link" },
    });
    await submit(id, "other", 1, {
      verification: { status: "verified_buyer", method: "order_match" },
    });
    await w.core.submitRevision(id, first, { body: "I changed my mind.", rating: 1 });
    w.clock.advance(999);
    const last = await submit(id, "b", 3);
    w.clock.advance(1);
    await submit(id, "late", 1);
    expect(await read(id, from, until)).toEqual({
      schema: "archway.review-orders.v1",
      tenantId: id,
      from,
      until,
      asOf: until,
      orders: [{ orderId: "998877665544332211", ratings: [0, 0, 1, 1, 1] }],
    });
    await w.core.eraseReview(id, first);
    expect((await read(id, from, until)).orders).toEqual([
      { orderId: "998877665544332211", ratings: [0, 0, 1, 1, 0] },
    ]);
    await w.core.eraseReview(id, last);
    expect((await read(id, from, until)).orders).toEqual([
      { orderId: "998877665544332211", ratings: [0, 0, 0, 1, 0] },
    ]);
  });

  it("excludes undated reviews and rejects unsupported hosts and unsafe order keys", async () => {
    const { id } = await w.tenant();
    await installTestShop(w, id);
    w.clock.set(from);
    const review = await submit(id, "a", 2);
    w.clock.set(until);
    const epoch = "1970-01-01T00:00:00.000Z";
    await w.pool.query("update review set submitted_at = $2 where id = $1", [review, epoch]);
    expect((await read(id, epoch, until)).orders).toEqual([]);
    await w.pool.query(
      "update review set submitted_at = $2, order_id = 'unsafe id' where id = $1",
      [review, from],
    );
    await expect(read(id, from, until)).rejects.toMatchObject({ code: "invalid_reference" });

    const shopKey = "shop.example.com";
    const commerce = await w.core.createTenant({ host: "commerce", shopKey });
    await w.pool.query(
      `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
       values ($1, 'commerce', $2, $3, $3)`,
      [commerce.id, shopKey, w.clock.now()],
    );
    await expect(read(commerce.id, from, until)).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejects missing installs, redactions and invalid ranges", async () => {
    const { id } = await w.tenant();
    w.clock.set(until);
    await expect(read(id, from, until)).rejects.toMatchObject({ code: "not_found" });
    await installTestShop(w, id);
    for (const bad of [
      from.slice(0, 10),
      from.replace(".000Z", "Z"),
      "2026-11-31T09:00:00.000Z",
      until,
    ]) {
      await expect(read(id, bad, until)).rejects.toMatchObject({ code: "invalid_command" });
    }
    await expect(read(id, from, "2026-12-01T09:00:01.001Z")).rejects.toMatchObject({
      code: "invalid_command",
    });
    await w.pool.query("update tenant set redact_requested_at=$2 where id=$1", [id, w.clock.now()]);
    await expect(read(id, from, until)).rejects.toMatchObject({ code: "not_found" });
  });

  it("returns every order at the limit and refuses partial results above it", async () => {
    const { id } = await w.tenant();
    await installTestShop(w, id);
    w.clock.set(until);
    await w.pool.query(
      `insert into review (tenant_id, subject_kind, product_id, order_id, source, collection_method,
        app_verification_status, verification_method, state, current_revision, published_revision,
        submitted_at, created_at, updated_at, published_rating)
       select $1, 'product', 'mug', g::text, 'request_email', 'post_fulfillment', 'verified_buyer',
        'signed_link', 'published', 1, 1, $2, $2, $2, 4
       from generate_series(1, 5000) g`,
      [id, from],
    );
    expect((await read(id, from, until)).orders).toHaveLength(5000);
    w.clock.set(from);
    await submit(id, "another", 5);
    w.clock.set(until);
    await expect(read(id, from, until)).rejects.toMatchObject({
      detail: { reason: "too_many_review_orders" },
    });
  });
});
