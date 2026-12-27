import type pg from "pg";
import { ReviewError } from "../domain/errors.ts";
import { DEFAULT_REQUEST_POLICY, DEFAULT_REVIEWS_PROFILE } from "../domain/reviews-profile.ts";
import { SHOPIFY_EXTENSIONS } from "../domain/shopify-extensions.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import { metafieldSyncCounts, setupCounts, tenantInstall } from "../store/setup-status.ts";
import { activePolicy } from "../store/tenants.ts";

/** A readiness snapshot for onboarding. It carries no secret, token, or token hash. */
export interface SetupStatus {
  readonly tenantId: string;
  readonly publicKey: string;
  readonly host: {
    readonly kind: "shopify" | "commerce";
    readonly shopDomain: string | null;
    readonly storefrontBaseUrl: string | null;
    readonly deployment: string | null;
    readonly connected: boolean;
  };
  readonly metafieldSync: {
    readonly enabled: boolean;
    readonly syncedProducts: number;
    readonly pendingProducts: number;
    readonly failedProducts: number;
    readonly lastSyncedAt: Date | null;
  };
  readonly requests: {
    readonly enabled: boolean;
    readonly senderAdapter: string;
    readonly senderConfigured: boolean;
    /** This deployment can send mail. Without that no choice the merchant makes sends a request. */
    readonly senderAvailable: boolean;
    readonly delayBasis: string;
    readonly delayDays: number;
  };
  readonly publishPolicy: {
    readonly autoPublishClean: boolean;
    readonly decisionSlaHours: number;
    readonly deadlineDays: number;
  };
  readonly counts: {
    readonly pendingModeration: number;
    readonly activeAlerts: number;
    readonly publishedReviews: number;
    readonly decidedReviews: number;
    readonly pendingQuestions: number;
    readonly rejectedReviews?: number;
    readonly hiddenReviews?: number;
    readonly publishedQuestions?: number;
    readonly hiddenQuestions?: number;
    readonly productGroups: number;
    readonly runningExperiments: number;
    readonly outboundWebhooks: number;
    readonly retailTargets: number;
  };
  readonly shopifyExtensions: typeof SHOPIFY_EXTENSIONS;
}

export interface SetupStatusService {
  setupStatus(tenantId: string): Promise<SetupStatus>;
}

export interface SetupStatusServiceDeps {
  readonly pool: pg.Pool;
  /** The mail provider this deployment sends through; requests pause unless the tenant picks it. */
  readonly mailProvider?: string;
}

export function createSetupStatusService(deps: SetupStatusServiceDeps): SetupStatusService {
  return {
    async setupStatus(rawTenantId) {
      if (!isUuid(rawTenantId)) throw new ReviewError("not_found");
      const tenantId = rawTenantId.toLowerCase();
      return withTenantTransaction(deps.pool, tenantId, async (db) => {
        const install = await tenantInstall(db, tenantId);
        if (!install) throw new ReviewError("not_found");
        const profile = (await activeProfileRevision(db, tenantId))?.profile;
        const requestPolicy =
          (await activeRequestPolicy(db, tenantId))?.config ??
          profile?.requestPolicy ??
          DEFAULT_REQUEST_POLICY;
        const publishPolicy = (await activePolicy(db, tenantId)).config;
        const sync = await metafieldSyncCounts(db, tenantId);
        const counts = await setupCounts(db, tenantId);
        const widgets = profile?.widgets ?? DEFAULT_REVIEWS_PROFILE.widgets;
        const experiments = profile?.checkoutCro.experiments ?? [];
        return {
          tenantId,
          publicKey: install.publicKey,
          host: {
            kind: install.host,
            shopDomain: install.shopDomain ?? profile?.host.shopDomain ?? null,
            storefrontBaseUrl: profile?.host.storefrontBaseUrl ?? null,
            deployment: install.deployment ?? profile?.host.deployment ?? null,
            connected: install.connected,
          },
          metafieldSync: { enabled: widgets.metafieldSyncEnabled, ...sync },
          requests: {
            enabled: requestPolicy.enabled,
            senderAdapter: requestPolicy.senderAdapter,
            senderConfigured: deps.mailProvider === requestPolicy.senderAdapter,
            senderAvailable: deps.mailProvider !== undefined,
            delayBasis: requestPolicy.delayBasis,
            delayDays: requestPolicy.delayDays,
          },
          publishPolicy: {
            autoPublishClean: publishPolicy.auto_publish_clean,
            decisionSlaHours: publishPolicy.decision_sla_hours,
            deadlineDays: publishPolicy.deadline_days,
          },
          counts: {
            ...counts,
            runningExperiments: experiments.filter((e) => e.status === "running").length,
          },
          shopifyExtensions: SHOPIFY_EXTENSIONS,
        };
      });
    },
  };
}
