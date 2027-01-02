// Concrete host adapters for the rating-sync outbox (DESIGN-reviews.md §2.4): Shopify / Archway
// Commerce Admin GraphQL metafield writes and chunked storefront revalidation. Every callback
// fails closed: a missing session, a non-2xx response, top-level GraphQL `errors`, or any
// `userErrors` rejects, so the outbox keeps the job pending instead of recording a false receipt.
import type { request as nodeHttpsRequest } from "node:https";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import {
  createPinnedHttpsTransport,
  defaultResolveHostIps,
  selectPinnedIps,
} from "./pinned-https.ts";
import { cancelBody, readBoundedJson } from "./bounded-response.ts";
import type { HostMetafieldWritePayload, RatingSyncServiceDeps } from "./rating-sync.ts";

export const DEFAULT_ADMIN_API_VERSION = "2026-10";
export const DEFAULT_PRODUCT_GID_PREFIX = "gid://shopify/Product/";
export const DEFAULT_HOST_TIMEOUT_MS = 15_000;
export const MAX_REVALIDATE_TAGS = 20;
const MAX_HOST_RESPONSE_BYTES = 1024 * 1024;

export const RATING_NAMESPACE = "reviews";
export const WIDGET_NAMESPACE = "$app:archway_reviews";
export const WIDGET_KEY = "widget_data";

export interface HostShopSession {
  /** Full Admin GraphQL endpoint; `{version}` is replaced with the configured API version. */
  readonly graphqlEndpoint: string;
  readonly accessToken: string;
  readonly productGidPrefix?: string;
}

export type ResolveShopSession = (tenantId: string) => Promise<HostShopSession | null>;

export class HostAdapterError extends Error {
  readonly code: string;
  readonly details: unknown;
  readonly throttled: boolean;
  readonly retryAfterMs: number | undefined;
  constructor(
    code: string,
    message: string,
    details?: unknown,
    options?: { readonly throttled?: boolean; readonly retryAfterMs?: number },
  ) {
    super(message);
    this.name = "HostAdapterError";
    this.code = code;
    this.details = details;
    this.throttled = options?.throttled === true;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

const DEFAULT_THROTTLE_RETRY_MS = 5_000;
const MIN_THROTTLE_RETRY_MS = 1_000;
const MAX_THROTTLE_RETRY_MS = 300_000;

function clampRetryAfterMs(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_THROTTLE_RETRY_MS;
  return Math.min(MAX_THROTTLE_RETRY_MS, Math.max(MIN_THROTTLE_RETRY_MS, Math.ceil(ms)));
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return DEFAULT_THROTTLE_RETRY_MS;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return clampRetryAfterMs(Number(trimmed) * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return clampRetryAfterMs(dateMs - Date.now());
  }
  return DEFAULT_THROTTLE_RETRY_MS;
}

function parseGraphqlThrottleRetryMs(
  errors: readonly unknown[],
  extensions: unknown,
): number | null {
  const isThrottled = errors.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const ext = (entry as { extensions?: { code?: unknown } }).extensions;
    if (typeof ext?.code === "string" && ext.code.toUpperCase() === "THROTTLED") return true;
    const msg = (entry as { message?: unknown }).message;
    return typeof msg === "string" && /\bthrottled\b/i.test(msg);
  });
  if (!isThrottled) return null;
  if (extensions && typeof extensions === "object") {
    const cost = (extensions as { cost?: unknown }).cost;
    if (cost && typeof cost === "object") {
      const requested = (cost as { requestedQueryCost?: unknown }).requestedQueryCost;
      const throttle = (cost as { throttleStatus?: unknown }).throttleStatus;
      if (throttle && typeof throttle === "object") {
        const currentlyAvailable = (throttle as { currentlyAvailable?: unknown })
          .currentlyAvailable;
        const restoreRate = (throttle as { restoreRate?: unknown }).restoreRate;
        if (
          typeof requested === "number" &&
          typeof currentlyAvailable === "number" &&
          typeof restoreRate === "number" &&
          restoreRate > 0 &&
          requested > currentlyAvailable
        ) {
          return clampRetryAfterMs(((requested - currentlyAvailable) / restoreRate) * 1000);
        }
      }
    }
  }
  return DEFAULT_THROTTLE_RETRY_MS;
}

interface GraphqlUserError {
  readonly field?: readonly string[] | null;
  readonly message: string;
  readonly code?: string | null;
}

async function requireSession(
  resolveShopSession: ResolveShopSession,
  tenantId: string,
): Promise<HostShopSession> {
  const session = await resolveShopSession(tenantId);
  if (!session) throw new HostAdapterError("no_session", "No host session for tenant");
  return session;
}

