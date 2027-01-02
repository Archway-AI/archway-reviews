import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { TranslationService } from "../service/translation.ts";
import type pg from "pg";
import type { GetEntitlements } from "../domain/billing.ts";
import type { Keyring } from "../domain/keyring.ts";
import type { Clock } from "../domain/deadline.ts";
import type { AttributionService } from "../service/attribution.ts";
import type { CanonicalImportService } from "../service/canonical-import.ts";
import type { CheckoutCroService } from "../service/checkout-cro.ts";
import type { CollectionService } from "../service/collection.ts";
import type { ReviewsConfigService } from "../service/config-v1.ts";
import type { CustomQuestionService } from "../service/custom-questions.ts";
import type { GoogleFeedService } from "../service/google-feed.ts";
import type { HelpfulnessService } from "../service/helpfulness.ts";
import {
  createManualReviewRequester,
  type HistoricalOrderBackfill,
  type ManualReviewRequester,
} from "../service/historical-order-backfill.ts";
import type { ImportPictures } from "../service/import-pictures.ts";
import type { IntegrationDeliveryService } from "../service/integration-delivery.ts";
import type { ImportService } from "../service/importers.ts";
import type { IncentiveService } from "../service/incentives.ts";
import type { GetMediaBlob, GetMediaBlobStream } from "../service/media-storage.ts";
import type { ProductGroupService } from "../service/product-groups.ts";
import { createPublicReads } from "../service/public-reads.ts";
import type { DraftProvider, QaAndAiService, SummarizeProvider } from "../service/qa-and-ai.ts";
import type { ReplyService } from "../service/replies.ts";
import type { RemoderationService } from "../service/remoderation.ts";
import type { RequestService } from "../service/requests.ts";
import type { RetailSyndicationDeliveryService } from "../service/retail-syndication-delivery.ts";
import type { ReviewCore } from "../service/review-core.ts";
import type { SamplingService } from "../service/sampling.ts";
import type { ShopAppSyncService } from "../service/shop-app-sync.ts";
import type { AnalyticsService } from "../service/analytics.ts";
import { createStoreReviews } from "../service/store-reviews.ts";
import type { SetupStatusService } from "../service/setup-status.ts";
import type { SyndicationFeedService } from "../service/syndication-feed.ts";
import type { VideoProcessingService } from "../service/video-processing.ts";
import type { BillingService, OutboundWebhookService } from "../service/webhooks-and-billing.ts";
import { createAdminModerationHandler, jsonResponse } from "./admin-moderation.ts";
import { createAdminProfileHandler, type AdminAuthContext } from "./admin-profile.ts";
import { ADMIN_REMODERATION_ROUTE, createAdminRemoderationHandler } from "./admin-remoderation.ts";
import { createCanonicalImportHandler } from "./canonical-import.ts";
import {
  createAdminExperimentsHandler,
  createCheckoutBlocksHandler,
  createCommerceCheckoutBlocksHandler,
  type CheckoutBlockTenantBinding,
} from "./checkout-blocks.ts";
import { createCollectionHandler } from "./collection.ts";
import { createAdminIntegrationsHandler } from "./ecosystem-integrations.ts";
import { FLOW_ACTIONS_PATH_PREFIX } from "./shopify-flow-actions.ts";
import { applyAdminResponseHeaders, UNAUTHORIZED, type AdminAuthResult } from "./console-auth.ts";
import { createConfigV1HttpHandler } from "./config-v1.ts";
import { createCustomQuestionsHandler } from "./custom-questions.ts";
import {
  createCustomerAccountReviewsHandler,
  type CustomerAccountReviewsHandlerDeps,
} from "./customer-account.ts";
import { createGoogleFeedHandler } from "./google-feed.ts";
import { createAdminHelpfulnessHandler, createHelpfulnessHandler } from "./helpfulness.ts";
import type { createHostOAuthHandler } from "./host-oauth.ts";
import { createAdminEmailTemplatesHandler, type SenderAdapterCheck } from "./email-templates.ts";
import { createAdminIncentivesHandler } from "./incentives.ts";
import { createMcpHttpHandler, type ReviewsMcpServer } from "./mcp.ts";
import { createProductGroupsHandler } from "./product-groups.ts";
import { createPublicReadHandler } from "./public-read.ts";
import {
  matchStorefrontRoute,
  storefrontHandler,
  withPathname,
  type StorefrontHandler,
  type StorefrontMatch,
} from "./public-routes.ts";
import { createAdminQrHandler, createPublicQrHandler, PUBLIC_QR_ROUTE } from "./qr.ts";
import { createAdminQaAndAiHandler, createPublicQaAndAiHandler } from "./qa-and-ai.ts";
import { createRetailSyndicationHandler } from "./retail-syndication.ts";
import { createAdminSamplingHandler, createPublicSamplingHandler } from "./sampling.ts";
import { createShopifyCheckoutBlocksHandler } from "./shopify-checkout-blocks.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import {
  adminRequestRateGate,
  publicEndpointRateGate,
  publicReadRateGate,
  type SharedRateLimit,
} from "./rate-limit.ts";
import { createStoreReviewsHandler } from "./store-reviews.ts";
import { createSyndicationFeedHandler } from "./syndication-feed.ts";
import { createAdminAttributionHandler, createPublicTelemetryHandler } from "./telemetry.ts";
import { createAdminWebhooksAndBillingHandler } from "./webhooks-and-billing.ts";
import { findActiveTenantByPublicKey } from "../store/tenants.ts";
import { createWebhooksHandler, type WebhooksHandlerDeps } from "./webhooks.ts";

