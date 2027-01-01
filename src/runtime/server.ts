import { createTranslationService, type TranslateProvider } from "../service/translation.ts";
import {
  SHOPIFY_DEPLOYMENT,
  Secret,
  commerceHost,
  createFetchRouter,
  createTokenRefresher,
  parseShopDomain,
  parseTenantKey,
  shopifyHost,
  type RefreshError,
  type ShopDomain,
  type TenantKey,
  type TokenCustody,
} from "@archwayai/host-kit";
import type { SenderPort } from "@archwayai/sender-port";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import cluster from "node:cluster";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { createReviewsAppHandler, isAdminSurface, type ReviewsAppRouterDeps } from "../api/app.ts";
import type { SenderAdapterCheck } from "../api/email-templates.ts";
import { keyedRateLimiterAll, type SharedRateLimit } from "../api/rate-limit.ts";
import { createAdminAuthenticator, createProtectedResourceHandler } from "../api/auth.ts";
import {
  applyAdminResponseHeaders,
  hardenNodeHttpServer,
  MAX_TOKEN_BYTES,
} from "../api/console-auth.ts";
import {
  createHostOAuthHandler,
  createManagedShopifyProvisioner,
  createShopifyRoleResolver,
  createStorefrontConfigSync,
  ensureManagedShopifyTenant,
} from "../api/host-oauth.ts";
import { createShopifyShellBridgeHandler } from "../api/shopify-shell-bridge.ts";
import { isMediaUploadPath } from "../api/collection.ts";
import { createReviewsMcpServer } from "../api/mcp.ts";
import { sesFeedbackSignatureValid } from "../api/webhooks.ts";
import { FULL_ENTITLEMENTS, hasCapability } from "../domain/billing.ts";
import { verifyCollectionLinkToken } from "../domain/collection-link.ts";
import { systemClock, type Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { abuseAlertEventId } from "../domain/helpfulness.ts";
import { MAX_VIDEO_BYTES } from "../domain/media-upload.ts";
import {
  MODERATION_ALERT_TOPIC_BY_KIND,
  moderationAlertEventId,
} from "../domain/moderation-alerts.ts";
import { emailHmacsForKeys } from "../domain/email.ts";
import { prepareOutboundPayload } from "../domain/outbound-webhooks.ts";
import { DEFAULT_REQUEST_POLICY } from "../domain/reviews-profile.ts";
import {
  ADMIN_SIGNATURE_PATTERN,
  isFreshAdminTimestamp,
  type ProtectedResourceConfig,
} from "../domain/s2s-auth.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { createAiProviders, type AiFetch } from "../service/ai-providers.ts";
import { createCanonicalImportService } from "../service/canonical-import.ts";
import {
  createGraphqlCatalogResolver,
  createShopifyProductIdResolver,
  type CatalogResolver,
} from "../service/catalog-and-media-import.ts";
import { createCdnPurgeAdapter } from "../service/cdn-purge.ts";
import { createAttributionService } from "../service/attribution.ts";
import { createCheckoutCroService } from "../service/checkout-cro.ts";
import { createPixelForwarder, type PixelForwarderDeps } from "../service/pixel-forwarder.ts";
import { createCollectionService } from "../service/collection.ts";
import { createHelpfulness } from "../service/helpfulness.ts";
import { createReviewsConfigService } from "../service/config-v1.ts";
import { createCustomQuestionService } from "../service/custom-questions.ts";
import { createFeedVariantCatalog, createGoogleFeedService } from "../service/google-feed.ts";
import {
  createHostWebhookBridge,
  createPendingOrderEventReconciler,
  type HostWebhookBridgeDeps,
} from "../service/host-bridge.ts";
import {
  createHostGraphqlRatingAdapter,
  createStorefrontRevalidationAdapter,
  HostAdapterError,
  type ResolveShopSession,
} from "../service/host-rating-adapters.ts";
import {
  acceptsArchwayContext,
  createCampaignsMailProvider,
  createPerTenantKlaviyoMailProvider,
  createPostmarkMailProvider,
  createResendMailProvider,
  createSesMailProvider,
  createSmtpMailProvider,
} from "../service/mail-providers.ts";
import { createRemoteMediaImporter } from "../service/catalog-and-media-import.ts";
import { createImportPictures, PICTURE_FETCH_TIMEOUT_MS } from "../service/import-pictures.ts";
import { createImportService, type ImportServiceDeps } from "../service/importers.ts";
import {
  createIncentiveAutomation,
  createIncentiveService,
  createSessionShopifyCouponProvider,
  createUnavailableCouponProvider,
  type CouponProvider,
} from "../service/incentives.ts";
import {
  checkMediaStorageDir,
  createFileSystemMediaStorage,
  createInMemoryMediaStorage,
  createS3MediaStorage,
} from "../service/media-storage.ts";
import { createProductGroupService } from "../service/product-groups.ts";
import {
  createQaAndAiService,
  type DraftProvider,
  type QaAndAiService,
  type SummarizeProvider,
} from "../service/qa-and-ai.ts";
import { createPublicReads } from "../service/public-reads.ts";
import {
  createRatingSyncService,
  drainWidgetRefreshJobs,
  enqueueWidgetRefresh,
} from "../service/rating-sync.ts";
import { createReplyService } from "../service/replies.ts";
import { createRemoderationService } from "../service/remoderation.ts";
import {
  createHistoricalOrderBackfill,
  createShopifyOrderVerifier,
} from "../service/historical-order-backfill.ts";
import { createRequestService, type RequestServiceDeps } from "../service/requests.ts";
import { createSmsProvider, type SmsProvider } from "../service/sms-providers.ts";
import { createPgSendIdempotencyStore, keepAcceptedSends } from "../service/sender-stores.ts";
import {
  createRetailSyndicationDeliveryService,
  type RetailSyndicationDeliveryDeps,
  type SyndicationHttpTransport,
} from "../service/retail-syndication-delivery.ts";
import {
  createReviewCore,
  type EraseReviewsForRedactionOptions,
  type ReviewCore,
  type ReviewLifecycleEvent,
  type ReviewPublishedLifecycleEvent,
} from "../service/review-core.ts";
import {
  SHADOW_RESOLVE_HOST_IPS,
  createShadowAiProviders,
  createShadowBillingProvider,
  createShadowCouponProvider,
  createShadowSinkMailProvider,
  createShadowSftpTransport,
  createShadowSyndicationTransport,
  createShadowWebhookTransport,
} from "../service/shadow-fence.ts";
import type { SftpTransportAdapter } from "../service/sftp-transport.ts";
import { createSamplingService } from "../service/sampling.ts";
import { createShellRatingAdapter } from "../service/shell-rating-adapter.ts";
import { createShopAppSyncService } from "../service/shop-app-sync.ts";
import {
  createShopifyFlowDeliveryOutbox,
  createShopifyFlowDispatcher,
  type ShopifyFlowTrigger,
} from "../service/shopify-flow.ts";
import { createAnalyticsService } from "../service/analytics.ts";
import { createShopifyFlowActionService } from "../service/shopify-flow-actions.ts";
import { createShopifyFlowActionsHandler } from "../api/shopify-flow-actions.ts";
import { createIntegrationDeliveryService } from "../service/integration-delivery.ts";
import { prepareLoyaltyAward } from "../service/loyalty-incentives.ts";
import type { PinnedHttpsTransport } from "../service/pinned-https.ts";
import { tenantInstall } from "../store/setup-status.ts";
import { createSetupStatusService } from "../service/setup-status.ts";
import { createSyndicationFeedService } from "../service/syndication-feed.ts";
import {
  createCloudflareStreamAdapter,
  createMuxAdapter,
  createShadowVideoAdapter,
  createVideoProcessingService,
  type VideoProcessorAdapter,
} from "../service/video-processing.ts";
import {
  createBillingService,
  type BillingService,
  createOutboundWebhookService,
  createShopifyBillingProvider,
  type BillingProvider,
  type OutboundWebhookServiceDeps,
  type WebhookTransport,
} from "../service/webhooks-and-billing.ts";
import { createReviewsWorkerRunner, type ReviewsWorkerDeps } from "../service/worker-runner.ts";
import {
  resolveInstalledShopifyTenant,
  resolveInstalledShopifyTenantWithGeneration,
} from "../store/checkout-cro.ts";
import {
  pruneExpiredDataRequestExports,
  saveDataRequestExport,
} from "../store/data-request-exports.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { OUTBOX_KINDS, type OutboxKind } from "../store/outbox.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import {
  deleteFlowDeliveriesForReview,
  hasActiveFlowDeliveryForReview,
  type LeasedFlowDelivery,
} from "../store/shopify-flow-deliveries.ts";
import { emailKeys } from "../store/qa-and-ai.ts";
import { createPgReplayNonceStore } from "../store/replay-nonces.ts";
import { readTenantSmsCredential } from "../store/sms.ts";
import {
  findActiveTenantByPublicKey,
  findTenantByPublicKey,
  lockTenantState,
  tenantExists,
} from "../store/tenants.ts";
import { createPostgresTokenCustody, deletePreRedactionGrant } from "../store/token-custody.ts";
import { createPostgresDeliveryLog, createPostgresReplayLedger } from "../store/webhook-ledger.ts";
import {
  parseRuntimeConfig,
  resolveClientIp,
  type BillingMode,
  type RuntimeConfig,
} from "./config.ts";
import { createPrimaryRateLimit, startHttpCluster } from "./http-cluster.ts";

const GRANT_GONE: ReadonlySet<RefreshError> = new Set(["no_token", "refresh_token_expired"]);
const MAX_BODY = 12 * 1024 * 1024;
const MAX_JSON_BODY = 1024 * 1024;
const SHUTDOWN_DRAIN_MS = 20_000;
/** How long a `customers/data_request` export stays downloadable: Shopify's 30-day window. */
const DATA_REQUEST_EXPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

class PayloadTooLargeError extends Error {
  override readonly name = "PayloadTooLargeError";
  constructor() {
    super("payload_too_large");
  }
}

function byteCappedRequestBody(req: IncomingMessage, maxBytes: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return pausedRequestBody(req).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          controller.error(new PayloadTooLargeError());
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

let hostFetchRouter: ReturnType<typeof createFetchRouter> | undefined;
const commerceAdminOrigin = new AsyncLocalStorage<string>();

function getHostFetchRouter() {
  if (!hostFetchRouter) {
    hostFetchRouter = createFetchRouter({
      fetch(input, init) {
        const origin = commerceAdminOrigin.getStore();
        if (!origin) return fetch(input, { ...init, redirect: "error" });
        const request = new Request(input, init);
        const url = new URL(request.url);
        const target = new URL(origin);
        target.pathname = url.pathname;
        target.search = url.search;
        return fetch(new Request(target, request), { redirect: "error" });
      },
    });
    hostFetchRouter.allowShopifyShops();
  }
  if (!hostFetchRouter.isInstalled()) hostFetchRouter.install();
  return hostFetchRouter;
}

function isLargeBodyRoute(pathname: string): boolean {
  let end = pathname.length;
  while (end > 1 && pathname[end - 1] === "/") end--;
  const normalizedPath = pathname.slice(0, end);
  return (
    normalizedPath === "/v1/mcp" ||
    normalizedPath === "/v1/admin/qa/imports/yotpo/preview" ||
    normalizedPath === "/v1/admin/qa/imports/yotpo/apply" ||
    normalizedPath === "/v1/admin/imports/preview" ||
    normalizedPath === "/v1/admin/imports" ||
    normalizedPath === "/v1/admin/imports/pictures" ||
    normalizedPath === "/v1/admin/imports/opt-outs" ||
    normalizedPath === "/v1/import/canonical-ndjson"
  );
}

const BEARER_JWT = /^Bearer +[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i;

function presentsWellFormedAdminCredential(headers: Headers, now: Date): boolean {
  const authorization = headers.get("authorization");
  if (authorization !== null)
    return authorization.length <= MAX_TOKEN_BYTES + 7 && BEARER_JWT.test(authorization);
  const signature = headers.get("x-archway-admin-signature");
  const stamp = headers.get("x-archway-timestamp");
  const tenant = headers.get("x-archway-tenant");
  return (
    signature !== null &&
    ADMIN_SIGNATURE_PATTERN.test(signature) &&
    stamp !== null &&
    /^(0|[1-9]\d{0,15})$/.test(stamp) &&
    isFreshAdminTimestamp(Number(stamp), now) &&
    tenant !== null &&
    isUuid(tenant)
  );
}

function isSingleValueHeader(name: string): boolean {
  return (
    name === "authorization" ||
    name === "origin" ||
    name.startsWith("x-archway-") ||
    name.startsWith("x-shopify-") ||
    name.startsWith("svix-") ||
    name.startsWith("webhook-")
  );
}

interface ServerDeps extends ReviewsAppRouterDeps {
  keyring?: NonNullable<ReviewsWorkerDeps["keyring"]>;
  mediaCacheMaxAgeSec?: number;
  ratingSync?: NonNullable<ReviewsWorkerDeps["ratingSync"]>;
  deleteHostGrant?: NonNullable<ReviewsWorkerDeps["deleteHostGrant"]>;
  incentiveAutomation?: NonNullable<ReviewsWorkerDeps["incentiveAutomation"]>;
  aiInsights?: NonNullable<ReviewsWorkerDeps["aiInsights"]>;
  widgetRefresh?: NonNullable<ReviewsWorkerDeps["widgetRefresh"]>;
  shopifyFlowDeliveries?: NonNullable<ReviewsWorkerDeps["shopifyFlowDeliveries"]>;
  host: string;
  port: number;
  protectedResource: ProtectedResourceConfig;
  trustProxyHops?: number;
}

function declaresNoBody(req: IncomingMessage): boolean {
  return (
    (req.method === "GET" || req.method === "HEAD") &&
    req.headers["content-length"] === undefined &&
    req.headers["transfer-encoding"] === undefined
  );
}

const BOUNDED_RESPONSE_TYPES = [
  "application/json",
  "text/plain",
  "text/html",
  "text/css",
  "application/javascript",
  "text/javascript",
];

function shouldBufferResponse(response: Response, path: string): boolean {
  if (path.startsWith("/v1/feeds/")) return false;
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  return BOUNDED_RESPONSE_TYPES.some((prefix) => type.startsWith(prefix));
}

/** Leaves `req` paused until the consumer pulls, so a refused upload reads none of its bytes. */
function pausedRequestBody(req: IncomingMessage): ReadableStream<Uint8Array> {
  req.pause();
  let detach: (() => void) | undefined;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        return new Promise<void>((resolve) => {
          const step = () => {
            detach?.();
            const chunk: Buffer | null = req.read();
            if (chunk) controller.enqueue(chunk);
            else if (req.readableEnded) controller.close();
            else if (req.destroyed) controller.error(req.errored ?? new Error("Request aborted"));
            else {
              const fail = (error: Error) => {
                detach?.();
                controller.error(error);
                resolve();
              };
              req.once("readable", step).once("end", step).once("close", step).once("error", fail);
              detach = () => {
                req.off("readable", step).off("end", step).off("close", step).off("error", fail);
                detach = undefined;
              };
              return;
            }
            resolve();
          };
          step();
        });
      },
      cancel() {
        detach?.();
      },
    },
    { highWaterMark: 0 },
  );
}