export function parseWebEndpoint(rawUrl: string, allowHttp = false): URL | null {
  const url = URL.parse(rawUrl);
  if (!url || url.username || url.password || url.hash) return null;
  if (url.protocol === "https:") return url;
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return url.protocol === "http:" && (allowHttp || loopback) ? url : null;
}

/**
 * POSTs one Admin GraphQL operation and returns `data`. Rejects on non-2xx, unparseable JSON,
 * top-level `errors`, or a missing `data` object. The access token is never echoed in errors.
 */
export async function postAdminGraphql<T>(
  fetchImpl: typeof fetch,
  session: HostShopSession,
  apiVersion: string,
  query: string,
  variables: Record<string, unknown>,
  timeoutMs = DEFAULT_HOST_TIMEOUT_MS,
  /** Aborts the request early, for a caller with its own deadline. */
  signal?: AbortSignal,
): Promise<T> {
  if (!/^\d{4}-\d{2}$/.test(apiVersion)) {
    throw new HostAdapterError("invalid_api_version", "Invalid Admin API version");
  }
  const endpoint = parseWebEndpoint(session.graphqlEndpoint.replaceAll("{version}", apiVersion));
  if (!endpoint) {
    throw new HostAdapterError("invalid_endpoint", "Admin GraphQL endpoint must be an HTTPS URL");
  }
  const response = await fetchImpl(endpoint.href, {
    method: "POST",
    redirect: "error",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "x-shopify-access-token": session.accessToken,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) {
    const retryAfter =
      response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : undefined;
    await cancelBody(response);
    throw new HostAdapterError(
      response.status === 429 ? "throttled" : "http_error",
      `Admin GraphQL returned HTTP ${response.status}`,
      {
        status: response.status,
        ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
      },
      retryAfter !== undefined ? { throttled: true, retryAfterMs: retryAfter } : undefined,
    );
  }
  const parsed = await readBoundedJson(response, MAX_HOST_RESPONSE_BYTES);
  if (parsed === null || typeof parsed !== "object") {
    throw new HostAdapterError("invalid_response", "Admin GraphQL returned invalid JSON");
  }
  const body = parsed as { data?: unknown; errors?: unknown; extensions?: unknown };
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    const retryAfterMs = parseGraphqlThrottleRetryMs(body.errors, body.extensions);
    throw new HostAdapterError(
      "graphql_errors",
      "Admin GraphQL returned errors",
      body.errors,
      retryAfterMs !== null ? { throttled: true, retryAfterMs } : undefined,
    );
  }
  if (!body.data || typeof body.data !== "object") {
    throw new HostAdapterError("invalid_response", "Admin GraphQL response has no data");
  }
  return body.data as T;
}

export function assertNoUserErrors(
  operation: string,
  result: { readonly userErrors?: readonly GraphqlUserError[] } | null | undefined,
): void {
  if (!result) {
    throw new HostAdapterError("invalid_response", `${operation} returned no payload`);
  }
  if (result.userErrors && result.userErrors.length > 0) {
    throw new HostAdapterError(
      "user_errors",
      `${operation} returned userErrors`,
      result.userErrors,
    );
  }
}

export function toShopifyGid(resource: "Product" | "Customer" | "Order", rawId: string): string {
  const prefix = `gid://shopify/${resource}/`;
  const id = rawId.startsWith(prefix) ? rawId.slice(prefix.length) : rawId;
  if (!/^[0-9]{1,20}$/.test(id)) {
    throw new HostAdapterError("invalid_payload", `Invalid Shopify ${resource} ID`);
  }
  return `${prefix}${id}`;
}

export function toProductGid(productId: string, prefix = DEFAULT_PRODUCT_GID_PREFIX): string {
  if (prefix === DEFAULT_PRODUCT_GID_PREFIX) return toShopifyGid("Product", productId);
  const id = productId.startsWith(prefix) ? productId.slice(prefix.length) : productId;
  if (
    !prefix ||
    prefix.startsWith("gid://shopify/") ||
    !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(id)
  ) {
    throw new HostAdapterError("invalid_payload", "Invalid product ID");
  }
  return `${prefix}${id}`;
}

export const METAFIELDS_SET_MUTATION = `mutation ReviewsMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { key namespace compareDigest }
    userErrors { field message code }
  }
}`;

export const METAFIELDS_DELETE_MUTATION = `mutation ReviewsMetafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
  metafieldsDelete(metafields: $metafields) {
    deletedMetafields { key namespace ownerId }
    userErrors { field message }
  }
}`;

interface MetafieldsSetData {
  readonly metafieldsSet?: {
    readonly metafields?: readonly {
      readonly key: string;
      readonly namespace: string;
      readonly compareDigest?: string | null;
    }[];
    readonly userErrors?: readonly GraphqlUserError[];
  } | null;
}

interface MetafieldsDeleteData {
  readonly metafieldsDelete?: {
    readonly userErrors?: readonly GraphqlUserError[];
  } | null;
}

