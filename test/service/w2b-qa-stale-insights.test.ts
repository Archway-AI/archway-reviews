import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INSIGHT_REFRESH } from "../../src/domain/ai-topics.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const productId = "prod-1";
const MINUTE = 60_000;
const summary = {
  summaryText: "Buyers praise the quality; several say it runs small.",
  criticalThemes: ["Runs small"],
  positiveThemes: ["Quality"],
  modelId: "test-model",
};
const provider = async () => summary;

describe("AI summary and topics during the refresh cooldown", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;
  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
  });
  afterAll(() => w.close());

  /** The storefront widget metafield payload: its AI summary and topic chips. */
  async function widget(tenantId: string) {
    const reads = createPublicReads(w.pool, { now: () => w.clock.now().getTime() });
    const { aiSummary, topics = [] } = await reads.productWidgetBundle(tenantId, productId, {});
    return { aiSummary, topics };
  }

  async function review(tenantId: string, rating: number, body: string) {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ subject: { kind: "product", productId }, content: { rating, body } }),
    );
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
    return reviewId;
  }

  async function refreshed(tenantId: string) {
    const ids = [
      await review(tenantId, 2, "Runs small, I had to size up."),
      await review(tenantId, 4, "Great quality, but it runs small."),
      await review(tenantId, 5, "Lovely color and great quality."),
    ];
    await qa.refreshDueInsights(tenantId, { provider });
    expect(await qa.getProductAiSummary(tenantId, productId)).not.toHaveProperty("stale");
    expect((await qa.getProductTopics(tenantId, productId)).length).toBeGreaterThan(0);
    return ids;
  }

  it("serves the last summary and topics as stale until the refresh replaces them", async () => {
    const { id } = await w.tenant();
    await refreshed(id);
    w.clock.advance(MINUTE);
    await review(id, 1, "Far too small and the quality is poor.");

    expect(await qa.getProductAiSummary(id, productId)).toMatchObject({
      summaryText: summary.summaryText,
      stale: true,
    });
    const topics = await qa.getProductTopics(id, productId);
    expect(topics.length).toBeGreaterThan(0);
    expect(topics.every((t) => t.stale === true)).toBe(true);
    const bundle = await widget(id);
    expect(bundle.aiSummary).toMatchObject({ summaryText: summary.summaryText, stale: true });
    expect(bundle.topics).toEqual(topics);

    // Inside the cooldown the pass waits, and readers still get the stale set.
    expect((await qa.refreshDueInsights(id, { provider })).refreshed).toEqual([]);
    expect(await qa.getProductAiSummary(id, productId)).toMatchObject({ stale: true });

    w.clock.advance(INSIGHT_REFRESH.cooldownMs + MINUTE);
    expect((await qa.refreshDueInsights(id, { provider })).refreshed).toEqual([productId]);
    const fresh = await qa.getProductAiSummary(id, productId);
    expect(fresh).toMatchObject({ sourceReviewCount: 4 });
    expect(fresh).not.toHaveProperty("stale");
    expect((await qa.getProductTopics(id, productId)).some((t) => t.stale)).toBe(false);
    const rebuilt = await widget(id);
    expect(rebuilt.aiSummary).toMatchObject({ sourceReviewCount: 4 });
    expect(rebuilt.aiSummary).not.toHaveProperty("stale");
    expect(rebuilt.topics.some((t) => t.stale)).toBe(false);
  });

  it("hides the summary and topics at once when a review behind them is unpublished", async () => {
    const { id } = await w.tenant();
    const [first] = await refreshed(id);
    await review(id, 5, "Comfortable and the quality is superb.");
    w.clock.advance(MINUTE);
    await w.decide(
      id,
      first!,
      { action: "unpublish", reason: "unrelated", evidence: { kind: "span", quote: "small" } },
      lead,
      "unpublish-" + first,
    );
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
    expect(await qa.getProductTopics(id, productId)).toEqual([]);
    expect(await widget(id)).toEqual({ aiSummary: null, topics: [] });
  });

  it("never serves a summary or topics once a review behind them is erased", async () => {
    const { id } = await w.tenant();
    const [first] = await refreshed(id);
    await review(id, 5, "Comfortable and the quality is superb.");
    w.clock.advance(MINUTE);
    await w.core.eraseReview(id, first!);
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
    expect(await qa.getProductTopics(id, productId)).toEqual([]);
    expect(await widget(id)).toEqual({ aiSummary: null, topics: [] });

    const open = await w.core.outbox(id, { open: true });
    await w.core.markOutboxDone(
      id,
      open.map((job) => job.id),
    );
    await w.core.finalizeErasure(id, first!);
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
    expect(await qa.getProductTopics(id, productId)).toEqual([]);
  });

  it("hides the stale summary once the pass settles without rebuilding it", async () => {
    const { id } = await w.tenant();
    await refreshed(id);
    w.clock.advance(INSIGHT_REFRESH.cooldownMs + MINUTE);
    await review(id, 1, "Far too small and the quality is poor.");
    expect(await qa.getProductAiSummary(id, productId)).toMatchObject({ stale: true });
    w.clock.advance(INSIGHT_REFRESH.quietMs + MINUTE);
    // No model configured: the pass recounts the topics and leaves the summary unrebuilt.
    expect((await qa.refreshDueInsights(id, { provider: null })).refreshed).toEqual([productId]);
    expect(await qa.getProductAiSummary(id, productId)).toBeNull();
    expect((await qa.getProductTopics(id, productId)).some((t) => t.stale)).toBe(false);
  });
});