async function toRequest(
  req: IncomingMessage,
  origin: string,
  now: Date,
  trustProxyHops = 0,
): Promise<Request | Response> {
  const path = req.url ?? "/";
  const pathname = path.split("?")[0] ?? "/";
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    path.includes("#") ||
    pathname.split("/").some((segment) => segment === "..")
  )
    return new Response(null, { status: 400 });
  const headers = new Headers();
  for (const [name, values] of Object.entries(req.headersDistinct)) {
    if (!values) continue;
    if (values.length > 1 && isSingleValueHeader(name)) return new Response(null, { status: 400 });
    for (const value of values) headers.append(name, value);
  }
  headers.delete("cf-connecting-ip");
  headers.set(
    "x-forwarded-for",
    resolveClientIp(req.socket.remoteAddress, headers.get("x-forwarded-for"), trustProxyHops),
  );
  async function tooLarge() {
    const rawLen = headers.get("content-length");
    const declared = rawLen !== null ? Number(rawLen) : Number.NaN;
    if (
      !req.readableEnded &&
      (rawLen === null || (Number.isFinite(declared) && declared <= MAX_VIDEO_BYTES))
    ) {
      const ended = once(req, "end", { signal: AbortSignal.timeout(200) });
      req.resume();
      await ended.catch(() => undefined);
    }
    return new Response(null, { status: 413, headers: { connection: "close" } });
  }
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD") {
    if (!declaresNoBody(req) && headers.get("content-length") !== "0") {
      return new Response(null, { status: 400, headers: { connection: "close" } });
    }
    return new Request(origin + path, { method, headers });
  }
  if (method === "POST" && isMediaUploadPath(pathname)) {
    if (Number(headers.get("content-length")) > MAX_VIDEO_BYTES) return tooLarge();
    return new Request(origin + path, {
      method,
      headers,
      body: pausedRequestBody(req),
      duplex: "half",
    } as RequestInit);
  }
  const largeAdminRoute =
    isLargeBodyRoute(pathname) && presentsWellFormedAdminCredential(headers, now);
  const maxBody = largeAdminRoute ? MAX_BODY : MAX_JSON_BODY;
  if (Number(headers.get("content-length")) > maxBody) return tooLarge();
  if (largeAdminRoute) {
    // Stream large admin/MCP/import payloads lazily so rate limits and auth run before buffering.
    return new Request(origin + path, {
      method,
      headers,
      body: byteCappedRequestBody(req, maxBody),
      duplex: "half",
    } as RequestInit);
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) return tooLarge();
    chunks.push(chunk);
  }
  return new Request(origin + path, {
    method,
    headers,
    ...(size ? { body: Buffer.concat(chunks, size) } : {}),
  });
}

/**
 * The `:publicKey` segment of a storefront route. Route families that share the `/v1/<segment>/`
 * shape are never a public key, so `/v1/admin/*` and friends can never get `Access-Control-Allow-Origin: *`.
 */
const STOREFRONT_KEY = String.raw`(?!admin/|auth/|config/|collect/|feeds/|host/|import/|webhooks/|checkout-blocks/|customer-account/|unsubscribe/|public/|mcp(?:/|$))[^/]+`;
const STOREFRONT_READ = new RegExp(
  String.raw`^/v1/${STOREFRONT_KEY}/(?:(?:reviews|summary|media|store-reviews)(?:/|$)|products/[^/]+/reviews/?$|products/ratings-batch/?$)`,
);
/** Review and store review submission, photo and video uploads, votes, reports and batch ratings. */
const STOREFRONT_POST = new RegExp(
  String.raw`^/v1/${STOREFRONT_KEY}/(?:reviews/?|store-reviews/?|reviews/[^/]+/(?:vote|report|media)/?|products/ratings-batch/?)$`,
);

function isPublicStorefrontRead(path: string): boolean {
  return path.startsWith("/v1/public/") || STOREFRONT_READ.test(path);
}

/** The storefront routes a browser POSTs to. */
function isPublicStorefrontPost(path: string): boolean {
  return (
    /^\/v1\/public\/[^/]+\/products\/[^/]+\/questions\/?$/.test(path) ||
    STOREFRONT_POST.test(path) ||
    isPublicTelemetryPost(path)
  );
}

/** The review feeds also take a submission; every other POST route is POST only. */
const STOREFRONT_FEED = new RegExp(String.raw`^/v1/${STOREFRONT_KEY}/(?:store-)?reviews/?$`);

function storefrontPreflightMethods(path: string): string {
  if (!isPublicStorefrontPost(path)) return "GET, OPTIONS";
  return STOREFRONT_FEED.test(path) ? "GET, POST, OPTIONS" : "POST, OPTIONS";
}

/** The storefront widget beacon, `POST /v1/:publicKey/telemetry`. */
function isPublicTelemetryPost(path: string): boolean {
  return /^\/v1\/(?!admin\/|config\/|collect\/|feeds\/|host\/|import\/|webhooks\/|checkout-blocks\/|customer-account\/|unsubscribe\/|public\/|mcp(?:\/|$))[^/]+\/telemetry\/?$/.test(
    path,
  );
}

function setAdminHeaders(res: ServerResponse) {
  const headers = new Headers();
  const vary = res.getHeader("vary");
  if (vary !== undefined) headers.set("vary", String(vary));
  applyAdminResponseHeaders(headers).forEach((value, name) => res.setHeader(name, value));
}

export function createNodeReviewsServer(deps: ServerDeps) {
  const app = createReviewsAppHandler(deps);
  const metadata = createProtectedResourceHandler(deps.protectedResource);
  const origin = new URL(deps.protectedResource.resourceUrl).origin;
  const readyCacheTtlMs = deps.readyCacheTtlMs ?? 0;
  let readyCache: { readonly ok: boolean; readonly expiresAt: number } | null = null;
  let readyInFlight: Promise<boolean> | null = null;
  async function probeReady(): Promise<boolean> {
    const nowMs = Date.now();
    if (readyCacheTtlMs > 0 && readyCache && nowMs < readyCache.expiresAt) return readyCache.ok;
    if (readyInFlight) return readyInFlight;
    const probe = deps.pool
      .query("SELECT 1")
      .then(() => {
        if (readyCacheTtlMs > 0) readyCache = { ok: true, expiresAt: Date.now() + readyCacheTtlMs };
        return true;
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
  }
  async function dispatch(request: Request, path: string) {
    if (
      request.method === "OPTIONS" &&
      (isPublicStorefrontRead(path) || isPublicStorefrontPost(path))
    ) {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": storefrontPreflightMethods(path),
          "access-control-allow-headers": "content-type, x-upload-token",
          "access-control-max-age": "86400",
        },
      });
    }
    if (path === "/.well-known/oauth-protected-resource") return metadata(request);
    if (request.method === "GET" && (path === "/readyz" || path === "/api/ready")) {
      const ok = await probeReady();
      return Response.json(
        { ok },
        { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } },
      );
    }
    return app(request);
  }
  async function route(request: Request) {
    const path = new URL(request.url).pathname;
    return {
      path,
      response: await dispatch(request, path),
      allowAnyOrigin:
        (request.method === "GET" && isPublicStorefrontRead(path)) ||
        (request.method === "POST" && isPublicStorefrontPost(path)),
    };
  }
  function isAdminRequest(req: IncomingMessage): boolean {
    const target = req.url ?? "/";
    let pathname = target.split("?")[0] ?? "/";
    try {
      pathname = new URL(target, origin).pathname;
    } catch {}
    return isAdminSurface(req.method ?? "GET", pathname);
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const input = await toRequest(req, origin, deps.clock.now(), deps.trustProxyHops);
    let routed: { path: string; response: Response; allowAnyOrigin: boolean };
    if (input instanceof Request) {
      try {
        routed = await route(input);
      } catch (error) {
        if (error instanceof Error && error.name === "PayloadTooLargeError") {
          routed = {
            path: "",
            response: new Response(null, { status: 413, headers: { connection: "close" } }),
            allowAnyOrigin: false,
          };
        } else {
          throw error;
        }
      }
    } else {
      routed = { path: "", response: input, allowAnyOrigin: false };
    }
    const { path, response, allowAnyOrigin } = routed;
    const unreadStream = !req.readableEnded && !(input instanceof Request && declaresNoBody(req));
    res.statusCode = response.status;
    response.headers.forEach((value, name) => res.setHeader(name, value));
    if (isAdminRequest(req)) setAdminHeaders(res);
    if (allowAnyOrigin && !res.hasHeader("access-control-allow-origin")) {
      res.setHeader("access-control-allow-origin", "*");
    }
    if (
      allowAnyOrigin &&
      res.hasHeader("retry-after") &&
      !res.hasHeader("access-control-expose-headers")
    ) {
      res.setHeader("access-control-expose-headers", "Retry-After");
    }
    if (unreadStream && !res.hasHeader("connection")) {
      res.setHeader("connection", "close");
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader("set-cookie", cookies);
    const declaredLen = Number(req.headers["content-length"]);
    if (
      unreadStream &&
      response.status >= 400 &&
      input instanceof Request &&
      input.body &&
      !input.body.locked &&
      Number.isFinite(declaredLen) &&
      declaredLen <= MAX_BODY
    ) {
      // Send the rejection now, then briefly drain loopback/small in-flight bytes before closing.
      res.flushHeaders();
      await input.body
        .pipeTo(new WritableStream(), { signal: AbortSignal.timeout(150), preventCancel: true })
        .catch(() => undefined);
    }
    if (!response.body) res.end();
    else if (shouldBufferResponse(response, path)) res.end(await response.bytes());
    else await pipeline(Readable.fromWeb(response.body), res);
    if (unreadStream && !req.destroyed) req.destroy();
  }
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else {
        if (isAdminRequest(req)) setAdminHeaders(res);
        res.writeHead(500, { connection: "close" }).end();
      }
    });
  });
  hardenNodeHttpServer(server);
  server.maxHeadersCount = 64;
  server.maxConnections = 1000;
  return {
    server,
    async start() {
      server.listen(deps.port, deps.host);
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing TCP listener");
      return address;
    },
    async close() {
      if (server.listening) {
        server.closeIdleConnections();
        const force = setTimeout(() => server.closeAllConnections(), SHUTDOWN_DRAIN_MS);
        force.unref();
        try {
          await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
          );
        } finally {
          clearTimeout(force);
        }
      }
    },
  };
}

interface Adapters {
  mailProvider?: NonNullable<RequestServiceDeps["mailProvider"]>;
  ratingSync?: NonNullable<ReviewsWorkerDeps["ratingSync"]>;
  webhooks?: Omit<NonNullable<ReviewsAppRouterDeps["webhooks"]>, "emailOptOut" | "twilioSms">;
  /** Replaces the SMS transport that SMS_PROVIDER selects. */
  smsProvider?: SmsProvider;
  /** Replaces the DNS-pinned HTTPS transport of the Twilio SMS provider. */
  twilioFetch?: AiFetch;
  resolveProductId?: ImportServiceDeps["resolveProductId"];
  aiSummarizeProvider?: SummarizeProvider;
  aiDraftProvider?: DraftProvider;
  aiTranslateProvider?: TranslateProvider;
  /** Replaces the DNS-pinned HTTPS transport of the configured AI provider. */
  aiFetch?: AiFetch;
  couponProvider?: CouponProvider;
  billingProvider?: BillingProvider;
  resolveShopSession?: ResolveShopSession;
  /** Replaces the Admin GraphQL catalog resolver the syndication feeds read product data from. */
  catalog?: CatalogResolver;
  confirmOrderOwnership?: HostWebhookBridgeDeps["confirmOrderOwnership"];
  /** Replaces the default sink, which saves each export for leads to download for 30 days. */
  onDataRequest?: HostWebhookBridgeDeps["onDataRequest"];
  shopifyTokenExchangeFetch?: typeof fetch;
  shopifyTokenExchangeBaseOrigin?: string;
  /** Replaces `fetch` for Shopify Flow `flowTriggerReceive` calls. */
  shopifyFlowFetch?: typeof fetch;
  custody?: TokenCustody;
  outboundWebhookTransport?: WebhookTransport;
  outboundWebhookResolveHostIps?: OutboundWebhookServiceDeps["resolveHostIps"];
  /** Replaces the DNS-pinned HTTPS transport and resolver of `ARCHWAY_PIXEL_INGEST_URL`. */
  pixelIngestTransport?: PixelForwarderDeps["transport"];
  pixelIngestResolveHostIps?: PixelForwarderDeps["resolveHostIps"];
  /** Replaces the DNS-pinned HTTPS leg of ecosystem integrations (Klaviyo, helpdesks, loyalty). */
  integrationTransport?: PinnedHttpsTransport;
  integrationResolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  retailSyndicationTransport?: SyndicationHttpTransport;
  retailSyndicationSftpTransport?: SftpTransportAdapter;
  retailSyndicationResolveHostIps?: RetailSyndicationDeliveryDeps["resolveHostIps"];
  /** Replaces the configured Cloudflare Stream or Mux adapter; enables video processing alone. */
  videoAdapter?: VideoProcessorAdapter;
  videoWebhookSecrets?: Partial<Record<VideoProcessorAdapter["provider"], string>>;
  /** Holds per-IP public limits across worker processes. Default: per process. */
  sharedRateLimit?: SharedRateLimit;
  fetchConsoleJwks?: (url: string) => Promise<unknown>;
  shadowFetch?: typeof fetch;
  shadowLog?: (line: string) => void;
}

function extractResendTenantHint(rawBody: Uint8Array): {
  workspaceId?: string;
  publicKey?: string;
} {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return {};
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  const rec = body as Record<string, unknown>;
  const data =
    rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
      ? (rec.data as Record<string, unknown>)
      : undefined;
  const tags = data?.tags;
  if (tags && typeof tags === "object" && !Array.isArray(tags)) {
    const tagRec = tags as Record<string, unknown>;
    if (typeof tagRec.workspace_id === "string" && isUuid(tagRec.workspace_id)) {
      return { workspaceId: tagRec.workspace_id };
    }
    if (typeof tagRec.public_key === "string" && tagRec.public_key.length > 0) {
      return { publicKey: tagRec.public_key };
    }
  }
  if (Array.isArray(tags)) {
    for (const item of tags) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      if (entry.name === "workspace_id" && typeof entry.value === "string" && isUuid(entry.value)) {
        return { workspaceId: entry.value };
      }
      if (
        entry.name === "public_key" &&
        typeof entry.value === "string" &&
        entry.value.length > 0
      ) {
        return { publicKey: entry.value };
      }
    }
  }
  if (typeof rec.publicKey === "string" && rec.publicKey.length > 0) {
    return { publicKey: rec.publicKey };
  }
  return {};
}