export interface HostMetafieldWriteInput extends HostMetafieldWritePayload {
  /** Optimistic-concurrency digest of the current `reviews.rating` value, when known. */
  readonly compareDigest?: string;
}

export interface WidgetMetafieldInput {
  readonly tenantId: string;
  readonly productId: string;
  /** Widget payload to store; when omitted it is loaded through `loadWidgetPayload`. */
  readonly payload?: unknown;
  /**
   * Asked once the payload and the session are loaded, right before the host is written. When it
   * resolves to `false` the payload is dropped and nothing is sent.
   */
  readonly confirmSend?: () => Promise<boolean>;
}

export interface HostGraphqlRatingAdapterDeps {
  readonly resolveShopSession: ResolveShopSession;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
  /** Builds the widget payload for outbox jobs, which carry only (tenantId, productId). */
  readonly loadWidgetPayload?: (input: {
    readonly tenantId: string;
    readonly productId: string;
  }) => Promise<unknown>;
}

export interface HostGraphqlRatingAdapter {
  /**
   * `confirmSend` is asked once the session is loaded, right before each request to the host.
   * When it resolves to `false` that request and the ones after it are not sent, and the result
   * has `skipped`.
   */
  writeHostMetafields(
    payload: HostMetafieldWriteInput,
    options?: { readonly confirmSend?: () => Promise<boolean> },
  ): Promise<{ readonly compareDigest: string | null; readonly skipped?: true }>;
  /** Resolves to `false` when `confirmSend` refused the write, and to `true` once it is sent. */
  writeWidgetMetafield(input: WidgetMetafieldInput): Promise<boolean>;
  /** The callbacks typed exactly as `createRatingSyncService` expects them. */
  toRatingSyncDeps(): Required<
    Pick<RatingSyncServiceDeps, "writeHostMetafields" | "writeWidgetMetafield">
  >;
}

export function createHostGraphqlRatingAdapter(
  deps: HostGraphqlRatingAdapterDeps,
): HostGraphqlRatingAdapter {
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function metafieldsSet(
    session: HostShopSession,
    metafields: readonly Record<string, unknown>[],
  ) {
    const data = await postAdminGraphql<MetafieldsSetData>(
      fetchImpl,
      session,
      apiVersion,
      METAFIELDS_SET_MUTATION,
      { metafields },
    );
    assertNoUserErrors("metafieldsSet", data.metafieldsSet);
    return data.metafieldsSet?.metafields ?? [];
  }

  const adapter: Omit<HostGraphqlRatingAdapter, "toRatingSyncDeps"> = {
    async writeHostMetafields(payload, options) {
      if (!Number.isSafeInteger(payload.ratingCount) || payload.ratingCount < 0) {
        throw new HostAdapterError("invalid_payload", "ratingCount must be a non-negative integer");
      }
      const session = await requireSession(deps.resolveShopSession, payload.tenantId);
      const ownerId = toProductGid(payload.productId, session.productGidPrefix);
      const refused = async () =>
        options?.confirmSend !== undefined && !(await options.confirmSend());
      const skipped = { compareDigest: null, skipped: true } as const;

      if (payload.ratingJson === null) {
        if (await refused()) return skipped;
        // Zero published reviews: clear `reviews.rating` (a "0.0" rating is outside 1.0–5.0 and
        // invalid) and publish an explicit zero count.
        const data = await postAdminGraphql<MetafieldsDeleteData>(
          fetchImpl,
          session,
          apiVersion,
          METAFIELDS_DELETE_MUTATION,
          { metafields: [{ ownerId, namespace: RATING_NAMESPACE, key: "rating" }] },
        );
        assertNoUserErrors("metafieldsDelete", data.metafieldsDelete);
        if (await refused()) return skipped;
        await metafieldsSet(session, [
          {
            ownerId,
            namespace: RATING_NAMESPACE,
            key: "rating_count",
            type: "number_integer",
            value: "0",
          },
        ]);
        return { compareDigest: null };
      }

      if (await refused()) return skipped;
      const written = await metafieldsSet(session, [
        {
          ownerId,
          namespace: RATING_NAMESPACE,
          key: "rating",
          type: "rating",
          value: payload.ratingJson,
          ...(payload.compareDigest !== undefined ? { compareDigest: payload.compareDigest } : {}),
        },
        {
          ownerId,
          namespace: RATING_NAMESPACE,
          key: "rating_count",
          type: "number_integer",
          value: String(payload.ratingCount),
        },
      ]);
      const rating = written.find((m) => m.namespace === RATING_NAMESPACE && m.key === "rating");
      return { compareDigest: rating?.compareDigest ?? null };
    },

    async writeWidgetMetafield(input) {
      let value: unknown = input.payload;
      if (value === undefined) {
        if (!deps.loadWidgetPayload) {
          throw new HostAdapterError("no_widget_payload", "No widget payload or loader configured");
        }
        value = await deps.loadWidgetPayload({
          tenantId: input.tenantId,
          productId: input.productId,
        });
      }
      const serialized = JSON.stringify(value);
      if (serialized === undefined) {
        throw new HostAdapterError("invalid_payload", "Widget payload is not JSON-serializable");
      }
      const session = await requireSession(deps.resolveShopSession, input.tenantId);
      if (input.confirmSend && !(await input.confirmSend())) return false;
      await metafieldsSet(session, [
        {
          ownerId: toProductGid(input.productId, session.productGidPrefix),
          namespace: WIDGET_NAMESPACE,
          key: WIDGET_KEY,
          type: "json",
          value: serialized,
        },
      ]);
      return true;
    },
  };

  return {
    ...adapter,
    toRatingSyncDeps: () => ({
      writeHostMetafields: async (payload, options) =>
        (await adapter.writeHostMetafields(payload, options)).skipped !== true,
      writeWidgetMetafield: (input) => adapter.writeWidgetMetafield(input),
    }),
  };
}

