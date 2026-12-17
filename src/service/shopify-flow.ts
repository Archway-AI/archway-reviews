// Authenticated Shopify Flow trigger dispatcher (`flowTriggerReceive` Admin GraphQL mutation).
// Strictly rating-blind per FTC 16 CFR 465.7: payloads never carry star ratings, scores, or sentiment.
import {
  DEFAULT_ADMIN_API_VERSION,
  HostAdapterError,
  postAdminGraphql,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";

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
      readonly questionText: string;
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

function toShopifyGid(prefix: string, rawId: string | null | undefined): string | undefined {
  if (!rawId) return undefined;
  const trimmed = rawId.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("gid://shopify/")) return trimmed;
  return `${prefix}${trimmed}`;
}

export function buildFlowTriggerPayload(trigger: ShopifyFlowTrigger): Record<string, unknown> {
  switch (trigger.handle) {
    case "review-published":
      return {
        ...(trigger.productId
          ? { product_id: toShopifyGid("gid://shopify/Product/", trigger.productId) }
          : {}),
        ...(trigger.customerId
          ? { customer_id: toShopifyGid("gid://shopify/Customer/", trigger.customerId) }
          : {}),
        "Review ID": trigger.reviewId,
        "Verified buyer": trigger.verifiedBuyer,
        "Incentive disclosed": trigger.incentiveDisclosed,
        "Has media": trigger.hasMedia,
      };
    case "review-submitted":
      return {
        ...(trigger.productId
          ? { product_id: toShopifyGid("gid://shopify/Product/", trigger.productId) }
          : {}),
        ...(trigger.customerId
          ? { customer_id: toShopifyGid("gid://shopify/Customer/", trigger.customerId) }
          : {}),
        "Review ID": trigger.reviewId,
        "Verified buyer": trigger.verifiedBuyer,
        "Incentive disclosed": trigger.incentiveDisclosed,
      };
    case "question-submitted":
      return {
        product_id: toShopifyGid("gid://shopify/Product/", trigger.productId),
        "Question ID": trigger.questionId,
        "Question text": trigger.questionText,
      };
    case "checkout-experiment-converted":
      return {
        order_id: toShopifyGid("gid://shopify/Order/", trigger.orderId),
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
}): ShopifyFlowDispatcher {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;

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
