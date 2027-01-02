import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { DEFAULT_REQUEST_POLICY, DEFAULT_REVIEWS_PROFILE } from "../domain/reviews-profile.ts";
import { SHOPIFY_EXTENSIONS } from "../domain/shopify-extensions.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import { countExhaustedPendingOrderEvents } from "../store/pending-order-events.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import {
  metafieldSyncCounts,
  setupCounts,
  tenantInstall,
  updateShopifyLeadUserIds,
} from "../store/setup-status.ts";
import { activePolicy } from "../store/tenants.ts";
import { getWidgetRefreshProgress, type WidgetRefreshProgress } from "../store/widget-refresh.ts";
import type { ReviewCore } from "./review-core.ts";

/**
 * The Admin API scopes each Shopify capability needs. Together they are exactly the
 * `[access_scopes]` of `shopify.app.toml`.
 */
export const SHOPIFY_CAPABILITY_SCOPES = {
  orders: ["read_orders", "read_customers", "read_fulfillments"],
  metafields: ["write_products"],
  discounts: ["write_discounts"],
} as const;
export type ShopifyCapability = keyof typeof SHOPIFY_CAPABILITY_SCOPES;
export const SHOPIFY_REQUIRED_SCOPES: readonly string[] =
  Object.values(SHOPIFY_CAPABILITY_SCOPES).flat();
/** Without these the app cannot see a store's orders, so it is not authorized at all. */
export const SHOPIFY_CORE_SCOPES: readonly string[] = ["read_orders"];

/** The required scopes a grant lacks. Shopify's `write_x` includes `read_x`. */
function missingScopes(granted: readonly string[], required: readonly string[]): string[] {
  const has = new Set(granted);
  return required.filter((scope) => !has.has(scope) && !has.has(scope.replace(/^read_/, "write_")));
}

/**
 * A readiness snapshot for onboarding. It carries no secret, token, or token hash. This server
 * always fills every field; the Round 4 fields are optional only so Studio fixtures written
 * before them still type.
 */
export interface SetupStatus {
  readonly tenantId: string;
  readonly publicKey: string;
  /**
   * Migration rehearsal: rating metafield sync is off, so the host's ratings stay those of the
   * incumbent app until a lead activates cutover.
   */
  readonly migrationMode?: boolean;
  readonly host: {
    readonly kind: "shopify" | "commerce";
    readonly shopDomain: string | null;
    readonly storefrontBaseUrl: string | null;
    readonly deployment: string | null;
    /** The install row is live and the tenant is active. */
    readonly installed?: boolean;
    /**
     * Shopify: installed, a token exchange succeeded and none failed since, and no core scope
     * is missing. Commerce installs through OAuth, so installed is authorized.
     */
    readonly authorized?: boolean;
    readonly scopesGranted?: readonly string[];
    /** Shopify: the required scopes the grant lacks, core or not. */
    readonly missingScopes?: readonly string[];
    /** Shopify: whether the grant holds every scope each capability needs. */
    readonly capabilityScopes?: { readonly [C in ShopifyCapability]: boolean };
    /** The last token exchange failure code, such as `exchange_refused`. */
    readonly tokenExchangeError?: string | null;
    /** Installed and authorized: the app can act in the store. */
    readonly connected: boolean;
  };
  readonly metafieldSync: {
    readonly enabled: boolean;
    readonly syncedProducts: number;
    readonly pendingProducts: number;
    readonly failedProducts: number;
    readonly lastSyncedAt: Date | null;
    /** The resumable job that rewrites every product widget after a widget settings change. */
    readonly widgetRefresh?: WidgetRefreshProgress;
    /** Compact widget refresh progress fields read by Studio's setup status panel. */
    readonly refreshProgress?: {
      readonly pendingJobs: number;
      readonly processedProducts: number;
      readonly failedProducts: number;
    };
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
    readonly openRemoderationItems?: number;
  };
  readonly shopifyExtensions: typeof SHOPIFY_EXTENSIONS;
  /** Buffered order events out of background retries; only their `orders/create` replays them. */
  readonly pendingOrderEvents?: { readonly exhausted: number };
}

export interface CutoverInput {
  /** The merchant confirms the incumbent reviews app no longer writes ratings or sends requests. */
  readonly confirmIncumbentDisabled: true;
  /** Default `true`. */
  readonly enableMetafieldSync?: boolean;
  /** Default `false`: requests stay as they are unless asked. */
  readonly enableRequests?: boolean;
}

export interface CutoverResult {
  readonly metafieldSyncEnabled: boolean;
  readonly requestsEnabled: boolean;
  /** Products queued to push their rating to the host because this cutover turned sync on. */
  readonly productsQueued: number;
}

export type ReconnectOutcome =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface SetupStatusService {
  setupStatus(tenantId: string): Promise<SetupStatus>;
  /** Present when the server can run a Shopify token exchange. */
  readonly reconnectShopify?: (tenantId: string, sessionToken: string) => Promise<ReconnectOutcome>;
  /** Lead only. Adds then removes Shopify user ids; refuses to leave the store with no lead. */
  updateShopifyLeads?(
    tenantId: string,
    change: { readonly add: readonly string[]; readonly remove: readonly string[] },
    actor: Actor,
  ): Promise<readonly string[]>;
  /** Lead only. Ends migration rehearsal through the profile, so the change is audited. */
  activateCutover?(tenantId: string, input: CutoverInput, actor: Actor): Promise<CutoverResult>;
}

