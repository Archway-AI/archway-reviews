import { readCapped } from "../read-capped.ts";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";
import {
  sidebarPrePaintScript,
  sidebarPrePaintScriptSha256,
  themePrePaintScript,
  themePrePaintScriptSha256,
} from "@archwayai/ui/persistence";
import { MAX_CONFIG_RESPONSE_BYTES } from "../../../../src/domain/json-structure.ts";
import { fetchConsoleFrame } from "@archwayai/console-kit/frame-client";
import {
  ADMIN_CLIENT_MANIFEST_REL,
  ADMIN_CLIENT_OUT_DIR,
  ADMIN_DEFAULT_PORT,
  ADMIN_HEALTH_PATH,
  ADMIN_READY_PATH,
} from "./build-contract.ts";
import { extractOidcDisplayName, readJwtDisplayClaims } from "./jwt-claims.ts";
import {
  clearSessionCookie,
  hasValidSession,
  issueSessionCookie,
  type LocalAuthConfig,
  localAdminHeaders,
  MAX_LOCAL_LOGIN_BYTES,
  readLocalAuthEnv,
  revokeSessions,
  verifyAdminPassword,
} from "./local-auth.ts";
import { LEGACY_ROUTE_ALIASES, STUDIO_ROUTES } from "./routes.ts";
import {
  browserReachableUrl,
  CONNECTED_STORE_NAME,
  DEFAULT_OIDC_SCOPES,
  DEFAULT_OPERATOR_NAME,
  initialsOf,
  isShopifyHostParam,
  isShopifyShopDomain,
  isTimeZone,
  loopbackUrl,
  parseBasePath,
  parseOidcConfig,
  parseOriginList,
  parsePeerApps,
  parseStoreList,
  parseStudioSession,
  SAMPLE_STORE,
  safeHttpsUrl,
  type StudioAuthMode,
  type StudioOidcConfig,
  type StudioSession,
} from "./session.ts";

export type StudioEnv = Readonly<Record<string, string | undefined>>;

const SAMPLE_PUBLIC_API_URL = "https://reviews.fieldworkgoods.example.com";
/** Where `pnpm demo:playground` serves (`examples/playground/serve.mjs`). */
const LOCAL_PLAYGROUND_URL = "http://localhost:4430/";

export interface ReviewsStudioHandlerOptions {
  readonly env?: StudioEnv;
  /** Built Vite client (`dist/client`). Defaults to the package's own build output. */
  readonly clientDir?: string;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_CLIENT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
  ADMIN_CLIENT_OUT_DIR,
);
const UPSTREAM_TIMEOUT_MS = 15_000;
/**
 * Posting a reply may email the buyer first. The slowest mail service takes 46.5 seconds (three tries
 * of 15 with pauses), and the database work around it can wait for locks and connections.
 */
const REPLY_TIMEOUT_MS = 100_000;
const REPLY_PATH = /^\/v1\/admin\/reviews\/[^/]+\/replies\/?$/;
/** Imports, the experiment rollup, order backfill, reconnect, cutover and bulk re-moderation each run long. */
const LONG_UPSTREAM_TIMEOUT_MS = 90_000;
const LONG_UPSTREAM_PATH =
  /^\/v1\/admin\/(?:qa\/)?imports(?:\/|$)|^\/v1\/admin\/(?:experiments\/rollup|orders\/backfill|setup\/reconnect|setup\/activate-cutover|remoderation\/bulk-resolve)$/;
const MAX_UPSTREAM_RESPONSE_BYTES = 2 * 1024 * 1024;
/** One buyer's GDPR data request export carries all their reviews, answers and sampling records. */
export const MAX_DATA_REQUEST_EXPORT_BYTES = 16 * 1024 * 1024;
const DATA_REQUEST_EXPORT_PATH = /^\/v1\/admin\/privacy\/data-requests\/[^/]+$/;
const REVIEWS_PATH = "/v1/admin/reviews";
const CSV_EXPORT_FILENAME = "reviews-export.csv";
/** Sign-in checks that the API accepts Studio's admin signature with this read. */
const LOCAL_LOGIN_PROBE_PATH = "/v1/admin/setup";
const LOCAL_LOGIN_PROBE_TIMEOUT_MS = 5_000;
/** 200 pending reviews at the maximum body length in 3-byte UTF-8 plus metadata stays under this. */
export const MAX_MODERATION_QUEUE_BYTES = 8 * 1024 * 1024;
const MODERATION_QUEUE_PATH = "/v1/admin/moderation/queue";
export { MAX_CONFIG_RESPONSE_BYTES };
const CONFIG_RESPONSE_PATHS = new Set([
  "/v1/config/export",
  "/v1/config/validate",
  "/v1/config/diff",
  "/v1/config/apply",
  "/v1/admin/profile",
  "/v1/admin/profile/diff",
  "/v1/admin/profile/apply",
]);
const TOKEN_EXCHANGE_TIMEOUT_MS = 5_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_TOKEN_REQUEST_BYTES = 16 * 1024;
const AUTH_CALLBACK_PATH = "/auth/callback";
const LOCAL_LOGIN_PATH = "/api/auth/local/login";
const LOCAL_LOGOUT_PATH = "/api/auth/local/logout";
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const AUTH_CODE = /^[\x21-\x7e]{1,2048}$/;
/** Mirrors MAX_VIDEO_BYTES in src/domain/media-upload.ts (a test asserts equality). */
export const MAX_MEDIA_PREVIEW_BYTES = 50 * 1024 * 1024;
const MODERATION_MEDIA_PATH = /^\/v1\/admin\/moderation\/items\/[^/]+\/media\/[^/]+$/;
const SAFE_MEDIA_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);
const MAX_PROXY_BODY_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_BODY_BYTES = 12 * 1024 * 1024;
/** These carry a file, or a large part of one. */
const IMPORT_PATHS = new Set([
  "/v1/admin/qa/imports/yotpo/preview",
  "/v1/admin/qa/imports/yotpo/apply",
  "/v1/admin/imports/preview",
  "/v1/admin/imports",
  "/v1/admin/imports/pictures",
  "/v1/admin/imports/opt-outs",
]);
const FORWARDED_REQUEST_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "idempotency-key",
  "if-match",
] as const;
const PROXY_METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
/** PATCH is not a general proxy method. Only an edit of one answer, reply, custom question or sampling campaign may use it. */
const PATCH_PATH =
  /^\/v1\/admin\/(?:qa\/answers\/[^/]+|reviews\/[^/]+\/replies\/[^/]+|custom-questions\/[^/]+|sampling\/campaigns\/[^/]+)$/;