function mailFeedbackWebhooks(
  pool: pg.Pool,
  clock: Clock,
  options: { sesWebhookSecret?: string; resendWebhookSecrets?: readonly string[] },
): NonNullable<Adapters["webhooks"]> {
  const sesPublicKeys = new WeakMap<Request, string>();
  const { sesWebhookSecret, resendWebhookSecrets } = options;
  return {
    ...(resendWebhookSecrets ? { resendSecrets: resendWebhookSecrets } : {}),
    ...(sesWebhookSecret
      ? {
          async verifySesFeedback(request, rawBody) {
            if (!sesFeedbackSignatureValid(sesWebhookSecret, rawBody, request.headers, clock.now()))
              return false;
            let body: unknown;
            try {
              body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
            } catch {
              return false;
            }
            if (
              !body ||
              typeof body !== "object" ||
              !("publicKey" in body) ||
              typeof body.publicKey !== "string"
            )
              return false;
            sesPublicKeys.set(request, body.publicKey);
            return true;
          },
        }
      : {}),
    async resolveMailWorkspaceId(request, rawBody) {
      const sesKey = sesPublicKeys.get(request);
      if (sesKey) {
        return (await findTenantByPublicKey(pool, sesKey))?.id ?? null;
      }
      if (resendWebhookSecrets && rawBody) {
        const hint = extractResendTenantHint(rawBody);
        if (hint.workspaceId) {
          return (await tenantExists(pool, hint.workspaceId)) ? hint.workspaceId : null;
        }
        if (hint.publicKey) {
          return (await findTenantByPublicKey(pool, hint.publicKey))?.id ?? null;
        }
      }
      return null;
    },
  };
}

async function resolveTenantSenderAdapter(pool: pg.Pool, tenantId: string) {
  return withTenantTransaction(pool, tenantId, async (db) => {
    const rp = await activeRequestPolicy(db, tenantId);
    if (rp) return rp.config.senderAdapter;
    const prof = await activeProfileRevision(db, tenantId);
    return prof?.profile.requestPolicy.senderAdapter ?? DEFAULT_REQUEST_POLICY.senderAdapter;
  });
}

/** The outbound webhook a review lifecycle event sends. Its id is stable per event. */
function reviewWebhook(event: ReviewLifecycleEvent) {
  return {
    eventId:
      event.kind === "review.submitted"
        ? `${event.kind}:${event.reviewId}`
        : `${event.kind}:${event.decisionId}`,
    topic: event.kind,
    payload: {
      reviewId: event.reviewId,
      productId: event.productId,
      customerId: event.customerId,
      verifiedBuyer: event.verifiedBuyer,
      incentiveDisclosed: event.incentiveDisclosed,
      ...(event.kind !== "review.submitted" ? { hasMedia: event.hasMedia } : {}),
    },
  };
}