export interface SetupStatusServiceDeps {
  readonly pool: pg.Pool;
  /** Ages buffered order events. Default: the system clock. */
  readonly clock?: Clock;
  /** The mail provider this deployment sends through; requests pause unless the tenant picks it. */
  readonly mailProvider?: string;
  /** Enables `activateCutover`. Pass the server's wrapped core so widget refreshes still run. */
  readonly core?: Pick<ReviewCore, "exportProfile" | "planProfile" | "applyProfile">;
  readonly reconnectShopify?: (tenantId: string, sessionToken: string) => Promise<ReconnectOutcome>;
}

function tenantIdOf(raw: string): string {
  if (!isUuid(raw)) throw new ReviewError("not_found");
  return raw.toLowerCase();
}

export function createSetupStatusService(deps: SetupStatusServiceDeps): SetupStatusService {
  const { core } = deps;
  const clock = deps.clock ?? systemClock;
  return {
    ...(deps.reconnectShopify ? { reconnectShopify: deps.reconnectShopify } : {}),

    async updateShopifyLeads(rawTenantId, change, actor) {
      requireLead(actor);
      const tenantId = tenantIdOf(rawTenantId);
      const leads = await withTenantTransaction(deps.pool, tenantId, (db) =>
        updateShopifyLeadUserIds(db, tenantId, change),
      );
      if (leads === undefined) throw new ReviewError("not_found");
      return leads;
    },

    ...(core
      ? {
          async activateCutover(rawTenantId: string, input: CutoverInput, actor: Actor) {
            requireLead(actor);
            const tenantId = tenantIdOf(rawTenantId);
            const current = await core.exportProfile(tenantId);
            const metafieldSyncEnabled = input.enableMetafieldSync ?? true;
            const requestsEnabled =
              input.enableRequests === true || current.profile.requestPolicy.enabled;
            const proposal = {
              ...current.profile,
              widgets: { ...current.profile.widgets, metafieldSyncEnabled },
              requestPolicy: { ...current.profile.requestPolicy, enabled: requestsEnabled },
            };
            const plan = await core.planProfile(tenantId, proposal);
            const applied = await core.applyProfile(
              tenantId,
              proposal,
              { tenantId, baseVersion: current.version, planHash: plan.planHash },
              actor,
            );
            return {
              metafieldSyncEnabled,
              requestsEnabled,
              productsQueued: applied.ratingSyncQueued ?? 0,
            };
          },
        }
      : {}),

    async setupStatus(rawTenantId) {
      const tenantId = tenantIdOf(rawTenantId);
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
        const widgetRefresh = await getWidgetRefreshProgress(db, tenantId);
        const counts = await setupCounts(db, tenantId);
        const widgets = profile?.widgets ?? DEFAULT_REVIEWS_PROFILE.widgets;
        const experiments = profile?.checkoutCro.experiments ?? [];
        const exhausted = await countExhaustedPendingOrderEvents(db, tenantId, clock.now());
        const installed = install.connected;
        const ready = (capability: ShopifyCapability) =>
          missingScopes(install.scopes, SHOPIFY_CAPABILITY_SCOPES[capability]).length === 0;
        const scopes =
          install.host === "shopify"
            ? {
                missingScopes: missingScopes(install.scopes, SHOPIFY_REQUIRED_SCOPES),
                capabilityScopes: {
                  orders: ready("orders"),
                  metafields: ready("metafields"),
                  discounts: ready("discounts"),
                },
              }
            : {};
        const authorized =
          install.host === "commerce"
            ? installed
            : installed &&
              install.authorizedAt !== null &&
              install.tokenExchangeError === null &&
              missingScopes(install.scopes, SHOPIFY_CORE_SCOPES).length === 0;
        return {
          tenantId,
          publicKey: install.publicKey,
          migrationMode: !widgets.metafieldSyncEnabled,
          host: {
            kind: install.host,
            shopDomain: install.shopDomain ?? profile?.host.shopDomain ?? null,
            storefrontBaseUrl: profile?.host.storefrontBaseUrl ?? null,
            deployment: install.deployment ?? profile?.host.deployment ?? null,
            installed,
            authorized,
            scopesGranted: install.scopes,
            ...scopes,
            tokenExchangeError: install.tokenExchangeError,
            connected: installed && authorized,
          },
          metafieldSync: {
            enabled: widgets.metafieldSyncEnabled,
            ...sync,
            widgetRefresh,
            refreshProgress: {
              pendingJobs: widgetRefresh.pendingJobs,
              processedProducts: widgetRefresh.processedProducts,
              failedProducts: widgetRefresh.failedProducts,
            },
          },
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
          pendingOrderEvents: { exhausted },
        };
      });
    },
  };
}
