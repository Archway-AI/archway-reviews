import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  DEFAULT_PUBLISH_POLICY,
  type PublishPolicyConfig,
  type PublishPolicyOptions,
} from "../../src/domain/policy.ts";
import { createReviewCore, type ReviewCore } from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { insertSanitizedMedia } from "../../src/store/requests.ts";
import { createTestDb, type TestDb } from "../support/db.ts";
import { lead, reviewInput, TestClock } from "../support/world.ts";

describe("auto_publish_verified_only and auto_publish_clean_media (rating-blind)", () => {
  let db: TestDb;
  let core: ReviewCore;
  const clock = new TestClock();
  let shop = 0;
  let n = 0;

  beforeAll(async () => {
    db = await createTestDb();
    core = createReviewCore({
      pool: db.pool,
      clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
  });
  afterAll(() => db.drop());

  async function tenant(policy: Partial<PublishPolicyConfig & PublishPolicyOptions>) {
    const t = await core.createTenant({
      host: "shopify",
      shopKey: `verified-${(shop += 1)}.myshopify.com`,
    });
    await core.publishPolicy(t.id, { ...DEFAULT_PUBLISH_POLICY, ...policy }, lead);
    return t.id;
  }

  async function submit(tenantId: string, rating: number, verified: boolean) {
    n += 1;
    return core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: `prod-${n}` },
        content: { title: "Mug", body: `Keeps my tea warm for an hour, copy ${n}.`, rating },
        author: { customerId: `cust-${n}`, displayName: "Sam" },
        order: { orderId: `order-${n}`, lineItemId: `li-${n}` },
        ...(verified ? { verification: { status: "verified_buyer", method: "signed_link" } } : {}),
      }),
    );
  }

  async function stateOf(reviewId: string) {
    const { rows } = await db.pool.query<{ state: string }>(
      "select state::text from review where id = $1",
      [reviewId],
    );
    return rows[0]!.state;
  }

  it("publishes clean verified reviews and holds unverified ones, whatever the rating", async () => {
    const tenantId = await tenant({ auto_publish_verified_only: true });
    for (const rating of [1, 5]) {
      expect(await stateOf((await submit(tenantId, rating, true)).reviewId)).toBe("published");
      expect(await stateOf((await submit(tenantId, rating, false)).reviewId)).toBe("pending");
    }
  });

  it("still holds a flagged verified review", async () => {
    const tenantId = await tenant({ auto_publish_verified_only: true });
    n += 1;
    const { reviewId } = await core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: `prod-${n}` },
        content: { title: "Mug", body: "Write me: buyer@example.com", rating: 5 },
        author: { customerId: `cust-${n}`, displayName: "Sam" },
        order: { orderId: `order-${n}`, lineItemId: `li-${n}` },
        verification: { status: "verified_buyer", method: "signed_link" },
      }),
    );
    expect(await stateOf(reviewId)).toBe("pending");
  });

  it("narrows auto_publish_clean when both are on", async () => {
    const tenantId = await tenant({ auto_publish_clean: true, auto_publish_verified_only: true });
    expect(await stateOf((await submit(tenantId, 3, false)).reviewId)).toBe("pending");
    expect(await stateOf((await submit(tenantId, 3, true)).reviewId)).toBe("published");
  });

  async function mediaStatuses(tenantId: string, reviewId: string) {
    const { rows } = await db.pool.query<{ status: string }>(
      "select status::text from review_media where tenant_id = $1 and review_id = $2",
      [tenantId, reviewId],
    );
    return rows.map((row) => row.status);
  }

  async function attachMedia(tenantId: string, reviewId: string) {
    await withTenantTransaction(db.pool, tenantId, (tx) =>
      insertSanitizedMedia(tx, {
        tenantId,
        reviewId,
        storageKey: `media/${reviewId}.png`,
        mimeType: "image/png",
        byteLength: 1,
        sha256: "b".repeat(64),
        width: 1,
        height: 1,
        now: clock.now(),
      }),
    );
  }

  it("publishes waiting clean media with the auto-published edit when auto_publish_clean_media is on", async () => {
    const tenantId = await tenant({ auto_publish_clean: true, auto_publish_clean_media: true });
    const { reviewId } = await submit(tenantId, 2, true);
    await attachMedia(tenantId, reviewId);
    await core.submitRevision(tenantId, reviewId, { body: "Still great.", rating: 2 });
    expect(await mediaStatuses(tenantId, reviewId)).toEqual(["published"]);
  });

  it("leaves media pending by default", async () => {
    const tenantId = await tenant({ auto_publish_clean: true });
    const { reviewId } = await submit(tenantId, 2, true);
    await attachMedia(tenantId, reviewId);
    await core.submitRevision(tenantId, reviewId, { body: "Still great.", rating: 2 });
    expect(await mediaStatuses(tenantId, reviewId)).toEqual(["pending"]);
  });

  it("does not publish media when the review is held", async () => {
    const tenantId = await tenant({
      auto_publish_verified_only: true,
      auto_publish_clean_media: true,
    });
    const { reviewId } = await submit(tenantId, 5, false);
    await attachMedia(tenantId, reviewId);
    await core.submitRevision(tenantId, reviewId, { body: "Still great.", rating: 5 });
    expect(await stateOf(reviewId)).toBe("pending");
    expect(await mediaStatuses(tenantId, reviewId)).toEqual(["pending"]);
  });
});
