// Public reads keep resolving a shop's key from the in-memory cache for up to a minute after an
// uninstall or a shop/redact. Every read on that path must still show nothing for the shop: no
// rating summary, no store rating, no AI summary, no attribute counts, no reviews, no single
// review, no media file and no questions.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createStoreReviews } from "../../src/service/store-reviews.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const productId = "prod-1";
const fit = { attributeKey: "fit", attributeLabel: "Fit", valueText: "Small", numericScale: 2 };
const summary = {
  summaryText: "Buyers praise the quality; several say it runs small.",
  criticalThemes: ["Runs small"],
  positiveThemes: ["Quality"],
  modelId: "test-model",
};

describe("public reads for an inactive shop whose key is still cached", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;
  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
  });
  afterAll(() => w.close());

  async function published(tenantId: string, rating: number, body: string, store = false) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: store ? { kind: "store" } : { kind: "product", productId },
        content: { rating, body },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
    return reviewId;
  }

  /**
   * A shop with product reviews, a store review, an attribute, topic chips, an AI summary, a
   * published photo and a published question.
   */
  async function shop() {
    const tenant = await w.tenant();
    const small = await published(tenant.id, 2, "Runs small, I had to size up.");
    const mediaId = randomUUID();
    await w.pool.query(
      `insert into review_media (id, tenant_id, review_id, kind, status, storage_key, width, height)
       values ($1, $2, $3, 'image', 'published', $4, 640, 480)`,
      [mediaId, tenant.id, small, `k/${small}`],
    );
    const question = await qa.submitQuestion(tenant.id, {
      productId,
      body: "Does it run small?",
      authorDisplayName: "Sam",
      email: "sam@example.com",
    });
    await qa.moderateQuestion(tenant.id, question.id, "published", moderator);
    await published(tenant.id, 4, "Great quality, but it runs small.");
    await published(tenant.id, 5, "Lovely color and great quality.");
    await published(tenant.id, 5, "Comfortable and the quality is superb.");
    await published(tenant.id, 5, "Great shop.", true);
    await qa.setReviewAttributes(tenant.id, small, [fit]);
    await qa.refreshDueInsights(tenant.id, { provider: null });
    await qa.generateProductSummary(tenant.id, productId, async () => summary, lead);
    return { ...tenant, reviewId: small, mediaId };
  }

  async function reads(tenantId: string, reviewId: string, mediaId: string) {
    const pub = createPublicReads(w.pool);
    const store = createStoreReviews(w.pool, w.core);
    const fiveStars = { rating: 5, verifiedOnly: false, withMedia: false } as const;
    return {
      pub,
      read: async () => ({
        topicPage: await pub.productPage(tenantId, productId, { topic: "runs-small" }),
        filteredPage: await pub.productPage(tenantId, productId, { filters: fiveStars }),
        ratings: await pub.productRatings(tenantId, [productId]),
        storeSummary: (await store.page(tenantId, {})).summary,
        aiSummary: await qa.getProductAiSummary(tenantId, productId),
        attributes: await qa.getProductAttributeSummary(tenantId, productId),
        bundle: await pub.productWidgetBundle(tenantId, productId, {}),
        review: await pub.review(tenantId, reviewId, (id) => `/m/${id}`),
        media: await pub.publishedMediaBlobRef(tenantId, mediaId),
        questions: await qa.listPublishedQa(tenantId, productId),
      }),
    };
  }

  const uninstall = (tenantId: string) =>
    w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [tenantId, w.clock.now()]);

  it.each([
    ["uninstall", uninstall],
    [
      "shop/redact",
      async (tenantId: string) => {
        await uninstall(tenantId);
        expect(await w.core.requestTenantRedaction(tenantId)).toBe(true);
      },
    ],
  ])("shows nothing after %s", async (_, deactivate) => {
    const { id, publicKey, reviewId, mediaId } = await shop();
    const { pub, read } = await reads(id, reviewId, mediaId);
    expect(await pub.tenantForKey(publicKey)).toBe(id);

    const live = await read();
    expect(live.topicPage.reviews).toHaveLength(2);
    expect(live.topicPage.summary.count).toBe(4);
    expect(live.filteredPage.reviews).toHaveLength(2);
    expect(live.filteredPage.summary.count).toBe(4);
    expect(live.ratings[productId]?.count).toBe(4);
    expect(live.storeSummary.count).toBe(1);
    expect(live.aiSummary?.summaryText).toBe(summary.summaryText);
    expect(live.attributes).toHaveLength(1);
    expect(live.bundle.aiSummary).not.toBeNull();
    expect(live.bundle.attributes).toHaveLength(1);
    expect(live.review?.id).toBe(reviewId);
    expect(live.media?.id).toBe(mediaId);
    expect(live.questions).toHaveLength(1);
    expect(live.bundle.qa).toHaveLength(1);

    await deactivate(id);
    // The key still resolves from the cache.
    expect(await pub.tenantForKey(publicKey)).toBe(id);

    const gone = await read();
    const zero = { count: 0, average: null, histogram: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } };
    for (const page of [gone.topicPage, gone.filteredPage]) {
      expect(page.reviews).toEqual([]);
      expect(page.summary).toEqual(zero);
      expect(page.filteredCount).toBe(0);
    }
    expect(gone.ratings).toEqual({ [productId]: { average: 0, count: 0, verifiedCount: 0 } });
    expect(gone.storeSummary).toEqual({ ...zero, verifiedCount: 0 });
    expect(gone.aiSummary).toBeNull();
    expect(gone.attributes).toEqual([]);
    expect(gone.bundle).toMatchObject({
      reviews: [],
      summary: zero,
      aiSummary: null,
      attributes: [],
      topics: [],
      qa: [],
    });
    expect(gone.review).toBeNull();
    expect(gone.media).toBeNull();
    expect(gone.questions).toEqual([]);
  });
});
