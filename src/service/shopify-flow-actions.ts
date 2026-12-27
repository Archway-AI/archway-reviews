// Shopify Flow actions. FTC 16 CFR 465.7: no action reads or takes a rating or sentiment. The
// incentive follows the merchant's FTC-neutral program, and the request goes through the normal
// request policy, which enforces consent, suppression, dedup, test orders and plan limits at
// send time.
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import type { FlowActionHandle } from "../store/ecosystem-integrations.ts";
import { readRequestOrder } from "../store/requests.ts";
import type { IncentiveService } from "./incentives.ts";
import type { QaAndAiService, SummarizeProvider } from "./qa-and-ai.ts";
import type { RequestService } from "./requests.ts";

export const FLOW_ACTION_HANDLES = [
  "send-review-request",
  "issue-review-incentive",
  "refresh-ai-summary",
] as const satisfies readonly FlowActionHandle[];

export type FlowActionOutcome =
  | { readonly status: "completed" | "accepted"; readonly result: Record<string, unknown> }
  | { readonly status: "rejected"; readonly result: { readonly reason: string } };

export interface ShopifyFlowActionDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly requests: Pick<RequestService, "handleOrderFulfilled">;
  readonly incentives: Pick<IncentiveService, "issueForReview">;
  readonly qaAndAi: Pick<QaAndAiService, "generateProductSummary">;
  readonly summarizeProvider?: SummarizeProvider;
  readonly log?: (line: string) => void;
}

export interface ShopifyFlowActionService {
  run(
    tenantId: string,
    handle: FlowActionHandle,
    properties: Record<string, unknown>,
  ): Promise<FlowActionOutcome>;
}

const rejected = (reason: string): FlowActionOutcome => ({
  status: "rejected",
  result: { reason },
});

/** Flow's reference fields send a numeric id or a `gid://shopify/<Type>/<id>`. */
function numericId(value: unknown, type: "Order" | "Product"): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string") return null;
  return new RegExp(`^(?:gid://shopify/${type}/)?(\\d{1,20})$`).exec(text)?.[1] ?? null;
}

function rejectionReason(error: ReviewError): string {
  const reason = isRecord(error.detail) ? error.detail.reason : undefined;
  return typeof reason === "string" ? reason : error.code;
}

export function createShopifyFlowActionService(
  deps: ShopifyFlowActionDeps,
): ShopifyFlowActionService {
  const { pool, requests, incentives, qaAndAi, summarizeProvider } = deps;
  const log = deps.log ?? (() => {});

  async function sendReviewRequest(
    tenantId: string,
    properties: Record<string, unknown>,
  ): Promise<FlowActionOutcome> {
    const orderId = numericId(properties.order_id, "Order");
    if (!orderId) return rejected("invalid_order_id");
    const order = await withTenantTransaction(pool, tenantId, (db) =>
      readRequestOrder(db, tenantId, orderId),
    );
    if (!order) return rejected("order_not_found");
    await requests.handleOrderFulfilled(tenantId, orderId);
    return { status: "completed", result: { orderId, scheduled: true } };
  }

  async function issueReviewIncentive(
    tenantId: string,
    properties: Record<string, unknown>,
  ): Promise<FlowActionOutcome> {
    const reviewId = properties["Review ID"] ?? properties.review_id;
    if (typeof reviewId !== "string" || !isUuid(reviewId)) return rejected("invalid_review_id");
    const review = await withTenantTransaction(pool, tenantId, async (db) => {
      const { rows } = await db.query<{ erased: boolean; verified: boolean }>(
        `select state = 'erased' as erased, app_verification_status = 'verified_buyer' as verified
         from review where tenant_id = $1 and id = $2`,
        [tenantId, reviewId],
      );
      return rows[0];
    });
    if (!review || review.erased) return rejected("review_not_found");
    if (!review.verified) return rejected("not_verified_buyer");
    try {
      const issued = await incentives.issueForReview(tenantId, reviewId, "flow");
      return {
        status: "completed",
        result: issued.issued
          ? { issued: true, alreadyIssued: issued.alreadyIssued }
          : { issued: false, reason: issued.reason },
      };
    } catch (error) {
      if (error instanceof ReviewError) return rejected(rejectionReason(error));
      throw error;
    }
  }

  function refreshAiSummary(
    tenantId: string,
    properties: Record<string, unknown>,
  ): FlowActionOutcome {
    const productId = numericId(properties.product_id, "Product");
    if (!productId) return rejected("invalid_product_id");
    if (!summarizeProvider) return rejected("ai_provider_unavailable");
    // The model call is slow, so Flow gets its answer now and the result lands in the summary.
    void qaAndAi
      .generateProductSummary(tenantId, productId, summarizeProvider, { kind: "system" })
      .catch((error: unknown) => {
        log(
          `flow refresh-ai-summary failed: ${error instanceof ReviewError ? rejectionReason(error) : "unexpected_error"}`,
        );
      });
    return { status: "accepted", result: { productId } };
  }

  return {
    async run(tenantId, handle, properties) {
      switch (handle) {
        case "send-review-request":
          return sendReviewRequest(tenantId, properties);
        case "issue-review-incentive":
          return issueReviewIncentive(tenantId, properties);
        case "refresh-ai-summary":
          return refreshAiSummary(tenantId, properties);
      }
    },
  };
}
