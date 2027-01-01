import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { metafieldSyncCounts } from "../../src/store/setup-status.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("rating sync: profile switch, failure visibility and coverage counts", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function publishedReview(tenantId: string, productId: string) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId },
        content: { body: "A fine mug", rating: 4 },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${productId}`);
    return reviewId;
  }

  /** Switches sync through `applyProfile`, the path that queues the reviewed products. */
  async function setSync(tenantId: string, metafieldSyncEnabled: boolean) {
    const profile = (await w.core.exportProfile(tenantId)).profile;
    const proposal = { ...profile, widgets: { ...profile.widgets, metafieldSyncEnabled } };
    const result = await w.core.applyProfile(
      tenantId,
      proposal,
      await w.core.planProfile(tenantId, proposal),
      lead,
    );
    return result.ratingSyncQueued ?? 0;
  }

  const counts = (tenantId: string) =>
    withTenantTransaction(w.pool, tenantId, (db) => metafieldSyncCounts(db, tenantId));
  const openJobs = async (tenantId: string) =>
    (await w.core.outbox(tenantId, { open: true })).filter((j) => j.kind === "sync_rating");

  it("queues no rating job while metafield sync is off and queues the reviewed product when it is turned on", async () => {
    const t = await w.liveTenant();
    const setSyncEnabled = (metafieldSyncEnabled: boolean) => setSync(t.id, metafieldSyncEnabled);
    const publish = async (rating: number, tag: string) => {
      const { reviewId } = await w.core.submitReview(
        t.id,
        reviewInput({
          subject: { kind: "product", productId: "p-cycle" },
          author: { customerId: `c-${tag}`, displayName: tag, email: `${tag}@example.com` },
          order: { orderId: `o-${tag}`, lineItemId: `li-${tag}` },
          content: { body: "A fine mug", rating },
        }),
      );
      await w.decide(t.id, reviewId, { action: "publish" }, lead, `pub-${tag}`);
    };
    const hostValues: (string | null)[] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeHostMetafields: async (payload) => {
        hostValues.push(payload.ratingJson && JSON.parse(payload.ratingJson).value);
      },
      writeWidgetMetafield: async () => {},
    });

    await publish(5, "five");
    await sync.drainOutbox(t.id);
    expect(hostValues).toEqual(["5.0"]);
    expect(await counts(t.id)).toMatchObject({ syncedProducts: 1, pendingProducts: 0 });

    await setSyncEnabled(false);
    await publish(1, "one");
    await sync.drainOutbox(t.id);
    expect(hostValues).toEqual(["5.0"]);
    // Migration mode queues nothing, so the new review leaves no open job.
    expect(await openJobs(t.id)).toEqual([]);

    // Turning sync on through a profile apply queues the reviewed product again.
    expect(await setSyncEnabled(true)).toBe(1);
    expect((await openJobs(t.id)).map((job) => job.productId)).toEqual(["p-cycle"]);
    await sync.drainOutbox(t.id);
    expect(hostValues).toEqual(["5.0", "3.0"]);
    expect(await openJobs(t.id)).toEqual([]);
    expect(await counts(t.id)).toMatchObject({ syncedProducts: 1, pendingProducts: 0 });
  });

  it("sends nothing and keeps the job open when sync is switched off during the host wait", async () => {
    // Live store: the job is queued while sync is on, then sync is switched off mid-drain.
    const t = await w.liveTenant();
    await publishedReview(t.id, "p-wait");
    const setSyncEnabled = (metafieldSyncEnabled: boolean) => setSync(t.id, metafieldSyncEnabled);
    const sent: string[] = [];
    let disableDuringWait = true;
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      // Like the host adapter: waits, then asks `confirmSend` right before it sends.
      writeHostMetafields: async (payload, options) => {
        if (disableDuringWait) await setSyncEnabled(false);
        if (options?.confirmSend && !(await options.confirmSend())) return false;
        sent.push(payload.productId);
      },
      writeWidgetMetafield: async () => {},
    });

    await sync.drainOutbox(t.id);
    expect(sent).toEqual([]);
    expect((await openJobs(t.id)).map((job) => job.productId)).toContain("p-wait");
    expect(await counts(t.id)).toMatchObject({ syncedProducts: 0, pendingProducts: 1 });

    disableDuringWait = false;
    await setSyncEnabled(true);
    await sync.drainOutbox(t.id);
    expect(sent).toEqual(["p-wait"]);
    expect(await openJobs(t.id)).toEqual([]);
    expect(await counts(t.id)).toMatchObject({ syncedProducts: 1, pendingProducts: 0 });
  });

  it("still writes when the switch is on (live store)", async () => {
    const t = await w.liveTenant();
    await publishedReview(t.id, "p-on");
    const writes: string[] = [];
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeHostMetafields: async (payload) => {
        writes.push(payload.productId);
      },
      writeWidgetMetafield: async () => {},
    });
    await sync.drainOutbox(t.id);
    expect(writes).toEqual(["p-on"]);
    expect(await counts(t.id)).toMatchObject({ syncedProducts: 1, pendingProducts: 0 });
  });

  it("persists a failed attempt so setup status reports the failed product", async () => {
    const t = await w.liveTenant();
    await publishedReview(t.id, "p-fail");
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeHostMetafields: async () => {
        throw new Error("host down");
      },
    });
    await expect(sync.drainOutbox(t.id)).rejects.toThrow("host down");
    expect(await counts(t.id)).toMatchObject({ failedProducts: 1, pendingProducts: 0 });
    const job = (await openJobs(t.id))[0];
    expect(job).toBeDefined();
  });

  it("counts each product once: failed over pending over synced", async () => {
    const t = await w.tenant();
    const now = w.clock.now();
    await w.pool.query(
      `insert into product_rating_sync_state (tenant_id, product_id, synced_value, synced_at)
       values ($1, 'p-synced', null, $2), ($1, 'p-resync', null, $2), ($1, 'p-failed', null, $2)`,
      [t.id, now],
    );
    const reviewId = await publishedReview(t.id, "p-seed");
    await w.pool.query(
      `delete from outbox where tenant_id = $1 and kind in ('sync_rating', 'rewrite_widget_metafield')`,
      [t.id],
    );
    await w.pool.query(
      `insert into outbox (tenant_id, review_id, kind, product_id, cause, payload, created_at, attempts)
       values ($1, $2, 'sync_rating', 'p-resync', 'publish', '{}', $3, 0),
              ($1, $2, 'rewrite_widget_metafield', 'p-resync', 'publish', '{}', $3, 0),
              ($1, $2, 'sync_rating', 'p-failed', 'publish', '{}', $3, 2),
              ($1, $2, 'sync_rating', 'p-failed', 'publish', '{}', $3, 0),
              ($1, $2, 'sync_rating', 'p-new', 'publish', '{}', $3, 0)`,
      [t.id, reviewId, now],
    );
    expect(await counts(t.id)).toMatchObject({
      syncedProducts: 1,
      pendingProducts: 2,
      failedProducts: 1,
    });
  });
});