export function composeReviewsApp(
  pool: pg.Pool,
  config: RuntimeConfig,
  clock: Clock = systemClock,
  adapters: Adapters = {},
) {
  const { keyring, appBaseUrl, senderHmacSecret, media, oauth, shopify, commerce } = config;
  const { consoleOidc, consoleS2s } = config;
  const common = { pool, clock, keyring };
  const senderDomain = config.defaultSenderDomain
    ? { defaultSenderDomain: config.defaultSenderDomain }
    : {};
  const custody = adapters.custody ?? createPostgresTokenCustody({ pool, keyring, clock });
  const syncStorefrontConfig =
    shopify && !config.shadowMode
      ? createStorefrontConfigSync({
          pool,
          clock,
          custody,
          apiOrigin: appBaseUrl,
          apiVersion: config.shopifyApiVersion,
          ...(adapters.shopifyTokenExchangeFetch
            ? { fetchImpl: adapters.shopifyTokenExchangeFetch }
            : {}),
          ...(adapters.shopifyTokenExchangeBaseOrigin
            ? { baseOrigin: adapters.shopifyTokenExchangeBaseOrigin }
            : {}),
        })
      : undefined;
  const shopifyProvisioner =
    shopify && config.shopifyAdminSession && !config.shadowMode
      ? createManagedShopifyProvisioner({
          pool,
          clock,
          leadUserIds: config.shopifyAdminSession.leadUserIds,
          custody,
          clientId: shopify.clientId,
          clientSecret: shopify.clientSecret,
          apiVersion: config.shopifyApiVersion,
          ...(syncStorefrontConfig ? { syncStorefrontConfig } : {}),
          ...(adapters.shopifyTokenExchangeFetch
            ? { fetchImpl: adapters.shopifyTokenExchangeFetch }
            : {}),
          ...(adapters.shopifyTokenExchangeBaseOrigin
            ? { baseOrigin: adapters.shopifyTokenExchangeBaseOrigin }
            : {}),
        })
      : undefined;
  // One store for every replay guard, so all workers and containers on the database share it.
  const replayNonces = createPgReplayNonceStore(pool, clock);
  const authenticateAdmin = createAdminAuthenticator({
    clock,
    replayNonceStore: replayNonces,
    ...(config.adminHmacSecret ? { adminHmacSecret: config.adminHmacSecret } : {}),
    ...(oauth ? { oauth } : {}),
    ...(consoleOidc ? { consoleOidc } : {}),
    ...(adapters.fetchConsoleJwks
      ? { consoleOidcOptions: { fetchJwks: adapters.fetchConsoleJwks } }
      : {}),
    ...(consoleS2s ? { consoleS2s } : {}),
    ...(shopify && config.shopifyAdminSession
      ? {
          shopifyAdmin: {
            clientId: shopify.clientId,
            clientSecret: shopify.clientSecret,
            role: config.shopifyAdminSession.role,
            resolveShopifyRole: createShopifyRoleResolver({
              pool,
              leadUserIds: config.shopifyAdminSession.leadUserIds,
            }),
            resolveInstalledTenant: (shopDomain: string) =>
              resolveInstalledShopifyTenant(pool, shopDomain),
            resolveTenant:
              shopifyProvisioner ??
              ((shopDomain: string) =>
                ensureManagedShopifyTenant(pool, shopDomain, clock.now(), custody)),
          },
        }
      : {}),
  });
  const configuredAi = config.ai
    ? createAiProviders({
        ...config.ai,
        ...(adapters.aiFetch ? { fetchImpl: adapters.aiFetch } : {}),
      })
    : undefined;
  // Shadow mode never calls a model, configured or injected: each provider that would exist is
  // swapped for one that records the call and fails as `ai_unavailable`.
  const shadowAi = config.shadowMode
    ? createShadowAiProviders({
        ...(config.shadowSinkUrl ? { sinkUrl: config.shadowSinkUrl } : {}),
        ...(adapters.shadowFetch ? { fetchImpl: adapters.shadowFetch } : {}),
        ...(adapters.shadowLog ? { log: adapters.shadowLog } : {}),
      })
    : undefined;
  const liveSummarize = adapters.aiSummarizeProvider ?? configuredAi?.summarizeProvider;
  const liveDraft = adapters.aiDraftProvider ?? configuredAi?.draftProvider;
  const liveTranslate = adapters.aiTranslateProvider ?? configuredAi?.translateProvider;
  const aiSummarizeProvider =
    liveSummarize && shadowAi ? shadowAi.summarizeProvider : liveSummarize;
  const aiDraftProvider = liveDraft && shadowAi ? shadowAi.draftProvider : liveDraft;
  const aiTranslateProvider =
    liveTranslate && shadowAi ? shadowAi.translateProvider : liveTranslate;
  const aiProviders = {
    ...(aiSummarizeProvider ? { aiSummarizeProvider } : {}),
    ...(aiDraftProvider ? { aiDraftProvider } : {}),
  };
  const commerceAdapter =
    commerce &&
    (() => {
      const { clientId, scopes, apiOrigin, shopCredentials } = commerce;
      const clientSecret = new Secret(commerce.clientSecret);
      const router = getHostFetchRouter();
      const clientConfig = { appOrigin: appBaseUrl, scopes, router };
      const hostConfig = {
        ...clientConfig,
        origin: apiOrigin,
        deployment: new URL(apiOrigin).host,
      };
      if (shopCredentials) {
        const credentials = new Map(
          [...shopCredentials].map(([shop, c]) => [
            shop,
            { clientId: c.clientId, clientSecret: new Secret(c.clientSecret) },
          ]),
        );
        return commerceHost({ ...hostConfig, credentialsFor: (shop) => credentials.get(shop) });
      }
      const host = commerceHost({
        ...hostConfig,
        credentialsFor: () => ({ clientId, clientSecret }),
      });
      const client = shopifyHost({ ...clientConfig, clientId, clientSecret });
      return {
        ...host,
        api: client.api,
        withRoute: <T>(fn: () => Promise<T>) =>
          commerceAdminOrigin.run(apiOrigin, () => client.withRoute(fn)),
        shopProof: "header_only" as const,
      };
    })();
  function commerceTenantKey(shop: ShopDomain): TenantKey | null {
    if (!commerce || !commerceAdapter) return null;
    const clientId = commerce.shopCredentials
      ? commerce.shopCredentials.get(shop)?.clientId
      : commerce.clientId;
    if (!clientId) return null;
    const key = parseTenantKey({
      kind: "stopgap",
      host: "commerce",
      deployment: commerceAdapter.deployment,
      clientId,
    });
    return key.ok ? key.value : null;
  }
  const hosts = {
    ...(shopify
      ? {
          shopify: shopifyHost({
            ...shopify,
            appOrigin: appBaseUrl,
            clientSecret: new Secret(shopify.clientSecret),
            router: getHostFetchRouter(),
          }),
        }
      : {}),
    ...(commerceAdapter ? { commerce: commerceAdapter } : {}),
  };
  const shopifyRefresher = hosts.shopify
    ? createTokenRefresher({ host: hosts.shopify, custody, now: () => clock.now() })
    : null;
  const resolveShopSession: ResolveShopSession =
    adapters.resolveShopSession ??
    (async (tenantId) => {
      const install = await withTenantTransaction(pool, tenantId, (db) =>
        tenantInstall(db, tenantId),
      );
      if (
        !install?.connected ||
        install.host !== "shopify" ||
        !install.shopDomain ||
        !install.deployment
      )
        return null;
      const parsedKey = parseTenantKey({
        kind: "shop",
        host: "shopify",
        deployment: SHOPIFY_DEPLOYMENT,
        shopId: install.deployment,
      });
      if (!parsedKey.ok) return null;
      const parsedShop = parseShopDomain(install.shopDomain);
      if (!parsedShop.ok) return null;
      const grant = { tenant: parsedKey.value, app: "reviews" } as const;
      let token;
      if (shopifyRefresher) {
        const fresh = await shopifyRefresher.ensureFresh(grant, parsedShop.value);
        if (!fresh.ok) {
          if (GRANT_GONE.has(fresh.error)) return null;
          throw new HostAdapterError("refresh_failed", `Token refresh failed: ${fresh.error}`);
        }
        token = fresh.value;
      } else {
        token = await custody.get(grant);
        if (
          !token ||
          (token.mode === "expiring" && token.expiresAt.getTime() <= clock.now().getTime())
        ) {
          return null;
        }
      }
      return {
        graphqlEndpoint: `https://${parsedShop.value}/admin/api/{version}/graphql.json`,
        accessToken: token.accessToken.reveal(),
      };
    });

  async function deleteHostGrant(tenantId: string): Promise<boolean> {
    const install = await withTenantTransaction(pool, tenantId, async (db) => {
      const res = await db.query<{ host: string; deployment: string; shopDomain: string }>(
        `select host, deployment, shop_domain as "shopDomain"
         from host_install where tenant_id = $1 limit 1`,
        [tenantId],
      );
      return res.rows[0] ?? null;
    });
    if (!install) return true;
    let key: TenantKey | null;
    if (install.host === "commerce") {
      const shop = parseShopDomain(install.shopDomain);
      key = shop.ok ? commerceTenantKey(shop.value) : null;
    } else {
      const parsed = parseTenantKey({
        kind: "shop",
        host: "shopify",
        deployment: SHOPIFY_DEPLOYMENT,
        shopId: install.deployment,
      });
      key = parsed.ok ? parsed.value : null;
    }
    if (!key) return true;
    return deletePreRedactionGrant({ pool, custody }, tenantId, { tenant: key, app: "reviews" });
  }

  const shadowMode = config.shadowMode;
  const shadowSinkOptions = {
    ...(config.shadowSinkUrl ? { sinkUrl: config.shadowSinkUrl } : {}),
    ...(adapters.shadowFetch ? { fetchImpl: adapters.shadowFetch } : {}),
    ...(adapters.shadowLog ? { log: adapters.shadowLog } : {}),
  };
  const shadowServiceFlags = shadowMode
    ? {
        shadowMode: true as const,
        ...(config.shadowSinkUrl ? { shadowSinkUrl: config.shadowSinkUrl } : {}),
        ...(adapters.shadowFetch ? { shadowFetch: adapters.shadowFetch } : {}),
        ...(adapters.shadowLog ? { shadowLog: adapters.shadowLog } : {}),
      }
    : {};

  const shopifyFlow =
    shadowMode || shopify || adapters.resolveShopSession
      ? createShopifyFlowDispatcher({
          pool,
          clock,
          resolveShopSession,
          apiVersion: config.shopifyApiVersion,
          ...(adapters.shopifyFlowFetch ? { fetchImpl: adapters.shopifyFlowFetch } : {}),
          ...shadowServiceFlags,
        })
      : null;
  /**
   * Records a Flow trigger in the delivery outbox and sends it once; the worker retries a failed
   * send. Runs after the event committed, so a failure is logged and swallowed. A publish this
   * misses is recorded by the worker's drain from its decision row.
   */
  const dispatchFlow = async (tenantId: string, eventId: string, trigger: ShopifyFlowTrigger) => {
    if (!shopifyFlow) return;
    await shopifyFlow
      .dispatch(tenantId, { eventId, trigger })
      .catch(() => console.error("Shopify Flow delivery enqueue failed"));
  };

  const tenantSecret = (id: string) =>
    createHmac("sha256", config.checkoutSigningSecret).update(id).digest("hex");
  const croBucketingSecret = (id: string) =>
    createHmac("sha256", config.checkoutSigningSecret).update(`cro-bucketing:${id}`).digest("hex");
  const billingProvider =
    adapters.billingProvider ??
    (shopify && config.billingMode === "shopify"
      ? shadowMode
        ? createShadowBillingProvider(shadowSinkOptions)
        : createShopifyBillingProvider({ resolveShopSession, apiVersion: config.shopifyApiVersion })
      : undefined);
  const billing = withBillingMode(
    config.billingMode,
    createBillingService({
      pool,
      clock,
      testMode: config.billingTestMode,
      ...(billingProvider ? { provider: billingProvider } : {}),
    }),
  );
  const getEntitlements = async (tenantId: string) =>
    (await billing.getSubscription(tenantId)).entitlements;
  const outboundWebhooks = createOutboundWebhookService({
    pool,
    clock,
    keyring,
    ...(shadowMode
      ? {
          transportImpl: createShadowWebhookTransport(shadowSinkOptions),
          resolveHostIps: SHADOW_RESOLVE_HOST_IPS,
        }
      : {
          ...(adapters.outboundWebhookTransport
            ? { transportImpl: adapters.outboundWebhookTransport }
            : {}),
          ...(adapters.outboundWebhookResolveHostIps
            ? { resolveHostIps: adapters.outboundWebhookResolveHostIps }
            : {}),
        }),
  });
  // Klaviyo, helpdesk and loyalty deliveries. Shadow mode swaps in the recording transport and
  // the synthetic DNS answer inside the service, so no adapter can reach a live endpoint then.
  // The admin integrations routes also list and replay Flow deliveries, through the last two.
  const flowOutbox = shopifyFlow ?? createShopifyFlowDeliveryOutbox({ pool, clock });
  const integrations = {
    ...createIntegrationDeliveryService({
      pool,
      clock,
      keyring,
      senderHmacSecret,
      studioBaseUrl: config.studioBaseUrl ?? null,
      handlers: { "loyalty.award": prepareLoyaltyAward },
      ...(shadowMode
        ? shadowServiceFlags
        : {
            ...(adapters.integrationTransport
              ? { transportImpl: adapters.integrationTransport }
              : {}),
            ...(adapters.integrationResolveHostIps
              ? { resolveHostIps: adapters.integrationResolveHostIps }
              : {}),
          }),
    }),
    listFlowDeliveries: flowOutbox.listDeliveries,
    replayFlowDelivery: flowOutbox.replay,
  };
  /** Post-commit only: a failure here is logged and never reaches the caller. */
  const enqueueIntegrations = (
    tenantId: string,
    event: Parameters<typeof integrations.enqueueForEvent>[1],
  ) => {
    void integrations
      .enqueueForEvent(tenantId, event)
      .catch(() => console.error("Integration delivery enqueue failed"));
  };
  const storage = media
    ? createS3MediaStorage({ ...media, clock })
    : config.mediaStorageDir
      ? createFileSystemMediaStorage(config.mediaStorageDir)
      : createInMemoryMediaStorage();
  const { video } = config;
  const videoAdapter =
    adapters.videoAdapter ??
    (video && shadowMode
      ? createShadowVideoAdapter(video.provider, shadowSinkOptions)
      : video?.provider === "cloudflare_stream"
        ? createCloudflareStreamAdapter(video.cloudflareStream)
        : video?.provider === "mux"
          ? createMuxAdapter(video.mux)
          : undefined);
  const videoWebhookSecrets =
    adapters.videoWebhookSecrets ??
    (video?.webhookSecret ? { [video.provider]: video.webhookSecret } : undefined);
  const videoProcessing = videoAdapter
    ? createVideoProcessingService({
        pool,
        clock,
        adapter: videoAdapter,
        ...(videoWebhookSecrets ? { webhookSecrets: videoWebhookSecrets } : {}),
      })
    : undefined;
  const widgetReads = createPublicReads(pool, {
    videoProcessorConfigured: Boolean(videoProcessing),
  });
  const publicMediaUrl = (publicKey: string, mediaId: string) =>
    `${appBaseUrl}/v1/${encodeURIComponent(publicKey)}/media/${encodeURIComponent(mediaId)}`;
  const loadWidgetPayload = async (input: {
    readonly tenantId: string;
    readonly productId: string;
  }) => {
    const { rows } = await pool.query<{ public_key: string }>(
      "select public_key from tenant where id = $1",
      [input.tenantId],
    );
    const publicKey = rows[0]?.public_key;
    if (!publicKey) throw new Error("Missing tenant public key for widget");
    return widgetReads.productWidgetBundle(input.tenantId, input.productId, {
      mediaUrlFor: (id) => publicMediaUrl(publicKey, id),
    });
  };
  const shellRatings =
    config.shopifyShellUrl && config.shopifyShellSecret
      ? createShellRatingAdapter({
          appOrigin: config.shopifyShellUrl,
          secret: config.shopifyShellSecret,
          now: () => clock.now(),
          loadWidgetPayload,
          resolveShop: (tenantId) =>
            withTenantTransaction(pool, tenantId, async (db) => {
              // The deployment is `default` until the app links the store by its shop ID.
              const { rows } = await db.query<{ shopDomain: string; shopId: string }>(
                `select shop_domain as "shopDomain", deployment as "shopId" from host_install
                 where tenant_id = $1 and host = 'shopify' and deployment ~ '^[0-9]+$'
                   and install_state = 'installed' and uninstalled_at is null
                 limit 1`,
                [tenantId],
              );
              return rows[0] ?? null;
            }),
        })
      : undefined;
  // Must match what `configuredRatingSync` below can deliver. An injected sync may deliver any kind,
  // so with one every open job blocks an erasure.
  const uncarriedFor = (host: "shopify" | "commerce", tenantId: string) => {
    if (shadowMode) return [] as OutboxKind[];
    // A store that refuses the write would otherwise keep a shopper's deletion waiting for good.
    const writesMetafields =
      host === "shopify" && (shellRatings ? !shellRatings.isRefused(tenantId) : Boolean(shopify));
    const carried: Record<OutboxKind, boolean> = {
      sync_rating: writesMetafields,
      rewrite_widget_metafield: writesMetafields,
      purge_cdn: Boolean(config.cdnPurge),
      revalidate_storefront: Boolean(config.storefrontRevalidate),
    };
    return OUTBOX_KINDS.filter((kind) => !carried[kind]);
  };
  /**
   * Queues a rewrite of the widget metafield of each product in `target`, which runs in the
   * tenant's transaction. A failure is logged and swallowed: the change that called it has
   * committed, and the next change or publish rewrites the metafield anyway.
   */
  const queueWidgetRefresh = async (
    tenantId: string,
    reason: string,
    target: (db: Db) => Promise<readonly string[]>,
  ): Promise<void> => {
    try {
      await withTenantTransaction(pool, tenantId, async (db) =>
        enqueueWidgetRefresh(db, tenantId, await target(db), clock.now(), reason),
      );
    } catch {
      console.error("Widget metafield refresh enqueue failed");
    }
  };
  const widgetRefresh = {
    drain: (
      tenantId: string,
      options: { readonly maxBatches: number; readonly shouldStop?: () => boolean },
    ) => drainWidgetRefreshJobs(pool, clock, tenantId, options),
  };
  /**
   * After a profile change commits: runs the first batch of the refresh job the change queued in
   * its own transaction. The drain first queues the job from the stored revisions when an older
   * writer skipped it. The worker runs the rest, so a failure here is only logged.
   */
  const queueWidgetRefreshJob = async (tenantId: string): Promise<void> => {
    try {
      await widgetRefresh.drain(tenantId, { maxBatches: 1 });
    } catch {
      console.error("Widget metafield refresh enqueue failed");
    }
  };
  /** Runs a change to the tenant's profile, then refreshes the widgets if their settings changed. */
  const refreshWidgetsIfChanged = async <T>(
    tenantId: string,
    apply: () => Promise<T>,
  ): Promise<T> => {
    const result = await apply();
    await queueWidgetRefreshJob(tenantId);
    return result;
  };
  // A review the checks held back earns its coupon once it passes: published, or edited clean.
  const queueLateIncentive = (tenantId: string, reviewId: string) =>
    incentiveAutomation
      .enqueueLatePass(tenantId, reviewId)
      .catch(() => console.error("Incentive issuance enqueue failed"));
  /** Leased Flow deliveries persisted inside an originating transaction, awaiting immediate send. */
  const submittedFlowDeliveries = new Map<string, LeasedFlowDelivery>();
  const queuedFlowDeliveries = new Map<string, LeasedFlowDelivery>();
  const rememberQueuedFlow = (eventId: string, delivery: LeasedFlowDelivery | null) => {
    if (!delivery) return;
    if (queuedFlowDeliveries.size >= 1_000) {
      const oldestKey = queuedFlowDeliveries.keys().next().value;
      if (oldestKey !== undefined) queuedFlowDeliveries.delete(oldestKey);
    }
    queuedFlowDeliveries.set(eventId, delivery);
  };
  const takeQueuedFlow = (eventId: string): LeasedFlowDelivery | undefined => {
    const delivery = queuedFlowDeliveries.get(eventId);
    if (delivery) queuedFlowDeliveries.delete(eventId);
    return delivery;
  };
  /**
   * Erasure deletes the review's Flow deliveries in its own transaction, after any send gate that
   * holds one. The log records a delivery a sender still held: one past its gate decided to send
   * before this erasure and may be sending now.
   */
  const withFlowErasure = (
    tenantId: string,
    options: EraseReviewsForRedactionOptions | undefined,
  ): EraseReviewsForRedactionOptions => ({
    ...options,
    async onCapturedInTx(db, captured) {
      await options?.onCapturedInTx?.(db, captured);
      if (await hasActiveFlowDeliveryForReview(db, tenantId, captured.id, clock.now())) {
        console.warn(JSON.stringify({ event: "shopify_flow.erased_while_leased", tenantId }));
      }
      await deleteFlowDeliveriesForReview(db, tenantId, captured.id);
    },
  });
  /** Review webhook events enqueued inside the transaction that made them, awaiting its event. */
  const webhooksInTx = new Set<string>();
  /**
   * Enqueues a review's webhook in the review's own transaction, so it commits with the review or
   * not at all. It enqueues nothing where the post-commit enqueue would have refused, an inactive
   * shop or a payload the webhook rejects, so the review never fails for its webhook.
   */
  const enqueueReviewWebhookInTx = async (db: Db, event: ReviewLifecycleEvent) => {
    const webhook = reviewWebhook(event);
    if (!prepareOutboundPayload(webhook.topic, webhook.payload).ok) return;
    if ((await lockTenantState(db, event.tenantId)) !== "active") return;
    await outboundWebhooks.enqueueEventsInTx(db, event.tenantId, [webhook]);
    if (webhooksInTx.size >= 1_000) {
      const oldest = webhooksInTx.values().next().value;
      if (oldest !== undefined) webhooksInTx.delete(oldest);
    }
    webhooksInTx.add(webhook.eventId);
  };
  const onReviewEvent = async (event: ReviewLifecycleEvent) => {
    // Events without an in-transaction hook, such as review.rejected, enqueue here.
    const webhook = reviewWebhook(event);
    if (!webhooksInTx.delete(webhook.eventId)) {
      await outboundWebhooks.enqueueEvent(event.tenantId, webhook).catch(() => {});
    }
    // Runs after the review commit. Helpdesk tickets go out only for published reviews, and
    // nothing here can hold, delay or undo the review itself.
    if (event.kind === "review.submitted") {
      enqueueIntegrations(event.tenantId, {
        kind: "review.submitted",
        reviewId: event.reviewId,
        productId: event.productId,
        verifiedBuyer: event.verifiedBuyer,
        incentiveDisclosed: event.incentiveDisclosed,
      });
    } else if (event.kind === "review.published") {
      enqueueIntegrations(event.tenantId, {
        kind: "review.published",
        reviewId: event.reviewId,
        decisionId: event.decisionId,
        productId: event.productId,
        verifiedBuyer: event.verifiedBuyer,
        incentiveDisclosed: event.incentiveDisclosed,
        hasMedia: event.hasMedia,
      });
      await queueLateIncentive(event.tenantId, event.reviewId);
    }
    if (event.kind === "review.submitted" && event.verifiedBuyer) {
      await incentiveAutomation
        .enqueue(event.tenantId, event.reviewId, "submitted")
        .catch(() => console.error("Incentive issuance enqueue failed"));
    }
    if (event.kind === "review.submitted") {
      // `core.submitReview` recorded it with the review; this only sends it.
      const recorded = submittedFlowDeliveries.get(event.reviewId);
      if (recorded) void shopifyFlow?.sendLeased(event.tenantId, recorded);
      else
        void dispatchFlow(event.tenantId, `review-submitted:${event.reviewId}`, {
          handle: "review-submitted",
          productId: event.productId,
          customerId: event.customerId,
          reviewId: event.reviewId,
          verifiedBuyer: event.verifiedBuyer,
          incentiveDisclosed: event.incentiveDisclosed,
        });
    } else if (event.kind === "review.published") {
      const eventId = `review-published:${event.decisionId}`;
      const recorded = takeQueuedFlow(eventId);
      if (recorded) await shopifyFlow?.sendLeased(event.tenantId, recorded);
      else
        await dispatchFlow(event.tenantId, eventId, {
          handle: "review-published",
          productId: event.productId,
          customerId: event.customerId,
          reviewId: event.reviewId,
          verifiedBuyer: event.verifiedBuyer,
          incentiveDisclosed: event.incentiveDisclosed,
          hasMedia: event.hasMedia,
        });
    }
  };
  /** Records a publish's webhook and Flow trigger in the publish's own transaction. */
  const onReviewPublishedInTx = async (db: Db, event: ReviewPublishedLifecycleEvent) => {
    await enqueueReviewWebhookInTx(db, event);
    if (!shopifyFlow) return;
    const eventId = `review-published:${event.decisionId}`;
    const delivery = await shopifyFlow.enqueueInTx(db, event.tenantId, {
      eventId,
      trigger: {
        handle: "review-published",
        productId: event.productId,
        customerId: event.customerId,
        reviewId: event.reviewId,
        verifiedBuyer: event.verifiedBuyer,
        incentiveDisclosed: event.incentiveDisclosed,
        hasMedia: event.hasMedia,
      },
    });
    rememberQueuedFlow(eventId, delivery);
  };
  const baseCore = createReviewCore({
    ...common,
    ...(adapters.ratingSync ? {} : { uncarriedOutboxKinds: uncarriedFor }),
    deleteMediaBlob: storage.deleteMediaBlob,
    onReviewPublishedInTx,
    onModerationAlertsInTx: async (db, tenantId, alerts) => {
      await outboundWebhooks.enqueueEventsInTx(
        db,
        tenantId,
        alerts.map((alert) => ({
          eventId: moderationAlertEventId(alert.id),
          topic: MODERATION_ALERT_TOPIC_BY_KIND[alert.kind],
          payload: {
            alertId: alert.id,
            kind: alert.kind,
            reviewId: alert.reviewId,
            revisionN: alert.revisionN,
            subjectKind: alert.subjectKind,
            productId: alert.productId,
            screening: alert.screening,
            flagChecks: alert.flagChecks,
            submittedAt: alert.submittedAt.toISOString(),
            dueAt: alert.dueAt.toISOString(),
            deadlineAt: alert.deadlineAt.toISOString(),
            decisionSlaHours: alert.decisionSlaHours,
            deadlineDays: alert.deadlineDays,
            policyVersion: alert.policyVersion,
            triggeredAt: alert.triggeredAt.toISOString(),
          },
        })),
      );
    },
    onReviewEvent,
  });
  const remoderation = createRemoderationService({
    pool,
    clock,
    onReviewEvent,
    onReviewPublishedInTx,
  });
  // Every consumer below gets this one, so no path that applies a profile skips the refresh.
  const core: ReviewCore = {
    ...baseCore,
    applyConfig: (tenantId, ...rest) =>
      refreshWidgetsIfChanged(tenantId, () => baseCore.applyConfig(tenantId, ...rest)),
    applyProfile: (tenantId, ...rest) =>
      refreshWidgetsIfChanged(tenantId, () => baseCore.applyProfile(tenantId, ...rest)),
    // The `review.submitted` webhook and `review-submitted` Flow delivery commit with the review,
    // so a crash after the commit leaves them for the workers. `onReviewEvent` sends Flow's right
    // after.
    async submitReview(tenantId, input, options = {}) {
      let reviewId: string | undefined;
      try {
        return await baseCore.submitReview(tenantId, input, {
          ...options,
          async writeInTx(db, id) {
            await options.writeInTx?.(db, id);
            reviewId = id;
            const submitted = {
              kind: "review.submitted",
              tenantId,
              reviewId: id,
              productId: input.subject.kind === "product" ? input.subject.productId : null,
              customerId: input.author?.customerId ?? null,
              verifiedBuyer: input.verification?.status === "verified_buyer",
              incentiveDisclosed: input.incentive?.disclosed === true,
            } as const;
            await enqueueReviewWebhookInTx(db, submitted);
            if (!shopifyFlow) return;
            const delivery = await shopifyFlow.enqueueInTx(db, tenantId, {
              eventId: `review-submitted:${id}`,
              trigger: {
                handle: "review-submitted",
                productId: submitted.productId,
                customerId: submitted.customerId,
                reviewId: id,
                verifiedBuyer: submitted.verifiedBuyer,
                incentiveDisclosed: submitted.incentiveDisclosed,
              },
            });
            if (delivery) submittedFlowDeliveries.set(id, delivery);
          },
        });
      } finally {
        if (reviewId) submittedFlowDeliveries.delete(reviewId);
      }
    },
    eraseReview: (tenantId, reviewId, options) =>
      baseCore.eraseReview(tenantId, reviewId, withFlowErasure(tenantId, options)),
    eraseReviewsForCustomer: (tenantId, customerId, options) =>
      baseCore.eraseReviewsForCustomer(tenantId, customerId, withFlowErasure(tenantId, options)),
    eraseReviewsForEmail: (tenantId, email, options) =>
      baseCore.eraseReviewsForEmail(tenantId, email, withFlowErasure(tenantId, options)),
    eraseReviewsForEmailHmacs: (tenantId, hmacs, options) =>
      baseCore.eraseReviewsForEmailHmacs(tenantId, hmacs, withFlowErasure(tenantId, options)),
    eraseReviewsForOrders: (tenantId, orderIds, options) =>
      baseCore.eraseReviewsForOrders(tenantId, orderIds, withFlowErasure(tenantId, options)),
    // A buyer's edit sends no event of its own, and a clean one can be what earns the coupon.
    async submitRevision(tenantId, reviewId, content, options) {
      const result = await baseCore.submitRevision(tenantId, reviewId, content, options);
      await queueLateIncentive(tenantId, reviewId);
      return result;
    },
  };
  const services = { ...common, core };
  // Optional sink for canonical events. In shadow mode it sends nothing.
  const pixelForwarder = config.pixelIngestUrl
    ? createPixelForwarder({
        url: config.pixelIngestUrl,
        shadowMode,
        log: (line) => console.warn(line),
        ...(adapters.pixelIngestTransport ? { transport: adapters.pixelIngestTransport } : {}),
        ...(adapters.pixelIngestResolveHostIps
          ? { resolveHostIps: adapters.pixelIngestResolveHostIps }
          : {}),
      })
    : undefined;
  const attribution = createAttributionService({
    pool,
    clock,
    sessionHashKey: createHmac("sha256", config.checkoutSigningSecret)
      .update("review-attribution-session")
      .digest("hex"),
    ...(pixelForwarder ? { onEvent: (event) => pixelForwarder.forward(event) } : {}),
  });
  const cro = createCheckoutCroService({
    ...services,
    tenantSecret: croBucketingSecret,
    entitlementsForSubscription: billing.entitlementsForSubscription,
    ...(shopifyFlow
      ? {
          onExperimentConvertedInTx: async (db, event) => {
            if (event.event_name !== "checkout_experiment_converted") return;
            const props = event.properties as Record<string, unknown>;
            const text = (value: unknown) => (typeof value === "string" ? value : "");
            const eventId = `checkout-experiment-converted:${event.event_id}`;
            const delivery = await shopifyFlow.enqueueInTx(db, event.tenant_id, {
              eventId,
              trigger: {
                handle: "checkout-experiment-converted",
                orderId: text(props.order_id),
                experimentKey: text(props.experiment_id),
                variantKey: text(props.variant_key),
                orderSubtotalMinor:
                  typeof props.order_subtotal_minor === "number"
                    ? props.order_subtotal_minor
                    : null,
                currencyCode: text(props.currency_code),
              },
            });
            rememberQueuedFlow(eventId, delivery);
          },
        }
      : {}),
    onEvent: async (event) => {
      // Every CRO event, `checkout_block_viewed` included, goes to the pixel ingest.
      pixelForwarder?.forward(event);
      if (event.event_name === "checkout_experiment_converted") {
        await outboundWebhooks
          .enqueueEvent(event.tenant_id, {
            eventId: event.event_id,
            topic: "checkout.experiment_converted",
            payload: event.properties,
          })
          .catch(() => {});
        if (shopifyFlow) {
          const eventId = `checkout-experiment-converted:${event.event_id}`;
          const recorded = takeQueuedFlow(eventId);
          if (recorded) {
            await shopifyFlow.sendLeased(event.tenant_id, recorded);
          } else {
            const props = event.properties as Record<string, unknown>;
            const text = (value: unknown) => (typeof value === "string" ? value : "");
            // The event id derives from the experiment and the order, so a repeat converts once.
            await dispatchFlow(event.tenant_id, eventId, {
              handle: "checkout-experiment-converted",
              orderId: text(props.order_id),
              experimentKey: text(props.experiment_id),
              variantKey: text(props.variant_key),
              orderSubtotalMinor:
                typeof props.order_subtotal_minor === "number" ? props.order_subtotal_minor : null,
              currencyCode: text(props.currency_code),
            });
          }
        }
      }
    },
  });
  const couponProvider = shadowMode
    ? createShadowCouponProvider(shadowSinkOptions)
    : (adapters.couponProvider ??
      (shopify
        ? createSessionShopifyCouponProvider({
            resolveShopSession,
            clock,
            apiVersion: config.shopifyApiVersion,
          })
        : createUnavailableCouponProvider()));
  const incentives = createIncentiveService({
    pool,
    clock,
    keyring,
    couponProvider,
    ...shadowServiceFlags,
    getEntitlements,
    onCouponIssued: async (event) => {
      await outboundWebhooks
        .enqueueEvent(event.tenantId, {
          eventId: `incentive.issued:${event.issuanceId}`,
          topic: "incentive.issued",
          payload: {
            issuanceId: event.issuanceId,
            reviewId: event.reviewId,
            rewardType: event.rewardType,
            rewardValue: event.rewardValue,
            currencyCode: event.currencyCode,
          },
        })
        .catch(() => {});
    },
  });
  const { mail, sesWebhookSecret, resendWebhookSecrets, emailOptOut } = config;
  let effectiveMailProvider = adapters.mailProvider;
  let transactionalMailProvider: RequestServiceDeps["transactionalMailProvider"];
  let expectedSenderAdapter: RequestServiceDeps["expectedSenderAdapter"];
  let bypassSenderAdapterCheck = false;
  if (shadowMode) {
    effectiveMailProvider = createShadowSinkMailProvider(shadowSinkOptions);
    transactionalMailProvider = effectiveMailProvider;
    bypassSenderAdapterCheck = true;
  } else if (!effectiveMailProvider && mail) {
    switch (mail.provider) {
      case "shadow_sink":
        effectiveMailProvider = createShadowSinkMailProvider({
          ...(mail.sinkUrl ? { sinkUrl: mail.sinkUrl } : {}),
          ...(adapters.shadowFetch ? { fetchImpl: adapters.shadowFetch } : {}),
          ...(adapters.shadowLog ? { log: adapters.shadowLog } : {}),
        });
        transactionalMailProvider = effectiveMailProvider;
        bypassSenderAdapterCheck = true;
        break;
      case "campaigns":
        effectiveMailProvider = createCampaignsMailProvider({
          ...mail,
          stream: "reviews_request",
          hasMarketingConsent: true,
        });
        transactionalMailProvider = createCampaignsMailProvider({ ...mail, stream: "support" });
        expectedSenderAdapter = "campaigns";
        break;
      case "ses":
        effectiveMailProvider = createSesMailProvider({ ...mail, clock });
        break;
      case "resend":
        effectiveMailProvider = createResendMailProvider(mail);
        break;
      case "klaviyo_event":
        effectiveMailProvider = createPerTenantKlaviyoMailProvider({
          pool,
          keyring,
          ...(mail.apiKey ? { fallbackApiKey: mail.apiKey } : {}),
          ...(mail.baseUrl ? { baseUrl: mail.baseUrl } : {}),
        });
        expectedSenderAdapter = "klaviyo_event";
        break;
      case "postmark":
        effectiveMailProvider = createPostmarkMailProvider(mail);
        break;
      case "smtp":
        effectiveMailProvider = createSmtpMailProvider({ ...mail, clock });
        break;
    }
  }
  const smsProvider =
    adapters.smsProvider ??
    createSmsProvider(config.sms, {
      shadowMode,
      shadow: shadowSinkOptions,
      hmacSecret: senderHmacSecret,
      ...(adapters.twilioFetch ? { twilioFetch: adapters.twilioFetch } : {}),
    });
  const sends = keepAcceptedSends(createPgSendIdempotencyStore(pool, clock));
  const requests = createRequestService({
    ...services,
    idempotencyStore: sends.store,
    senderHmacSecret,
    ...senderDomain,
    appBaseUrl,
    getEntitlements,
    getEntitlementsInTx: billing.entitlementsInTx,
    ...(effectiveMailProvider ? { mailProvider: effectiveMailProvider } : {}),
    ...(transactionalMailProvider ? { transactionalMailProvider } : {}),
    ...(expectedSenderAdapter ? { expectedSenderAdapter } : {}),
    ...(bypassSenderAdapterCheck ? { bypassSenderAdapterCheck: true } : {}),
    ...(smsProvider ? { smsProvider } : {}),
    ...(smsProvider?.name === "shadow_sink" ? { bypassSmsProviderCheck: true } : {}),
    ...(config.sms?.provider === "twilio"
      ? { twilioSenderBindings: config.sms.senderBindings }
      : {}),
    ...shadowServiceFlags,
  });
  const guardedTransactionalSender = effectiveMailProvider
    ? (couponExpiry?: Date): Pick<SenderPort, "send"> => ({
        async send(req) {
          if (!bypassSenderAdapterCheck) {
            const adapter = await resolveTenantSenderAdapter(pool, req.workspaceId);
            if (adapter !== (expectedSenderAdapter ?? effectiveMailProvider.provider)) {
              return {
                ok: false,
                deliveryId: "capture_blocked",
                provider: effectiveMailProvider.provider,
                status: "rejected",
              };
            }
          }
          const sender = couponExpiry
            ? requests.sender.forCouponDispatch(couponExpiry)
            : requests.sender;
          return sends.send(() => sender.send(req));
        },
      })
    : undefined;
  const transactionalContextHeaders =
    !shadowMode && acceptsArchwayContext(transactionalMailProvider ?? effectiveMailProvider);
  // The invite goes through the request service's fenced sampling sender, so shadow mode sends it
  // to the sink and the tenant's senderAdapter is checked BOTH before decryption (async prerequisite)
  // AND atomically inside the pre-transport `samplingDispatch` lock fence.
  const requiredSamplingAdapter =
    effectiveMailProvider && !bypassSenderAdapterCheck
      ? (expectedSenderAdapter ?? effectiveMailProvider.provider)
      : undefined;
  const sampling = createSamplingService({
    pool,
    clock,
    keyring,
    core,
    sender: requests.sender,
    appBaseUrl,
    senderHmacSecret,
    ...senderDomain,
    contextHeaders: transactionalContextHeaders,
    ...(requiredSamplingAdapter
      ? {
          expectedSenderAdapter: requiredSamplingAdapter,
          checkSenderAdapter: async (tenantId: string) =>
            (await resolveTenantSenderAdapter(pool, tenantId)) === requiredSamplingAdapter,
        }
      : {}),
  });
  const limitAiGeneration = keyedRateLimiterAll(
    [
      { scope: "ai-generation-actor", limitPerMinute: config.aiGenerationRateLimitPerMinute },
      {
        scope: "ai-generation-tenant",
        limitPerMinute: config.aiGenerationTenantRateLimitPerMinute,
      },
    ],
    adapters.sharedRateLimit,
    () => clock.now().getTime(),
  );
  // Cached review translation: admin on demand, storefront in the background (widgets.autoTranslate).
  const translations = aiTranslateProvider
    ? createTranslationService({
        pool,
        provider: aiTranslateProvider,
        ...(limitAiGeneration ? { limitAiGeneration } : {}),
        now: () => clock.now(),
        // Storefront translation is AI spend: only plans with `qaAndAi`, like the admin route.
        allowBackground: async (tenantId) =>
          hasCapability(await getEntitlements(tenantId), "qaAndAi"),
        onBackgroundError: () => console.error("Background review translation failed"),
      })
    : undefined;
  const baseQaAndAi = createQaAndAiService({
    ...common,
    ...(limitAiGeneration ? { limitAiGeneration } : {}),
    ...(guardedTransactionalSender ? { sender: guardedTransactionalSender() } : {}),
    ...senderDomain,
    ...(config.defaultSupportEmail ? { defaultSupportEmail: config.defaultSupportEmail } : {}),
    ...(shopifyFlow
      ? {
          onQuestionSubmittedInTx: async (db, event) => {
            const eventId = `question-submitted:${event.questionId}`;
            const delivery = await shopifyFlow.enqueueInTx(db, event.tenantId, {
              eventId,
              trigger: {
                handle: "question-submitted",
                productId: event.productId,
                questionId: event.questionId,
              },
            });
            rememberQueuedFlow(eventId, delivery);
          },
        }
      : {}),
    onQaEvent: async (event) => {
      const eventId =
        event.kind === "answer.published"
          ? `${event.kind}:${event.answerId}`
          : `${event.kind}:${event.questionId}`;
      await outboundWebhooks
        .enqueueEvent(event.tenantId, {
          eventId,
          topic: event.kind,
          payload:
            event.kind === "answer.published"
              ? {
                  questionId: event.questionId,
                  answerId: event.answerId,
                  authorKind: event.authorKind,
                }
              : {
                  questionId: event.questionId,
                  productId: event.productId,
                },
        })
        .catch(() => {});
      if (event.kind === "question.submitted") {
        enqueueIntegrations(event.tenantId, {
          kind: "question.submitted",
          questionId: event.questionId,
          productId: event.productId,
          ...(event.email !== undefined ? { email: event.email } : {}),
        });
      }
      if (event.kind === "question.submitted") {
        const eventId = `question-submitted:${event.questionId}`;
        const recorded = takeQueuedFlow(eventId);
        if (recorded) void shopifyFlow?.sendLeased(event.tenantId, recorded);
        else
          void dispatchFlow(event.tenantId, eventId, {
            handle: "question-submitted",
            productId: event.productId,
            questionId: event.questionId,
          });
      }
    },
  });
  // What the widget metafield shows (Q&A, attributes, AI summary) changes here, not through a
  // review decision. Each change that can alter it queues a metafield rewrite for its product.
  const refreshProducts = (tenantId: string, reason: string, products: readonly string[]) =>
    queueWidgetRefresh(tenantId, reason, async () => products);
  const qaAndAi: QaAndAiService = {
    ...baseQaAndAi,
    async moderateQuestion(...args) {
      const question = await baseQaAndAi.moderateQuestion(...args);
      await refreshProducts(args[0], "question_moderated", [question.productId]);
      return question;
    },
    async answerQuestion(...args) {
      const answer = await baseQaAndAi.answerQuestion(...args);
      await queueWidgetRefresh(args[0], "answer_added", async (db) => {
        const { rows } = await db.query<{ productId: string }>(
          `select product_id as "productId" from product_question where tenant_id = $1 and id = $2`,
          [args[0], args[1]],
        );
        return rows.map((row) => row.productId);
      });
      return answer;
    },
    async updateAnswer(...args) {
      const answer = await baseQaAndAi.updateAnswer(...args);
      await queueWidgetRefresh(args[0], "answer_updated", async (db) => {
        const { rows } = await db.query<{ productId: string }>(
          `select product_id as "productId" from product_question where tenant_id = $1 and id = $2`,
          [args[0], answer.questionId],
        );
        return rows.map((row) => row.productId);
      });
      return answer;
    },
    async setReviewAttributes(...args) {
      const attributes = await baseQaAndAi.setReviewAttributes(...args);
      await queueWidgetRefresh(args[0], "attributes_changed", async (db) => {
        const { rows } = await db.query<{ productId: string | null }>(
          `select product_id as "productId" from review where tenant_id = $1 and id = $2`,
          [args[0], args[1]],
        );
        return rows.flatMap((row) => (row.productId === null ? [] : [row.productId]));
      });
      return attributes;
    },
    async generateProductSummary(...args) {
      const summary = await baseQaAndAi.generateProductSummary(...args);
      await refreshProducts(args[0], "ai_summary_generated", [args[1]]);
      return summary;
    },
    async eraseQaForEmail(tenant, email) {
      // Read before the erase: afterwards nothing links the questions to the address.
      const products = await withTenantTransaction(pool, tenant, async (db) => {
        const hashes = emailHmacsForKeys(
          keyring,
          tenant,
          email,
          (await emailKeys(db, tenant)).map(({ key }) => key),
        ).map((h) => h.hmac);
        const { rows } = await db.query<{ productId: string }>(
          `select distinct product_id as "productId" from product_question
           where tenant_id = $1 and state = 'published' and author_email_hmac = any($2::text[])`,
          [tenant, hashes],
        );
        return rows.map((row) => row.productId);
      });
      const erased = await baseQaAndAi.eraseQaForEmail(tenant, email);
      await refreshProducts(tenant, "qa_erased", products);
      return erased;
    },
    async eraseQaForEmailHmacs(tenant, emailHmacs) {
      const hashes = [...new Set(emailHmacs.map((h) => h.trim()).filter(Boolean))];
      if (hashes.length === 0) return 0;
      const products = await withTenantTransaction(pool, tenant, async (db) => {
        const { rows } = await db.query<{ productId: string }>(
          `select distinct product_id as "productId" from product_question
           where tenant_id = $1 and state = 'published' and author_email_hmac = any($2::text[])`,
          [tenant, hashes],
        );
        return rows.map((row) => row.productId);
      });
      const erased = await baseQaAndAi.eraseQaForEmailHmacs(tenant, hashes);
      await refreshProducts(tenant, "qa_erased", products);
      return erased;
    },
    async eraseQaForCustomer(tenant, customerId) {
      const author = customerId.trim();
      const products = author
        ? await withTenantTransaction(pool, tenant, async (db) => {
            const { rows } = await db.query<{ productId: string }>(
              `select distinct q.product_id as "productId"
               from product_answer a
               join product_question q on q.tenant_id = a.tenant_id and q.id = a.question_id
               where a.tenant_id = $1 and a.author_kind = 'verified_buyer' and a.author_id = $2
                 and a.state = 'published' and q.state = 'published'`,
              [tenant, author],
            );
            return rows.map((row) => row.productId);
          })
        : [];
      const erased = await baseQaAndAi.eraseQaForCustomer(tenant, customerId);
      await refreshProducts(tenant, "qa_erased", products);
      return erased;
    },
  };
  const customQuestions = createCustomQuestionService(common);
  // The worker's automatic refresh of topics and summaries. Topics need no model, so they refresh
  // with or without `AI_API_KEY`. Every saved product gets its widget metafield rewritten.
  const aiInsights: NonNullable<ReviewsWorkerDeps["aiInsights"]> = {
    async refreshDue(tenantId, { maxModelCalls }) {
      if (!hasCapability(await getEntitlements(tenantId), "qaAndAi")) {
        return { refreshed: 0, modelCalls: 0 };
      }
      const result = await baseQaAndAi.refreshDueInsights(tenantId, {
        provider: aiSummarizeProvider ?? null,
        maxModelCalls,
      });
      await refreshProducts(tenantId, "ai_insights_refreshed", result.refreshed);
      return { refreshed: result.refreshed.length, modelCalls: result.modelCalls };
    },
  };
  // Flow actions are merchant workflows. Each runs through the same service a person would use,
  // so consent, suppression, the rating-blind incentive rules and the shadow fence still apply.
  const flowActionsHandler = shopify
    ? createShopifyFlowActionsHandler({
        clientSecret: shopify.clientSecret,
        resolveTenant: async (shopDomain) =>
          (await resolveInstalledShopifyTenantWithGeneration(pool, shopDomain))?.tenantId ?? null,
        pool,
        clock,
        actions: createShopifyFlowActionService({
          pool,
          clock,
          keyring,
          senderHmacSecret,
          requests,
          incentives,
          qaAndAi,
          // No model call from an automated workflow while shadow mode is on; the action then
          // answers `ai_provider_unavailable`.
          ...(aiSummarizeProvider && !shadowMode ? { summarizeProvider: aiSummarizeProvider } : {}),
          log: (line) => console.warn(line),
        }),
      })
    : undefined;
  /** The store's own storefront origin from its active profile, or "" when it has none. */
  async function storefrontBase(tenantId: string): Promise<string> {
    const prof = await withTenantTransaction(pool, tenantId, (db) =>
      activeProfileRevision(db, tenantId),
    );
    return (
      prof?.profile.host.storefrontBaseUrl ||
      (prof?.profile.host.shopDomain ? `https://${prof.profile.host.shopDomain}` : "")
    );
  }
  const importMatching: Pick<ImportServiceDeps, "retainedKeyIds" | "resolveProductId"> = {
    retainedKeyIds: () => keyring.keyIds(),
    resolveProductId:
      adapters.resolveProductId ?? (({ productId, handle, sku }) => productId ?? handle ?? sku),
  };
  // A Shopify store's imports find their real products and check buyers against its orders. A
  // store with no Shopify session keeps the plain mapping. One resolver per slice, so a product
  // added to the shop later is found on the next import.
  const shopifyImports = !shadowMode && shopify;
  const resolveProductRefs: ImportServiceDeps["resolveProductRefs"] = async (tenantId, refs) => {
    if (await resolveShopSession(tenantId)) {
      const resolved = await createShopifyProductIdResolver({
        resolveShopSession,
        apiVersion: config.shopifyApiVersion,
      })(tenantId, refs);
      // The resolver answers `/products/<handle>`; feeds and widgets need the storefront's URL.
      const base = await storefrontBase(tenantId);
      return resolved.map((product) =>
        product?.productUrl
          ? { ...product, productUrl: base ? new URL(product.productUrl, base).href : null }
          : product,
      );
    }
    return refs.map((ref) => {
      const productId = importMatching.resolveProductId(ref);
      return productId ? { productId, productTitle: null, productUrl: null } : null;
    });
  };
  const importer = createImportService({
    ...services,
    ...importMatching,
    ...(shopifyImports
      ? {
          ...(adapters.resolveProductId ? {} : { resolveProductRefs }),
          verifyOrderMatch: createShopifyOrderVerifier({
            resolveShopSession,
            apiVersion: config.shopifyApiVersion,
          }),
        }
      : {}),
  });
  const orderBackfill = shopifyImports
    ? createHistoricalOrderBackfill({
        pool,
        clock,
        requests,
        resolveShopSession,
        apiVersion: config.shopifyApiVersion,
      })
    : undefined;
  const importPictures = createImportPictures({
    ...services,
    ...importMatching,
    ...(shopifyImports && !adapters.resolveProductId ? { resolveProductRefs } : {}),
    media: createRemoteMediaImporter({
      putMediaBlob: storage.putMediaBlob,
      timeoutMs: PICTURE_FETCH_TIMEOUT_MS,
    }),
    deleteMediaBlob: storage.deleteMediaBlob,
  });
  const canonicalImporter = createCanonicalImportService({ ...common });
  const shopAppSync =
    shopify || adapters.resolveShopSession
      ? createShopAppSyncService({
          pool,
          clock,
          resolveShopSession,
          importer,
          apiVersion: config.shopifyApiVersion,
          ...shadowServiceFlags,
        })
      : undefined;
  /** Resolves to `false` when `confirmSend` refused the rewrite, so its outbox jobs stay open. */
  async function rewriteShopAppForProduct(
    tenantId: string,
    productId: string,
    confirmSend?: (db?: Db) => Promise<boolean>,
  ): Promise<boolean> {
    if (!shopAppSync) return true;
    try {
      const sync = await shopAppSync.syncProductReviewsToShopApp(
        tenantId,
        productId,
        confirmSend ? { confirmSend } : {},
      );
      return sync.skipped !== true;
    } catch (error) {
      if (error instanceof ReviewError && error.code === "invalid_command") return true;
      if (
        (error instanceof HostAdapterError && error.code === "no_session") ||
        (error instanceof ReviewError && error.code === "illegal_transition")
      ) {
        return confirmSend ? await confirmSend() : true;
      }
      throw error;
    }
  }
  function configuredRatingSync() {
    if (shadowMode) {
      return createRatingSyncService({
        pool,
        clock,
        core,
        ratingScope: config.ratingSyncScope,
        ...shadowServiceFlags,
      });
    }
    const { cdnPurge, storefrontRevalidate, shopifyApiVersion } = config;
    if (!shopify && !shellRatings && !cdnPurge && !storefrontRevalidate) return undefined;
    const host =
      shellRatings ??
      (shopify
        ? createHostGraphqlRatingAdapter({
            resolveShopSession,
            apiVersion: shopifyApiVersion,
            loadWidgetPayload,
          })
        : undefined);
    const storefront = storefrontRevalidate
      ? createStorefrontRevalidationAdapter({
          resolveTarget: async () => storefrontRevalidate,
        })
      : undefined;
    return createRatingSyncService({
      pool,
      clock,
      core,
      ratingScope: config.ratingSyncScope,
      ...host?.toRatingSyncDeps(),
      ...(cdnPurge ? { purgeCdn: createCdnPurgeAdapter(cdnPurge).toPurgeCdnCallback() } : {}),
      ...(storefront ? { revalidateStorefront: storefront.forTenant("deployment") } : {}),
      ...(shopAppSync ? { onProductSynced: rewriteShopAppForProduct } : {}),
    });
  }
  const ratingSync = adapters.ratingSync ?? configuredRatingSync();
  const bridge = {
    pool,
    clock,
    keyring,
    apiVersion: config.shopifyApiVersion,
    core,
    requests,
    cro,
    qaAndAi,
    incentives,
    attribution,
    sampling,
    ...(ratingSync ? { ratingSync } : {}),
    ...(videoProcessing ? { videoProcessing } : {}),
    billing,
    resolveShopSession,
    ...(adapters.confirmOrderOwnership
      ? { confirmOrderOwnership: adapters.confirmOrderOwnership }
      : {}),
    onDataRequest:
      adapters.onDataRequest ??
      (async (dataExport, owner) => {
        const createdAt = clock.now();
        await saveDataRequestExport(pool, {
          tenantId: dataExport.tenantId,
          shopifyDataRequestId: dataExport.dataRequestId ?? null,
          customerId: dataExport.customerId,
          emailHmac: owner.emailHmac,
          payload: dataExport,
          reviewCount: dataExport.reviews.length,
          questionCount: dataExport.questions.length,
          samplingCount: dataExport.sampling.length,
          createdAt,
          expiresAt: new Date(createdAt.getTime() + DATA_REQUEST_EXPORT_TTL_MS),
        });
      }),
    billingTestMode: config.billingTestMode,
    senderHmacSecret,
    custody,
    deliveries: createPostgresDeliveryLog({ pool, clock }),
    replays: createPostgresReplayLedger({ pool, clock }),
  };
  // Shopify order webhooks can come before `orders/create`; the worker replays what they buffered.
  const pendingOrderEvents = hosts.shopify ? createPendingOrderEventReconciler(bridge) : undefined;
  const webhooks = {
    ...(hosts.shopify && !adapters.webhooks?.shopify
      ? { shopify: createHostWebhookBridge({ ...bridge, host: hosts.shopify }) }
      : {}),
    ...(commerceAdapter?.shopProof === "signature" && !adapters.webhooks?.commerce
      ? {
          commerce: createHostWebhookBridge({
            ...bridge,
            host: commerceAdapter,
            resolveTenantKey: async (tenantId, shop) => {
              const hasInstall = await withTenantTransaction(pool, tenantId, async (db) => {
                const res = await db.query(
                  `select 1 from host_install where tenant_id = $1 and host = 'commerce' limit 1`,
                  [tenantId],
                );
                return res.rows.length > 0;
              });
              return hasInstall ? commerceTenantKey(shop) : null;
            },
          }),
        }
      : {}),
    ...(sesWebhookSecret || resendWebhookSecrets
      ? adapters.webhooks?.resolveMailWorkspaceId
        ? {
            ...(sesWebhookSecret ? { sesWebhookSecret } : {}),
            ...(resendWebhookSecrets ? { resendSecrets: resendWebhookSecrets } : {}),
          }
        : mailFeedbackWebhooks(pool, clock, {
            ...(sesWebhookSecret ? { sesWebhookSecret } : {}),
            ...(resendWebhookSecrets ? { resendWebhookSecrets } : {}),
          })
      : {}),
    ...adapters.webhooks,
    ...(emailOptOut
      ? {
          emailOptOut: {
            pool,
            secret: emailOptOut.secret,
            resolveOptOutBinding(_request: Request, workspace: string) {
              const workspaceId = canonicalUuid(workspace);
              const tenantId = emailOptOut.tenantIdsByWorkspace.get(workspaceId);
              return tenantId ? { tenantId, workspaceId } : null;
            },
          },
        }
      : {}),
    twilioSms: {
      pool,
      appBaseUrl,
      senderHmacSecret,
      resolveTenantCredential: (tenantId: string) =>
        withTenantTransaction(pool, tenantId, (db) =>
          readTenantSmsCredential(db, keyring, tenantId),
        ),
      ...(config.sms?.provider === "twilio"
        ? { authToken: config.sms.authToken, senderBindings: config.sms.senderBindings }
        : {}),
    },
  };
  const oauthHosts = {
    ...(hosts.shopify ? { shopify: hosts.shopify } : {}),
    ...(hosts.commerce && commerce?.orgId ? { commerce: hosts.commerce } : {}),
  };
  const hostOAuth =
    oauthHosts.shopify || oauthHosts.commerce
      ? createHostOAuthHandler({
          ...common,
          appBaseUrl,
          custody,
          hosts: oauthHosts,
          replayNonceStore: replayNonces,
          ...(syncStorefrontConfig ? { syncStorefrontConfig } : {}),
          ...(commerce?.orgId ? { commerceOrgId: commerce.orgId } : {}),
          ...(config.shopifyAppRedirectUrl ? { appRedirectUrl: config.shopifyAppRedirectUrl } : {}),
        })
      : undefined;
  const collectionService = createCollectionService({
    ...services,
    putMediaBlob: storage.putMediaBlob,
    deleteMediaBlob: storage.deleteMediaBlob,
    getEntitlements,
    ...(videoProcessing ? { videoProcessing } : {}),
    ...(guardedTransactionalSender ? { sender: guardedTransactionalSender() } : {}),
    publicBaseUrl: appBaseUrl,
    ...senderDomain,
    senderHmacSecret,
  });
  const collection: typeof collectionService = {
    ...collectionService,
    // A program that asks for a photo or video issues its coupon once the first one is stored.
    async uploadMediaByToken(token, target, bytes) {
      const uploaded = await collectionService.uploadMediaByToken(token, target, bytes);
      const claims = verifyCollectionLinkToken(
        keyring,
        token,
        Math.floor(clock.now().getTime() / 1000),
      );
      if (claims.ok) {
        await incentiveAutomation
          .enqueue(claims.tenantId, uploaded.reviewId, "media_attached")
          .catch(() => console.error("Incentive issuance enqueue failed"));
      }
      return uploaded;
    },
  };
  // Real product title, handle URL, SKU, GTIN, MPN and brand for the feeds. A tenant without a
  // Shopify install (Commerce) has no session; the feeds then fall back to the product ID.
  const feedCatalog: CatalogResolver | undefined =
    !shadowMode && (shopify || adapters.resolveShopSession)
      ? (adapters.catalog ??
        createGraphqlCatalogResolver({
          resolveShopSession,
          apiVersion: config.shopifyApiVersion,
          storefrontBaseUrl: async (tenantId) => (await storefrontBase(tenantId)) || appBaseUrl,
        }))
      : undefined;
  const feedCatalogOptions = feedCatalog
    ? {
        catalog: feedCatalog,
        onCatalogError: () => console.error("Feed catalog lookup failed"),
      }
    : {};
  // The Google feed also lists every variant's SKU and barcode, and each review's photos.
  const feed = createGoogleFeedService({
    ...services,
    getEntitlements,
    ...feedCatalogOptions,
    ...(feedCatalog
      ? {
          catalog: createFeedVariantCatalog({
            base: feedCatalog,
            resolveShopSession,
            apiVersion: config.shopifyApiVersion,
            onError: () => console.error("Feed variant lookup failed"),
          }),
        }
      : {}),
    mediaUrlFor: ({ publicKey, mediaId }) => publicMediaUrl(publicKey, mediaId),
  });
  // A test send is held to the tenant's senderAdapter as real requests are, so a capture tenant
  // never reaches a live provider. Without a configured provider, requests use a capture provider.
  const checkTestSendAdapter = async (tenantId: string): Promise<SenderAdapterCheck> => {
    if (bypassSenderAdapterCheck) return { kind: "send" };
    const expected = expectedSenderAdapter ?? effectiveMailProvider?.provider ?? "capture";
    const adapter = await resolveTenantSenderAdapter(pool, tenantId);
    if (adapter === expected) {
      if (transactionalContextHeaders) return { kind: "send", provider: "klaviyo_event" };
      if (expected === "campaigns") return { kind: "send", provider: "campaigns" };
      return { kind: "send" };
    }
    if (adapter === "capture") return { kind: "capture" };
    return { kind: "mismatch", provider: expected };
  };
  const incentiveAutomation = createIncentiveAutomation({
    pool,
    ...senderDomain,
    getEntitlements,
    clock,
    keyring,
    senderHmacSecret,
    incentives,
    ...(guardedTransactionalSender
      ? {
          sender: {
            ...guardedTransactionalSender(),
            forCouponDispatch: guardedTransactionalSender,
          },
        }
      : {}),
    contextHeaders: transactionalContextHeaders,
  });
  const replies = createReplyService({
    ...services,
    senderHmacSecret,
    ...senderDomain,
    ...(config.defaultSupportEmail ? { defaultSupportEmail: config.defaultSupportEmail } : {}),
    ...(guardedTransactionalSender ? { sender: guardedTransactionalSender() } : {}),
    contextHeaders: transactionalContextHeaders,
  });
  const productGroups = createProductGroupService({ pool, clock });
  const syndicationFeed = createSyndicationFeedService({
    pool,
    clock,
    getEntitlements,
    ...feedCatalogOptions,
  });
  const analytics = createAnalyticsService({ pool, clock });
  const setupStatus = createSetupStatusService({
    pool,
    clock,
    core,
    ...(shopifyProvisioner ? { reconnectShopify: shopifyProvisioner.reconnect } : {}),
    ...(effectiveMailProvider
      ? { mailProvider: expectedSenderAdapter ?? effectiveMailProvider.provider }
      : {}),
  });
  const retailSyndicationDelivery = createRetailSyndicationDeliveryService({
    ...common,
    syndicationFeed,
    getEntitlements,
    onEntitlementsError: () => console.error("Syndication plan lookup failed"),
    ...(shadowMode
      ? {
          transportImpl: createShadowSyndicationTransport(shadowSinkOptions),
          sftpTransport: createShadowSftpTransport(shadowSinkOptions),
          resolveHostIps: SHADOW_RESOLVE_HOST_IPS,
        }
      : {
          ...(adapters.retailSyndicationTransport
            ? { transportImpl: adapters.retailSyndicationTransport }
            : {}),
          ...(adapters.retailSyndicationSftpTransport
            ? { sftpTransport: adapters.retailSyndicationSftpTransport }
            : {}),
          ...(adapters.retailSyndicationResolveHostIps
            ? { resolveHostIps: adapters.retailSyndicationResolveHostIps }
            : {}),
        }),
  });
  const helpfulness = createHelpfulness({
    pool,
    clock,
    keyring,
    onAbuseAlertInTx: async (db, tenantId, alert) => {
      await outboundWebhooks.enqueueEventInTx(db, tenantId, {
        eventId: abuseAlertEventId(alert.id),
        topic: "moderation.abuse_reported",
        payload: {
          alertId: alert.id,
          reviewId: alert.reviewId,
          subjectKind: alert.subjectKind,
          productId: alert.productId,
          reportCount: alert.reportCount,
          threshold: alert.threshold,
          reasons: alert.reasons,
          triggeredAt: alert.triggeredAt.toISOString(),
        },
      });
    },
  });
  const baseConfigV1 = createReviewsConfigService({
    pool,
    clock,
    keyring,
    getEntitlements: (tenantId, db) => billing.entitlementsInTx(db, tenantId),
  });
  // Also applies a profile revision, so it refreshes the widget metafield like `core.applyProfile`.
  // The receipt holds the settings before and after, so an apply that leaves the widgets alone
  // opens no second connection.
  const configV1: typeof baseConfigV1 = {
    ...baseConfigV1,
    async applyConfigV1(tenantId, ...rest) {
      const receipt = await baseConfigV1.applyConfigV1(tenantId, ...rest);
      if (
        receipt.applied &&
        !receipt.dry_run &&
        !receipt.idempotent_replay &&
        JSON.stringify(receipt.rollback_snapshot.resources.widgets) !==
          JSON.stringify(receipt.config.resources.widgets)
      ) {
        await queueWidgetRefreshJob(tenantId);
      }
      return receipt;
    },
  };
  const mcp = createReviewsMcpServer({
    core,
    cro,
    requests,
    replies,
    importer,
    productGroups,
    syndicationFeed,
    qaAndAi,
    customQuestions,
    incentives,
    sampling,
    outboundWebhooks,
    billing,
    configV1,
    getEntitlements,
    attribution,
    ...aiProviders,
  });
  return {
    pool,
    clock,
    keyring,
    core,
    cro,
    requests,
    ...(orderBackfill ? { orderBackfill } : {}),
    collection,
    feed,
    replies,
    importer,
    remoderation,
    importPictures,
    canonicalImporter,
    productGroups,
    syndicationFeed,
    setupStatus,
    analytics,
    qaAndAi,
    helpfulness,
    customQuestions,
    aiInsights,
    attribution,
    incentives,
    incentiveAutomation,
    checkTestSendAdapter,
    sampling,
    outboundWebhooks,
    integrations,
    widgetRefresh,
    ...(shopifyFlow ? { shopifyFlowDeliveries: shopifyFlow } : {}),
    ...(flowActionsHandler ? { shopifyFlowActions: flowActionsHandler } : {}),
    billing,
    getEntitlements,
    ...(adapters.sharedRateLimit ? { sharedRateLimit: adapters.sharedRateLimit } : {}),
    configV1,
    retailSyndicationDelivery,
    deleteHostGrant,
    ...(pendingOrderEvents
      ? { reconcilePendingOrderEvents: pendingOrderEvents.reconcilePendingOrderEvents }
      : {}),
    ...(syncStorefrontConfig ? { syncStorefrontConfig } : {}),
    ...(shopAppSync ? { shopAppSync } : {}),
    ...(videoProcessing ? { videoProcessing } : {}),
    ...(ratingSync ? { ratingSync } : {}),
    mediaCacheMaxAgeSec: config.mediaCacheMaxAgeSec,
    videoProcessorConfigured: Boolean(videoProcessing),
    canUploadVideo: async (tenantId: string) =>
      hasCapability(await getEntitlements(tenantId), "videoReviews"),
    trustProxyHops: config.trustProxyHops,
    publicReadRateLimitPerMinute: config.publicReadRateLimitPerMinute,
    adminRateLimitPerMinute: config.adminRateLimitPerMinute,
    publicEndpointRateLimitPerMinute: config.publicEndpointRateLimitPerMinute,
    checkoutRenderRateLimitPerMinute: config.checkoutRenderRateLimitPerMinute,
    publicWriteIpRateLimitPerMinute: config.publicWriteIpRateLimitPerMinute,
    getMediaBlob: storage.getMediaBlob,
    ...("getMediaBlobStream" in storage ? { getMediaBlobStream: storage.getMediaBlobStream } : {}),
    publicBaseUrl: appBaseUrl,
    ...aiProviders,
    ...(translations ? { translations } : {}),
    ...(shopify
      ? {
          shopifyCheckout: {
            clientId: shopify.clientId,
            clientSecret: shopify.clientSecret,
          },
          customerAccount: {
            keyring,
            appBaseUrl,
            shopifyClientId: shopify.clientId,
            shopifyClientSecret: shopify.clientSecret,
          },
        }
      : {}),
    mcp,
    ...(hostOAuth ? { hostOAuth } : {}),
    ...(config.shopifyShellSecret
      ? {
          shopifyShellBridge: createShopifyShellBridgeHandler({
            secret: config.shopifyShellSecret,
            pool,
            clock,
            keyring,
            senderHmacSecret,
            replayNonceStore: replayNonces,
            core,
            requests,
            cro,
            qaAndAi,
            incentives,
            attribution,
            sampling,
            ...(videoProcessing ? { videoProcessing } : {}),
            ...(ratingSync ? { ratingSync } : {}),
            deleteHostGrant,
          }),
        }
      : {}),
    ...(Object.keys(webhooks).length ? { webhooks } : {}),
    host: config.host,
    port: config.port,
    authenticateAdmin,
    protectedResource: {
      resourceUrl: appBaseUrl,
      authorizationServers: [
        ...(oauth ? [oauth.issuer] : []),
        ...(consoleOidc ? [consoleOidc.issuer] : []),
      ],
      scopesSupported: [],
    },
    async resolveCheckoutTenant(request: Request) {
      const key = request.headers.get("x-archway-public-key");
      const tenant = key && (await findActiveTenantByPublicKey(pool, key));
      return tenant ? { tenantId: tenant.id, signingSecret: tenantSecret(tenant.id) } : null;
    },
    ...(commerce
      ? {
          commerceCheckoutSigningSecret: commerce.clientSecret,
          async resolveCommerceCheckoutTenant(request: Request) {
            const clientId = request.headers.get("x-archway-client-id")?.trim();
            const orgId = request.headers.get("x-archway-org-id")?.trim();
            if (!clientId || !orgId) return null;
            const expected = Buffer.from(commerce.clientId, "utf8");
            const provided = Buffer.from(clientId, "utf8");
            if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
              return null;
            }
            const orgUuid = isUuid(orgId) ? orgId : null;
            const { rows } = await pool.query<{ tenant_id: string }>(
              `select tenant_id from resolve_installed_commerce_tenant($1, $2)`,
              [orgId, orgUuid],
            );
            const tenantId = rows[0]?.tenant_id;
            if (!tenantId) return null;
            if (commerce.orgId && canonicalUuid(tenantId) !== canonicalUuid(commerce.orgId)) {
              return null;
            }
            return { tenantId, signingSecret: commerce.clientSecret };
          },
        }
      : {}),
  } satisfies ServerDeps;
}