export interface ReviewsAppRouterDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly core: ReviewCore;
  readonly cro: CheckoutCroService;
  readonly requests: RequestService;
  readonly collection: CollectionService;
  readonly feed: GoogleFeedService;
  readonly mcp: ReviewsMcpServer;
  /**
   * Enables the widget beacon `POST /v1/:publicKey/telemetry` and
   * `GET /v1/admin/attribution/summary`.
   */
  readonly attribution?: AttributionService;
  /** Enables canonical Estate Config-as-Code routes (`/v1/config/*`). */
  readonly configV1?: ReviewsConfigService;
  readonly authenticateAdmin: ((request: Request) => Promise<AdminAuthContext | null>) & {
    readonly detailed?: (request: Request) => Promise<AdminAuthResult>;
  };
  readonly resolveCheckoutTenant: (request: Request) => Promise<CheckoutBlockTenantBinding | null>;
  /** Enables `POST /v1/checkout-blocks/commerce-render` (`CHECKOUTBLOCKS1B-v1` single-block adapter). */
  readonly resolveCommerceCheckoutTenant?: (
    request: Request,
  ) => Promise<CheckoutBlockTenantBinding | null>;
  /** Optional static Commerce signing secret; verifies HMAC before Postgres tenant lookup. */
  readonly commerceCheckoutSigningSecret?: string;
  readonly webhooks?: Omit<WebhooksHandlerDeps, "requests" | "clock">;
  /** Enables dedicated S2S `/v1/host/shopify/shell/*` lifecycle & GDPR bridge. */
  readonly shopifyShellBridge?: (request: Request) => Promise<Response>;
  readonly hostOAuth?: ReturnType<typeof createHostOAuthHandler>;
  /** Enables `POST /v1/admin/reviews/:reviewId/replies`. */
  readonly replies?: ReplyService;
  /** `POST /v1/admin/requests/manual`. Default: `createManualReviewRequester` on `pool` and `keyring`. */
  readonly manualRequests?: ManualReviewRequester;
  /** Keys the default manual requester's synthetic order IDs. Without one it refuses each request. */
  readonly keyring?: Keyring;
  /** Enables `POST /v1/admin/orders/backfill`. It needs the host session only the server has. */
  readonly orderBackfill?: HistoricalOrderBackfill;
  /** Enables `/v1/admin/imports`. */
  readonly importer?: ImportService;
  /** Enables `/v1/admin/remoderation` overlap conflict review and resolution. */
  readonly remoderation?: RemoderationService;
  /** Enables `/v1/admin/imports/pictures`. */
  readonly importPictures?: ImportPictures;
  /** Enables `POST /v1/import/canonical-ndjson` (`archway.migration.v1` backfill). */
  readonly canonicalImporter?: CanonicalImportService;
  /** Enables `/v1/admin/product-groups*` and the public group rollup/reviews reads. */
  readonly productGroups?: ProductGroupService;
  /** Enables `GET /v1/admin/setup`. */
  readonly setupStatus?: SetupStatusService;
  readonly analytics?: AnalyticsService;
  /** Enables `/v1/admin/feeds`, `/v1/admin/feeds/:channel/rotate` and `/v1/feeds/:channel/:token`. */
  readonly syndicationFeed?: SyndicationFeedService;
  /** Enables `POST /v1/checkout-blocks/shopify-render` (Shopify Plus Checkout UI Extension). */
  readonly shopifyCheckout?: {
    readonly clientId: string;
    readonly clientSecret: string;
    readonly allowedOrigins?: readonly string[];
  };
  /**
   * Enables `POST /v1/:publicKey/reviews/:reviewId/vote`, `POST .../report` and
   * `GET /v1/admin/reviews/:reviewId/reports`.
   */
  readonly helpfulness?: HelpfulnessService;
  /** Enables Product Q&A, custom buyer attributes, and governed AI summary/draft routes. */
  readonly qaAndAi?: QaAndAiService;
  readonly aiSummarizeProvider?: SummarizeProvider;
  readonly aiDraftProvider?: DraftProvider;
  /**
   * Enables `/v1/admin/custom-questions*`, the public `custom-questions` and `attribute-summary`
   * reads, and `POST /v1/collect/:token/reviews/:reviewId/attributes`.
   */
  readonly customQuestions?: CustomQuestionService;
  /** Cached AI review translation. Present only when an AI provider is configured. */
  readonly translations?: TranslationService;
  readonly incentives?: IncentiveService;
  /** Holds `POST /v1/admin/requests/test-send` to the tenant's `senderAdapter`. */
  readonly checkTestSendAdapter?: (tenantId: string) => Promise<SenderAdapterCheck>;
  /** Enables `/v1/admin/sampling/*` and the public `/v1/sample/:token` form and submit. */
  readonly sampling?: SamplingService;
  readonly outboundWebhooks?: OutboundWebhookService;
  /** Enables `/v1/admin/integrations*` (Klaviyo, helpdesks, loyalty, Flow action runs). */
  readonly integrations?: IntegrationDeliveryService;
  /**
   * Enables `POST /v1/shopify/flow/actions/:handle`. The handler checks the Shopify HMAC itself,
   * so the route is public.
   */
  readonly shopifyFlowActions?: (request: Request) => Promise<Response>;
  readonly billing?: BillingService;
  readonly getEntitlements?: GetEntitlements;
  /** Holds per-IP public limits across worker processes. Default: per process. */
  readonly sharedRateLimit?: SharedRateLimit;
  /**
   * Public storefront reads allowed per client IP per minute, across every public read route.
   * Default 600. 0 disables the limit.
   */
  readonly publicReadRateLimitPerMinute?: number;
  /**
   * Admin, Config-as-Code and MCP requests allowed per client IP per minute, counted before
   * authentication. Default 600. 0 disables the limit.
   */
  readonly adminRateLimitPerMinute?: number;
  /**
   * Unauthenticated `/v1/collect/*`, `/v1/unsubscribe/*`, `/v1/feeds/*` and `/v1/auth/*` requests
   * allowed per client IP per minute, per route family, counted before any database read.
   * Default 1200. 0 disables the limit.
   */
  readonly publicEndpointRateLimitPerMinute?: number;
  /**
   * `/v1/checkout-blocks/render` requests allowed per client IP per minute. The host platform calls
   * it for every merchant's checkouts from a few addresses, so it has its own, larger budget.
   * Default 12000. 0 disables the limit.
   */
  readonly checkoutRenderRateLimitPerMinute?: number;
  /**
   * `POST /v1/:publicKey/reviews` and `POST /v1/public/:publicKey/products/:id/questions` allowed
   * per client IP per minute, counted before the body or key is read. Default 30. 0 disables it.
   */
  readonly publicWriteIpRateLimitPerMinute?: number;
  /** Enables `/v1/admin/syndication/*` (retail partner targets, deliveries, GSR eligibility). */
  readonly retailSyndicationDelivery?: RetailSyndicationDeliveryService;
  /** Enables Shop sync, ingestion and local intake history under `/v1/admin/shop-app/`. */
  readonly shopAppSync?: ShopAppSyncService;
  /** Enables `/v1/webhooks/video/cloudflare_stream` and `/v1/webhooks/video/mux`. */
  readonly videoProcessing?: Pick<VideoProcessingService, "handleProviderWebhook">;
  /** Enables `GET /v1/customer-account/orders/:orderId/reviews` (Shopify Customer Accounts UI Extension). */
  readonly customerAccount?: Omit<
    CustomerAccountReviewsHandlerDeps,
    "pool" | "clock" | "incentives" | "getEntitlements"
  >;
  readonly getMediaBlob?: GetMediaBlob;
  readonly getMediaBlobStream?: GetMediaBlobStream;
  readonly publicBaseUrl?: string;
  readonly mediaCacheMaxAgeSec?: number;
  readonly videoProcessorConfigured?: boolean;
  readonly canUploadVideo?: (tenantId: string) => Promise<boolean>;
  /** Readiness probe; defaults to `select 1` on `pool`. */
  readonly checkReady?: () => Promise<boolean>;
  /** TTL in ms for caching settled `/readyz` results (single-flight always applies). Default 0. */
  readonly readyCacheTtlMs?: number;
  /** RFC 9728 metadata served at `/.well-known/oauth-protected-resource` when set. */
  readonly protectedResourceMetadata?: () => unknown;
  /** Serves the `GET /docs` API explorer. Default: on unless `NODE_ENV` is `production`. */
  readonly enableApiDocs?: boolean;
}

