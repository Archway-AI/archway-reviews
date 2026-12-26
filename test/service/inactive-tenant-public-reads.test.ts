// Public reads keep resolving a shop's key from the in-memory cache for up to a minute after an
// uninstall or a shop/redact. Every read on that path must still show nothing for the shop: no
// rating summary, no store rating, no AI summary, no attribute counts, no reviews, no single
// review, no media file, no questions, no product-group rollup or shared reviews and no custom
// questions or their rollups.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCustomQuestionService } from "../../src/service/custom-questions.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createStoreReviews } from "../../src/service/store-reviews.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const productId = "prod-1";
const sibling = "prod-2";
/** A reviewed product in no product group. */
const solo = "prod-solo";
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
  let groups: ReturnType<typeof createProductGroupService>;
  let customQuestions: ReturnType<typeof createCustomQuestionService>;
  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
    groups = createProductGroupService({ pool: w.pool, clock: w.clock });
    customQuestions = createCustomQuestionService({ pool: w.pool, clock: w.clock, keyring });
  });
  afterAll(() => w.close());

  async function published(
    tenantId: string,
    rating: number,
    body: string,
    store = false,
    product = productId,
  ) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        subject: store ? { kind: "store" } : { kind: "product", productId: product },
        content: { rating, body },
      }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
    return reviewId;
  }

  /**
   * A shop with product reviews, a store review, an attribute, topic chips, an AI summary, a
   * published photo, a published question, a product group, a reviewed product outside any group
   * and a custom question that the attribute answers.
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
    await published(tenant.id, 3, "Does the job.", false, solo);
    await groups.upsertGroup(tenant.id, { groupKey: "tee", scope: "sku_family", title: "Tee" });
    await groups.addMembers(tenant.id, "tee", [{ productId }, { productId: sibling }]);
    await customQuestions.create(
      tenant.id,
      {
        kind: "scale_1_5",
        attributeKey: fit.attributeKey,
        label: fit.attributeLabel,
        lowLabel: "Runs Small",
        midLabel: "True to Size",
        highLabel: "Runs Large",
      },
      lead,
    );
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
        groupRollup: await groups.rollupWithGroupIds(tenantId, sibling),
        soloRollup: await groups.rollupWithGroupIds(tenantId, solo),
        groupPage: await groups.sharedReviewPage(tenantId, sibling),
        soloPage: await groups.sharedReviewPage(tenantId, solo),
        customQuestions: await customQuestions.publicQuestions(tenantId, productId),
        customRollup: await customQuestions.productRollup(tenantId, productId),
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
    expect(live.groupRollup.groupIds).toHaveLength(1);
    expect(live.groupRollup.rollup).toMatchObject({ groupKeys: ["tee"], publishedCount: 4 });
    expect(live.soloRollup).toMatchObject({ groupIds: [], rollup: { publishedCount: 1 } });
    expect(live.groupPage.groupIds).toHaveLength(1);
    expect(live.groupPage.reviews).toHaveLength(4);
    expect(live.soloPage).toMatchObject({ groupIds: [], reviews: [{ rating: 3 }] });
    expect(live.customQuestions.questions.map((q) => q.attributeKey)).toEqual(["fit"]);
    expect(live.customRollup.questions).toMatchObject([{ totalResponses: 1 }]);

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
    const noRollup = {
      groupKeys: [],
      publishedCount: 0,
      verifiedCount: 0,
      averageRating: null,
      verifiedAverageRating: null,
      histogram: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
      includesCrossStoreShares: false,
    };
    expect(gone.groupRollup).toEqual({ groupIds: [], rollup: { ...noRollup, productId: sibling } });
    expect(gone.soloRollup).toEqual({ groupIds: [], rollup: { ...noRollup, productId: solo } });
    expect(gone.groupPage).toEqual({ groupIds: [], reviews: [] });
    expect(gone.soloPage).toEqual({ groupIds: [], reviews: [] });
    expect(gone.customQuestions).toEqual({ productId, questions: [] });
    expect(gone.customRollup).toEqual({ productId, questions: [] });
  });
});
