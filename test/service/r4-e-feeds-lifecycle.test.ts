// An uninstalled or redacting shop gets no feed token and no feed write. A feed token that was
// valid when the request began can be outlived by the shop: the check runs on the tenant row inside
// the feed's own transaction, not on the earlier token lookup.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GetEntitlements } from "../../src/domain/billing.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

describe("feeds on an inactive shop", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  const uninstall = (tenantId: string) =>
    w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [tenantId, w.clock.now()]);
  const requestRedaction = async (tenantId: string) => {
    await uninstall(tenantId);
    expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
  };
  const tokenCount = async (tenantId: string) =>
    (
      await w.pool.query<{ n: number }>(
        "select count(*)::int as n from feed_token where tenant_id = $1",
        [tenantId],
      )
    ).rows[0]!.n;

  async function shopWithPublishedReview() {
    const { id } = await w.tenant();
    const { reviewId } = await w.core.submitReview(id, reviewInput());
    await w.decide(id, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    const feedState = async () =>
      (
        await w.pool.query<{ state: string }>(
          "select state from feed_entry where tenant_id = $1 and review_id = $2",
          [id, reviewId],
        )
      ).rows[0]?.state;
    expect(await feedState()).toBe("not_sent");
    return { id, feedState };
  }

  /** Entitlements whose lookup ends the shop, as an uninstall that lands after the token check. */
  const uninstallDuringEntitlements =
    (tenantId: string): GetEntitlements =>
    async () => {
      await uninstall(tenantId);
      return {
        active: true,
        capabilities: { syndicationChannels: ["google_v2_4", "meta_commerce"] },
      } as never;
    };

  describe.each([
    ["uninstalled", uninstall],
    ["redacting", requestRedaction],
  ])("a shop that is %s", (_, end) => {
    it("issues no Google feed token", async () => {
      const { id } = await w.tenant();
      const google = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
      await end(id);

      await expect(google.rotateToken(id)).rejects.toMatchObject({
        code: "illegal_transition",
        detail: { reason: "tenant_inactive" },
      });
      expect(await tokenCount(id)).toBe(0);
    });

    it("issues no syndication feed token", async () => {
      const { id } = await w.tenant();
      const feeds = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
      await end(id);

      await expect(feeds.rotateChannelToken(id, "meta_commerce")).rejects.toMatchObject({
        code: "illegal_transition",
        detail: { reason: "tenant_inactive" },
      });
      expect(await tokenCount(id)).toBe(0);
    });
  });

  it("does not retire the live token when a rotation is refused", async () => {
    const { id } = await w.tenant();
    const feeds = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    await feeds.rotateChannelToken(id, "meta_commerce");
    await uninstall(id);

    await expect(feeds.rotateChannelToken(id, "meta_commerce")).rejects.toMatchObject({
      code: "illegal_transition",
    });
    const { rows } = await w.pool.query<{ expiresAt: Date | null }>(
      'select expires_at as "expiresAt" from feed_token where tenant_id = $1',
      [id],
    );
    expect(rows).toEqual([{ expiresAt: null }]);
  });

  it("answers not_found for a tenant that does not exist", async () => {
    const google = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
    const feeds = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    await expect(google.rotateToken(randomUUID())).rejects.toMatchObject({ code: "not_found" });
    await expect(feeds.rotateChannelToken(randomUUID(), "meta_commerce")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("still rotates and serves for an active shop", async () => {
    const { id } = await shopWithPublishedReview();
    const feeds = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    const { token } = await feeds.rotateChannelToken(id, "meta_commerce");
    expect(await feeds.generateFeedForToken(token)).toMatchObject({ channel: "meta_commerce" });
    const log = await w.pool.query("select 1 from syndication_export_log where tenant_id = $1", [
      id,
    ]);
    expect(log.rowCount).toBe(1);
  });

  it("writes no export log and sends no feed when the shop ends after the token check", async () => {
    const { id } = await shopWithPublishedReview();
    const open = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    const { token } = await open.rotateChannelToken(id, "google_v2_4");
    const feeds = createSyndicationFeedService({
      pool: w.pool,
      clock: w.clock,
      getEntitlements: uninstallDuringEntitlements(id),
    });

    expect(await feeds.generateFeedForToken(token)).toBeNull();

    const log = await w.pool.query("select 1 from syndication_export_log where tenant_id = $1", [
      id,
    ]);
    expect(log.rowCount).toBe(0);
  });

  it("marks no review as sent in the Google feed when the shop ends after the token check", async () => {
    const { id, feedState } = await shopWithPublishedReview();
    const { token } = await createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
    }).rotateToken(id);
    const google = createGoogleFeedService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      getEntitlements: uninstallDuringEntitlements(id),
    });

    expect(await google.generateFeedForToken(token)).toBeNull();
    expect(await feedState()).toBe("not_sent");
  });
});