/** Written by `node scripts/generate-openapi.ts`. An image without it answers 404. */
const OPENAPI_SPEC_URL = new URL("../../schemas/openapi.v1.json", import.meta.url);

const API_DOCS_STYLE = `body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem;color:#1d1d1f}
h2{margin-top:2rem;border-bottom:1px solid #ddd}details{margin:.25rem 0}summary{cursor:pointer}
code{font:13px ui-monospace,monospace}.m{display:inline-block;width:4.5rem;font-weight:600;text-transform:uppercase}
dl{margin:.5rem 0 1rem 5rem}dt{font-weight:600}dd{margin:0 0 .25rem 1rem}`;

const API_DOCS_SCRIPT = `(async () => {
  const root = document.getElementById("ops");
  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  let spec;
  try {
    const response = await fetch("/v1/openapi.json", { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error("HTTP " + response.status);
    spec = await response.json();
  } catch (error) {
    root.replaceChildren(el("p", "Could not load /v1/openapi.json: " + error.message));
    return;
  }
  document.getElementById("title").textContent = spec.info.title + " " + spec.info.version;
  const deref = (item) =>
    item && item.$ref ? item.$ref.split("/").slice(1).reduce((at, key) => at[key], spec) : item;
  const groups = new Map();
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of ["get", "put", "post", "patch", "delete"]) {
      const op = item[method];
      if (!op) continue;
      const tag = (op.tags || ["Other"])[0];
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag).push({ method, path, op, params: [...(item.parameters || []), ...(op.parameters || [])] });
    }
  }
  const sections = [];
  for (const tag of [...groups.keys()].sort()) {
    const section = el("section");
    section.append(el("h2", tag));
    for (const { method, path, op, params } of groups.get(tag)) {
      const details = el("details");
      const summary = el("summary");
      summary.append(el("span", method, "m"), el("code", path), " " + (op.summary || ""));
      const facts = el("dl");
      const fact = (term, value) => facts.append(el("dt", term), el("dd", value));
      if (op.description) fact("Description", op.description);
      const security = op.security || spec.security || [];
      fact("Auth", security.map((s) => Object.keys(s).join(" + ") || "none").join(" or ") || "none");
      for (const param of params.map(deref)) {
        fact("Param " + param.name, param.in + (param.required ? ", required" : "") + (param.description ? ": " + param.description : ""));
      }
      const body = deref(op.requestBody);
      if (body) fact("Body", Object.keys(body.content || {}).join(", ") + (body.required ? ", required" : ""));
      fact("Responses", Object.keys(op.responses || {}).join(", "));
      details.append(summary, facts);
      section.append(details);
    }
    sections.push(section);
  }
  root.replaceChildren(...sections);
})();`;