/**
 * One log line for a failed start. Config validation errors name the setting, never its value.
 * Anything else (a driver or network error) may quote a connection string, so URL credentials and
 * `password=` parameters are redacted before the message is logged.
 */
export function startupFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "Unknown error.";
  return message
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1[redacted]@")
    .replace(/(password|passwd|pwd|secret|token|key)=[^\s&;]*/gi, "$1=[redacted]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 1000);
}

/**
 * `BILLING_MODE=disabled` (self-hosted): every tenant gets `FULL_ENTITLEMENTS`, and the
 * subscription view says so with `billingMode` so Studio can hide upgrade prompts. The
 * subscription shows the same unlimited plan, never the stored or default trial row.
 */
function withBillingMode(mode: BillingMode, billing: BillingService) {
  if (mode === "shopify") {
    return {
      ...billing,
      async getSubscription(tenantId: string) {
        return { ...(await billing.getSubscription(tenantId)), billingMode: mode };
      },
    };
  }
  return {
    ...billing,
    async getSubscription(tenantId: string) {
      const { subscription } = await billing.getSubscription(tenantId);
      return {
        subscription: {
          ...subscription,
          planTier: FULL_ENTITLEMENTS.planTier,
          status: FULL_ENTITLEMENTS.status,
          monthlyOrderLimit: FULL_ENTITLEMENTS.monthlyOrderLimit,
          externalSubscriptionId: null,
          currentPeriodEnd: null,
        },
        entitlements: FULL_ENTITLEMENTS,
        billingMode: mode,
      };
    },
    entitlementsInTx: async () => FULL_ENTITLEMENTS,
    entitlementsReadOnlyInTx: async () => FULL_ENTITLEMENTS,
    entitlementsForSubscription: () => FULL_ENTITLEMENTS,
  };
}

