import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_REVIEWS_PROFILE } from "../../src/domain/reviews-profile.ts";
import {
  createRatingSyncService,
  type HostMetafieldWritePayload,
} from "../../src/service/rating-sync.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { openJobsForReview } from "../../src/store/outbox.ts";
import { insertProfileRevision } from "../../src/store/profiles.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const PRODUCT = "p-r7";

const hostValue = (payload: HostMetafieldWritePayload | undefined) =>
  payload?.ratingJson ? (JSON.parse(payload.ratingJson) as { value: string }).value : null;

describe("erasure finalization while metafield sync is off", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const setSyncEnabled = (tenantId: string, metafieldSyncEnabled: boolean) =>
    withTenantTransaction(w.pool, tenantId, (db) =>
      insertProfileRevision(db, {
        tenantId,
        profile: {
          ...DEFAULT_REVIEWS_PROFILE,
          widgets: { ...DEFAULT_REVIEWS_PROFILE.widgets, metafieldSyncEnabled },
        },
        approvedById: "o-1",
        approvedByRole: "owner",
        now: w.clock.now(),
      }),
    );

  let n = 0;
  async function publishedWithMedia(tenantId: string, rating: number): Promise<string> {
    n += 1;
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: { kind: "product", productId: PRODUCT },
        content: { title: `Title ${n}`, body: `Mug story ${n}`, rating },
        author: { customerId: `c-r7-${n}`, displayName: `Name ${n}`, email: `r7-${n}@example.com` },
        order: { orderId: `o-r7-${n}`, lineItemId: `li-r7-${n}` },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-r7-${n}`);
    await w.pool.query(
      "insert into review_media (tenant_id, review_id, kind, storage_key) values ($1, $2, 'image', $3)",
      [tenantId, reviewId, `media-r7-${n}`],
    );
    return reviewId;
  }

  function syncService() {
    const host: HostMetafieldWritePayload[] = [];
    const widgets: string[] = [];
    const purged: string[] = [];
    const revalidated: string[] = [];
    const state = { hostDown: false };
    const sync = createRatingSyncService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      writeHostMetafields: async (payload) => {
        if (state.hostDown) throw new Error("host down");
        host.push(payload);
      },
      writeWidgetMetafield: async ({ productId }) => {
        widgets.push(productId);
      },
      purgeCdn: async (keys) => {
        purged.push(...keys);
      },
      revalidateStorefront: async (tags) => {
        revalidated.push(...tags);
      },
    });
    return { sync, host, widgets, purged, revalidated, state };
  }

  const openJobs = async (tenantId: string) =>
    (await w.core.outbox(tenantId, { open: true })).map((job) => ({
      kind: job.kind,
      reviewId: job.reviewId,
    }));

  async function scrubState(reviewId: string) {
    const { rows } = await w.pool.query(
      `select r.scrubbed_at is not null as scrubbed, v.title, v.body, v.rating,
         (select count(*)::int from review_media m where m.review_id = r.id) as media
       from review r join review_revision v on v.review_id = r.id
       where r.id = $1`,
      [reviewId],
    );
    return rows;
  }
  const SCRUBBED = [{ scrubbed: true, title: null, body: null, rating: null, media: 0 }];

  it("queues no sync_rating job while sync is off, finalizes after the other removal jobs drain, and syncs the post-erasure rating once sync is turned on", async () => {
    const t = await w.liveTenant();
    const { sync, host, widgets, purged, revalidated } = syncService();
    const kept = await publishedWithMedia(t.id, 5);
    const direct = await publishedWithMedia(t.id, 1);
    const swept = await publishedWithMedia(t.id, 3);
    await sync.drainOutbox(t.id);
    expect(host.map(hostValue)).toEqual(["3.0"]);

    await setSyncEnabled(t.id, false);
    await w.core.eraseReview(t.id, direct);
    await w.core.eraseReview(t.id, swept);
    await expect(w.core.finalizeErasure(t.id, direct)).rejects.toMatchObject({
      code: "erasure_jobs_pending",
    });
    expect(await w.core.finalizePendingErasures(t.id)).toEqual([]);

    widgets.length = 0;
    purged.length = 0;
    revalidated.length = 0;
    await sync.drainOutbox(t.id);
    expect(host).toHaveLength(1);
    expect(widgets).toContain(PRODUCT);
    expect(purged).toEqual(expect.arrayContaining([`review:${direct}`, `review:${swept}`]));
    expect(revalidated.length).toBeGreaterThan(0);
    // Migration mode queued no sync_rating job, so nothing is left to block finalization.
    expect(await openJobs(t.id)).toEqual([]);

    await w.core.finalizeErasure(t.id, direct);
    expect(await w.core.finalizePendingErasures(t.id)).toEqual([swept]);
    expect(await scrubState(direct)).toEqual(SCRUBBED);
    expect(await scrubState(swept)).toEqual(SCRUBBED);
    expect(await scrubState(kept)).toEqual([
      { scrubbed: false, title: "Title 1", body: "Mug story 1", rating: 5, media: 1 },
    ]);
    expect(host).toHaveLength(1);

    // Turning sync on through a profile apply queues the product that still has a published review.
    const profile = (await w.core.exportProfile(t.id)).profile;
    const proposal = { ...profile, widgets: { ...profile.widgets, metafieldSyncEnabled: true } };
    const applied = await w.core.applyProfile(
      t.id,
      proposal,
      await w.core.planProfile(t.id, proposal),
      lead,
    );
    expect(applied.ratingSyncQueued).toBe(1);
    await sync.drainOutbox(t.id);
    expect(host).toHaveLength(2);
    expect(host[1]).toMatchObject({ productId: PRODUCT, ratingCount: 1 });
    expect(hostValue(host[1])).toBe("5.0");
    expect(await openJobs(t.id)).toEqual([]);
  });

  it("holds finalization for an open sync_rating job while sync is on, until a drain writes it", async () => {
    const t = await w.liveTenant();
    const { sync, host, state } = syncService();
    const id = await publishedWithMedia(t.id, 4);
    await sync.drainOutbox(t.id);

    state.hostDown = true;
    await w.core.eraseReview(t.id, id);
    await expect(sync.drainOutbox(t.id)).rejects.toThrow("host down");
    expect(await openJobs(t.id)).toEqual([{ kind: "sync_rating", reviewId: id }]);
    await expect(w.core.finalizeErasure(t.id, id)).rejects.toMatchObject({
      code: "erasure_jobs_pending",
    });
    expect(await w.core.finalizePendingErasures(t.id)).toEqual([]);
    expect((await scrubState(id))[0]).toMatchObject({ scrubbed: false, media: 1 });

    state.hostDown = false;
    await sync.drainOutbox(t.id);
    expect(host.at(-1)).toMatchObject({ productId: PRODUCT, ratingJson: null, ratingCount: 0 });
    expect(await openJobs(t.id)).toEqual([]);
    await w.core.finalizeErasure(t.id, id);
    expect(await scrubState(id)).toEqual(SCRUBBED);
  });

  it("reads the latest sync setting with the open jobs, so enabling sync blocks on a deferred sync_rating job", async () => {
    const t = await w.liveTenant();
    const { sync } = syncService();
    const direct = await publishedWithMedia(t.id, 4);
    const swept = await publishedWithMedia(t.id, 2);
    await sync.drainOutbox(t.id);
    // The erase jobs are queued while sync is on, then sync is switched off: the drainer holds them.
    await w.core.eraseReview(t.id, direct);
    await w.core.eraseReview(t.id, swept);
    await setSyncEnabled(t.id, false);
    await sync.drainOutbox(t.id);
    expect((await openJobs(t.id)).map((job) => job.kind)).toEqual(["sync_rating", "sync_rating"]);

    await setSyncEnabled(t.id, true);
    await expect(w.core.finalizeErasure(t.id, direct)).rejects.toMatchObject({
      code: "erasure_jobs_pending",
    });
    expect(await w.core.finalizePendingErasures(t.id)).toEqual([]);

    await setSyncEnabled(t.id, false);
    await w.core.finalizeErasure(t.id, direct);
    expect(await w.core.finalizePendingErasures(t.id)).toEqual([swept]);
    expect(await scrubState(direct)).toEqual(SCRUBBED);
    expect(await scrubState(swept)).toEqual(SCRUBBED);
  });

  it("counts blocking jobs and the sync setting in one statement", async () => {
    const t = await w.liveTenant();
    const { sync } = syncService();
    const id = await publishedWithMedia(t.id, 3);
    await sync.drainOutbox(t.id);
    await w.core.eraseReview(t.id, id);
    await setSyncEnabled(t.id, false);
    await sync.drainOutbox(t.id);

    const statements: string[] = [];
    const count = (enabled: boolean) =>
      withTenantTransaction(w.pool, t.id, async (db) => {
        await insertProfileRevision(db, {
          tenantId: t.id,
          profile: {
            ...DEFAULT_REVIEWS_PROFILE,
            widgets: { ...DEFAULT_REVIEWS_PROFILE.widgets, metafieldSyncEnabled: enabled },
          },
          approvedById: "o-1",
          approvedByRole: "owner",
          now: w.clock.now(),
        });
        return openJobsForReview(
          {
            query: (text: string, values?: unknown[]) => {
              statements.push(text);
              return db.query(text, values);
            },
          } as Parameters<typeof openJobsForReview>[0],
          t.id,
          id,
        );
      });
    expect(await count(true)).toBe(1);
    expect(await count(false)).toBe(0);
    expect(statements).toHaveLength(2);
    for (const text of statements) {
      expect(text).toMatch(/from outbox/);
      expect(text).toMatch(/from tenant_profile_revision/);
    }
  });

  it("closes a deferred sync_rating job when the uninstalled shop is redacted", async () => {
    const t = await w.liveTenant();
    const { sync, host } = syncService();
    const id = await publishedWithMedia(t.id, 2);
    await sync.drainOutbox(t.id);
    await w.core.eraseReview(t.id, id);
    await setSyncEnabled(t.id, false);
    await sync.drainOutbox(t.id);
    expect(await openJobs(t.id)).toEqual([{ kind: "sync_rating", reviewId: id }]);

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      t.id,
      w.clock.now(),
    ]);
    expect(await w.core.requestTenantRedaction(t.id)).toBe(true);
    expect(await w.core.processTenantRedaction(t.id)).toMatchObject({
      completed: true,
      remainingReviews: 0,
      remainingCacheJobs: 0,
    });
    expect(await openJobs(t.id)).toEqual([]);
    expect(await scrubState(id)).toEqual(SCRUBBED);
    expect(host).toHaveLength(1);
  });
});
