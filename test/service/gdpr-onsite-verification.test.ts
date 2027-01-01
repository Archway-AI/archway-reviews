import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { createWorld, DAY, reviewInput, type World } from "../support/world.ts";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

async function submit(tenantId: string, productId: string): Promise<string> {
  const { reviewId } = await w.core.submitReview(
    tenantId,
    reviewInput({ subject: { kind: "product", productId } }),
  );
  return reviewId;
}

async function issue(tenantId: string, reviewId: string, expiresAt: Date): Promise<string> {
  const id = randomUUID();
  await w.pool.query(
    `insert into review_onsite_verification (id, tenant_id, review_id, token_hash, email_hmac, expires_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [id, tenantId, reviewId, randomBytes(32), randomBytes(32), expiresAt],
  );
  return id;
}

async function remaining(tenantId: string): Promise<string[]> {
  const { rows } = await w.pool.query<{ id: string }>(
    "select id from review_onsite_verification where tenant_id = $1 order by id",
    [tenantId],
  );
  return rows.map((row) => row.id);
}

const inDays = (n: number) => new Date(w.clock.now().getTime() + n * DAY);

describe("on-site verification tokens", () => {
  it("are deleted with the review they verify, in the erasure itself", async () => {
    const tenant = await w.tenant();
    const kept = await submit(tenant.id, "p-kept");
    const erased = await submit(tenant.id, "p-erased");
    const keptToken = await issue(tenant.id, kept, inDays(7));
    await issue(tenant.id, erased, inDays(7));
    await issue(tenant.id, erased, inDays(-1));

    await w.core.eraseReview(tenant.id, erased);

    expect(await remaining(tenant.id)).toEqual([keptToken]);
  });

  it("prune deletes only expired tokens, at most `limit` per call", async () => {
    const tenant = await w.tenant();
    const other = await w.tenant();
    const reviewId = await submit(tenant.id, "p-1");
    const otherReview = await submit(other.id, "p-1");
    const live = await issue(tenant.id, reviewId, inDays(1));
    for (let i = 1; i <= 3; i++) await issue(tenant.id, reviewId, inDays(-i));
    const otherExpired = await issue(other.id, otherReview, inDays(-1));

    expect(await w.core.pruneExpiredOnsiteVerifications(tenant.id, 2)).toBe(2);
    expect(await remaining(tenant.id)).toHaveLength(2);
    expect(await w.core.pruneExpiredOnsiteVerifications(tenant.id, 2)).toBe(1);
    expect(await remaining(tenant.id)).toEqual([live]);
    expect(await w.core.pruneExpiredOnsiteVerifications(tenant.id, 2)).toBe(0);
    expect(await remaining(other.id)).toEqual([otherExpired]);
  });

  it("the worker tick prunes expired tokens for each tenant", async () => {
    const tenant = await w.tenant();
    const reviewId = await submit(tenant.id, "p-1");
    const live = await issue(tenant.id, reviewId, inDays(1));
    await issue(tenant.id, reviewId, inDays(-1));

    const tick = await createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
      requests: null,
    }).runTick();

    expect(tick.errors).toBe(0);
    expect(await remaining(tenant.id)).toEqual([live]);
  });
});
