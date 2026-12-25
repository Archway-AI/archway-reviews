// Authenticated Shopify Flow trigger dispatcher (`flowTriggerReceive` Admin GraphQL mutation).
// Strictly rating-blind per FTC 16 CFR 465.7: payloads never carry star ratings, scores, or sentiment.
import {
  DEFAULT_ADMIN_API_VERSION,
  HostAdapterError,
  postAdminGraphql,
  toShopifyGid,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import { recordShadowAction } from "./shadow-fence.ts";

export const FLOW_TRIGGER_RECEIVE_MUTATION = `mutation ArchwayFlowTriggerReceive($handle: String!, $payload: JSON!) {
  flowTriggerReceive(handle: $handle, payload: $payload) {
    userErrors { field message }
  }
}`;

export type ShopifyFlowTrigger =
  | {
      readonly handle: "review-published";
      readonly productId: string | null;
      readonly customerId: string | null;
      readonly reviewId: string;
      readonly verifiedBuyer: boolean;
      readonly incentiveDisclosed: boolean;
      readonly hasMedia: boolean;
    }
  | {
      readonly handle: "review-submitted";
      readonly productId: string | null;
      readonly customerId: string | null;
      readonly reviewId: string;
      readonly verifiedBuyer: boolean;
      readonly incentiveDisclosed: boolean;
    }
  | {
      readonly handle: "question-submitted";
      readonly productId: string;
      readonly questionId: string;
    }
  | {
      readonly handle: "checkout-experiment-converted";
      readonly orderId: string;
      readonly experimentKey: string;
      readonly variantKey: string;
      readonly orderSubtotal: number;
    };

interface FlowTriggerReceiveData {
  readonly flowTriggerReceive?: {
    readonly userErrors?: readonly {
      readonly field?: readonly string[] | null;
      readonly message: string;
    }[];
  } | null;
}

export function buildFlowTriggerPayload(trigger: ShopifyFlowTrigger): Record<string, unknown> {
  switch (trigger.handle) {
    case "review-published":
    case "review-submitted":
      return {
        ...(trigger.productId !== null
          ? { product_id: toShopifyGid("Product", trigger.productId.trim()) }
          : {}),
        ...(trigger.customerId !== null
          ? { customer_id: toShopifyGid("Customer", trigger.customerId.trim()) }
          : {}),
        "Review ID": trigger.reviewId,
        "Verified buyer": trigger.verifiedBuyer,
        "Incentive disclosed": trigger.incentiveDisclosed,
        ...(trigger.handle === "review-published" ? { "Has media": trigger.hasMedia } : {}),
      };
    case "question-submitted":
      return {
        product_id: toShopifyGid("Product", trigger.productId.trim()),
        "Question ID": trigger.questionId,
      };
    case "checkout-experiment-converted":
      return {
        order_id: toShopifyGid("Order", trigger.orderId.trim()),
        "Experiment key": trigger.experimentKey,
        "Variant key": trigger.variantKey,
        "Order subtotal": trigger.orderSubtotal,
      };
  }
}

export interface ShopifyFlowDispatcher {
  dispatch(tenantId: string, trigger: ShopifyFlowTrigger): Promise<boolean>;
}

export function createShopifyFlowDispatcher(deps: {
  readonly resolveShopSession: ResolveShopSession;
  readonly fetchImpl?: typeof fetch;
  readonly apiVersion?: string;
  readonly shadowMode?: boolean;
  readonly shadowSinkUrl?: string;
  readonly shadowFetch?: typeof fetch;
  readonly shadowLog?: (line: string) => void;
}): ShopifyFlowDispatcher {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;

  if (deps.shadowMode) {
    return {
      async dispatch(tenantId, trigger) {
        await recordShadowAction({
          ...(deps.shadowSinkUrl ? { sinkUrl: deps.shadowSinkUrl } : {}),
          ...(deps.shadowFetch ? { fetchImpl: deps.shadowFetch } : {}),
          ...(deps.shadowLog ? { log: deps.shadowLog } : {}),
          action: "shopify_flow",
          payload: {
            tenantId,
            handle: trigger.handle,
            payload: buildFlowTriggerPayload(trigger),
          },
        });
        return true;
      },
    };
  }

  return {
    async dispatch(tenantId, trigger) {
      const session = await deps.resolveShopSession(tenantId);
      if (!session) return false;
      const data = await postAdminGraphql<FlowTriggerReceiveData>(
        fetchImpl,
        session,
        apiVersion,
        FLOW_TRIGGER_RECEIVE_MUTATION,
        {
          handle: trigger.handle,
          payload: buildFlowTriggerPayload(trigger),
        },
      );
      const result = data.flowTriggerReceive;
      if (!result) {
        throw new HostAdapterError("invalid_response", "flowTriggerReceive returned no payload");
      }
      if (result.userErrors && result.userErrors.length > 0) {
        throw new HostAdapterError("user_errors", "flowTriggerReceive failed", result.userErrors);
      }
      return true;
    },
  };
}
