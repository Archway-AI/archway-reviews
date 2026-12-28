import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveEntitlements, type GetEntitlements } from "../../src/domain/billing.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { SYNDICATION_CHANNELS } from "../../src/domain/syndication-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReplyService } from "../../src/service/replies.ts";
import {
  createSyndicationFeedService,
  type SyndicationFeedServiceDeps,
} from "../../src/service/syndication-feed.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, DAY, lead, moderator, reviewInput, type World } from "../support/world.ts";

describe("syndication snapshots across catalog lookups", () => {
  let w: World;
  let pool: World["pool"];
  beforeAll(async () => {
    w = await createWorld();
    pool = await reviewsAppPool(w.pool, 1);
  });
  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  async function publish(id: string, tag: string, rating = 1) {
    const { reviewId } = await w.core.submitReview(
      id,
      reviewInput({
        subject: { kind: "product", productId: "42" },
        content: { body: `The mug has a ${tag} finish.`, rating },
        author: { customerId: tag, displayName: tag },
        order: { orderId: `order-${tag}`, lineItemId: `line-${tag}` },
      }),
    );
    await w.decide(id, reviewId, { action: "publish" }, lead, `pub-${tag}`);
    w.clock.advance(1000);
    return reviewId;
  }

  async function log(id: string) {
    const { rows } = await w.pool.query(
      "select channel, review_count from syndication_export_log where tenant_id = $1",
      [id],
    );
    return rows;
  }

  async function reinstall(id: string) {
    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [id, w.clock.now()]);
    await w.pool.query("update tenant set uninstalled_at = null where id = $1", [id]);
  }

  // Commit the change before the first catalog response, without sleeps. The service
  // tolerates catalog errors, so check the callback separately from the response.
  function duringLookup(
    id: string,
    change: () => Promise<void>,
    getEntitlements?: GetEntitlements,
    getEntitlementsInTx?: SyndicationFeedServiceDeps["getEntitlementsInTx"],
  ) {
    const errors: unknown[] = [];
    let calls = 0;
    const feeds = createSyndicationFeedService({
      pool,
      clock: w.clock,
      ...(getEntitlements ? { getEntitlements } : {}),
      ...(getEntitlementsInTx ? { getEntitlementsInTx } : {}),
      onCatalogError: (error) => errors.push(error),
      catalog: {
        async resolveProducts(tenantId, ids) {
          expect(pool.totalCount - pool.idleCount).toBe(0);
          expect(tenantId).toBe(id);
          expect(ids).toEqual(["42"]);
          if (++calls === 1) await change();
          return new Map([
            [
              "42",
              {
                productId: "42",
                title: "Travel mug",
                productUrl: "https://store.example.org/products/mug",
                handle: "mug",
                sku: "mug-42",
                brand: null,
                gtin: null,
                mpn: null,
              },
            ],
          ]);
        },
      },
    });
    return {
      feeds,
      checkLookup() {
        expect(errors).toEqual([]);
        expect(calls).toBeGreaterThan(0);
      },
    };
  }

  describe.each(["shopify", "commerce"] as const)("%s", (host) => {
    it.each(["meta_commerce", "tiktok_shop"] as const)(
      "%s exports the corrected public reply and omits the erased review",
      async (channel) => {
        const { id } = await w.core.createTenant({
          host,
          shopKey: `${host}-${channel.replace("_", "-")}.example.org`,
        });
        const kept = await publish(id, "matte", 4);
        const erased = await publish(id, "glossy", 5);
        const replies = createReplyService({ pool, clock: w.clock });
        const correction = "The handle chipped after two uses.";
        const original = "We stock only the large size.";
        const corrected = "The small size is now available.";
        const reply = await replies.postReply(
          id,
          kept,
          { body: original, shownOnSite: true, emailed: false },
          moderator,
        );
        const { feeds, checkLookup } = duringLookup(id, async () => {
          await w.core.submitRevision(id, kept, { body: correction, rating: 1 });
          await w.decide(id, kept, { action: "publish" }, lead, "publish-correction");
          await replies.editReply(id, reply.id, corrected, moderator);
          await w.core.eraseReview(id, erased);
        });
        const { token } = await feeds.rotateChannelToken(id, channel);
        const feed = await feeds.generateFeedForToken(token, channel);
        checkLookup();
        expect(feed?.channel).toBe(channel);
        const response =
          channel === "meta_commerce"
            ? {
                content: correction,
                merchant_response: { content: corrected },
                product: { name: "Travel mug" },
              }
            : {
                review_text: correction,
                seller_reply: { content: corrected },
                product: { product_name: "Travel mug" },
              };
        expect(JSON.parse(feed!.body)).toMatchObject({
          reviews: [{ review_id: kept, rating: 1, ...response }],
        });
        for (const removed of [original, erased, "glossy", "a matte finish."])
          expect(feed!.body).not.toContain(removed);
        expect(await log(id)).toEqual([{ channel, review_count: 1 }]);
      },
    );
  });

  describe.each(SYNDICATION_CHANNELS)("%s", (channel) => {
    it.each(["uninstall", "reinstall", "expired", "grace"] as const)(
      "rechecks the store and token before logging or marking reviews sent on %s",
      async (event) => {
        const { id } = await w.tenant();
        const reviewId = await publish(id, "blue");
        const { feeds, checkLookup } = duringLookup(id, async () => {
          if (event === "grace" || event === "expired") {
            w.clock.advance(event === "expired" ? 2 : 1);
            return;
          }
          await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
            id,
            w.clock.now(),
          ]);
          if (event === "reinstall") {
            await w.pool.query("update tenant set uninstalled_at = null where id = $1", [id]);
          }
        });
        const { token } = await feeds.rotateChannelToken(id, channel);
        if (event === "grace" || event === "expired") {
          await feeds.rotateChannelToken(id, channel);
          w.clock.advance(7 * DAY - 2);
        }
        const feed = await feeds.generateFeedForToken(token, channel);
        checkLookup();
        if (event === "grace") {
          expect(feed?.body).toContain(reviewId);
          expect(await log(id)).toEqual([{ channel, review_count: 1 }]);
        } else {
          expect(feed).toBeNull();
          expect(await log(id)).toEqual([]);
        }
        const { rows } = await w.pool.query(
          "select state from feed_entry where tenant_id = $1 and review_id = $2",
          [id, reviewId],
        );
        const sent = channel === "google_v2_4" && event === "grace";
        expect(rows).toEqual([{ state: sent ? "sent" : "not_sent" }]);
      },
    );
  });

  it("does not return or log a channel lost during the catalog lookup", async () => {
    const { id } = await w.tenant();
    await publish(id, "green");
    let planTier: "scale" | "free" = "scale";
    const { feeds, checkLookup } = duringLookup(
      id,
      async () => {
        planTier = "free";
      },
      async () => resolveEntitlements({ planTier, status: "active" }),
    );
    const { token } = await feeds.rotateChannelToken(id, "meta_commerce");
    const feed = await feeds.generateFeedForToken(token);
    checkLookup();
    expect(feed).toBeNull();
    expect(await log(id)).toEqual([]);
  });

  it("rechecks the hosted plan in the tenant transaction after a downgrade", async () => {
    const { id } = await w.tenant();
    await publish(id, "violet");
    const checks: string[] = [];
    let planTier: "scale" | "free" = "scale";
    const { feeds, checkLookup } = duringLookup(
      id,
      async () => {
        planTier = "free";
      },
      async () => {
        throw new Error("The hosted feed must use the transaction-aware plan");
      },
      async (db, tenantId) => {
        expect(tenantId).toBe(id);
        const { rows } = await db.query(
          `select current_setting('app.tenant_id') as tenant,
                  current_setting('app.workspace_id') as workspace, current_user as role`,
        );
        expect(rows).toEqual([{ tenant: id, workspace: id, role: "reviews_app" }]);
        checks.push(planTier);
        return resolveEntitlements({ planTier, status: "active" });
      },
    );
    const { token } = await feeds.rotateChannelToken(id, "meta_commerce");
    expect(await feeds.generateFeedForToken(token)).toBeNull();
    checkLookup();
    expect(checks).toEqual(["scale", "free"]);
    expect(await log(id)).toEqual([]);
  });

  it("rejects a reinstall during the first plan lookup without a catalog", async () => {
    const { id } = await w.tenant();
    await publish(id, "copper");
    let calls = 0;
    const feeds = createSyndicationFeedService({
      pool,
      clock: w.clock,
      async getEntitlements(tenantId) {
        expect(tenantId).toBe(id);
        expect(pool.totalCount - pool.idleCount).toBe(0);
        if (++calls === 1) await reinstall(id);
        return resolveEntitlements({ planTier: "scale", status: "active" });
      },
    });
    const { token } = await feeds.rotateChannelToken(id, "meta_commerce");
    expect(await feeds.generateFeedForToken(token)).toBeNull();
    expect(calls).toBeGreaterThan(0);
    expect(await log(id)).toEqual([]);
  });

  it("rejects a stream interrupted by a reinstall between pages", async () => {
    const { id } = await w.tenant();
    const first = await publish(id, "gold");
    await publish(id, "silver");
    const feeds = createSyndicationFeedService({ pool, clock: w.clock });
    const pages = feeds.streamPublishedReviews(id, "retail_syndication", 1);
    const iterator = pages[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({ done: false, value: { reviewId: first } });
    await reinstall(id);
    const next = iterator.next();
    await expect(next).rejects.toBeInstanceOf(ReviewError);
    await expect(next).rejects.toMatchObject({ code: "illegal_transition" });
    expect(await log(id)).toEqual([]);
  });

  it("continues past a withdrawn first page without streaming the erased content", async () => {
    const { id } = await w.tenant();
    const first = await publish(id, "red", 5);
    const next = await publish(id, "white");
    const { feeds, checkLookup } = duringLookup(id, () => w.core.eraseReview(id, first));
    const seen: string[] = [];
    for await (const record of feeds.streamPublishedReviews(id, "retail_syndication", 1)) {
      seen.push(record.reviewId);
    }
    checkLookup();
    expect(seen).toEqual([next]);
    expect(await log(id)).toEqual([]);
  });

  it("counts only reviews with text in the published feed totals", async () => {
    const { id } = await w.tenant();
    await publish(id, "yellow");
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      resolveProductId: ({ productId }) => productId,
    });
    const { counts } = await importer.importJudgemeCsv(
      id,
      ["id,product_id,rating,body,review_date,curated", "stars,43,2,,2026-11-29T11:00:00Z,ok"].join(
        "\n",
      ),
    );
    expect(counts.publishedOnImport).toBe(1);
    const feeds = createSyndicationFeedService({ pool, clock: w.clock });
    const status = await feeds.listChannelStatus(id);
    for (const channel of SYNDICATION_CHANNELS) {
      expect(status[channel].publishedReviewCount).toBe(1);
    }
  });
});