const sha256Source = (source: string) =>
  `'sha256-${createHash("sha256").update(source).digest("base64")}'`;

const API_DOCS_CSP = [
  "default-src 'none'",
  `script-src ${sha256Source(API_DOCS_SCRIPT)}`,
  `style-src ${sha256Source(API_DOCS_STYLE)}`,
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const API_DOCS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Archway Reviews API</title>
<style>${API_DOCS_STYLE}</style>
</head>
<body>
<h1 id="title">Archway Reviews API</h1>
<p>Operations from <a href="/v1/openapi.json">/v1/openapi.json</a>, grouped by tag.</p>
<noscript><p>This explorer needs JavaScript. Read the spec at <a href="/v1/openapi.json">/v1/openapi.json</a>.</p></noscript>
<main id="ops"></main>
<script>${API_DOCS_SCRIPT}</script>
</body>
</html>
`;

function apiDocsResponse(): Response {
  return new Response(API_DOCS_HTML, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": API_DOCS_CSP,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}

export function isAdminSurface(method: string, pathname: string): boolean {
  const path = trimTrailingSlashes(pathname);
  if (method === "GET" && path === "/v1/config/schema.json") return false;
  return (
    path.startsWith("/v1/admin/") ||
    path.startsWith("/v1/config/") ||
    path === "/v1/import/canonical-ndjson" ||
    path === "/v1/mcp" ||
    path.startsWith("/v1/mcp/")
  );
}

type PublicEndpointFamily =
  | "collect"
  | "sample"
  | "unsubscribe"
  | "feeds"
  | "auth"
  | "checkout-render"
  | "customer-account"
  | "webhooks";

const PUBLIC_ENDPOINT_FAMILIES: readonly PublicEndpointFamily[] = [
  "collect",
  "sample",
  "unsubscribe",
  "feeds",
  "auth",
  "checkout-render",
  "customer-account",
  "webhooks",
];

function publicEndpointFamily(path: string): PublicEndpointFamily | null {
  if (path.startsWith("/v1/collect/")) return "collect";
  if (path.startsWith("/v1/sample/")) return "sample";
  if (path.startsWith("/v1/unsubscribe/")) return "unsubscribe";
  if (path.startsWith("/v1/feeds/")) return "feeds";
  if (path.startsWith("/v1/auth/")) return "auth";
  if (
    path === "/v1/checkout-blocks/render" ||
    path === "/v1/checkout-blocks/shopify-render" ||
    path === "/v1/checkout-blocks/commerce-render"
  ) {
    return "checkout-render";
  }
  if (path.startsWith("/v1/customer-account/orders/")) return "customer-account";
  if (
    path.startsWith("/v1/webhooks/") ||
    path.startsWith("/v1/host/shopify/shell/") ||
    path.startsWith(FLOW_ACTIONS_PATH_PREFIX)
  ) {
    return "webhooks";
  }
  return null;
}

function withAdminHeaders(response: Response): Response {
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: applyAdminResponseHeaders(new Headers(response.headers)),
  });
}

export function createReviewsAppHandler(
  deps: ReviewsAppRouterDeps,
): (request: Request) => Promise<Response> {
  const authenticateDetailed =
    deps.authenticateAdmin.detailed ??
    (async (request: Request): Promise<AdminAuthResult> => {
      const context = await deps.authenticateAdmin(request);
      return context ? { ok: true, context } : UNAUTHORIZED;
    });
  const authResults = new WeakMap<Request, AdminAuthResult>();
  const authenticateAdmin = async (request: Request): Promise<AdminAuthContext | null> => {
    const result = authResults.get(request) ?? (await authenticateDetailed(request));
    return result.ok ? result.context : null;
  };
  const entitled = deps.getEntitlements ? { getEntitlements: deps.getEntitlements } : {};
  const rateLimited = deps.sharedRateLimit ? { sharedRateLimit: deps.sharedRateLimit } : {};
  const limitPublicRead = publicReadRateGate(
    deps.publicReadRateLimitPerMinute ?? 600,
    deps.sharedRateLimit,
    () => deps.clock.now().getTime(),
  );
  const readLimited = limitPublicRead ? { limitPublicRead } : {};
  const enableApiDocs = deps.enableApiDocs ?? process.env.NODE_ENV !== "production";
  let openApiSpec: Promise<string | null> | undefined;
  const loadOpenApiSpec = () =>
    (openApiSpec ??= readFile(OPENAPI_SPEC_URL, "utf8")
      .then((text) => {
        JSON.parse(text);
        return text;
      })
      .catch(() => null));
  const publicEndpointGates = new Map(
    PUBLIC_ENDPOINT_FAMILIES.map((family) => [
      family,
      publicEndpointRateGate(
        family,
        family === "checkout-render"
          ? (deps.checkoutRenderRateLimitPerMinute ?? 12_000)
          : (deps.publicEndpointRateLimitPerMinute ?? 1200),
        deps.sharedRateLimit,
        () => deps.clock.now().getTime(),
      ),
    ]),
  );
  const limitAdminRequest = adminRequestRateGate(
    deps.adminRateLimitPerMinute ?? 600,
    deps.sharedRateLimit,
    () => deps.clock.now().getTime(),
  );
  const publicReads = createPublicReads(deps.pool, {
    videoProcessorConfigured: deps.videoProcessorConfigured ?? false,
    now: () => deps.clock.now().getTime(),
    ...(deps.translations ? { translations: deps.translations } : {}),
  });
  const resolveCachedActiveTenant = async (
    publicKey: string,
  ): Promise<{ readonly id: string } | undefined> => {
    const id = await publicReads.tenantForKey(publicKey);
    return id ? { id } : undefined;
  };
  const publicRead = createPublicReadHandler({
    pool: deps.pool,
    reads: publicReads,
    ...readLimited,
    ...(deps.getMediaBlob ? { getMediaBlob: deps.getMediaBlob } : {}),
    ...(deps.getMediaBlobStream ? { getMediaBlobStream: deps.getMediaBlobStream } : {}),
    ...(deps.publicBaseUrl ? { publicBaseUrl: deps.publicBaseUrl } : {}),
    ...(deps.mediaCacheMaxAgeSec !== undefined
      ? { mediaCacheMaxAgeSec: deps.mediaCacheMaxAgeSec }
      : {}),
    videoProcessorConfigured: deps.videoProcessorConfigured ?? false,
    clock: deps.clock,
    ...rateLimited,
  });
  const publicHelpfulness = deps.helpfulness
    ? createHelpfulnessHandler({
        reads: publicReads,
        helpfulness: deps.helpfulness,
        clock: deps.clock,
        ...rateLimited,
      })
    : null;
  const adminHelpfulness = deps.helpfulness
    ? createAdminHelpfulnessHandler({
        helpfulness: deps.helpfulness,
        authenticate: authenticateAdmin,
      })
    : null;
  const storeReviews = createStoreReviewsHandler({
    reads: publicReads,
    storeReviews: createStoreReviews(deps.pool, deps.core, {
      videoProcessorConfigured: deps.videoProcessorConfigured ?? false,
      ...(deps.translations ? { translations: deps.translations } : {}),
      autoTranslate: async (tenantId) =>
        (await publicReads.widgets(tenantId)).autoTranslate === true,
    }),
    publicIpRateLimitPerMinute: deps.publicWriteIpRateLimitPerMinute ?? 30,
    ...(deps.publicBaseUrl ? { publicBaseUrl: deps.publicBaseUrl } : {}),
    clock: deps.clock,
    ...readLimited,
    ...rateLimited,
  });
  const checkoutBlocks = createCheckoutBlocksHandler({
    cro: deps.cro,
    resolveTenant: deps.resolveCheckoutTenant,
    clock: deps.clock,
  });
  const commerceCheckoutBlocks = deps.resolveCommerceCheckoutTenant
    ? createCommerceCheckoutBlocksHandler({
        cro: deps.cro,
        resolveTenant: deps.resolveCommerceCheckoutTenant,
        ...(deps.commerceCheckoutSigningSecret !== undefined
          ? { signingSecret: deps.commerceCheckoutSigningSecret }
          : {}),
        clock: deps.clock,
      })
    : null;
  const adminProfile = createAdminProfileHandler({
    core: deps.core,
    authenticate: authenticateAdmin,
    ...entitled,
  });
  const adminExperiments = createAdminExperimentsHandler({
    cro: deps.cro,
    authenticate: authenticateAdmin,
    ...entitled,
  });
  const writeIpLimited = {
    publicIpRateLimitPerMinute: deps.publicWriteIpRateLimitPerMinute ?? 30,
  };
  const collection = createCollectionHandler({
    collection: deps.collection,
    resolveActiveTenant: (publicKey) => findActiveTenantByPublicKey(deps.pool, publicKey),
    ...writeIpLimited,
    requests: deps.requests,
    ...(deps.qaAndAi ? { qaAndAi: deps.qaAndAi } : {}),
    ...(deps.canUploadVideo ? { canUploadVideo: deps.canUploadVideo } : {}),
    ...entitled,
    ...rateLimited,
  });
  const googleFeed = createGoogleFeedHandler({ feed: deps.feed });
  const mcp = createMcpHttpHandler({ mcp: deps.mcp, authenticate: authenticateAdmin });
  const configV1Handler = createConfigV1HttpHandler({
    ...(deps.configV1 ? { configV1: deps.configV1 } : {}),
    authenticate: authenticateAdmin,
    listMcpTools: () => deps.mcp.listTools(),
  });
  let defaultManualRequests: ManualReviewRequester | undefined;
  const adminModeration = createAdminModerationHandler({
    pool: deps.pool,
    ...(deps.keyring ? { keyring: deps.keyring } : {}),
    clock: deps.clock,
    core: deps.core,
    requests: deps.requests,
    authenticate: authenticateAdmin,
    // Built on first use, so a requester that cannot be built fails that request, not the app.
    manualRequests: deps.manualRequests ?? {
      request: (...args) =>
        (defaultManualRequests ??= createManualReviewRequester({
          pool: deps.pool,
          clock: deps.clock,
          requests: deps.requests,
          ...(deps.keyring ? { keyring: deps.keyring } : {}),
        })).request(...args),
    },
    ...(deps.orderBackfill ? { orderBackfill: deps.orderBackfill } : {}),
    ...(deps.publicBaseUrl ? { publicBaseUrl: deps.publicBaseUrl } : {}),
    videoProcessorConfigured: deps.videoProcessorConfigured ?? false,
    ...(deps.replies ? { replies: deps.replies } : {}),
    ...(deps.importer ? { importer: deps.importer } : {}),
    ...(deps.importPictures ? { importPictures: deps.importPictures } : {}),
    ...(deps.getMediaBlob ? { getMediaBlob: deps.getMediaBlob } : {}),
    ...(deps.getMediaBlobStream ? { getMediaBlobStream: deps.getMediaBlobStream } : {}),
    ...(deps.setupStatus ? { setupStatus: deps.setupStatus } : {}),
    ...(deps.analytics ? { analytics: deps.analytics } : {}),
  });
  const adminRemoderation = deps.remoderation
    ? createAdminRemoderationHandler({
        remoderation: deps.remoderation,
        authenticate: authenticateAdmin,
      })
    : null;
  const canonicalImport = deps.canonicalImporter
    ? createCanonicalImportHandler({
        canonicalImporter: deps.canonicalImporter,
        authenticate: authenticateAdmin,
      })
    : null;
  const productGroups = deps.productGroups
    ? createProductGroupsHandler({
        pool: deps.pool,
        productGroups: deps.productGroups,
        authenticate: authenticateAdmin,
        resolveActiveTenant: resolveCachedActiveTenant,
        ...entitled,
        ...readLimited,
      })
    : null;
  const syndicationFeed = deps.syndicationFeed
    ? createSyndicationFeedHandler({
        syndicationFeed: deps.syndicationFeed,
        authenticate: authenticateAdmin,
        ...entitled,
      })
    : null;
  const shopifyCheckoutBlocks = deps.shopifyCheckout
    ? createShopifyCheckoutBlocksHandler({
        cro: deps.cro,
        pool: deps.pool,
        shopifyClientId: deps.shopifyCheckout.clientId,
        shopifyClientSecret: deps.shopifyCheckout.clientSecret,
        clock: deps.clock,
        ...(deps.shopifyCheckout.allowedOrigins
          ? { allowedOrigins: deps.shopifyCheckout.allowedOrigins }
          : {}),
      })
    : null;
  const publicQaAndAi = deps.qaAndAi
    ? createPublicQaAndAiHandler({
        pool: deps.pool,
        qaAndAi: deps.qaAndAi,
        clock: deps.clock,
        resolveActiveTenant: resolveCachedActiveTenant,
        ...writeIpLimited,
        ...entitled,
        ...rateLimited,
        ...readLimited,
      })
    : null;
  const adminQaAndAi = deps.qaAndAi
    ? createAdminQaAndAiHandler({
        qaAndAi: deps.qaAndAi,
        authenticate: authenticateAdmin,
        ...(deps.aiSummarizeProvider ? { summarizeProvider: deps.aiSummarizeProvider } : {}),
        ...(deps.aiDraftProvider ? { draftProvider: deps.aiDraftProvider } : {}),
        ...(deps.translations ? { translations: deps.translations } : {}),
        ...entitled,
      })
    : null;
  const customQuestions = deps.customQuestions
    ? createCustomQuestionsHandler({
        pool: deps.pool,
        customQuestions: deps.customQuestions,
        authenticate: authenticateAdmin,
        resolveActiveTenant: resolveCachedActiveTenant,
        ...readLimited,
      })
    : null;
  const publicTelemetry = deps.attribution
    ? createPublicTelemetryHandler({
        attribution: deps.attribution,
        tenantForKey: (publicKey) => publicReads.tenantForKey(publicKey),
        clock: deps.clock,
        ...rateLimited,
      })
    : null;
  const adminAttribution = deps.attribution
    ? createAdminAttributionHandler({
        attribution: deps.attribution,
        authenticate: authenticateAdmin,
      })
    : null;
  const adminIntegrations = deps.integrations
    ? createAdminIntegrationsHandler({
        integrations: deps.integrations,
        authenticate: authenticateAdmin,
      })
    : null;
  const adminIncentives = deps.incentives
    ? createAdminIncentivesHandler({
        incentives: deps.incentives,
        authenticate: authenticateAdmin,
      })
    : null;
  const adminEmailTemplates = createAdminEmailTemplatesHandler({
    pool: deps.pool,
    core: deps.core,
    sender: deps.requests.sender,
    authenticate: authenticateAdmin,
    ...entitled,
    ...(deps.incentives ? { canOfferProgram: deps.incentives.canOfferProgram } : {}),
    ...rateLimited,
    ...(deps.publicBaseUrl ? { publicBaseUrl: deps.publicBaseUrl } : {}),
    ...(deps.checkTestSendAdapter ? { checkSenderAdapter: deps.checkTestSendAdapter } : {}),
  });
  const adminQr = createAdminQrHandler({
    pool: deps.pool,
    authenticate: authenticateAdmin,
    ...(deps.publicBaseUrl ? { publicBaseUrl: deps.publicBaseUrl } : {}),
  });
  const publicQr = createPublicQrHandler({
    pool: deps.pool,
    // Uncached, like collection: the key lookup is the redirect's only active-tenant gate.
    resolveActiveTenant: (publicKey) => findActiveTenantByPublicKey(deps.pool, publicKey),
    ...readLimited,
  });
  const adminSampling = deps.sampling
    ? createAdminSamplingHandler({ sampling: deps.sampling, authenticate: authenticateAdmin })
    : null;
  const publicSampling = deps.sampling
    ? createPublicSamplingHandler({
        sampling: deps.sampling,
        ...writeIpLimited,
        ...rateLimited,
      })
    : null;
  const adminWebhooksAndBilling =
    deps.outboundWebhooks && deps.billing
      ? createAdminWebhooksAndBillingHandler({
          outboundWebhooks: deps.outboundWebhooks,
          billing: deps.billing,
          authenticate: authenticateAdmin,
        })
      : null;
  const retailSyndication =
    deps.retailSyndicationDelivery || deps.shopAppSync
      ? createRetailSyndicationHandler({
          authenticate: authenticateAdmin,
          ...(deps.retailSyndicationDelivery
            ? { retailSyndicationDelivery: deps.retailSyndicationDelivery }
            : {}),
          ...(deps.shopAppSync ? { shopAppSync: deps.shopAppSync } : {}),
          ...entitled,
        })
      : null;
  const customerAccountReviews = deps.customerAccount
    ? createCustomerAccountReviewsHandler({
        ...deps.customerAccount,
        pool: deps.pool,
        clock: deps.clock,
        ...(deps.incentives ? { incentives: deps.incentives } : {}),
        ...entitled,
      })
    : null;
  const checkReadyRaw =
    deps.checkReady ??
    (async () => {
      await deps.pool.query("select 1");
      return true;
    });
  const readyCacheTtlMs = deps.readyCacheTtlMs ?? 0;
  let readyCache: { readonly ok: boolean; readonly expiresAt: number } | null = null;
  let readyInFlight: Promise<boolean> | null = null;
  const checkReady = async (): Promise<boolean> => {
    const nowMs = Date.now();
    if (readyCacheTtlMs > 0 && readyCache && nowMs < readyCache.expiresAt) return readyCache.ok;
    if (readyInFlight) return readyInFlight;
    const probe = checkReadyRaw()
      .then((ok) => {
        if (readyCacheTtlMs > 0) {
          readyCache = {
            ok,
            expiresAt: Date.now() + (ok ? readyCacheTtlMs : Math.min(readyCacheTtlMs, 500)),
          };
        }
        return ok;
      })
      .catch(() => {
        if (readyCacheTtlMs > 0) {
          readyCache = { ok: false, expiresAt: Date.now() + Math.min(readyCacheTtlMs, 500) };
        }
        return false;
      })
      .finally(() => {
        if (readyInFlight === probe) readyInFlight = null;
      });
    readyInFlight = probe;
    return probe;
  };
  const webhooks = createWebhooksHandler({
    ...(deps.videoProcessing ? { videoProcessing: deps.videoProcessing } : {}),
    ...deps.webhooks,
    requests: deps.requests,
    clock: deps.clock,
  });

  /**
   * Each storefront handler, and the spelling of the path it parses. Both spellings of every
   * route reach the same handler with the same request, so they cannot diverge.
   */
  const storefrontHandlers: Record<
    StorefrontHandler,
    { readonly handle: ((request: Request) => Promise<Response>) | null; readonly alias: boolean }
  > = {
    read: { handle: publicRead, alias: false },
    collection: { handle: collection, alias: false },
    helpfulness: { handle: publicHelpfulness, alias: false },
    qa: { handle: publicQaAndAi, alias: false },
    "custom-questions": { handle: customQuestions, alias: true },
    "product-groups": { handle: productGroups, alias: true },
    "store-reviews": { handle: storeReviews, alias: false },
    telemetry: { handle: publicTelemetry, alias: false },
  };

  function dispatchStorefront(request: Request, route: StorefrontMatch): Promise<Response> {
    const owner = storefrontHandler(route, request.method);
    const target = owner ? storefrontHandlers[owner] : null;
    // A method or feature the route lacks answers the storefront 404.
    if (!target?.handle) return publicRead(request);
    const path = target.alias ? route.aliasPath : route.canonicalPath;
    return target.handle(
      new URL(request.url).pathname === path ? request : withPathname(request, path),
    );
  }

  async function dispatch(request: Request, path: string): Promise<Response> {
    const storefront = matchStorefrontRoute(path);
    if (storefront) return dispatchStorefront(request, storefront);
    if (request.method === "GET" && (path === "/healthz" || path === "/api/health")) {
      return new Response(JSON.stringify({ ok: true, service: "archway-reviews" }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    if (request.method === "GET" && (path === "/readyz" || path === "/api/ready")) {
      const ready = await checkReady().catch(() => false);
      return ready
        ? jsonResponse(200, { ok: true, db: "ok" })
        : jsonResponse(503, { ok: false, db: "unavailable" });
    }
    if (
      request.method === "GET" &&
      (path === "/v1/openapi.json" || (path === "/docs" && enableApiDocs))
    ) {
      const limited = await limitPublicRead?.(request);
      if (limited) return limited;
      if (path === "/docs") return apiDocsResponse();
      const spec = await loadOpenApiSpec();
      return spec === null
        ? jsonResponse(404, { error: "openapi_unavailable" })
        : new Response(spec, {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "public, max-age=300",
              "access-control-allow-origin": "*",
              "x-content-type-options": "nosniff",
            },
          });
    }
    if (
      request.method === "GET" &&
      path === "/.well-known/oauth-protected-resource" &&
      deps.protectedResourceMetadata
    ) {
      return jsonResponse(200, deps.protectedResourceMetadata());
    }
    if (deps.hostOAuth && path.startsWith("/v1/auth/")) return deps.hostOAuth(request);
    if (path === "/v1/checkout-blocks/render") return checkoutBlocks(request);
    if (commerceCheckoutBlocks && path === "/v1/checkout-blocks/commerce-render") {
      return commerceCheckoutBlocks(request);
    }
    if (shopifyCheckoutBlocks && path === "/v1/checkout-blocks/shopify-render") {
      return shopifyCheckoutBlocks(request);
    }
    if (customerAccountReviews && path.startsWith("/v1/customer-account/orders/")) {
      return customerAccountReviews(request);
    }
    if (path.startsWith("/v1/admin/profile")) return adminProfile(request);
    if (path.startsWith("/v1/config/") || path === "/mcp/manifest") {
      return configV1Handler(request);
    }
    if (path.startsWith("/v1/admin/experiments")) return adminExperiments(request);
    if (path === "/v1/mcp" || path === "/v1/mcp/tools") return mcp(request);
    if (
      adminIntegrations &&
      (path === "/v1/admin/integrations" || path.startsWith("/v1/admin/integrations/"))
    ) {
      return adminIntegrations(request);
    }
    if (deps.shopifyFlowActions && path.startsWith(FLOW_ACTIONS_PATH_PREFIX)) {
      return deps.shopifyFlowActions(request);
    }
    if (adminIncentives && path.startsWith("/v1/admin/incentives/")) {
      return adminIncentives(request);
    }
    if (path === "/v1/admin/requests/email-preview" || path === "/v1/admin/requests/test-send") {
      return adminEmailTemplates(request);
    }
    if (path.startsWith("/v1/admin/qr/")) return adminQr(request);
    if (adminSampling && path.startsWith("/v1/admin/sampling/")) return adminSampling(request);
    if (publicSampling && path.startsWith("/v1/sample/")) return publicSampling(request);
    if (
      adminWebhooksAndBilling &&
      (path === "/v1/admin/outbound-webhooks" ||
        path.startsWith("/v1/admin/outbound-webhooks/") ||
        path.startsWith("/v1/admin/billing/"))
    ) {
      return adminWebhooksAndBilling(request);
    }
    if (
      retailSyndication &&
      (path.startsWith("/v1/admin/syndication/") || path.startsWith("/v1/admin/shop-app/"))
    ) {
      return retailSyndication(request);
    }
    if (
      adminQaAndAi &&
      (path.startsWith("/v1/admin/qa/") ||
        path.startsWith("/v1/admin/ai/") ||
        /^\/v1\/admin\/reviews\/[^/]+\/attributes$/.test(path))
    ) {
      return adminQaAndAi(request);
    }
    if (adminHelpfulness && /^\/v1\/admin\/reviews\/[^/]+\/reports$/.test(path)) {
      return adminHelpfulness(request);
    }
    if (
      customQuestions &&
      (path === "/v1/admin/custom-questions" ||
        path.startsWith("/v1/admin/custom-questions/") ||
        /^\/v1\/collect\/[^/]+\/reviews\/[^/]+\/attributes$/.test(path))
    ) {
      return customQuestions(request);
    }
    if (adminAttribution && path === "/v1/admin/attribution/summary") {
      return adminAttribution(request);
    }
    if (canonicalImport && path === "/v1/import/canonical-ndjson") {
      return canonicalImport(request);
    }
    if (adminRemoderation && ADMIN_REMODERATION_ROUTE.test(path)) {
      return adminRemoderation(request);
    }
    if (
      path === "/v1/admin/integrity" ||
      path.startsWith("/v1/admin/moderation/") ||
      path === "/v1/admin/reviews" ||
      path.startsWith("/v1/admin/reviews/") ||
      path === "/v1/admin/products" ||
      path === "/v1/admin/setup" ||
      path.startsWith("/v1/admin/setup/") ||
      path === "/v1/admin/analytics" ||
      path === "/v1/admin/requests/health" ||
      path === "/v1/admin/requests/manual" ||
      path === "/v1/admin/orders/backfill" ||
      path === "/v1/admin/reply-templates" ||
      path === "/v1/admin/review-views" ||
      path === "/v1/admin/imports/preview" ||
      path === "/v1/admin/imports/opt-outs" ||
      path === "/v1/admin/imports" ||
      path === "/v1/admin/imports/pictures" ||
      path === "/v1/admin/privacy/data-requests" ||
      path === "/v1/admin/sms/credentials" ||
      path.startsWith("/v1/admin/privacy/data-requests/")
    ) {
      return adminModeration(request);
    }
    if (
      productGroups &&
      (path === "/v1/admin/product-groups" || path.startsWith("/v1/admin/product-groups/"))
    ) {
      return productGroups(request);
    }
    if (path.startsWith("/v1/feeds/google/")) return googleFeed(request);
    if (
      syndicationFeed &&
      (path.startsWith("/v1/feeds/") ||
        path === "/v1/admin/feeds" ||
        path.startsWith("/v1/admin/feeds/"))
    ) {
      return syndicationFeed(request);
    }
    if (deps.shopifyShellBridge && path.startsWith("/v1/host/shopify/shell/")) {
      return deps.shopifyShellBridge(request);
    }
    if (path.startsWith("/v1/webhooks/")) return webhooks(request);
    if (
      path.startsWith("/v1/collect/") ||
      path.startsWith("/v1/unsubscribe/") ||
      path.startsWith("/v1/verify-review/")
    ) {
      return collection(request);
    }
    if (PUBLIC_QR_ROUTE.test(path)) return publicQr(request);
    return publicRead(request);
  }

  return async (request) => {
    const path = trimTrailingSlashes(new URL(request.url).pathname);
    if (!isAdminSurface(request.method, path)) {
      const family = publicEndpointFamily(path);
      const limited = family ? await publicEndpointGates.get(family)?.(request) : null;
      if (limited) return limited;
      return dispatch(request, path);
    }
    const limited = await limitAdminRequest?.(request);
    if (limited) return withAdminHeaders(limited);
    const auth = await authenticateDetailed(request);
    authResults.set(request, auth);
    const structured = !auth.ok && (auth.status !== 401 || auth.error !== UNAUTHORIZED.error);
    return withAdminHeaders(
      structured ? jsonResponse(auth.status, { error: auth.error }) : await dispatch(request, path),
    );
  };
}