const APP_BRIDGE_SRC = "https://cdn.shopify.com/shopifycloud/app-bridge.js";
const FRAME_ANCESTOR = /^(?:https:\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?|'self')$/;
export const DEFAULT_TRUSTED_MOUNT_PREFIX = "/modules/reviews";

/**
 * Only reflects a reverse-proxy mount prefix when `STUDIO_TRUST_PROXY=true` AND the forwarded
 * header matches the configured allowlisted prefix (default `/modules/reviews`).
 */
export function mountPrefixFor(request: Request, env: StudioEnv): string {
  if (!flag(env, "STUDIO_TRUST_PROXY")) return "";
  const allowed = parseBasePath(env.REVIEWS_STUDIO_MOUNT_PREFIX) || DEFAULT_TRUSTED_MOUNT_PREFIX;
  const forwarded = parseBasePath(request.headers.get("x-forwarded-prefix"));
  return forwarded === allowed ? forwarded : "";
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".map": "application/json",
};

const SECURITY_HEADERS = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  vary: "Authorization",
} as const;

/** A rounded teal square, so browsers that ask for /favicon.ico get an icon and log no 404. */
const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0f766e"/><rect x="9" y="9" width="14" height="14" rx="4" fill="#ffffff"/></svg>';

const SPA_PATHS = new Set([
  ...Object.values(STUDIO_ROUTES).map((route) => route.path),
  ...Object.keys(LEGACY_ROUTE_ALIASES).map((alias) => `/${alias}`),
  AUTH_CALLBACK_PATH,
]);

interface ClientAssets {
  readonly scripts: readonly string[];
  readonly styles: readonly string[];
  readonly preloads: readonly string[];
}

interface CachedAsset {
  readonly contentType: string;
  readonly etag: string;
  readonly raw: Uint8Array<ArrayBuffer>;
  readonly gzip: Uint8Array<ArrayBuffer> | null;
  readonly br: Uint8Array<ArrayBuffer> | null;
}

const MAX_CACHED_ASSETS = 64;
const COMPRESSIBLE_EXTS = new Set([".js", ".css", ".svg", ".json", ".map"]);
const MAX_RATE_BUCKETS = 16_384;
const RATE_WINDOW_MS = 60_000;
const SHUTDOWN_DRAIN_MS = 20_000;
/** The socket peer of each request the Node server accepted. */
const REQUEST_REMOTE_ADDR = new WeakMap<Request, string>();

interface RateWindow {
  windowStart: number;
  prevCount: number;
  count: number;
}

function createStudioRateLimiter() {
  const buckets = new Map<string, RateWindow>();
  return function check(
    bucket: string,
    key: string,
    limitPerMinute: number,
  ): { allowed: boolean; retryAfterSec: number } {
    if (limitPerMinute <= 0) return { allowed: true, retryAfterSec: 0 };
    const nowMs = Date.now();
    const mapKey = `${bucket}:${key}`;
    const currentWindow = Math.floor(nowMs / RATE_WINDOW_MS) * RATE_WINDOW_MS;
    const elapsedRatio = (nowMs - currentWindow) / RATE_WINDOW_MS;
    let entry = buckets.get(mapKey);
    if (!entry) {
      if (buckets.size >= MAX_RATE_BUCKETS) {
        const oldest = buckets.keys().next();
        if (!oldest.done) buckets.delete(oldest.value);
      }
      entry = { windowStart: currentWindow, prevCount: 0, count: 0 };
    } else if (entry.windowStart < currentWindow) {
      entry.prevCount = entry.windowStart === currentWindow - RATE_WINDOW_MS ? entry.count : 0;
      entry.windowStart = currentWindow;
      entry.count = 0;
    }
    const estimated = entry.prevCount * (1 - elapsedRatio) + entry.count;
    if (estimated >= limitPerMinute) {
      buckets.delete(mapKey);
      buckets.set(mapKey, entry);
      return {
        allowed: false,
        retryAfterSec: Math.ceil(Math.max(1_000, currentWindow + RATE_WINDOW_MS - nowMs) / 1_000),
      };
    }
    entry.count += 1;
    buckets.delete(mapKey);
    buckets.set(mapKey, entry);
    return { allowed: true, retryAfterSec: 0 };
  };
}

type FrameMode =
  | { readonly kind: "standalone" }
  | { readonly kind: "embedded"; readonly ancestors: string }
  | { readonly kind: "shopify"; readonly shop: string };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function flag(env: StudioEnv, name: string): boolean {
  return env[name] === "true";
}

/** True when `REVIEWS_SHADOW_MODE` or `SHADOW_MODE` is enabled (`1` or `true`). */
export function parseShadowMode(env: StudioEnv): boolean {
  for (const name of ["REVIEWS_SHADOW_MODE", "SHADOW_MODE"] as const) {
    const raw = env[name]?.trim().toLowerCase();
    if (raw === "1" || raw === "true") return true;
  }
  return false;
}

/** Space-separated HTTPS origins (wildcard subdomains allowed). Anything malformed means 'none'. */
export function parseFrameAncestors(raw: string | undefined): string {
  const parts = (raw ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0 || parts.length > 8 || !parts.every((part) => FRAME_ANCESTOR.test(part)))
    return "'none'";
  return parts.join(" ");
}

function upstreamBase(env: StudioEnv): URL | null {
  const raw = env.REVIEWS_API_URL;
  if (!raw) return null;
  const url = URL.parse(raw);
  const allowHttp =
    url?.protocol === "http:" &&
    (["localhost", "127.0.0.1"].includes(url.hostname) || flag(env, "STUDIO_ALLOW_HTTP_API"));
  if (
    !url ||
    (url.protocol !== "https:" && !allowHttp) ||
    url.username ||
    url.password ||
    url.search
  )
    return null;
  return url;
}

