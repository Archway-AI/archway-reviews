import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService, type AiGenerationLimiter } from "../../src/service/qa-and-ai.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const summary = {
  summaryText: "Customers like the shape but some find the cup too small.",
  criticalThemes: ["Too small"],
  positiveThemes: ["Good shape"],
  modelId: "test-model",
};

describe("generateProductSummary with a system actor", () => {
  let w: World;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const limiter = vi.fn<AiGenerationLimiter>(() => ({ allowed: true, retryAfterSec: 0 }));
  const qa = () =>
    createQaAndAiService({ pool: w.pool, keyring, clock: w.clock, limitAiGeneration: limiter });

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function tenantWithReviews() {
    const { id } = await w.tenant();
    for (const rating of [1, 2, 3, 4, 5]) {
      const { reviewId } = await w.core.submitReview(
        id,
        reviewInput({ content: { rating, body: "Review at " + rating + " stars" } }),
      );
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
    }
    return id;
  }

  it("spends only the tenant budget for a system actor", async () => {
    const id = await tenantWithReviews();
    limiter.mockClear();
    await qa().generateProductSummary(id, "prod-1", async () => summary, { kind: "system" });
    expect(limiter).toHaveBeenCalledTimes(1);
    expect(limiter).toHaveBeenCalledWith([`ai:tenant:${id}`]);
  });

  it("refuses a system actor when the tenant budget is spent", async () => {
    const id = await tenantWithReviews();
    limiter.mockReturnValueOnce({ allowed: false, retryAfterSec: 30 });
    await expect(
      qa().generateProductSummary(id, "prod-1", async () => summary, { kind: "system" }),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("never lets a system actor force a regeneration", async () => {
    const id = await tenantWithReviews();
    limiter.mockClear();
    await expect(
      qa().generateProductSummary(
        id,
        "prod-1",
        async () => summary,
        { kind: "system" },
        {
          force: true,
        },
      ),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
    expect(limiter).not.toHaveBeenCalled();
  });

  it("keeps spending both budgets for a person", async () => {
    const id = await tenantWithReviews();
    limiter.mockClear();
    await qa().generateProductSummary(id, "prod-1", async () => summary, lead);
    expect(limiter).toHaveBeenCalledWith([`ai:actor:${id}:${lead.id}`, `ai:tenant:${id}`]);
  });

  it("still refuses other actor kinds", async () => {
    const id = await tenantWithReviews();
    await expect(
      qa().generateProductSummary(id, "prod-1", async () => summary, { kind: "agent", id: "a" }),
    ).rejects.toMatchObject({ code: "actor_not_allowed" });
  });
});
