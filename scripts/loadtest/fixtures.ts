import { randomUUID } from "node:crypto";
import type { Actor } from "../../src/domain/actor.ts";
import type { Environment } from "./bootstrap.ts";

export type PlanName = "starter" | "growth" | "scale" | "cancelled";

export const WEBHOOK_STORM_FIXTURE = { tenantLabel: "race-webhooks", orderId: 770_001 } as const;

export interface FixtureTenant {
  readonly id: string;
  readonly publicKey: string;
  readonly shopKey: string;
  readonly host: "shopify" | "commerce";
}

export const LEAD: Extract<Actor, { kind: "person" }> = {
  kind: "person",
  id: "loadtest-lead",
  role: "lead",
};

let shopSequence = 0;

export async function setPlan(
  environment: Environment,
  tenantId: string,
  plan: PlanName,
): Promise<void> {
  if (plan === "starter") {
    await environment.deps.billing.recordSubscriptionUpdate(tenantId, {
      planTier: "starter",
      status: "active",
    });
    return;
  }
  await environment.deps.billing.recordSubscriptionUpdate(tenantId, {
    planTier: plan === "growth" ? "growth" : "scale",
    status: plan === "cancelled" ? "cancelled" : "active",
  });
}

export async function createFixtureTenant(
  environment: Environment,
  label: string,
  plan: PlanName,
  host: "shopify" | "commerce" = "shopify",
): Promise<FixtureTenant> {
  shopSequence += 1;
  const slug = `lt-${label}-${randomUUID().slice(0, 8)}`;
  const shopKey = host === "shopify" ? `${slug}.myshopify.com` : `${slug}-org`;
  const created = await environment.deps.core.createTenant({ host, shopKey });
  await setPlan(environment, created.id, plan);
  await environment.database.owner.query(
    `insert into host_install
       (tenant_id, host, deployment, shop_domain, install_state, installed_at, updated_at)
     values ($1, $2, $3, $4, 'installed', now(), now())`,
    [
      created.id,
      host,
      host === "shopify" ? String(800_000_000 + shopSequence) : "default",
      shopKey,
    ],
  );
  return { id: created.id, publicKey: created.publicKey, shopKey, host };
}

export async function publishReview(
  environment: Environment,
  tenantId: string,
  tag: string,
  overrides: {
    readonly productId?: string;
    readonly title?: string;
    readonly body?: string;
    readonly rating?: number;
    readonly displayName?: string;
  } = {},
): Promise<string> {
  const { reviewId } = await environment.deps.core.submitReview(tenantId, {
    subject: { kind: "product", productId: overrides.productId ?? "fixture-product" },
    content: {
      title: overrides.title ?? `Fixture ${tag}`,
      body: overrides.body ?? `Fixture review ${tag}: sturdy, arrived on time, works as described.`,
      rating: overrides.rating ?? 4,
    },
    author: { customerId: `cust-${tag}`, displayName: overrides.displayName ?? `Buyer ${tag}` },
    order: { orderId: `order-${tag}`, lineItemId: `line-${tag}` },
  });
  await environment.deps.core.decide(
    tenantId,
    reviewId,
    { action: "publish", revision: 1 },
    LEAD,
    `publish-${tag}-${randomUUID()}`,
  );
  return reviewId;
}

export function fixedOffsetClock(offsetMs = 0) {
  let offset = offsetMs;
  return {
    now: () => new Date(Date.now() + offset),
    advance(ms: number) {
      offset += ms;
    },
  };
}
