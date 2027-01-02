// Plan catalog, entitlement resolution and host subscription-status mapping. Pure.
import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";
import { err, ok, type Result } from "./result.ts";

export const PLAN_TIERS = ["free", "starter", "growth", "scale", "enterprise"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];

export const BILLING_INTERVALS = ["monthly", "annual"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export const SUBSCRIPTION_STATUSES = [
  "pending",
  "trial",
  "active",
  "past_due",
  "cancelled",
  "frozen",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const SYNDICATION_CHANNELS = [
  "google_v2_4",
  "meta_commerce",
  "tiktok_shop",
  "retail_syndication",
] as const;
export type SyndicationChannel = (typeof SYNDICATION_CHANNELS)[number];

export interface PlanCapabilities {
  readonly checkoutCro: boolean;
  readonly productGroups: boolean;
  readonly qaAndAi: boolean;
  readonly outboundWebhooks: boolean;
  readonly mcpAccess: boolean;
  readonly videoReviews: boolean;
  readonly incentiveCoupons: boolean;
  readonly syndicationChannels: readonly SyndicationChannel[];
}
export type BooleanCapability = Exclude<keyof PlanCapabilities, "syndicationChannels">;

export interface PlanDefinition {
  readonly tier: PlanTier;
  readonly name: string;
  /** USD list price per month; `null` is custom (sales-led) pricing. */
  readonly monthlyPriceUsd: number | null;
  /** USD effective monthly price when billed annually; `null` is custom pricing. */
  readonly annualMonthlyPriceUsd: number | null;
  /** Orders per month that trigger review requests; `null` is unlimited. */
  readonly monthlyOrderLimit: number | null;
  readonly capabilities: PlanCapabilities;
}

const ALL_ON: PlanCapabilities = {
  checkoutCro: true,
  productGroups: true,
  qaAndAi: true,
  outboundWebhooks: true,
  mcpAccess: true,
  videoReviews: true,
  incentiveCoupons: true,
  syndicationChannels: SYNDICATION_CHANNELS,
};

export const PLAN_CATALOG: Readonly<Record<PlanTier, PlanDefinition>> = {
  free: {
    tier: "free",
    name: "Free",
    monthlyPriceUsd: 0,
    annualMonthlyPriceUsd: 0,
    monthlyOrderLimit: 100,
    capabilities: {
      checkoutCro: false,
      productGroups: false,
      qaAndAi: false,
      outboundWebhooks: false,
      mcpAccess: false,
      videoReviews: false,
      incentiveCoupons: false,
      syndicationChannels: ["google_v2_4"],
    },
  },
  starter: {
    tier: "starter",
    name: "Starter",
    monthlyPriceUsd: 49,
    annualMonthlyPriceUsd: 41,
    monthlyOrderLimit: 2500,
    capabilities: {
      checkoutCro: false,
      productGroups: false,
      qaAndAi: false,
      outboundWebhooks: false,
      mcpAccess: false,
      videoReviews: false,
      incentiveCoupons: true,
      syndicationChannels: ["google_v2_4"],
    },
  },
  growth: {
    tier: "growth",
    name: "Growth",
    monthlyPriceUsd: 149,
    annualMonthlyPriceUsd: 125,
    monthlyOrderLimit: 15000,
    capabilities: {
      checkoutCro: true,
      productGroups: true,
      qaAndAi: true,
      outboundWebhooks: true,
      mcpAccess: false,
      videoReviews: true,
      incentiveCoupons: true,
      syndicationChannels: ["google_v2_4", "meta_commerce", "tiktok_shop"],
    },
  },
  scale: {
    tier: "scale",
    name: "Scale",
    monthlyPriceUsd: 499,
    annualMonthlyPriceUsd: 399,
    monthlyOrderLimit: null,
    capabilities: ALL_ON,
  },
  enterprise: {
    tier: "enterprise",
    name: "Enterprise",
    monthlyPriceUsd: null,
    annualMonthlyPriceUsd: null,
    monthlyOrderLimit: null,
    capabilities: ALL_ON,
  },
};

export const isPlanTier = (v: unknown): v is PlanTier =>
  typeof v === "string" && (PLAN_TIERS as readonly string[]).includes(v);
export const isBillingInterval = (v: unknown): v is BillingInterval =>
  typeof v === "string" && (BILLING_INTERVALS as readonly string[]).includes(v);
export const isSubscriptionStatus = (v: unknown): v is SubscriptionStatus =>
  typeof v === "string" && (SUBSCRIPTION_STATUSES as readonly string[]).includes(v);

/** The amount charged per billing cycle: monthly price, or 12 × the annual monthly rate. */
export function planCyclePriceUsd(tier: PlanTier, interval: BillingInterval): number | null {
  const plan = PLAN_CATALOG[tier];
  if (interval === "monthly") return plan.monthlyPriceUsd;
  return plan.annualMonthlyPriceUsd === null ? null : plan.annualMonthlyPriceUsd * 12;
}

export interface TenantEntitlements {
  readonly planTier: PlanTier;
  readonly status: SubscriptionStatus;
  /** False when cancelled or frozen: no paid capability is unlocked. */
  readonly active: boolean;
  /** `past_due` keeps features on while Shopify retries the charge. */
  readonly inGracePeriod: boolean;
  readonly monthlyOrderLimit: number | null;
  readonly capabilities: PlanCapabilities;
}

const NOTHING_UNLOCKED: PlanCapabilities = {
  checkoutCro: false,
  productGroups: false,
  qaAndAi: false,
  outboundWebhooks: false,
  mcpAccess: false,
  videoReviews: false,
  incentiveCoupons: false,
  syndicationChannels: [],
};

/**
 * Resolves what a tenant may use. `trial`, `active` and `past_due` (grace) unlock the tier;
 * `cancelled` and `frozen` unlock nothing and request no orders (limit 0). Core review
 * collection and display are not gated here: FTC 16 CFR 465 forbids suppressing reviews, so
 * a lapsed plan stops paid add-ons, never publication.
 */
export function resolveEntitlements(sub: {
  readonly planTier: PlanTier;
  readonly status: SubscriptionStatus;
}): TenantEntitlements {
  const plan = PLAN_CATALOG[sub.planTier];
  const active = sub.status === "trial" || sub.status === "active" || sub.status === "past_due";
  return {
    planTier: sub.planTier,
    status: sub.status,
    active,
    inGracePeriod: sub.status === "past_due",
    monthlyOrderLimit: active ? plan.monthlyOrderLimit : 0,
    capabilities: active ? plan.capabilities : NOTHING_UNLOCKED,
  };
}

/**
 * What every tenant gets under `BILLING_MODE=disabled` (self-hosted): every capability, every
 * syndication channel and no monthly order limit. No plan or subscription row is consulted.
 */
export const FULL_ENTITLEMENTS: TenantEntitlements = Object.freeze({
  planTier: "enterprise",
  status: "active",
  active: true,
  inGracePeriod: false,
  monthlyOrderLimit: null,
  capabilities: ALL_ON,
});

export function hasCapability(entitlements: TenantEntitlements, cap: BooleanCapability): boolean {
  return entitlements.active && entitlements.capabilities[cap];
}

export function allowsSyndicationChannel(
  entitlements: TenantEntitlements,
  channel: SyndicationChannel,
): boolean {
  return entitlements.active && entitlements.capabilities.syndicationChannels.includes(channel);
}

export type GetEntitlements = (tenantId: string) => Promise<TenantEntitlements>;

export function allowsCapability(
  entitlements: TenantEntitlements | undefined,
  capability: BooleanCapability,
): boolean {
  return entitlements === undefined || hasCapability(entitlements, capability);
}

export function requireCapability(
  entitlements: TenantEntitlements | undefined,
  capability: BooleanCapability,
): void {
  if (!allowsCapability(entitlements, capability)) {
    throw new ReviewError("plan_upgrade_required", { capability });
  }
}

export function requireSyndicationChannel(
  entitlements: TenantEntitlements | undefined,
  channel: SyndicationChannel,
): void {
  if (entitlements !== undefined && !allowsSyndicationChannel(entitlements, channel)) {
    throw new ReviewError("plan_upgrade_required", { capability: "syndicationChannels", channel });
  }
}

/**
 * Maps Shopify `AppSubscriptionStatus` (GraphQL enum or webhook payload, any case). Unknown values
 * fail closed to `cancelled` so an unexpected status never unlocks paid features.
 */
export function mapShopifySubscriptionStatus(raw: string): SubscriptionStatus {
  switch (raw.trim().toUpperCase()) {
    case "ACTIVE":
      return "active";
    case "PENDING":
      return "pending";
    case "TRIAL":
    case "ACCEPTED":
      return "trial";
    case "FROZEN":
      return "frozen";
    case "PAST_DUE":
      return "past_due";
    case "CANCELLED":
    case "DECLINED":
    case "EXPIRED":
    default:
      return "cancelled";
  }
}

export interface SubscriptionUpdate {
  readonly planTier: PlanTier;
  readonly billingInterval: BillingInterval;
  readonly status: SubscriptionStatus;
  readonly externalSubscriptionId: string | null;
  readonly currentPeriodEnd: Date | null;
}

export type SubscriptionUpdateError =
  | "invalid_body"
  | "invalid_plan_tier"
  | "invalid_billing_interval"
  | "invalid_status"
  | "invalid_external_id"
  | "invalid_period_end";

/** Validates an admin/webhook subscription sync. `status` may be a Shopify enum value. */
export function parseSubscriptionUpdate(
  raw: unknown,
): Result<SubscriptionUpdate, SubscriptionUpdateError> {
  if (!isRecord(raw)) return err("invalid_body");
  if (!isPlanTier(raw.planTier)) return err("invalid_plan_tier");
  const interval = raw.billingInterval ?? "monthly";
  if (!isBillingInterval(interval)) return err("invalid_billing_interval");
  if (typeof raw.status !== "string") return err("invalid_status");
  const status = isSubscriptionStatus(raw.status)
    ? raw.status
    : /^[A-Z_]+$/.test(raw.status)
      ? mapShopifySubscriptionStatus(raw.status)
      : null;
  if (status === null) return err("invalid_status");
  const ext = raw.externalSubscriptionId ?? null;
  if (ext !== null && (typeof ext !== "string" || ext.length === 0 || ext.length > 512)) {
    return err("invalid_external_id");
  }
  const end = raw.currentPeriodEnd ?? null;
  let currentPeriodEnd: Date | null = null;
  if (end !== null) {
    currentPeriodEnd = end instanceof Date ? end : typeof end === "string" ? new Date(end) : null;
    if (!currentPeriodEnd || Number.isNaN(currentPeriodEnd.getTime())) {
      return err("invalid_period_end");
    }
  }
  return ok({
    planTier: raw.planTier,
    billingInterval: interval,
    status,
    externalSubscriptionId: ext,
    currentPeriodEnd,
  });
}

export const DEFAULT_SUBSCRIPTION = {
  planTier: "starter",
  billingInterval: "monthly",
  status: "trial",
} as const satisfies {
  planTier: PlanTier;
  billingInterval: BillingInterval;
  status: SubscriptionStatus;
};
