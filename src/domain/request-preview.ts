import type { RequestPolicyConfig } from "./reviews-profile.ts";
import { isSafeKey } from "./safe-key.ts";

/** Before de-duplicating by product, require every original line to name the same variant. */
export function purchasedVariants(
  items: readonly { readonly productId: string; readonly variantId?: string }[],
): ReadonlyMap<string, string | undefined> {
  const result = new Map<string, string | undefined>();
  for (const { productId, variantId } of items) {
    const known = typeof variantId === "string" && isSafeKey(variantId);
    const consistent = !result.has(productId) || result.get(productId) === variantId;
    result.set(productId, known && consistent ? variantId : undefined);
  }
  return result;
}

export type Trigger = "fulfilled" | "delivered";
export function requestDelay(policy: RequestPolicyConfig, trigger: Trigger) {
  return trigger === "fulfilled" && policy.delayBasis === "delivered"
    ? policy.fallbackDays
    : policy.delayDays;
}
/** Signed-link reviews are unique per order and product. Keep the first eligible line. */
export function requestItems<T extends { productId: string }>(
  policy: RequestPolicyConfig,
  items: readonly T[],
  surface: "invitation" | "form" = "invitation",
): T[] {
  const skipped = new Set(policy.excludedProductIds);
  const selected: T[] = [];
  for (const item of items) {
    const { productId } = item;
    if (skipped.has(productId)) continue;
    skipped.add(productId);
    selected.push(item);
    if (surface === "invitation" && selected.length === policy.maxProductsPerRequest) break;
  }
  return selected;
}
export interface SampleOrder {
  trigger: Trigger;
  products: readonly string[];
  cancelled: boolean;
  optedOut: boolean;
  subscribed: boolean;
  submittedAfterFirst: boolean;
}
export function previewRequest(policy: RequestPolicyConfig, order: SampleOrder) {
  const selected = requestItems(
    policy,
    order.products.map((productId) => ({ productId })),
  ).map((i) => i.productId);
  const reason = !policy.enabled
    ? "Requests are paused"
    : order.cancelled
      ? "Order canceled"
      : order.optedOut
        ? "Customer opted out"
        : !selected.length
          ? "No eligible products"
          : policy.consentMode === "subscribed_only" && !order.subscribed
            ? "Marketing consent required"
            : null;
  const days: number[] = [];
  if (!reason) {
    const first = requestDelay(policy, order.trigger);
    days.push(first);
    if (!order.submittedAfterFirst)
      for (let i = 1; i <= Math.min(2, policy.reminders); i++)
        days.push(first + i * policy.reminderDelayDays);
  }
  return { products: selected, reason, days };
}