export class DatabaseRoleError extends Error {
  override readonly name = "DatabaseRoleError";
}

const TENANT_LOOKUP_FUNCTIONS = [
  "resolve_feed_token(text, text, timestamptz)",
  "resolve_installed_commerce_tenant(text, uuid)",
  "resolve_installed_shopify_tenant(text)",
  "resolve_shopify_tenant_by_identity(text, text)",
];
const REVIEW_POLICY_FUNCTION = "shared_readable_products()";
const VIDEO_LOOKUP_FUNCTION = "resolve_video_asset_tenant(text, text)";
const HOT_PATH_FUNCTIONS = [
  "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int)",
  "fetch_product_page_bundle(uuid, text, timestamptz, uuid, int, text)",
  "product_feeding_groups(uuid, text)",
  "fetch_product_group_rollup(uuid, text)",
  "fetch_shared_product_reviews(uuid, text, int, int)",
  "fetch_published_questions(uuid, text, int, int)",
  "checkout_cro_top_quote(uuid, text[], boolean, int)",
  "checkout_cro_top_quote_verified_4(uuid, text[])",
  "checkout_cro_top_quote_verified_5(uuid, text[])",
  "checkout_cro_top_quote_any_4(uuid, text[])",
  "checkout_cro_top_quote_any_5(uuid, text[])",
  "read_checkout_cro_bundle(uuid, text, text[])",
  "read_shopify_checkout_cro_bundle(text, text, text[])",
  "assign_checkout_cro_variant(uuid, text, text, text, text, text[], text, text, bigint, timestamptz, bigint, text, uuid[], int[])",
];

