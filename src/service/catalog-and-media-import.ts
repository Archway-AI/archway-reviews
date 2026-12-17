// Catalog product resolver (canonical URL + GTIN/MPN/SKU/brand for the Google v2.4 and Retail
// Syndication feeds) and the SSRF-guarded remote media importer used by review importers.
import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { inspectAndSanitizeImage, MAX_IMAGE_BYTES } from "../domain/media-upload.ts";
import type { AllowedImageMime } from "../domain/media-upload.ts";
import { isPrivateOrReservedIp, validateHttpsMediaUrl } from "../domain/ssrf.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  postAdminGraphql,
  toProductGid,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";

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
export const DEFAULT_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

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
  /** Resolves products by ID; unknown or non-product IDs are absent from the result. */
  resolveProducts(
    tenantId: string,
    productIds: readonly string[],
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

export function createGraphqlCatalogResolver(deps: GraphqlCatalogResolverDeps): CatalogResolver {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  const now = deps.now ?? Date.now;
  const mpnMetafield = deps.mpnMetafield ?? { namespace: "mm-google-shopping", key: "mpn" };
  /** tenantId -> productId -> cached result (null = confirmed missing). */
  const cache = new Map<
    string,
    Map<string, { value: CatalogProductMeta | null; expiresAt: number }>
  >();

  async function baseUrlFor(tenantId: string): Promise<string> {
    const raw =
      typeof deps.storefrontBaseUrl === "string"
        ? deps.storefrontBaseUrl
        : await deps.storefrontBaseUrl(tenantId);
    return raw.replace(/\/+$/, "");
  }

  async function resolveProducts(
    tenantId: string,
    productIds: readonly string[],
  ): Promise<ReadonlyMap<string, CatalogProductMeta>> {
    const result = new Map<string, CatalogProductMeta>();
    let tenantCache = cache.get(tenantId);
    if (!tenantCache) {
      tenantCache = new Map();
      cache.set(tenantId, tenantCache);
    }
    const at = now();
    const missing: string[] = [];
    for (const id of new Set(productIds)) {
      const hit = tenantCache.get(id);
      if (hit && hit.expiresAt > at) {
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
      const batch = missing.slice(i, i + CATALOG_BATCH_SIZE);
      const gidToId = new Map(batch.map((id) => [toProductGid(id, session.productGidPrefix), id]));
      const data = await postAdminGraphql<{ nodes?: readonly (ProductNode | null)[] }>(
        fetchImpl,
        session,
        apiVersion,
        CATALOG_NODES_QUERY,
        {
          ids: [...gidToId.keys()],
          mpnNamespace: mpnMetafield.namespace,
          mpnKey: mpnMetafield.key,
        },
      );
      const found = new Set<string>();
      for (const node of data.nodes ?? []) {
        if (!node?.id) continue;
        const productId = gidToId.get(node.id);
        if (productId === undefined) continue;
        const meta = toMeta(productId, node, baseUrl);
        found.add(productId);
        result.set(productId, meta);
        tenantCache.set(productId, { value: meta, expiresAt: at + ttlMs });
      }
      for (const productId of batch) {
        if (!found.has(productId)) {
          tenantCache.set(productId, { value: null, expiresAt: at + ttlMs });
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
      if (tenantId === undefined) cache.clear();
      else cache.delete(tenantId);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// SSRF-guarded remote media importer
// ---------------------------------------------------------------------------------------------

export const DEFAULT_MEDIA_MAX_REDIRECTS = 3;
export const DEFAULT_MEDIA_FETCH_TIMEOUT_MS = 15_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type MediaImportErrorCode =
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
  readonly fetchImpl?: typeof fetch;
  /**
   * Resolves every IP address for a URL hostname before fetching so hostnames pointing at
   * private/link-local ranges are refused. Defaults to `node:dns/promises` lookup when using the
   * real global `fetch`.
   */
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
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

async function defaultResolveHostIps(hostname: string): Promise<readonly string[]> {
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => entry.address);
}

/**
 * Imports one remote image. Every hop (initial URL and each `Location`) passes
 * `validateHttpsMediaUrl` and resolved-IP private-range checks, redirects are followed manually up
 * to `maxRedirects`, the body is streamed under a hard byte cap, and only sanitized
 * (EXIF/GPS-stripped) bytes are persisted.
 *
 * Deployments should additionally egress through a proxy or network policy that blocks private
 * ranges as defense-in-depth against TOCTOU DNS rebinding between lookup and connect.
 */
export function createRemoteMediaImporter(deps: RemoteMediaImporterDeps): RemoteMediaImporter {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolveHostIps =
    deps.resolveHostIps ?? (deps.fetchImpl === undefined ? defaultResolveHostIps : undefined);
  const maxBytes = Math.min(deps.maxBytes ?? MAX_IMAGE_BYTES, MAX_IMAGE_BYTES);
  const maxRedirects = deps.maxRedirects ?? DEFAULT_MEDIA_MAX_REDIRECTS;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_MEDIA_FETCH_TIMEOUT_MS;

  async function assertSafeHop(rawUrl: string): Promise<URL> {
    const url = assertSafeUrl(rawUrl);
    if (resolveHostIps) {
      let ips: readonly string[];
      try {
        ips = await resolveHostIps(url.hostname.replace(/^\[|\]$/g, ""));
      } catch {
        throw new MediaImportError("ssrf_rejected", "Media hostname lookup failed", "dns_error");
      }
      if (ips.length === 0 || ips.some((ip) => isPrivateOrReservedIp(ip))) {
        throw new MediaImportError(
          "ssrf_rejected",
          "Media URL resolved to a private or reserved IP",
          "private_ip",
        );
      }
    }
    return url;
  }

  async function fetchFollowingSafeRedirects(rawUrl: string): Promise<Response> {
    let url = await assertSafeHop(rawUrl);
    const signal = AbortSignal.timeout(timeoutMs);
    for (let hop = 0; ; hop++) {
      const response = await fetchImpl(url.href, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "image/jpeg, image/png, image/webp" },
        signal,
      });
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      await discardBody(response);
      if (hop >= maxRedirects) {
        throw new MediaImportError("too_many_redirects", "Remote media redirected too many times");
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new MediaImportError("redirect_without_location", "Redirect has no Location");
      }
      const next = URL.parse(location, url.href);
      if (!next) {
        throw new MediaImportError("ssrf_rejected", "Redirect target is invalid", "invalid_url");
      }
      url = await assertSafeHop(next.href);
    }
  }

  return {
    async importFromUrl({ tenantId, rawUrl }) {
      const response = await fetchFollowingSafeRedirects(rawUrl);
      if (!response.ok) {
        await discardBody(response);
        throw new MediaImportError("http_error", `Remote media returned HTTP ${response.status}`);
      }
      const raw = await readCapped(response, maxBytes);
      const checked = inspectAndSanitizeImage(raw);
      if (!checked.ok) throw new MediaImportError(checked.error, "Remote media was refused");
      const storageKey = `media/${tenantId}/${randomUUID()}.${checked.extension}`;
      await deps.putMediaBlob({
        tenantId,
        storageKey,
        mimeType: checked.mimeType,
        bytes: checked.sanitizedBytes,
      });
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
