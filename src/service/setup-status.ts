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
    /**
     * The address the install callback finds this tenant by. Installing any other address makes a
     * new tenant. `shopDomain` comes from the editable profile when nothing is installed.
     */
    readonly shopKey: string;
    /** This API holds the app credentials for the host, so its install route answers. */
    readonly installConfigured: boolean;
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
    /** The sending method that emails customers from this deployment, or null when none does. */
    readonly deploymentSender: string | null;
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
    readonly productGroups: number;
    readonly runningExperiments: number;
    readonly outboundWebhooks: number;
    readonly retailTargets: number;
  };
  readonly shopifyExtensions: typeof SHOPIFY_EXTENSIONS;
}

/** What `GET /v1/admin/setup` answers: the tenant's snapshot and what the person asking may do. */
export interface SetupAnswer extends SetupStatus {
  readonly viewerIsLead: boolean;
}

export interface SetupStatusService {
  setupStatus(tenantId: string): Promise<SetupStatus>;
}

export interface SetupStatusServiceDeps {
  readonly pool: pg.Pool;
  /** The mail provider this deployment sends through; requests pause unless the tenant picks it. */
  readonly mailProvider?: string;
  /** Hosts this API serves an install route for. */
  readonly installHosts?: readonly string[];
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
            shopKey: install.shopKey,
            installConfigured: deps.installHosts?.includes(install.host) ?? false,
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
            // The capture provider records mail and sends none.
            deploymentSender:
              deps.mailProvider && deps.mailProvider !== "capture" ? deps.mailProvider : null,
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