/**
 * What is wrong with the role in `DATABASE_URL`, one sentence each. A role that is a superuser or
 * has BYPASSRLS reads every tenant's rows. A role without `execute` on a tenant lookup cannot
 * serve the route that calls it, one without it on the review policy's share lookup cannot read a
 * review, and one without it on a hot path function cannot serve a product page, a question list
 * or a checkout render. One that cannot read and write `product_rating_sync_state` cannot record
 * a rating sync, and one that cannot read, insert and delete `moderation_alert` cannot record a
 * moderation alert or erase one. One that cannot read and write `product_name` cannot list reviews.
 * One without `usage` on `product_ai_summary_generation_seq` cannot save an AI summary. A tenant
 * table without FORCE row level security is open to its owner.
 */
export async function databaseRoleProblems(
  db: Pick<pg.Pool, "query">,
  options: { readonly video: boolean },
): Promise<string[]> {
  const lookups = [
    ...TENANT_LOOKUP_FUNCTIONS,
    REVIEW_POLICY_FUNCTION,
    ...HOT_PATH_FUNCTIONS,
    ...(options.video ? [VIDEO_LOOKUP_FUNCTION] : []),
  ];
  const { rows } = await db.query<{
    role: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    granted: (boolean | null)[];
    syncState: boolean | null;
    syncLease: boolean | null;
    moderationAlert: boolean | null;
    productName: boolean | null;
    summarySequence: boolean | null;
    rewardMarkers: boolean | null;
  }>(
    `select current_user::text as role, r.rolsuper, r.rolbypassrls,
       array(
         select has_function_privilege(current_user, to_regprocedure('public.' || f.signature), 'execute')
         from unnest($1::text[]) with ordinality as f(signature, position)
         order by f.position
       ) as granted,
       (select bool_and(
          has_table_privilege(current_user, to_regclass('public.product_rating_sync_state'), p.name)
        )
        from unnest(array['select', 'insert', 'update', 'delete']) as p(name)) as "syncState",
       (select bool_and(
          has_table_privilege(current_user, to_regclass('public.shop_app_sync_lease'), p.name)
        )
        from unnest(array['select', 'insert', 'update', 'delete']) as p(name)) as "syncLease",
       (select bool_and(
          has_table_privilege(current_user, to_regclass('public.moderation_alert'), p.name)
        )
        from unnest(array['select', 'insert', 'delete']) as p(name)) as "moderationAlert",
       (select bool_and(
          has_table_privilege(current_user, to_regclass('public.product_name'), p.name)
        )
        from unnest(array['select', 'insert', 'update', 'delete']) as p(name)) as "productName",
       has_sequence_privilege(
         current_user, to_regclass('public.product_ai_summary_generation_seq'), 'usage'
       ) as "summarySequence",
       (select bool_and(coalesce(has_table_privilege(current_user, to_regclass(t.name), p.privilege), false))
          from (values ('public.review_erased_order_key', array['select','insert','delete']),
                       ('public.review_erased_order_reward', array['select','insert'])) as t(name, required)
          cross join lateral unnest(t.required) as p(privilege)) as "rewardMarkers"
     from pg_roles r where r.rolname = current_user`,
    [lookups],
  );
  const row = rows[0];
  if (!row) return ["The database role could not be read from pg_roles."];
  const problems: string[] = [];
  if (row.rolsuper) problems.push(`Database role ${row.role} has rolsuper.`);
  if (row.rolbypassrls) problems.push(`Database role ${row.role} has rolbypassrls.`);
  lookups.forEach((signature, index) => {
    if (row.granted[index] !== true) {
      problems.push(`Database role ${row.role} lacks execute on ${signature}.`);
    }
  });
  if (row.syncState !== true) {
    problems.push(
      `Database role ${row.role} lacks select, insert, update or delete on product_rating_sync_state.`,
    );
  }
  if (row.syncLease !== true) {
    problems.push(
      `Database role ${row.role} lacks select, insert, update or delete on shop_app_sync_lease.`,
    );
  }
  if (row.moderationAlert !== true) {
    problems.push(`Database role ${row.role} lacks select, insert or delete on moderation_alert.`);
  }
  if (row.productName !== true) {
    problems.push(
      `Database role ${row.role} lacks select, insert, update or delete on product_name.`,
    );
  }
  if (row.summarySequence !== true) {
    problems.push(
      `Database role ${row.role} lacks usage on sequence product_ai_summary_generation_seq.`,
    );
  }
  if (row.rewardMarkers !== true) {
    problems.push(
      `Database role ${row.role} requires migration 0065 and the erased order reward grants.`,
    );
  }
  const unforced = await db.query<{ relname: string }>(
    `select relname from pg_class
     where relkind in ('r', 'p') and relnamespace = 'public'::regnamespace
       and relname not in ('schema_migrations', 'tenant')
       and not (relrowsecurity and relforcerowsecurity)
     order by relname`,
  );
  for (const { relname } of unforced.rows) {
    problems.push(`Database role check: table ${relname} lacks FORCE ROW LEVEL SECURITY.`);
  }
  return problems;
}

