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
  DEFAULT_PRODUCT_GID_PREFIX,
  HostAdapterError,
  postAdminGraphql,
  toProductGid,
  type HostShopSession,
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
    cache.delete(key);
    // Map order is recency order, so the first key is the coldest entry.
    if (cache.size >= MAX_CATALOG_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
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
// Throttle-aware Admin GraphQL calls and search-syntax quoting
// ---------------------------------------------------------------------------------------------

export const MAX_THROTTLE_RETRIES = 3;
/** One wait never exceeds this, so a run that calls Shopify in a request stays bounded. */
export const MAX_THROTTLE_WAIT_MS = 10_000;

export type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface GraphqlBackoffOptions {
  readonly sleep?: Sleep;
  readonly maxRetries?: number;
}

/**
 * `postAdminGraphql`, retried after HTTP 429 or a GraphQL `THROTTLED` error. Each wait follows
 * Shopify's hint (Retry-After or the cost restore rate), capped at `MAX_THROTTLE_WAIT_MS`. After
 * `maxRetries` throttled answers the last `HostAdapterError` (with `throttled: true`) is thrown.
 */
export async function postAdminGraphqlWithBackoff<T>(
  fetchImpl: typeof fetch,
  session: HostShopSession,
  apiVersion: string,
  query: string,
  variables: Record<string, unknown>,
  options: GraphqlBackoffOptions = {},
): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = options.maxRetries ?? MAX_THROTTLE_RETRIES;
  for (let attempt = 0; ; attempt++) {
    try {
      return await postAdminGraphql<T>(fetchImpl, session, apiVersion, query, variables);
    } catch (error) {
      if (!(error instanceof HostAdapterError) || !error.throttled || attempt >= maxRetries) {
        throw error;
      }
      await sleep(Math.min(error.retryAfterMs ?? MAX_THROTTLE_WAIT_MS, MAX_THROTTLE_WAIT_MS));
    }
  }
}

/** One value for Shopify search syntax (`sku:<value>`), quoted so no character can end the term. */
export function shopifySearchValue(value: string): string {
  return `"${value.replace(/["\\]/g, (c) => `\\${c}`)}"`;
}

// ---------------------------------------------------------------------------------------------
// Shopify product ID resolver for review imports
// ---------------------------------------------------------------------------------------------

/** What a vendor export names a product by. Any of the three may be missing. */
export interface ProductRef {
  readonly productId: string | null;
  readonly handle: string | null;
  readonly sku: string | null;
}

/** A product that exists in the shop, under the plain numeric ID reviews store. */
export interface ResolvedProduct {
  readonly productId: string;
  readonly productTitle: string | null;
  /** Storefront-relative, `/products/<handle>`. */
  readonly productUrl: string | null;
}

/** Positional: entry `i` answers `refs[i]`, and `null` means the product is not in the shop. */
export type ShopifyProductIdResolver = (
  tenantId: string,
  refs: readonly ProductRef[],
) => Promise<readonly (ResolvedProduct | null)[]>;

export interface ShopifyProductIdResolverDeps {
  readonly resolveShopSession: ResolveShopSession;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: Sleep;
}

/** Handles or SKUs per search query. Shopify caps a search string, so keep batches small. */
export const PRODUCT_SEARCH_BATCH_SIZE = 25;
export const MAX_PRODUCT_RESOLVER_CACHE_ENTRIES = 20_000;

const PRODUCT_NODES_QUERY = `query ReviewsImportProductsById($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Product { id title handle } }
}`;

const PRODUCTS_BY_HANDLE_QUERY = `query ReviewsImportProductsByHandle($first: Int!, $query: String!) {
  products(first: $first, query: $query) { nodes { id title handle } }
}`;

const VARIANTS_BY_SKU_QUERY = `query ReviewsImportVariantsBySku($first: Int!, $query: String!) {
  productVariants(first: $first, query: $query) {
    nodes { sku product { id title handle } }
  }
}`;

