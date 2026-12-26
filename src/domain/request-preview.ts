import type { RequestPolicyConfig } from "./reviews-profile.ts";

export type Trigger = "fulfilled" | "delivered";
export function requestDelay(policy: RequestPolicyConfig, trigger: Trigger) {
  return trigger === "fulfilled" && policy.delayBasis === "delivered"
    ? policy.fallbackDays
    : policy.delayDays;
}
export function requestItems<T extends { productId: string }>(
  policy: RequestPolicyConfig,
  items: readonly T[],
): T[] {
  const excluded = new Set(policy.excludedProductIds);
  return items
    .filter((item) => !excluded.has(item.productId))
    .slice(0, policy.maxProductsPerRequest);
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
