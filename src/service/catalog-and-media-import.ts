// Catalog product resolver (canonical URL + GTIN/MPN/SKU/brand for the Google v2.4 and Retail
// Syndication feeds) and the SSRF-guarded remote media importer used by review importers.
import { randomUUID } from "node:crypto";
import { request as nodeHttpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { inspectAndSanitizeImage, MAX_IMAGE_BYTES } from "../domain/media-upload.ts";
import type { AllowedImageMime } from "../domain/media-upload.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { isUuid } from "../domain/uuid.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  postAdminGraphql,
  toProductGid,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import { defaultResolveHostIps, pinnedLookup, selectPinnedIp } from "./pinned-https.ts";
import { trimTrailingSlashes } from "../domain/base-url.ts";

// ---------------------------------------------------------------------------------------------
// Catalog product resolver
// ---------------------------------------------------------------------------------------------

export interface CatalogProductMeta {
  readonly productId: string;
  readonly title: string;
  readonly productUrl: string;
  readonly handle: string | null;
  readonly brand: string | null;
  readonly sku: string | null;
  readonly gtin: string | null;
  readonly mpn: string | null;
}

/** Admin GraphQL `nodes(ids:)` accepts at most 250 IDs; stay well under it. */
export const CATALOG_BATCH_SIZE = 100;
export const DEFAULT_CATALOG_CACHE_TTL_MS = 15 * 60 * 1000;
export const MAX_CATALOG_CACHE_ENTRIES = 5_000;
/** How long a feed waits for the catalog before it falls back to the product ID. */
export const DEFAULT_CATALOG_FEED_TIMEOUT_MS = 5_000;

export const CATALOG_NODES_QUERY = `query ReviewsCatalogProducts($ids: [ID!]!, $mpnNamespace: String!, $mpnKey: String!) {
  nodes(ids: $ids) {
    ... on Product {
      id
      title
      handle
      onlineStoreUrl
      vendor
      mpn: metafield(namespace: $mpnNamespace, key: $mpnKey) { value }
      variants(first: 1) { nodes { sku barcode } }
    }
  }
}`;

interface ProductNode {
  readonly id?: string;
  readonly title?: string | null;
  readonly handle?: string | null;
  readonly onlineStoreUrl?: string | null;
  readonly vendor?: string | null;
  readonly mpn?: { readonly value?: string | null } | null;
  readonly variants?: {
    readonly nodes?: readonly { readonly sku?: string | null; readonly barcode?: string | null }[];
  } | null;
}

export interface GraphqlCatalogResolverDeps {
  readonly resolveShopSession: ResolveShopSession;
  /** Storefront origin used when a product has no `onlineStoreUrl` (static or per tenant). */
  readonly storefrontBaseUrl: string | ((tenantId: string) => string | Promise<string>);
  readonly fetchImpl?: typeof fetch;
  readonly apiVersion?: string;
  readonly cacheTtlMs?: number;
  /** Product metafield holding the MPN; defaults to the Google & YouTube channel's field. */
  readonly mpnMetafield?: { readonly namespace: string; readonly key: string };
  readonly now?: () => number;
}

export interface CatalogResolver {
  /**
   * Resolves products by ID; unknown, invalid or non-product IDs are absent from the result.
   * `signal` aborts the lookup: in-flight requests are cancelled and no further batch starts.
   */
  resolveProducts(
    tenantId: string,
    productIds: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, CatalogProductMeta>>;
  resolveProduct(tenantId: string, productId: string): Promise<CatalogProductMeta | null>;
  clearCache(tenantId?: string): void;
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function toMeta(productId: string, node: ProductNode, baseUrl: string): CatalogProductMeta {
  const handle = nonEmpty(node.handle);
  const variant = node.variants?.nodes?.[0];
  const onlineStoreUrl = nonEmpty(node.onlineStoreUrl);
  const productUrl =
    onlineStoreUrl ??
    `${baseUrl}/products/${encodeURIComponent(handle ?? productId.replace(/^gid:\/\/.*\//, ""))}`;
  return {
    productId,
    title: node.title ?? "",
    productUrl,
    handle,
    brand: nonEmpty(node.vendor),
    sku: nonEmpty(variant?.sku),
    gtin: nonEmpty(variant?.barcode),
    mpn: nonEmpty(node.mpn?.value),
  };
}

function cacheKey(tenantId: string, productId: string): string {
  return `${tenantId}\0${productId}`;
}

export function createGraphqlCatalogResolver(deps: GraphqlCatalogResolverDeps): CatalogResolver {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  const now = deps.now ?? Date.now;
  const mpnMetafield = deps.mpnMetafield ?? { namespace: "mm-google-shopping", key: "mpn" };
  const cache = new Map<string, { value: CatalogProductMeta | null; expiresAt: number }>();

  function remember(key: string, value: CatalogProductMeta | null, requestedAt: number): void {
    const at = now();
    cache.delete(key);
    if (cache.size >= MAX_CATALOG_CACHE_ENTRIES) {
      for (const [cached, entry] of cache) {
        if (entry.expiresAt <= at) cache.delete(cached);
      }
      for (const oldest of cache.keys()) {
        if (cache.size < MAX_CATALOG_CACHE_ENTRIES) break;
        cache.delete(oldest);
      }
    }
    cache.set(key, { value, expiresAt: requestedAt + ttlMs });
  }

  async function baseUrlFor(tenantId: string): Promise<string> {
    const raw =
      typeof deps.storefrontBaseUrl === "string"
        ? deps.storefrontBaseUrl
        : await deps.storefrontBaseUrl(tenantId);
    return trimTrailingSlashes(raw);
  }

  async function resolveProducts(
    tenantId: string,
    productIds: readonly string[],
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ReadonlyMap<string, CatalogProductMeta>> {
    const { signal } = options;
    const result = new Map<string, CatalogProductMeta>();
    const at = now();
    const missing: string[] = [];
    for (const id of new Set(productIds)) {
      const key = cacheKey(tenantId, id);
      const hit = cache.get(key);
      if (hit && hit.expiresAt > at) {
        // A hit is the most recently used entry, so eviction drops the coldest product first.
        cache.delete(key);
        cache.set(key, hit);
        if (hit.value) result.set(id, hit.value);
      } else {
        missing.push(id);
      }
    }
    if (missing.length === 0) return result;

    const session = await deps.resolveShopSession(tenantId);
    if (!session) throw new Error("No host session for tenant");
    const baseUrl = await baseUrlFor(tenantId);

    for (let i = 0; i < missing.length; i += CATALOG_BATCH_SIZE) {
      signal?.throwIfAborted();
      const batch = missing.slice(i, i + CATALOG_BATCH_SIZE);
      const gidToIds = new Map<string, string[]>();
      for (const id of batch) {
        let gid: string;
        try {
          gid = toProductGid(id, session.productGidPrefix);
        } catch {
          // An ID that cannot be a product (not numeric, say) is absent; the rest still resolve.
          continue;
        }
        const list = gidToIds.get(gid);
        if (list) list.push(id);
        else gidToIds.set(gid, [id]);
      }
      if (gidToIds.size === 0) continue;
      const data = await postAdminGraphql<{ nodes?: readonly (ProductNode | null)[] }>(
        fetchImpl,
        session,
        apiVersion,
        CATALOG_NODES_QUERY,
        {
          ids: [...gidToIds.keys()],
          mpnNamespace: mpnMetafield.namespace,
          mpnKey: mpnMetafield.key,
        },
        undefined,
        signal,
      );
      const found = new Set<string>();
      for (const node of data.nodes ?? []) {
        if (!node?.id) continue;
        const matchedIds = gidToIds.get(node.id);
        if (!matchedIds) continue;
        for (const productId of matchedIds) {
          const meta = toMeta(productId, node, baseUrl);
          found.add(productId);
          result.set(productId, meta);
          remember(cacheKey(tenantId, productId), meta, at);
        }
      }
      for (const productId of batch) {
        if (!found.has(productId)) {
          remember(cacheKey(tenantId, productId), null, at);
        }
      }
    }
    return result;
  }

  return {
    resolveProducts,
    async resolveProduct(tenantId, productId) {
      return (await resolveProducts(tenantId, [productId])).get(productId) ?? null;
    },
    clearCache(tenantId) {
      if (tenantId === undefined) {
        cache.clear();
        return;
      }
      for (const key of cache.keys()) {
        if (key.startsWith(cacheKey(tenantId, ""))) cache.delete(key);
      }
    },
  };
}

export interface ResolveCatalogOrEmptyOptions {
  /** Default `DEFAULT_CATALOG_FEED_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /** Told why the lookup failed. Callers must log a fixed message, never the error itself. */
  readonly onError?: (error: unknown) => void;
}

/**
 * Looks products up for a feed and never throws. A missing session, a GraphQL error or a timeout
 * gives an empty map, so the feed falls back to the product ID instead of failing.
 */
export async function resolveCatalogOrEmpty(
  catalog: Pick<CatalogResolver, "resolveProducts"> | undefined,
  tenantId: string,
  productIds: Iterable<string>,
  options: ResolveCatalogOrEmptyOptions = {},
): Promise<ReadonlyMap<string, CatalogProductMeta>> {
  const ids = [...new Set(productIds)];
  if (!catalog || ids.length === 0) return new Map();
  const timeoutMs = options.timeoutMs ?? DEFAULT_CATALOG_FEED_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const lookup = Promise.resolve().then(() =>
      catalog.resolveProducts(tenantId, ids, { signal: controller.signal }),
    );
    // A lookup that fails after the timeout already won must not become an unhandled rejection.
    lookup.catch(() => {});
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error("Catalog lookup timed out");
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });
    return await Promise.race([lookup, timeout]);
  } catch (error) {
    try {
      options.onError?.(error);
    } catch {
      // A failing logger must not break the feed either.
    }
    return new Map();
  } finally {
    clearTimeout(timer);
    // Whatever settled first, nothing of the lookup may keep running.
    controller.abort();
  }
}

export interface CatalogFeedFields {
  readonly productName: string;
  readonly productUrl: string;
  readonly sku: string;
  readonly brand: string;
  readonly gtin?: string;
  readonly mpn?: string;
}

/**
 * The product fields of one feed record. Without catalog data this is exactly the product-ID
 * fallback, so a catalog failure leaves the feed as it was before enrichment.
 */
export function catalogFeedFields(
  productId: string,
  meta: CatalogProductMeta | undefined,
  context: { readonly storefrontBase: string; readonly publisherName: string },
): CatalogFeedFields {
  const slug = meta?.handle ?? productId;
  return {
    productName: nonEmpty(meta?.title) ?? productId,
    productUrl: `${context.storefrontBase}/products/${encodeURIComponent(slug)}`,
    sku: meta?.sku ?? productId,
    brand: meta?.brand ?? context.publisherName,
    ...(meta?.gtin ? { gtin: meta.gtin } : {}),
    ...(meta?.mpn ? { mpn: meta.mpn } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// SSRF-guarded remote media importer
// ---------------------------------------------------------------------------------------------

export const DEFAULT_MEDIA_MAX_REDIRECTS = 3;
export const DEFAULT_MEDIA_FETCH_TIMEOUT_MS = 15_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type MediaImportErrorCode =
  | "invalid_tenant"
  | "tenant_inactive"
  | "ssrf_rejected"
  | "too_many_redirects"
  | "redirect_without_location"
  | "http_error"
  | "too_large"
  | "empty_file"
  | "file_too_large"
  | "unsupported_media_type"
  | "corrupt_image";

export class MediaImportError extends Error {
  readonly code: MediaImportErrorCode;
  readonly reason: string | undefined;
  constructor(code: MediaImportErrorCode, message: string, reason?: string) {
    super(message);
    this.name = "MediaImportError";
    this.code = code;
    this.reason = reason;
  }
}

export interface RemoteMediaImporterDeps {
  readonly putMediaBlob: (input: {
    readonly tenantId: string;
    readonly storageKey: string;
    readonly mimeType: AllowedImageMime;
    readonly bytes: Uint8Array;
  }) => Promise<void>;
  /**
   * Optional custom transport (for tests or a private-range-blocking egress proxy). When omitted,
   * the default transport connects directly to the validated IP over `node:https` with SNI and TLS
   * certificate verification pinned to the URL hostname, preventing DNS rebinding.
   */
  readonly fetchImpl?: typeof fetch;
  /**
   * Resolves every IP address for a URL hostname before fetching so hostnames pointing at
   * private/link-local ranges are refused. Always defaults to `node:dns/promises` lookup.
   */
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
}

export interface ImportedMedia {
  readonly storageKey: string;
  readonly mimeType: AllowedImageMime;
  readonly byteLength: number;
  readonly sha256: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly strippedMetadata: boolean;
}

export interface RemoteMediaImporter {
  importFromUrl(input: {
    readonly tenantId: string;
    readonly rawUrl: string;
    /** Runs after validation and before `putMediaBlob`; returning `false` aborts without writing bytes. */
    readonly beforeUpload?: (storageKey: string) => Promise<boolean>;
    /** Runs if `putMediaBlob` throws, so a pre-recorded upload intent can be discarded. */
    readonly onPutError?: (storageKey: string) => Promise<void>;
  }): Promise<ImportedMedia>;
}

function assertSafeUrl(rawUrl: string): URL {
  const checked = validateHttpsMediaUrl(rawUrl);
  if (!checked.ok) {
    throw new MediaImportError("ssrf_rejected", "Media URL refused by SSRF guard", checked.reason);
  }
  return checked.url;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to release.
  }
}

/** Reads the body with a hard byte cap, cancelling the stream the moment the cap is exceeded. */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await discardBody(response);
    throw new MediaImportError("too_large", "Remote media exceeds the byte limit");
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new MediaImportError("too_large", "Remote media exceeds the byte limit");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Fetches an HTTPS URL by pinning the TCP connection strictly to a previously validated IP while
 * keeping TLS SNI, certificate hostname verification, and the HTTP Host header bound to
 * `url.hostname` — closing the DNS-rebinding TOCTOU window without external dependencies.
 */
function fetchPinnedHttps(
  requestImpl: typeof nodeHttpsRequest,
  url: URL,
  pinnedIp: string,
  signal: AbortSignal,
): Promise<Response> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  return new Promise<Response>((resolve, reject) => {
    const req = requestImpl(
      {
        protocol: "https:",
        hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent: false,
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        headers: {
          host: url.host,
          accept: "image/jpeg, image/png, image/webp",
        },
        signal,
        lookup: pinnedLookup(pinnedIp),
      },
      (res) => {
        try {
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 599) {
            throw new MediaImportError("http_error", "Invalid remote HTTP status");
          }
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) {
              for (const v of value) headers.append(key, v);
            } else if (value !== undefined) {
              headers.set(key, value);
            }
          }
          if (status === 204 || status === 205 || status === 304 || REDIRECT_STATUSES.has(status)) {
            res.destroy();
            resolve(new Response(null, { status, headers }));
            return;
          }
          resolve(
            new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }),
          );
        } catch (err) {
          res.destroy();
          reject(err);
        }
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Imports one remote image. Every hop (initial URL and each `Location`) passes
 * `validateHttpsMediaUrl` and DNS resolved-IP private-range checks; the default transport pins the
 * HTTPS socket directly to the validated IP (preventing DNS rebinding), follows at most
 * `maxRedirects` manually, streams under a hard byte cap, and persists only EXIF/GPS-stripped bytes.
 */
export function createRemoteMediaImporter(deps: RemoteMediaImporterDeps): RemoteMediaImporter {
  const resolveHostIps = deps.resolveHostIps ?? defaultResolveHostIps;
  const requestImpl = deps.httpsRequestImpl ?? nodeHttpsRequest;
  const maxBytes = Math.min(deps.maxBytes ?? MAX_IMAGE_BYTES, MAX_IMAGE_BYTES);
  const maxRedirects = deps.maxRedirects ?? DEFAULT_MEDIA_MAX_REDIRECTS;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_MEDIA_FETCH_TIMEOUT_MS;

  async function assertSafeHop(
    rawUrl: string,
    signal: AbortSignal,
  ): Promise<{ url: URL; pinnedIp: string }> {
    const url = assertSafeUrl(rawUrl);
    let ips: readonly string[];
    try {
      signal.throwIfAborted();
      ips = await Promise.race([
        resolveHostIps(url.hostname.replace(/^\[|\]$/g, "")),
        // A lookup cannot be stopped, so the time limit stops the wait for it.
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    } catch {
      throw new MediaImportError("ssrf_rejected", "Media hostname lookup failed", "dns_error");
    }
    const pinnedIp = selectPinnedIp(ips);
    if (!pinnedIp) {
      throw new MediaImportError(
        "ssrf_rejected",
        "Media URL resolved to a private or reserved IP",
        "private_ip",
      );
    }
    return { url, pinnedIp };
  }

  async function fetchFollowingSafeRedirects(rawUrl: string): Promise<Response> {
    const signal = AbortSignal.timeout(timeoutMs);
    let hopTarget = await assertSafeHop(rawUrl, signal);
    for (let hop = 0; ; hop++) {
      const response = deps.fetchImpl
        ? await deps.fetchImpl(hopTarget.url.href, {
            method: "GET",
            redirect: "manual",
            headers: { accept: "image/jpeg, image/png, image/webp" },
            signal,
          })
        : await fetchPinnedHttps(requestImpl, hopTarget.url, hopTarget.pinnedIp, signal);
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      await discardBody(response);
      if (hop >= maxRedirects) {
        throw new MediaImportError("too_many_redirects", "Remote media redirected too many times");
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new MediaImportError("redirect_without_location", "Redirect has no Location");
      }
      const next = URL.parse(location, hopTarget.url.href);
      if (!next) {
        throw new MediaImportError("ssrf_rejected", "Redirect target is invalid", "invalid_url");
      }
      hopTarget = await assertSafeHop(next.href, signal);
    }
  }

  return {
    async importFromUrl({ tenantId, rawUrl, beforeUpload, onPutError }) {
      if (!isUuid(tenantId)) throw new MediaImportError("invalid_tenant", "Invalid tenant ID");
      const response = await fetchFollowingSafeRedirects(rawUrl);
      if (!response.ok) {
        await discardBody(response);
        throw new MediaImportError(
          "http_error",
          `Remote media returned HTTP ${response.status}`,
          String(response.status),
        );
      }
      const raw = await readCapped(response, maxBytes);
      const checked = inspectAndSanitizeImage(raw);
      if (!checked.ok) throw new MediaImportError(checked.error, "Remote media was refused");
      const storageKey = `media/${tenantId}/${randomUUID()}.${checked.extension}`;
      if (beforeUpload && !(await beforeUpload(storageKey))) {
        throw new MediaImportError("tenant_inactive", "Tenant is no longer active");
      }
      try {
        await deps.putMediaBlob({
          tenantId,
          storageKey,
          mimeType: checked.mimeType,
          bytes: checked.sanitizedBytes,
        });
      } catch (error) {
        await onPutError?.(storageKey).catch(() => {});
        throw error;
      }
      return {
        storageKey,
        mimeType: checked.mimeType,
        byteLength: checked.sanitizedBytes.byteLength,
        sha256: checked.sha256,
        width: checked.width,
        height: checked.height,
        strippedMetadata: checked.strippedMetadata,
      };
    },
  };
}