export interface StorefrontRevalidationTarget {
  readonly revalidateUrl: string;
  readonly secret: string;
  readonly allowPrivateEndpoint?: boolean;
}

export interface StorefrontRevalidationAdapterDeps {
  readonly resolveTarget: (tenantId: string) => Promise<StorefrontRevalidationTarget | null>;
  readonly allowPrivateEndpoint?: boolean;
  readonly resolveHostIps?: typeof defaultResolveHostIps;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface StorefrontRevalidationAdapter {
  /** POSTs `{ tags }` in batches of at most 20; returns the number of batches sent. */
  revalidate(tenantId: string, tags: readonly string[]): Promise<number>;
  /** Binds a tenant, yielding a `RatingSyncServiceDeps["revalidateStorefront"]` callback. */
  forTenant(tenantId: string): NonNullable<RatingSyncServiceDeps["revalidateStorefront"]>;
}

export function createStorefrontRevalidationAdapter(
  deps: StorefrontRevalidationAdapterDeps,
): StorefrontRevalidationAdapter {
  const {
    fetchImpl = fetch,
    resolveHostIps = defaultResolveHostIps,
    timeoutMs = DEFAULT_HOST_TIMEOUT_MS,
  } = deps;
  const transport = createPinnedHttpsTransport(deps.httpsRequestImpl);

  async function preparePost(target: StorefrontRevalidationTarget) {
    const headers = { "content-type": "application/json", "x-revalidate-secret": target.secret };
    if (deps.allowPrivateEndpoint ?? target.allowPrivateEndpoint) {
      const endpoint = parseWebEndpoint(target.revalidateUrl, true);
      if (!endpoint) throw new HostAdapterError("invalid_endpoint", "Invalid revalidation URL");
      return async (body: string) => {
        const response = await fetchImpl(endpoint.href, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers,
          body,
        });
        await cancelBody(response);
        return { status: response.status };
      };
    }
    const checked = validateHttpsMediaUrl(target.revalidateUrl);
    if (!checked.ok || checked.url.hash) {
      throw new HostAdapterError("invalid_endpoint", "Invalid revalidation URL");
    }
    const { url } = checked;
    const ips = await resolveHostIps(url.hostname.replace(/^\[|\]$/g, "")).catch(() => []);
    const pinnedIps = selectPinnedIps(ips);
    const pinnedIp = pinnedIps?.[0];
    if (!pinnedIps || !pinnedIp) {
      throw new HostAdapterError("invalid_endpoint", "Revalidation requires a public address");
    }
    return (body: string) => transport({ url, pinnedIp, pinnedIps, headers, body, timeoutMs });
  }

  async function revalidate(tenantId: string, tags: readonly string[]): Promise<number> {
    const unique = [...new Set(tags)];
    if (unique.length === 0) return 0;
    const target = await deps.resolveTarget(tenantId);
    if (!target) throw new HostAdapterError("no_target", "No revalidation target for tenant");
    const post = await preparePost(target);
    let batches = 0;
    for (let i = 0; i < unique.length; i += MAX_REVALIDATE_TAGS) {
      const chunk = unique.slice(i, i + MAX_REVALIDATE_TAGS);
      const { status } = await post(JSON.stringify({ tags: chunk }));
      if (status < 200 || status >= 300) {
        throw new HostAdapterError("http_error", `Revalidation returned HTTP ${status}`, {
          status,
          batch: batches,
        });
      }
      batches++;
    }
    return batches;
  }

  return {
    revalidate,
    forTenant: (tenantId) => async (tags) => {
      await revalidate(tenantId, tags);
    },
  };
}
