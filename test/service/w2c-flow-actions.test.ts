import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ReviewError } from "../../src/domain/errors.ts";
import { createShopifyFlowActionService } from "../../src/service/shopify-flow-actions.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, reviewInput, type World } from "../support/world.ts";

describe("Shopify Flow action service", () => {
  let w: World;
  let tenantId: string;
  const handleOrderFulfilled = vi.fn(async () => {});
  const issueForReview = vi.fn();
  const generateProductSummary = vi.fn();
  const logs: string[] = [];
  const provider = async () => {
    throw new Error("unused");
  };
  const service = (withProvider = true) =>
    createShopifyFlowActionService({
      pool: w.pool,
      clock: w.clock,
      requests: { handleOrderFulfilled },
      incentives: { issueForReview },
      qaAndAi: { generateProductSummary },
      ...(withProvider ? { summarizeProvider: provider } : {}),
      log: (line) => logs.push(line),
    });

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
    await withTenantTransaction(w.pool, tenantId, (db) =>
      db.query(
        `insert into review_request_order (tenant_id, order_id, created_at, updated_at)
         values ($1, '42', now(), now())`,
        [tenantId],
      ),
    );
  });
  afterAll(() => w.close());

  async function submit(status: "verified_buyer" | "unverified") {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({
        author: {
          customerId: randomUUID(),
          displayName: "Sam",
          email: `${randomUUID()}@example.com`,
        },
        order: { orderId: randomUUID(), lineItemId: "li" },
        verification:
          status === "verified_buyer"
            ? { status, method: "order_match" }
            : { status: "unverified", method: "none" },
      }),
    );
    return reviewId;
  }

  it("send-review-request normalizes the order id and schedules through the request service", async () => {
    handleOrderFulfilled.mockClear();
    for (const id of ["42", "gid://shopify/Order/42", 42]) {
      expect(await service().run(tenantId, "send-review-request", { order_id: id })).toEqual({
        status: "completed",
        result: { orderId: "42", scheduled: true },
      });
    }
    expect(handleOrderFulfilled).toHaveBeenCalledTimes(3);
    expect(handleOrderFulfilled).toHaveBeenCalledWith(tenantId, "42");
  });

  it("send-review-request rejects a bad or unknown order without scheduling", async () => {
    handleOrderFulfilled.mockClear();
    for (const [id, reason] of [
      ["gid://shopify/Product/42", "invalid_order_id"],
      ["4x", "invalid_order_id"],
      [undefined, "invalid_order_id"],
      ["43", "order_not_found"],
    ] as const) {
      expect(await service().run(tenantId, "send-review-request", { order_id: id })).toEqual({
        status: "rejected",
        result: { reason },
      });
    }
    expect(handleOrderFulfilled).not.toHaveBeenCalled();
  });

  it("issue-review-incentive issues for a verified buyer and reports an existing issuance", async () => {
    const reviewId = await submit("verified_buyer");
    issueForReview.mockResolvedValueOnce({ issued: true, alreadyIssued: false, issuance: {} });
    expect(
      await service().run(tenantId, "issue-review-incentive", { "Review ID": reviewId }),
    ).toEqual({
      status: "completed",
      result: { issued: true, alreadyIssued: false },
    });
    expect(issueForReview).toHaveBeenCalledWith(tenantId, reviewId, "flow");
    issueForReview.mockResolvedValueOnce({ issued: false, reason: "program_disabled" });
    expect(
      await service().run(tenantId, "issue-review-incentive", { review_id: reviewId }),
    ).toEqual({
      status: "completed",
      result: { issued: false, reason: "program_disabled" },
    });
  });

  it("issue-review-incentive keeps the verified-buyer gate and maps errors to rejections", async () => {
    issueForReview.mockClear();
    const unverified = await submit("unverified");
    const verified = await submit("verified_buyer");
    const run = (props: Record<string, unknown>) =>
      service().run(tenantId, "issue-review-incentive", props);
    expect(await run({ "Review ID": "nope" })).toMatchObject({
      result: { reason: "invalid_review_id" },
    });
    expect(await run({ "Review ID": randomUUID() })).toMatchObject({
      result: { reason: "review_not_found" },
    });
    expect(await run({ "Review ID": unverified })).toEqual({
      status: "rejected",
      result: { reason: "not_verified_buyer" },
    });
    expect(issueForReview).not.toHaveBeenCalled();
    issueForReview.mockRejectedValueOnce(
      new ReviewError("actor_not_allowed", { reason: "plan_entitlement_required" }),
    );
    expect(await run({ "Review ID": verified })).toEqual({
      status: "rejected",
      result: { reason: "plan_entitlement_required" },
    });
    issueForReview.mockRejectedValueOnce(new Error("db down"));
    await expect(run({ "Review ID": verified })).rejects.toThrow("db down");
  });

  it("refresh-ai-summary starts a system generation and answers before it finishes", async () => {
    generateProductSummary.mockReset();
    let finish: () => void = () => {};
    generateProductSummary.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    const outcome = await service().run(tenantId, "refresh-ai-summary", {
      product_id: "gid://shopify/Product/777",
    });
    expect(outcome).toEqual({ status: "accepted", result: { productId: "777" } });
    expect(generateProductSummary).toHaveBeenCalledWith(tenantId, "777", provider, {
      kind: "system",
    });
    finish();
  });

  it("refresh-ai-summary logs a failed generation and rejects a missing provider or id", async () => {
    generateProductSummary.mockReset();
    generateProductSummary.mockRejectedValueOnce(
      new ReviewError("invalid_content", { reason: "insufficient_reviews" }),
    );
    await service().run(tenantId, "refresh-ai-summary", { product_id: "5" });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("insufficient_reviews"));
    expect(await service(false).run(tenantId, "refresh-ai-summary", { product_id: "5" })).toEqual({
      status: "rejected",
      result: { reason: "ai_provider_unavailable" },
    });
    expect(await service().run(tenantId, "refresh-ai-summary", { product_id: "x" })).toMatchObject({
      status: "rejected",
    });
  });
});