interface ProductSummary {
  readonly id?: string;
  readonly title?: string | null;
  readonly handle?: string | null;
}

/** `gid://shopify/Product/<n>`, Okendo's `shopify-<n>` and plain digits all become `<n>`. */
function numericProductId(raw: string, prefix: string): string | null {
  const trimmed = raw.trim();
  const id = trimmed.startsWith(prefix)
    ? trimmed.slice(prefix.length)
    : trimmed.replace(/^shopify-/, "");
  return /^[0-9]{1,20}$/.test(id) ? id : null;
}

function summaryToResolved(node: ProductSummary, prefix: string): ResolvedProduct | null {
  const productId = node.id ? numericProductId(node.id, prefix) : null;
  if (!productId) return null;
  const handle = nonEmpty(node.handle);
  return {
    productId,
    productTitle: nonEmpty(node.title),
    productUrl: handle ? `/products/${encodeURIComponent(handle)}` : null,
  };
}

function refKey(tenantId: string, kind: "id" | "handle" | "sku", value: string): string {
  return `${tenantId}\0${kind}\0${value}`;
}

function inBatches<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Maps vendor product references (Yotpo, Judge.me, Okendo exports) to the shop's real products
 * through Admin GraphQL. A product ID is looked up by ID, then a handle with a batched
 * `products(query: "handle:… OR …")`, then a SKU with `productVariants(query: "sku:…")`; the first
 * match wins. A SKU that names variants of two products is ambiguous and stays unresolved. A
 * numeric ID Shopify does not return (a deleted product, or a failed lookup) still passes through
 * with no title when nothing else resolves, since it already is a Shopify ID.
 *
 * Answers are cached for the life of the returned function, keyed by tenant, unresolved ones
 * too. Create one resolver per import run; the cache is also bounded, so a long-lived resolver
 * cannot grow without limit, but it never sees catalog changes made after a lookup.
 */