function parseJsonEnv(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

interface OidcServerConfig extends StudioOidcConfig {
  readonly tokenEndpoint: URL;
}

/** The local admin sign-in settings, when they are complete and Studio talks to a live API. */
function localAuthFor(env: StudioEnv): LocalAuthConfig | null {
  const local = readLocalAuthEnv(env);
  return local.kind === "on" && upstreamBase(env) ? local.config : null;
}

/**
 * OIDC settings, or null when unset, malformed, or when the local admin sign-in is configured,
 * which wins. A token endpoint must share the issuer's origin. `STUDIO_OIDC_STANDARD=true` asks a
 * standard provider for `openid profile` when no scopes are set.
 */
export function oidcServerConfig(env: StudioEnv): OidcServerConfig | null {
  if (readLocalAuthEnv(env).kind === "on") return null;
  const config = parseOidcConfig({
    issuer: env.CONSOLE_OIDC_ISSUER,
    clientId: env.CONSOLE_OIDC_CLIENT_ID,
    audience: env.CONSOLE_OIDC_AUDIENCE,
    scopes:
      env.STUDIO_OIDC_SCOPES ??
      env.CONSOLE_OIDC_SCOPES ??
      (flag(env, "STUDIO_OIDC_STANDARD") ? "openid profile" : DEFAULT_OIDC_SCOPES),
    authorizeEndpoint: env.CONSOLE_OIDC_AUTHORIZE_ENDPOINT,
    resource: env.CONSOLE_OIDC_RESOURCE,
  });
  if (!config) return null;
  const issuer = new URL(config.issuer);
  const tokenEndpoint = URL.parse(
    env.CONSOLE_OIDC_TOKEN_ENDPOINT ?? `${config.issuer}/oauth/token`,
  );
  if (
    !tokenEndpoint ||
    tokenEndpoint.origin !== issuer.origin ||
    tokenEndpoint.username ||
    tokenEndpoint.password ||
    tokenEndpoint.search ||
    tokenEndpoint.hash
  )
    return null;
  return { ...config, tokenEndpoint };
}

function frameModeFor(url: URL, env: StudioEnv): FrameMode {
  const shop = url.searchParams.get("shop");
  const host = url.searchParams.get("host");
  if (env.SHOPIFY_API_KEY && isShopifyShopDomain(shop) && isShopifyHostParam(host))
    return { kind: "shopify", shop };
  if (url.searchParams.get("embedded") === "1" || flag(env, "REVIEWS_ADMIN_EMBEDDED"))
    return { kind: "embedded", ancestors: parseFrameAncestors(env.REVIEWS_ADMIN_FRAME_ANCESTORS) };
  return { kind: "standalone" };
}

/**
 * A self-hosted API's own origin, for an extension list the deployment leaves unset. Archway's
 * canonical origin stays the default otherwise.
 */
function allowedOrigins(raw: string | undefined, publicApiOrigin: string | null) {
  return !raw?.trim() && publicApiOrigin ? [publicApiOrigin] : parseOriginList(raw);
}

/**
 * Builds the non-secret session for this request. Server credentials never enter it. `signedIn`
 * says whether the request carried a valid local admin session cookie.
 */
export function buildStudioSession(
  url: URL,
  env: StudioEnv,
  basePath = "",
  signedIn = false,
): StudioSession {
  const frame = frameModeFor(url, env);
  const live = upstreamBase(env) !== null;
  const timezone = isTimeZone(env.REVIEWS_STORE_TIMEZONE) ? env.REVIEWS_STORE_TIMEZONE : null;
  // Query parameters never pick the store. Live identity comes from the Shopify frame or, for
  // standalone Studio, from the authenticated setup call after the page loads.
  const store = !live
    ? SAMPLE_STORE
    : frame.kind === "shopify"
      ? (parseStoreList(parseJsonEnv(env.REVIEWS_STORES_JSON)).find(
          (s) => s.domain === frame.shop,
        ) ?? { name: frame.shop, domain: frame.shop, timezone })
      : { name: CONNECTED_STORE_NAME, domain: "", timezone };
  const oidc = live && frame.kind !== "shopify" ? oidcServerConfig(env) : null;
  const authMode: StudioAuthMode =
    frame.kind === "shopify" ? "none" : localAuthFor(env) ? "local" : oidc ? "console" : "none";
  const publicApiUrl = safeHttpsUrl(env.REVIEWS_PUBLIC_API_URL);
  const publicApiOrigin = publicApiUrl ? new URL(publicApiUrl).origin : null;
  // Compose points REVIEWS_API_URL at the private `http://api:3000`, which no shopper can reach, so
  // only a loopback REVIEWS_API_URL stands in for an unset or unreachable REVIEWS_PUBLIC_API_URL.
  const widgetApiUrl =
    browserReachableUrl(env.REVIEWS_PUBLIC_API_URL) ??
    loopbackUrl(env.REVIEWS_API_URL) ??
    (live ? null : SAMPLE_PUBLIC_API_URL);
  const operatorName = env.REVIEWS_OPERATOR_NAME?.trim() || DEFAULT_OPERATOR_NAME;
  return parseStudioSession({
    storeName: store.name,
    storeDomain: store.domain,
    timezone: store.timezone,
    stores: [store],
    peerApps: parsePeerApps(parseJsonEnv(env.REVIEWS_PEER_APPS_JSON)),
    consoleUrl: safeHttpsUrl(env.ARCHWAY_CONSOLE_URL),
    mode: live ? "live" : "sample",
    shadowMode: live && parseShadowMode(env),
    embedded: frame.kind !== "standalone",
    shopifyEmbedded: frame.kind === "shopify",
    shopifyApiKey: frame.kind === "shopify" ? env.SHOPIFY_API_KEY : null,
    basePath: parseBasePath(basePath),
    operator: { name: operatorName, initials: initialsOf(operatorName) },
    publicKey: env.REVIEWS_PUBLIC_KEY ?? (live ? null : "pk_sample_fieldwork"),
    publicApiUrl: publicApiUrl ?? (live ? null : SAMPLE_PUBLIC_API_URL),
    widgetApiUrl,
    playgroundUrl:
      browserReachableUrl(env.STUDIO_PLAYGROUND_URL) ??
      (widgetApiUrl && loopbackUrl(widgetApiUrl) ? LOCAL_PLAYGROUND_URL : null),
    oidc: oidc
      ? {
          issuer: oidc.issuer,
          clientId: oidc.clientId,
          audience: oidc.audience,
          scopes: oidc.scopes,
          ...(oidc.authorizeEndpoint ? { authorizeEndpoint: oidc.authorizeEndpoint } : {}),
          ...(oidc.resource ? { resource: oidc.resource } : {}),
        }
      : null,
    checkoutAllowedOrigins: allowedOrigins(env.REVIEWS_CHECKOUT_ALLOWED_ORIGINS, publicApiOrigin),
    customerAccountAllowedOrigins: allowedOrigins(
      env.STUDIO_CUSTOMER_ACCOUNT_API_ALLOWED_ORIGINS,
      publicApiOrigin,
    ),
    authMode,
    signedIn: authMode === "local" && signedIn,
    billingEnabled: env.STUDIO_BILLING_ENABLED !== "false" && env.BILLING_MODE !== "disabled",
    brandName: env.STUDIO_BRAND_NAME,
    supportUrl: env.STUDIO_SUPPORT_URL,
    archwayIntegrationsEnabled: flag(env, "STUDIO_ENABLE_ARCHWAY_INTEGRATIONS"),
  });
}

function contentSecurityPolicy(frame: FrameMode): string {
  const shopify = frame.kind === "shopify";
  const scripts = [
    "'self'",
    `'sha256-${themePrePaintScriptSha256}'`,
    `'sha256-${sidebarPrePaintScriptSha256}'`,
    ...(shopify ? ["https://cdn.shopify.com"] : []),
  ];
  const ancestors =
    frame.kind === "shopify"
      ? `https://${frame.shop} https://admin.shopify.com`
      : frame.kind === "embedded"
        ? frame.ancestors
        : "'none'";
  return [
    "default-src 'none'",
    `script-src ${scripts.join(" ")}`,
    // The email preview is a sandboxed srcdoc iframe, which inherits this policy. Email HTML
    // styles with `style` attributes and loads the merchant's https logo and product photos.
    // `<style>` elements and every script stay limited to Studio's own.
    "style-src 'self'",
    "style-src-elem 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' https: data: blob:",
    "media-src 'self' blob:",
    "font-src 'self'",
    `connect-src 'self'${shopify ? " https://*.shopify.com" : ""}`,
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    `frame-ancestors ${ancestors}`,
  ].join("; ");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** JSON inside a `<script type="application/json">` block: `<` is escaped so no tag can close it. */
export function bootJson(session: StudioSession): string {
  return JSON.stringify(session)
    .replaceAll("<", "\\u003c")
    .replaceAll(" ", "\\u2028")
    .replaceAll(" ", "\\u2029");
}

export function renderStudioHtml(session: StudioSession, assets: ClientAssets): string {
  const head = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(session.brandName)}</title>`,
    `<script>${themePrePaintScript}</script>`,
    `<script>${sidebarPrePaintScript}</script>`,
    ...(session.shopifyEmbedded && session.shopifyApiKey
      ? [
          `<meta name="shopify-api-key" content="${escapeHtml(session.shopifyApiKey)}">`,
          `<script src="${APP_BRIDGE_SRC}"></script>`,
        ]
      : []),
    ...assets.styles.map(
      (href) => `<link rel="stylesheet" href="${escapeHtml(`${session.basePath ?? ""}${href}`)}">`,
    ),
    ...(assets.preloads ?? []).map(
      (href) =>
        `<link rel="modulepreload" href="${escapeHtml(`${session.basePath ?? ""}${href}`)}">`,
    ),
    ...assets.scripts.map(
      (src) =>
        `<script type="module" src="${escapeHtml(`${session.basePath ?? ""}${src}`)}"></script>`,
    ),
  ];
  return [
    "<!doctype html>",
    '<html lang="en" data-ds-theme="archway" data-ds-surface="app" data-ds-preset="teal" data-ds-mode="light">',
    `<head>${head.join("")}</head>`,
    "<body>",
    '<div id="root"></div>',
    `<script type="application/json" id="reviews-studio-boot">${bootJson(session)}</script>`,
    "</body>",
    "</html>",
  ].join("");
}

async function loadAssets(clientDir: string): Promise<ClientAssets | null> {
  try {
    const manifest = JSON.parse(
      await readFile(join(clientDir, ADMIN_CLIENT_MANIFEST_REL), "utf8"),
    ) as Record<string, { file?: unknown; css?: unknown; imports?: unknown; isEntry?: unknown }>;
    const entry = Object.values(manifest).find((chunk) => chunk.isEntry === true);
    if (!entry || typeof entry.file !== "string") return null;
    const css = Array.isArray(entry.css)
      ? entry.css.filter((f): f is string => typeof f === "string")
      : [];
    const preloads = Array.isArray(entry.imports)
      ? entry.imports
          .map((key) => (typeof key === "string" ? manifest[key]?.file : undefined))
          .filter((f): f is string => typeof f === "string")
      : [];
    return {
      scripts: [`/${entry.file}`],
      styles: css.map((file) => `/${file}`),
      preloads: preloads.map((file) => `/${file}`),
    };
  } catch {
    return null;
  }
}

/** Rejects encoded separators, NUL, backslashes and dot segments before any URL normalization. */
function unsafeRawPath(rawPath: string): boolean {
  const pathname = rawPath.split("?")[0] ?? "";
  return (
    !pathname.startsWith("/") ||
    pathname.startsWith("//") ||
    /%(?:2f|5c|00|2e)/i.test(pathname) ||
    /[\\\0]/.test(pathname) ||
    pathname.split("/").some((segment) => segment === ".." || segment === ".")
  );
}

function rawPathOf(request: Request): string {
  const afterScheme = request.url.replace(/^[a-z]+:\/\/[^/]*/i, "");
  return afterScheme || "/";
}

async function serveAsset(
  clientDir: string,
  pathname: string,
  request: Request,
  cache: Map<string, CachedAsset>,
): Promise<Response> {
  let cached = cache.get(pathname);
  if (!cached) {
    const root = await realpath(clientDir).catch(() => null);
    if (!root) return json(404, { error: "not_found" });
    const assetsRoot = join(root, "assets") + sep;
    const target = resolve(root, `.${pathname}`);
    if (!target.startsWith(assetsRoot)) return json(404, { error: "not_found" });
    try {
      const real = await realpath(target);
      if (!real.startsWith(assetsRoot) || !(await stat(real)).isFile()) {
        return json(404, { error: "not_found" });
      }
      const ext = extname(real);
      const rawBuf = await readFile(real);
      const raw = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength).slice();
      const etag = `"${createHash("sha256").update(raw).digest("base64url").slice(0, 16)}"`;
      const compressible = COMPRESSIBLE_EXTS.has(ext) && raw.byteLength >= 1024;
      const gz = compressible ? gzipSync(raw) : null;
      const br = compressible ? brotliCompressSync(raw) : null;
      cached = {
        contentType: CONTENT_TYPES[ext] ?? "application/octet-stream",
        etag,
        raw,
        gzip: gz ? new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength).slice() : null,
        br: br ? new Uint8Array(br.buffer, br.byteOffset, br.byteLength).slice() : null,
      };
      if (cache.size >= MAX_CACHED_ASSETS) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(pathname, cached);
    } catch {
      return json(404, { error: "not_found" });
    }
  }

  const baseHeaders: Record<string, string> = {
    "content-type": cached.contentType,
    "cache-control": "public, max-age=31536000, immutable",
    etag: cached.etag,
    vary: "Accept-Encoding",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  if (request.headers.get("if-none-match") === cached.etag) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }
  const acceptEncoding = request.headers.get("accept-encoding") ?? "";
  let body: Uint8Array<ArrayBuffer> = cached.raw;
  if (cached.br && /\bbr\b/i.test(acceptEncoding)) {
    body = cached.br;
    baseHeaders["content-encoding"] = "br";
  } else if (cached.gzip && /\bgzip\b/i.test(acceptEncoding)) {
    body = cached.gzip;
    baseHeaders["content-encoding"] = "gzip";
  }
  return new Response(request.method === "HEAD" ? null : body, { headers: baseHeaders });
}

function allowedUpstreamPath(path: string): boolean {
  return (
    /^\/v1\/(?:admin|config)\/[A-Za-z0-9._~:@!$&'()*+,;=%/-]*$/.test(path) ||
    path === "/mcp/manifest"
  );
}

function sameOrigin(request: Request): boolean {
  const own = new URL(request.url).origin;
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin) return URL.parse(origin)?.origin === own;
  if (site) return true;
  // A page served over plain http (a LAN address, not a secure context) gets neither header on a
  // same-origin GET. Its same-origin Referer stands in, for reads only: a write always has Origin.
  const read = request.method === "GET" || request.method === "HEAD";
  return read && URL.parse(request.headers.get("referer") ?? "")?.origin === own;
}

function createByteCappedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  errorMessage = "payload_too_large",
): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          controller.error(new Error(errorMessage));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

async function proxy(
  request: Request,
  upstreamPath: string,
  search: string,
  env: StudioEnv,
  fetchImpl: typeof fetch,
  localAuth: LocalAuthConfig | null,
): Promise<Response> {
  const base = upstreamBase(env);
  if (!base) return json(503, { error: "api_not_configured" });
  const patchAllowed = request.method === "PATCH" && PATCH_PATH.test(upstreamPath);
  if (!PROXY_METHODS.has(request.method) && !patchAllowed)
    return json(405, { error: "method_not_allowed" });
  if (!allowedUpstreamPath(upstreamPath)) return json(404, { error: "not_found" });
  const authorization = request.headers.get("authorization");
  const bearer = /^Bearer\s+\S+$/i.test(authorization ?? "");
  if (request.method !== "GET" && !bearer && !sameOrigin(request))
    return json(403, { error: "cross_origin_refused" });
  // The caller's own Bearer is forwarded as is. The one server credential is the local admin
  // signature, and only for a same-origin request (GET included: a Lax cookie also rides on a
  // cross-site link) that carries a valid session cookie and no Authorization of its own.
  const signer =
    localAuth &&
    authorization === null &&
    sameOrigin(request) &&
    hasValidSession(localAuth, request.headers.get("cookie"), Date.now())
      ? localAuth
      : null;
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (flag(env, "STUDIO_TRUST_PROXY")) {
    const xff = request.headers.get("x-forwarded-for")?.trim();
    const remote = REQUEST_REMOTE_ADDR.get(request);
    if (xff) {
      if (xff.length <= 256) headers.set("x-forwarded-for", xff);
    } else if (remote) headers.set("x-forwarded-for", remote);
  }
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (request.method !== "GET") {
    const limit = IMPORT_PATHS.has(upstreamPath) ? MAX_IMPORT_BODY_BYTES : MAX_PROXY_BODY_BYTES;
    const declared = request.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit))
      return json(413, { error: "payload_too_large" }, { connection: "close" });
    const read = await readCapped(request.body, limit);
    if (!read) return json(413, { error: "payload_too_large" }, { connection: "close" });
    body = read.byteLength ? read : undefined;
  }
  const route = upstreamPath.length > 1 ? upstreamPath.replace(/\/+$/, "") : upstreamPath;
  const csvExport =
    request.method === "GET" &&
    route === REVIEWS_PATH &&
    new URLSearchParams(search).get("export") === "csv";
  const timeoutMs =
    request.method === "POST" && REPLY_PATH.test(route)
      ? REPLY_TIMEOUT_MS
      : csvExport ||
          LONG_UPSTREAM_PATH.test(route) ||
          (request.method === "GET" && MODERATION_MEDIA_PATH.test(route))
        ? LONG_UPSTREAM_TIMEOUT_MS
        : UPSTREAM_TIMEOUT_MS;
  const target = new URL(base.pathname.replace(/\/+$/, "") + upstreamPath + search, base.origin);
  if (signer) {
    const signed = localAdminHeaders(signer, {
      method: request.method,
      pathnameAndQuery: target.pathname + target.search,
      body: body ?? new Uint8Array(),
      nowMs: Date.now(),
    });
    for (const [name, value] of Object.entries(signed)) headers.set(name, value);
  }
  // A CSV export streams for as long as the browser reads it, so its timeout stops at the headers.
  const headersTimeout = new AbortController();
  const timer = setTimeout(() => headersTimeout.abort(new Error("upstream_timeout")), timeoutMs);
  let upstream: Response;
  try {
    upstream = await fetchImpl(target, {
      method: request.method,
      headers,
      redirect: "error",
      signal: AbortSignal.any([
        request.signal,
        csvExport ? headersTimeout.signal : AbortSignal.timeout(timeoutMs),
      ]),
      ...(body ? { body } : {}),
    });
  } catch {
    return json(502, { error: "upstream_unavailable" });
  } finally {
    clearTimeout(timer);
  }
  const contentType = upstream.headers.get("content-type") ?? "application/json";
  if (csvExport && upstream.ok && /^text\/csv\b/i.test(contentType)) {
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        ...SECURITY_HEADERS,
        "content-type": contentType,
        "content-disposition": `attachment; filename="${CSV_EXPORT_FILENAME}"`,
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      },
    });
  }
  const mediaPreview = request.method === "GET" && upstream.ok && MODERATION_MEDIA_PATH.test(route);
  const limit = mediaPreview
    ? MAX_MEDIA_PREVIEW_BYTES
    : request.method === "GET" && DATA_REQUEST_EXPORT_PATH.test(route)
      ? MAX_DATA_REQUEST_EXPORT_BYTES
      : request.method === "GET" && route === MODERATION_QUEUE_PATH
        ? MAX_MODERATION_QUEUE_BYTES
        : CONFIG_RESPONSE_PATHS.has(route)
          ? MAX_CONFIG_RESPONSE_BYTES
          : MAX_UPSTREAM_RESPONSE_BYTES;
  const declaredLen = upstream.headers.get("content-length");
  if (declaredLen !== null && (!/^\d+$/.test(declaredLen) || Number(declaredLen) > limit)) {
    void upstream.body?.cancel().catch(() => undefined);
    return json(502, { error: "upstream_response_too_large" });
  }
  if (mediaPreview) {
    const type = (upstream.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    const resHeaders = {
      ...SECURITY_HEADERS,
      "content-type": type && SAFE_MEDIA_TYPES.has(type) ? type : "application/octet-stream",
      "content-disposition": "inline",
      "content-security-policy": "default-src 'none'; sandbox",
    };
    if (upstream.status === 204 || !upstream.body) {
      return new Response(null, { status: upstream.status, headers: resHeaders });
    }
    return new Response(
      createByteCappedStream(upstream.body, limit, "upstream_response_too_large"),
      {
        status: upstream.status,
        headers: resHeaders,
      },
    );
  }
  if (contentType.toLowerCase().startsWith("text/html")) {
    void upstream.body?.cancel().catch(() => undefined);
    return json(502, { error: "upstream_unexpected_content_type" });
  }
  const bytes = await readCapped(upstream.body, limit).catch(() => null);
  if (!bytes) return json(502, { error: "upstream_response_too_large" });
  return new Response(upstream.status === 204 ? null : bytes, {
    status: upstream.status,
    headers: {
      ...SECURITY_HEADERS,
      "content-type": contentType,
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    },
  });
}

function tokenRequestFields(raw: unknown): {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
} | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { code, codeVerifier, redirectUri } = raw as Record<string, unknown>;
  if (typeof code !== "string" || !AUTH_CODE.test(code)) return null;
  if (typeof codeVerifier !== "string" || !PKCE_VERIFIER.test(codeVerifier)) return null;
  if (typeof redirectUri !== "string") return null;
  return { code, codeVerifier, redirectUri };
}

/**
 * Exchanges a PKCE authorization code with the OIDC provider for the browser, keeping the token call
 * same-origin under the page's CSP. A confidential client adds `STUDIO_OIDC_CLIENT_SECRET`, which
 * never leaves this call.
 */
async function exchangeAuthCode(
  request: Request,
  env: StudioEnv,
  fetchImpl: typeof fetch,
  basePath = "",
): Promise<Response> {
  const oidc = upstreamBase(env) ? oidcServerConfig(env) : null;
  if (!oidc) return json(404, { error: "not_found" });
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (!sameOrigin(request)) return json(403, { error: "cross_origin_refused" });
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
    return json(415, { error: "unsupported_media_type" });
  const raw = await readCapped(request.body, MAX_TOKEN_REQUEST_BYTES);
  if (!raw) return json(413, { error: "payload_too_large" });
  let fields: ReturnType<typeof tokenRequestFields> = null;
  try {
    fields = tokenRequestFields(JSON.parse(new TextDecoder().decode(raw)));
  } catch {
    fields = null;
  }
  if (!fields) return json(400, { error: "invalid_token_request" });
  const expectedOrigin =
    safeHttpsUrl(env.STUDIO_PUBLIC_ORIGIN)?.replace(/\/+$/, "") ?? new URL(request.url).origin;
  if (fields.redirectUri !== `${expectedOrigin}${basePath}${AUTH_CALLBACK_PATH}`)
    return json(400, { error: "redirect_uri_mismatch" });
  const clientSecret = env.STUDIO_OIDC_CLIENT_SECRET;
  let upstream: Response;
  try {
    upstream = await fetchImpl(oidc.tokenEndpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: fields.code,
        redirect_uri: fields.redirectUri,
        client_id: oidc.clientId,
        code_verifier: fields.codeVerifier,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        ...(oidc.resource ? { resource: oidc.resource } : {}),
      }).toString(),
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS)]),
    });
  } catch {
    return json(502, { error: "token_endpoint_unavailable" });
  }
  const bytes = await readCapped(upstream.body, MAX_TOKEN_RESPONSE_BYTES).catch(() => null);
  if (!bytes) return json(502, { error: "token_response_too_large" });
  if (!upstream.ok) return json(401, { error: "token_exchange_failed" });
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed === "object" && parsed !== null) body = parsed as Record<string, unknown>;
  } catch {
    return json(502, { error: "token_response_invalid" });
  }
  const accessToken = body.access_token;
  const tokenType = body.token_type;
  const expiresIn = body.expires_in;
  const idToken = body.id_token;
  if (
    typeof accessToken !== "string" ||
    !/^[\x21-\x7e]{1,8192}$/.test(accessToken) ||
    (tokenType !== undefined && (typeof tokenType !== "string" || !/^bearer$/i.test(tokenType)))
  )
    return json(502, { error: "token_response_invalid" });
  const accessClaims = readJwtDisplayClaims(accessToken);
  const accessName = extractOidcDisplayName(accessClaims);
  const idName =
    !accessName && typeof idToken === "string"
      ? extractOidcDisplayName(readJwtDisplayClaims(idToken))
      : null;
  return json(200, {
    accessToken,
    expiresIn:
      typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
        ? Math.min(Math.floor(expiresIn), 86_400)
        : 300,
    ...(idName ? { operatorName: idName } : {}),
  });
}

/** Secure whenever the browser reaches Studio over https, including through a TLS-terminating proxy. */
function cookieScope(request: Request, env: StudioEnv, basePath: string) {
  const secure =
    new URL(request.url).protocol === "https:" || safeHttpsUrl(env.STUDIO_PUBLIC_ORIGIN) !== null;
  return { secure, path: basePath || "/" };
}

/**
 * True when the API refuses Studio's admin signature, which means `ADMIN_HMAC_SECRET` (or the store
 * ID) differs between the two. An API that is down or slow is not a refusal: sign-in goes ahead.
 */
async function apiRefusesSignature(
  env: StudioEnv,
  localAuth: LocalAuthConfig,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const base = upstreamBase(env);
  if (!base) return false;
  const target = new URL(base.pathname.replace(/\/+$/, "") + LOCAL_LOGIN_PROBE_PATH, base.origin);
  const headers = localAdminHeaders(localAuth, {
    method: "GET",
    pathnameAndQuery: target.pathname + target.search,
    body: new Uint8Array(),
    nowMs: Date.now(),
  });
  try {
    const response = await fetchImpl(target, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(LOCAL_LOGIN_PROBE_TIMEOUT_MS),
    });
    void response.body?.cancel().catch(() => undefined);
    return response.status === 401;
  } catch {
    return false;
  }
}

async function localLogin(
  request: Request,
  env: StudioEnv,
  localAuth: LocalAuthConfig,
  basePath: string,
  fetchImpl: typeof fetch,
): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (!sameOrigin(request)) return json(403, { error: "cross_origin_refused" });
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
    return json(415, { error: "unsupported_media_type" });
  const raw = await readCapped(request.body, MAX_LOCAL_LOGIN_BYTES);
  if (!raw) return json(413, { error: "payload_too_large" });
  let password: unknown;
  try {
    password = (JSON.parse(new TextDecoder().decode(raw)) as { password?: unknown } | null)
      ?.password;
  } catch {
    password = undefined;
  }
  if (typeof password !== "string") return json(400, { error: "invalid_login_request" });
  if (!(await verifyAdminPassword(localAuth, password)))
    return json(401, { error: "invalid_password" });
  // A cookie the API will not honour would bounce the browser straight back to sign-in.
  if (await apiRefusesSignature(env, localAuth, fetchImpl))
    return json(502, { error: "api_secret_mismatch" });
  return json(
    200,
    { signedIn: true },
    {
      "set-cookie": issueSessionCookie(localAuth, cookieScope(request, env, basePath), Date.now()),
    },
  );
}

function localLogout(
  request: Request,
  env: StudioEnv,
  localAuth: LocalAuthConfig,
  basePath: string,
): Response {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (!sameOrigin(request)) return json(403, { error: "cross_origin_refused" });
  revokeSessions(localAuth);
  return json(
    200,
    { signedIn: false },
    { "set-cookie": clearSessionCookie(cookieScope(request, env, basePath)) },
  );
}

export function createReviewsStudioHandler(
  options: ReviewsStudioHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const env = options.env ?? process.env;
  const clientDir = options.clientDir ?? DEFAULT_CLIENT_DIR;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const trustProxy = flag(env, "STUDIO_TRUST_PROXY");
  const localAuth = localAuthFor(env);
  const signedIn = (request: Request) =>
    localAuth !== null && hasValidSession(localAuth, request.headers.get("cookie"), Date.now());
  const checkRate = createStudioRateLimiter();
  const assetCache = new Map<string, CachedAsset>();
  let assets: Promise<ClientAssets | null> | null = null;
  const clientAssets = () =>
    (assets ??= loadAssets(clientDir).then((a) => a ?? ((assets = null), null)));

  function clientKey(request: Request): string {
    if (trustProxy) {
      const xff = request.headers.get("x-forwarded-for");
      if (xff) {
        const parts = xff.split(",");
        const last = parts[parts.length - 1]?.trim() ?? "";
        if (last && isIP(last) !== 0) return last;
      }
    }
    return REQUEST_REMOTE_ADDR.get(request) ?? "local";
  }

  return async (request) => {
    const rawPath = rawPathOf(request);
    if (unsafeRawPath(rawPath)) return json(400, { error: "bad_path" });
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === ADMIN_HEALTH_PATH) return json(200, { ok: true });
    if (pathname === ADMIN_READY_PATH) {
      const ready = (await clientAssets()) !== null;
      return json(ready ? 200 : 503, {
        ok: ready,
        mode: upstreamBase(env) ? "live" : "sample",
        ...(ready ? {} : { error: "client_not_built" }),
      });
    }
    const basePath = mountPrefixFor(request, env);
    const varyHeader = trustProxy ? "Authorization, X-Forwarded-Prefix" : "Authorization";
    if (pathname === "/api/session") {
      if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
      const rl = checkRate("session", clientKey(request), 600);
      if (!rl.allowed)
        return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfterSec) });
      return json(200, buildStudioSession(url, env, basePath, signedIn(request)), {
        vary: varyHeader,
      });
    }
    if (pathname === LOCAL_LOGIN_PATH || pathname === LOCAL_LOGOUT_PATH) {
      if (!localAuth) return json(404, { error: "not_found" });
      if (pathname === LOCAL_LOGOUT_PATH) return localLogout(request, env, localAuth, basePath);
      const rl = checkRate("local-login", clientKey(request), 10);
      if (!rl.allowed)
        return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfterSec) });
      return localLogin(request, env, localAuth, basePath, fetchImpl);
    }
    if (pathname === "/api/auth/token") {
      const rl = checkRate("auth-token", clientKey(request), 20);
      if (!rl.allowed)
        return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfterSec) });
      return exchangeAuthCode(request, env, fetchImpl, basePath);
    }
    if (pathname.startsWith("/api/v1/") || pathname === "/api/mcp/manifest") {
      const rl = checkRate("api", clientKey(request), 600);
      if (!rl.allowed)
        return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfterSec) });
      return proxy(request, pathname.slice("/api".length), url.search, env, fetchImpl, localAuth);
    }
    if (pathname === "/api/console/frame") {
      if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
      const rl = checkRate("console-frame", clientKey(request), 600);
      if (!rl.allowed)
        return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfterSec) });
      const { consoleUrl } = buildStudioSession(url, env, basePath);
      const token = /^Bearer ([\x21-\x7e]{1,8192})$/i.exec(
        request.headers.get("authorization") ?? "",
      )?.[1];
      const frame =
        consoleUrl && token
          ? await fetchConsoleFrame({
              consoleUrl: new URL(consoleUrl).origin,
              accessToken: token,
              fetch: fetchImpl,
            })
          : null;
      return json(200, { frame }, { vary: varyHeader });
    }
    if (pathname.startsWith("/api/")) return json(404, { error: "not_found" });

    if (pathname.startsWith("/assets/")) {
      if (request.method !== "GET" && request.method !== "HEAD")
        return json(405, { error: "method_not_allowed" });
      return serveAsset(clientDir, pathname, request, assetCache);
    }

    if (pathname === "/favicon.ico") {
      if (request.method !== "GET" && request.method !== "HEAD")
        return json(405, { error: "method_not_allowed" });
      return new Response(request.method === "HEAD" ? null : FAVICON_SVG, {
        headers: {
          ...SECURITY_HEADERS,
          "cache-control": "public, max-age=86400",
          "content-type": "image/svg+xml",
        },
      });
    }

    const route = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
    if (!SPA_PATHS.has(route)) return json(404, { error: "not_found" });
    if (request.method !== "GET" && request.method !== "HEAD")
      return json(405, { error: "method_not_allowed" });
    const rl = checkRate("spa", clientKey(request), 600);
    if (!rl.allowed)
      return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfterSec) });
    const built = await clientAssets();
    if (!built) return json(503, { error: "client_not_built" });
    const frame = frameModeFor(url, env);
    const session = buildStudioSession(url, env, basePath, signedIn(request));
    return new Response(request.method === "HEAD" ? null : renderStudioHtml(session, built), {
      headers: {
        ...SECURITY_HEADERS,
        // The page's own API reads carry its Referer, which `sameOrigin` needs over plain http.
        "referrer-policy": "same-origin",
        vary: varyHeader,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": contentSecurityPolicy(frame),
        ...(frame.kind === "standalone" ? { "x-frame-options": "DENY" } : {}),
      },
    });
  };
}

function maxRequestBodyForRoute(
  pathname: string,
  headers: Headers,
  localAuth: LocalAuthConfig | null,
): number {
  if (pathname === "/api/auth/token") return MAX_TOKEN_REQUEST_BYTES;
  if (pathname === LOCAL_LOGIN_PATH) return localAuth ? MAX_LOCAL_LOGIN_BYTES : 0;
  if (pathname.startsWith("/api") && IMPORT_PATHS.has(pathname.slice("/api".length))) {
    return /^Bearer\s+\S+$/i.test(headers.get("authorization") ?? "") ||
      (localAuth !== null && hasValidSession(localAuth, headers.get("cookie"), Date.now()))
      ? MAX_IMPORT_BODY_BYTES
      : MAX_PROXY_BODY_BYTES;
  }
  if (pathname.startsWith("/api/v1/") || pathname === "/api/mcp/manifest") {
    return MAX_PROXY_BODY_BYTES;
  }
  return 0;
}

function toRequest(
  req: IncomingMessage,
  origin: string,
  signal: AbortSignal,
  localAuth: LocalAuthConfig | null,
): Request | Response {
  const path = req.url ?? "/";
  if (unsafeRawPath(path)) return json(400, { error: "bad_path" });
  const headers = new Headers();
  for (const [name, values] of Object.entries(req.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value);
  }
  const method = (req.method ?? "GET").toUpperCase();
  const parsed = URL.parse(origin + path);
  if (!parsed) return json(400, { error: "bad_request" });

  if (method === "GET" || method === "HEAD") {
    const hasBody =
      headers.has("transfer-encoding") ||
      (headers.get("content-length") !== null && headers.get("content-length") !== "0");
    if (hasBody) return json(400, { error: "body_not_allowed" });
    const request = new Request(parsed, { method, headers, signal });
    if (req.socket.remoteAddress) REQUEST_REMOTE_ADDR.set(request, req.socket.remoteAddress);
    return request;
  }

  const limit = maxRequestBodyForRoute(parsed.pathname, headers, localAuth);
  const declared = headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) return json(400, { error: "invalid_content_length" });
    if (limit > 0 && Number(declared) > limit) {
      return json(413, { error: "payload_too_large" }, { connection: "close" });
    }
  }
  if (limit === 0) {
    // Do not buffer bodies for routes that reject non-GET writes (404/405).
    return new Request(parsed, { method, headers, signal });
  }
  const body = createByteCappedStream(
    Readable.toWeb(req) as ReadableStream<Uint8Array>,
    limit,
    "payload_too_large",
  );
  const request = new Request(parsed, {
    method,
    headers,
    signal,
    body,
    duplex: "half",
  } as RequestInit);
  if (req.socket.remoteAddress) REQUEST_REMOTE_ADDR.set(request, req.socket.remoteAddress);
  return request;
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  if (res.destroyed) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  if (!response.body) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res);
}

export function startReviewsStudioServer(
  options: ReviewsStudioHandlerOptions & { readonly port?: number } = {},
) {
  const env = options.env ?? process.env;
  const handler = createReviewsStudioHandler(options);
  const localAuth = localAuthFor(env);
  const local = readLocalAuthEnv(env);
  if (local.kind === "invalid") console.warn(`Local admin sign-in is off: ${local.problem}`);
  else if (local.kind === "on" && !localAuth)
    console.warn("Local admin sign-in is off: REVIEWS_API_URL is not a valid API address.");
  const server = createServer((req, res) => {
    const rawHost = req.headers.host?.trim();
    if (rawHost && !URL.parse(`http://${rawHost}`)) {
      res
        .writeHead(400, { "content-type": "application/json", ...SECURITY_HEADERS })
        .end('{"error":"invalid_host"}');
      return;
    }
    const host = rawHost || "localhost";
    const proto =
      env.STUDIO_TRUST_PROXY === "true" && req.headers["x-forwarded-proto"] === "https"
        ? "https"
        : "http";
    // Aborts upstream work when the client goes away before the response is fully written.
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", onClose);
    const cleanup = () => res.off("close", onClose);
    res.once("finish", cleanup);
    const reqOrRes = toRequest(req, `${proto}://${host}`, controller.signal, localAuth);
    Promise.resolve(reqOrRes instanceof Response ? reqOrRes : handler(reqOrRes))
      .then((response) => writeResponse(res, response))
      .catch(() => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else
          res
            .writeHead(500, { "content-type": "application/json", ...SECURITY_HEADERS })
            .end('{"error":"internal"}');
      });
  });
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.maxRequestsPerSocket = 1000;
  server.maxConnections = 2048;
  server.listen(options.port ?? Number(env.PORT ?? ADMIN_DEFAULT_PORT));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = startReviewsStudioServer();
  server.on("listening", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : "?";
    console.log(`Archway Reviews Studio listening on :${port}`);
  });
  let shuttingDown = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const force = setTimeout(() => server.closeAllConnections(), SHUTDOWN_DRAIN_MS);
      force.unref();
      server.close(() => {
        clearTimeout(force);
        process.exit(0);
      });
    });
}
