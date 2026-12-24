import type { AdminSetupStatus } from "../src/client.ts";

type SetupOverrides = Partial<Omit<AdminSetupStatus, "host">> & {
  readonly host?: Partial<AdminSetupStatus["host"]>;
};

/** A complete setup status payload; `host` overrides merge into the default host. */
export function setupStatus(overrides: SetupOverrides = {}): AdminSetupStatus {
  const { host, ...rest } = overrides;
  return {
    tenantId: "00000000-0000-4000-8000-000000000001",
    publicKey: "pk_sample_fieldwork",
    viewerIsLead: true,
    metafieldSync: {
      enabled: true,
      syncedProducts: 3,
      pendingProducts: 1,
      failedProducts: 0,
      lastSyncedAt: new Date("2026-03-04T18:00:00.000Z"),
    },
    requests: {
      enabled: true,
      senderAdapter: "capture",
      senderConfigured: true,
      deploymentSender: "resend",
      delayBasis: "delivered",
      delayDays: 7,
    },
    publishPolicy: { autoPublishClean: false, decisionSlaHours: 48, deadlineDays: 14 },
    counts: {
      pendingModeration: 4,
      activeAlerts: 1,
      publishedReviews: 120,
      decidedReviews: 9,
      pendingQuestions: 2,
      productGroups: 1,
      runningExperiments: 2,
      outboundWebhooks: 1,
      retailTargets: 0,
    },
    shopifyExtensions: {
      appEmbed: "reviews-core",
      starRatingBlock: "star-rating",
      productReviewsBlock: "reviews",
      checkoutBlock: "archway-checkout-social-proof",
      customerAccountBlock: "archway-order-reviews",
    },
    ...rest,
    host: {
      kind: "shopify",
      shopKey: "fieldwork-goods.myshopify.com",
      installConfigured: true,
      shopDomain: "fieldwork-goods.myshopify.com",
      storefrontBaseUrl: "https://fieldworkgoods.example.com",
      deployment: null,
      connected: true,
      ...host,
    },
  };
}