export function createShopifyProductIdResolver(
  deps: ShopifyProductIdResolverDeps,
): ShopifyProductIdResolver {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const backoff = deps.sleep ? { sleep: deps.sleep } : {};
  const cache = new Map<string, ResolvedProduct | null>();

  function remember(entry: string, value: ResolvedProduct | null): void {
    if (cache.size >= MAX_PRODUCT_RESOLVER_CACHE_ENTRIES) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(entry, value);
  }

  async function lookUpIds(
    tenantId: string,
    session: HostShopSession,
    prefix: string,
    ids: readonly string[],
  ): Promise<void> {
    for (const batch of inBatches(ids, CATALOG_BATCH_SIZE)) {
      const found = new Map<string, ResolvedProduct>();
      try {
        const data = await postAdminGraphqlWithBackoff<{
          nodes?: readonly (ProductSummary | null)[];
        }>(
          fetchImpl,
          session,
          apiVersion,
          PRODUCT_NODES_QUERY,
          { ids: batch.map((id) => toProductGid(id, session.productGidPrefix)) },
          backoff,
        );
        for (const node of data.nodes ?? []) {
          const resolved = node ? summaryToResolved(node, prefix) : null;
          if (resolved) found.set(resolved.productId, resolved);
        }
      } catch {
        // The ID is a Shopify ID either way; without a title it still maps (see below).
        continue;
      }
      for (const id of batch) remember(refKey(tenantId, "id", id), found.get(id) ?? null);
    }
  }

  async function search(
    tenantId: string,
    session: HostShopSession,
    prefix: string,
    kind: "handle" | "sku",
    values: readonly string[],
  ): Promise<void> {
    for (const batch of inBatches(values, PRODUCT_SEARCH_BATCH_SIZE)) {
      const query = batch.map((value) => `${kind}:${shopifySearchValue(value)}`).join(" OR ");
      const matches = new Map<string, Set<string>>();
      const products = new Map<string, ResolvedProduct>();
      if (kind === "handle") {
        const data = await postAdminGraphqlWithBackoff<{
          products?: { nodes?: readonly ProductSummary[] };
        }>(
          fetchImpl,
          session,
          apiVersion,
          PRODUCTS_BY_HANDLE_QUERY,
          { first: batch.length, query },
          backoff,
        );
        for (const node of data.products?.nodes ?? []) {
          const resolved = summaryToResolved(node, prefix);
          const handle = nonEmpty(node.handle)?.toLowerCase();
          if (!resolved || !handle) continue;
          products.set(resolved.productId, resolved);
          matches.set(handle, new Set([resolved.productId]));
        }
      } else {
        const data = await postAdminGraphqlWithBackoff<{
          productVariants?: {
            nodes?: readonly { sku?: string | null; product?: ProductSummary | null }[];
          };
        }>(
          fetchImpl,
          session,
          apiVersion,
          VARIANTS_BY_SKU_QUERY,
          // A product can carry several variants per SKU; leave room so a match is not cut off.
          { first: Math.min(250, batch.length * 4), query },
          backoff,
        );
        for (const node of data.productVariants?.nodes ?? []) {
          const resolved = node.product ? summaryToResolved(node.product, prefix) : null;
          const sku = nonEmpty(node.sku);
          if (!resolved || !sku) continue;
          products.set(resolved.productId, resolved);
          const ids = matches.get(sku) ?? new Set<string>();
          ids.add(resolved.productId);
          matches.set(sku, ids);
        }
      }
      for (const value of batch) {
        const ids = matches.get(kind === "handle" ? value.toLowerCase() : value);
        const only = ids?.size === 1 ? products.get([...ids][0]!) : undefined;
        remember(refKey(tenantId, kind, value), only ?? null);
      }
    }
  }

  return async (tenantId, refs) => {
    if (refs.length === 0) return [];
    const session = await deps.resolveShopSession(tenantId);
    if (!session) return refs.map(() => null);
    const prefix = session.productGidPrefix ?? DEFAULT_PRODUCT_GID_PREFIX;

    const normalized = refs.map((ref) => ({
      id: ref.productId ? numericProductId(ref.productId, prefix) : null,
      handle: nonEmpty(ref.handle),
      sku: nonEmpty(ref.sku),
    }));
    const missing = (kind: "id" | "handle" | "sku", values: (string | null)[]) => [
      ...new Set(
        values.filter((v): v is string => v !== null && !cache.has(refKey(tenantId, kind, v))),
      ),
    ];

    await lookUpIds(
      tenantId,
      session,
      prefix,
      missing(
        "id",
        normalized.map((ref) => ref.id),
      ),
    );
    // Handles and SKUs are searched only for refs whose ID did not resolve.
    const unresolvedById = normalized.filter(
      (ref) => !ref.id || !cache.get(refKey(tenantId, "id", ref.id)),
    );
    await search(
      tenantId,
      session,
      prefix,
      "handle",
      missing(
        "handle",
        unresolvedById.map((ref) => ref.handle),
      ),
    );
    await search(
      tenantId,
      session,
      prefix,
      "sku",
      missing(
        "sku",
        unresolvedById
          .filter((ref) => !ref.handle || !cache.get(refKey(tenantId, "handle", ref.handle)))
          .map((ref) => ref.sku),
      ),
    );

    return normalized.map((ref) => {
      const byId = ref.id ? cache.get(refKey(tenantId, "id", ref.id)) : undefined;
      const byHandle = ref.handle ? cache.get(refKey(tenantId, "handle", ref.handle)) : undefined;
      const bySku = ref.sku ? cache.get(refKey(tenantId, "sku", ref.sku)) : undefined;
      const passThrough = ref.id
        ? { productId: ref.id, productTitle: null, productUrl: null }
        : null;
      return byId ?? byHandle ?? bySku ?? passThrough;
    });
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