async function checkDatabaseRole(pool: pg.Pool, config: RuntimeConfig, adapters: Adapters) {
  let problems: string[];
  try {
    problems = await databaseRoleProblems(pool, {
      video: Boolean(config.video || adapters.videoAdapter),
    });
  } catch {
    problems = ["The database role check could not run."];
  }
  if (problems.length === 0) return;
  if (config.requireStrictDbRole) {
    throw new DatabaseRoleError(`REQUIRE_STRICT_DB_ROLE refused startup. ${problems.join(" ")}`);
  }
  for (const problem of problems) {
    console.warn(`${problem} Set REQUIRE_STRICT_DB_ROLE=true to refuse startup on this.`);
  }
}

type WorkerSampling = NonNullable<ReviewsWorkerDeps["sampling"]> &
  NonNullable<ReviewsWorkerDeps["samplingRetention"]>;

/**
 * Sampling work for the background worker. Invites need mail: without a provider the sender only
 * captures, so no invite may be marked sent. Retention needs no mail, so the 90-day address scrub
 * and the 365-day row deletion run for every tenant either way.
 */
export function samplingWorkerDeps(
  sampling: WorkerSampling | undefined,
  mailConfigured: boolean,
): Pick<ReviewsWorkerDeps, "sampling" | "samplingRetention"> {
  if (!sampling) return {};
  return mailConfigured
    ? { sampling, samplingRetention: sampling }
    : { samplingRetention: sampling };
}

/**
 * Serves from this one process. As a `node:cluster` worker it trusts the primary's database role
 * check, asks the primary for per-IP rate decisions, and leaves the cluster once it has drained.
 */
export async function startFromEnv(env: NodeJS.ProcessEnv, adapters: Adapters = {}) {
  const config = parseRuntimeConfig(env);
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 8_000,
    query_timeout: 10_000,
    lock_timeout: 3_000,
    idle_in_transaction_session_timeout: 15_000,
    max: config.databasePoolMax,
  });
  pool.on("error", () => console.error("Idle database connection failed"));
  try {
    if (!cluster.isWorker) {
      if (config.mediaStorageDir) await checkMediaStorageDir(config.mediaStorageDir);
      await checkDatabaseRole(pool, config, adapters);
    }
    const deps = composeReviewsApp(pool, config, systemClock, {
      ...(cluster.isWorker ? { sharedRateLimit: createPrimaryRateLimit() } : {}),
      ...adapters,
    });
    const http = createNodeReviewsServer({ ...deps, readyCacheTtlMs: 2_000 });
    const mailConfigured = Boolean(config.shadowMode || adapters.mailProvider || config.mail);
    const worker = config.backgroundWorker
      ? createReviewsWorkerRunner({
          pool,
          // Several containers may share one database: only the lock holder ticks.
          leaderLock: true,
          clock: deps.clock,
          keyring: deps.keyring,
          core: deps.core,
          cro: deps.cro,
          requests: mailConfigured ? deps.requests : null,
          incentiveAutomation: deps.incentiveAutomation,
          outboundWebhooks: deps.outboundWebhooks,
          ...(deps.integrations ? { integrationDeliveries: deps.integrations } : {}),
          incentives: deps.incentives,
          ...samplingWorkerDeps(deps.sampling, mailConfigured),
          retailSyndicationDelivery: deps.retailSyndicationDelivery,
          ...(deps.videoProcessing ? { videoProcessing: deps.videoProcessing } : {}),
          ...(deps.ratingSync ? { ratingSync: deps.ratingSync } : {}),
          widgetRefresh: deps.widgetRefresh,
          ...(deps.shopifyFlowDeliveries
            ? { shopifyFlowDeliveries: deps.shopifyFlowDeliveries }
            : {}),
          deleteHostGrant: deps.deleteHostGrant,
          ...(deps.reconcilePendingOrderEvents
            ? { reconcilePendingOrderEvents: deps.reconcilePendingOrderEvents }
            : {}),
          ...(deps.syncStorefrontConfig ? { syncStorefrontConfig: deps.syncStorefrontConfig } : {}),
          replayNonces: createPgReplayNonceStore(pool, deps.clock),
          dataRequestExports: {
            pruneExpired: (tenantId) =>
              pruneExpiredDataRequestExports(pool, tenantId, deps.clock.now()),
          },
          aiInsights: deps.aiInsights,
          ...(deps.attribution ? { attribution: deps.attribution } : {}),
          qaRetention: deps.qaAndAi,
          onError: ({ stage }) => console.error("Maintenance failed", stage),
        })
      : null;
    const address = await http.start();
    if (config.commerce && !config.commerce.shopCredentials) {
      console.warn(
        "Commerce webhooks are off. Set COMMERCE_SHOP_DOMAIN or COMMERCE_SHOP_CREDENTIALS_JSON to receive them.",
      );
    }
    if (worker) {
      if (!mailConfigured) console.warn("Mail delivery unconfigured. Request jobs remain queued.");
      if (!config.media && !config.mediaStorageDir)
        console.warn("Media storage is in memory and will reset on restart.");
      if (config.video && !config.video.webhookSecret) {
        console.warn("Video webhook secret unset. Provider status webhooks will be refused.");
      }
      worker.start(config.workerIntervalMs);
    }
    let closing: Promise<void> | undefined;
    function close() {
      closing ??= finish();
      return closing;
    }
    async function finish() {
      try {
        await Promise.all([http.close(), worker?.stop()]);
      } finally {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        // Running background translations still save through the pool; queued ones are dropped.
        await deps.translations?.stop();
        await pool.end();
        if (cluster.isWorker) cluster.worker?.disconnect();
      }
    }
    function shutdown() {
      void close().catch(() => {
        console.error("Shutdown failed");
        process.exitCode = 1;
      });
    }
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return { address, server: http.server, close };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

/** The environment of cluster worker `index`, from 1. Only the first runs maintenance. */
export function httpWorkerEnv(env: NodeJS.ProcessEnv, index: number): NodeJS.ProcessEnv {
  return index === 1 ? env : { ...env, REVIEWS_DISABLE_BACKGROUND_WORKER: "true" };
}

/**
 * Starts what `HTTP_WORKERS` asks for. With 1 it is `startFromEnv`. Above 1 this process becomes
 * the primary: it checks the configuration and the database role once, then forks the workers,
 * which share `PORT`. Only the first worker runs background maintenance. SIGTERM and SIGINT go to
 * every worker, and the primary exits 0 once each has drained and exited 0. A worker that dies on
 * its own stops the cluster with exit code 1, so the process manager restarts all of it.
 */
export async function startClusterFromEnv(
  env: NodeJS.ProcessEnv,
  adapters: Adapters = {},
): Promise<{ close(): Promise<void> }> {
  const config = parseRuntimeConfig(env);
  if (config.httpWorkers === 1) return startFromEnv(env, adapters);
  if (config.mediaStorageDir) await checkMediaStorageDir(config.mediaStorageDir);
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: 5000,
    statement_timeout: 8_000,
    query_timeout: 10_000,
    max: 1,
  });
  pool.on("error", () => console.error("Cluster primary database connection failed"));
  try {
    await checkDatabaseRole(pool, config, adapters);
  } finally {
    await pool.end();
  }
  let closing: Promise<void> | undefined;
  function stop(signal: NodeJS.Signals, lostWorker = false) {
    closing ??= workers.close(signal).then((clean) => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      if (!clean || lostWorker) process.exitCode = 1;
    });
    return closing;
  }
  const onSigint = () => void stop("SIGINT");
  const onSigterm = () => void stop("SIGTERM");
  const workers = await startHttpCluster({
    workers: config.httpWorkers,
    exec: fileURLToPath(import.meta.url),
    envFor: (index) => httpWorkerEnv(env, index),
    onWorkerLost: (index) => {
      console.error(`HTTP worker ${index} exited unexpectedly. Stopping the cluster.`);
      void stop("SIGTERM", true);
    },
  });
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return { close: () => stop("SIGTERM") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const start = cluster.isWorker ? startFromEnv : startClusterFromEnv;
  start(process.env).catch((error: unknown) => {
    console.error(`Reviews startup failed. ${startupFailureMessage(error)}`);
    process.exitCode = 1;
  });
}
