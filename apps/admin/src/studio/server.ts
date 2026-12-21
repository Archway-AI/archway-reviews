import { readFile, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  sidebarPrePaintScript,
  sidebarPrePaintScriptSha256,
  themePrePaintScript,
  themePrePaintScriptSha256,
} from "@archwayai/ui/persistence";
import { MAX_CONFIG_RESPONSE_BYTES } from "../../../../src/domain/json-structure.ts";
import { LEGACY_ROUTE_ALIASES, STUDIO_ROUTES } from "./routes.ts";
import {
  CONNECTED_STORE_NAME,
  DEFAULT_OIDC_SCOPES,
  initialsOf,
  isShopifyHostParam,
  isShopifyShopDomain,
  isTimeZone,
  parseBasePath,
  parseOidcConfig,
  parseOriginList,
  parsePeerApps,
  parseStoreList,
  parseStudioSession,
  SAMPLE_STORE,
  safeHttpsUrl,
  type StudioOidcConfig,
  type StudioSession,
} from "./session.ts";

export type StudioEnv = Readonly<Record<string, string | undefined>>;

export interface ReviewsStudioHandlerOptions {
  readonly env?: StudioEnv;
  /** Built Vite client (`dist/client`). Defaults to the package's own build output. */
  readonly clientDir?: string;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_CLIENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/client");
const UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 2 * 1024 * 1024;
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
const FORWARDED_REQUEST_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "idempotency-key",
  "if-match",
] as const;
const PROXY_METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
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

const SPA_PATHS = new Set([
  ...Object.values(STUDIO_ROUTES).map((route) => route.path),
  ...Object.keys(LEGACY_ROUTE_ALIASES).map((alias) => `/${alias}`),
  AUTH_CALLBACK_PATH,
]);

interface ClientAssets {
  readonly scripts: readonly string[];
  readonly styles: readonly string[];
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
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !local) || url.username || url.password || url.search)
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

/** Console OIDC settings, or null when unset or malformed. A token endpoint must share the issuer's origin. */
export function oidcServerConfig(env: StudioEnv): OidcServerConfig | null {
  const config = parseOidcConfig({
    issuer: env.CONSOLE_OIDC_ISSUER,
    clientId: env.CONSOLE_OIDC_CLIENT_ID,
    audience: env.CONSOLE_OIDC_AUDIENCE,
    scopes: env.CONSOLE_OIDC_SCOPES ?? DEFAULT_OIDC_SCOPES,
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

/** Builds the non-secret session for this request. Server credentials never enter it. */
export function buildStudioSession(url: URL, env: StudioEnv, basePath = ""): StudioSession {
  const frame = frameModeFor(url, env);
  const live = upstreamBase(env) !== null;
  const timezone = isTimeZone(env.REVIEWS_STORE_TIMEZONE) ? env.REVIEWS_STORE_TIMEZONE : "UTC";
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
  const operatorName = env.REVIEWS_OPERATOR_NAME?.trim() || "Store operator";
  return parseStudioSession({
    storeName: store.name,
    storeDomain: store.domain,
    timezone: store.timezone,
    stores: [store],
    peerApps: parsePeerApps(parseJsonEnv(env.REVIEWS_PEER_APPS_JSON)),
    consoleUrl: safeHttpsUrl(env.ARCHWAY_CONSOLE_URL),
    mode: live ? "live" : "sample",
    embedded: frame.kind !== "standalone",
    shopifyEmbedded: frame.kind === "shopify",
    shopifyApiKey: frame.kind === "shopify" ? env.SHOPIFY_API_KEY : null,
    basePath: parseBasePath(basePath),
    operator: { name: operatorName, initials: initialsOf(operatorName) },
    publicKey: env.REVIEWS_PUBLIC_KEY ?? (live ? null : "pk_sample_fieldwork"),
    publicApiUrl:
      safeHttpsUrl(env.REVIEWS_PUBLIC_API_URL) ??
      (live ? null : "https://reviews.fieldworkgoods.example.com"),
    oidc: oidc
      ? {
          issuer: oidc.issuer,
          clientId: oidc.clientId,
          audience: oidc.audience,
          scopes: oidc.scopes,
        }
      : null,
    checkoutAllowedOrigins: parseOriginList(env.REVIEWS_CHECKOUT_ALLOWED_ORIGINS),
    customerAccountAllowedOrigins: parseOriginList(env.STUDIO_CUSTOMER_ACCOUNT_API_ALLOWED_ORIGINS),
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
    "style-src 'self'",
    "img-src 'self' data: blob:",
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
    `<title>${escapeHtml(`Reviews · ${session.storeName}`)}</title>`,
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
      await readFile(join(clientDir, ".vite", "manifest.json"), "utf8"),
    ) as Record<string, { file?: unknown; css?: unknown; isEntry?: unknown }>;
    const entry = Object.values(manifest).find((chunk) => chunk.isEntry === true);
    if (!entry || typeof entry.file !== "string") return null;
    const css = Array.isArray(entry.css)
      ? entry.css.filter((f): f is string => typeof f === "string")
      : [];
    return { scripts: [`/${entry.file}`], styles: css.map((file) => `/${file}`) };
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

async function serveAsset(clientDir: string, pathname: string): Promise<Response> {
  const notFound = json(404, { error: "not_found" });
  const root = await realpath(clientDir).catch(() => null);
  if (!root) return notFound;
  const assetsRoot = join(root, "assets") + sep;
  const target = resolve(root, `.${pathname}`);
  if (!target.startsWith(assetsRoot)) return notFound;
  try {
    const real = await realpath(target);
    if (!real.startsWith(assetsRoot) || !(await stat(real)).isFile()) return notFound;
    return new Response(new Uint8Array(await readFile(real)), {
      headers: {
        "content-type": CONTENT_TYPES[extname(real)] ?? "application/octet-stream",
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  } catch {
    return notFound;
  }
}

function allowedUpstreamPath(path: string): boolean {
  return (
    /^\/v1\/(?:admin|config)\/[A-Za-z0-9._~:@!$&'()*+,;=%/-]*$/.test(path) ||
    path === "/mcp/manifest"
  );
}

function sameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (!origin) return site === "same-origin";
  return URL.parse(origin)?.host === new URL(request.url).host;
}

async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function proxy(
  request: Request,
  upstreamPath: string,
  search: string,
  env: StudioEnv,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const base = upstreamBase(env);
  if (!base) return json(503, { error: "api_not_configured" });
  if (!PROXY_METHODS.has(request.method)) return json(405, { error: "method_not_allowed" });
  if (!allowedUpstreamPath(upstreamPath)) return json(404, { error: "not_found" });
  const bearer = /^Bearer\s+\S+$/i.test(request.headers.get("authorization") ?? "");
  // Only the caller's own Bearer is forwarded. No server credential is ever attached.
  if (request.method !== "GET" && !bearer && !sameOrigin(request))
    return json(403, { error: "cross_origin_refused" });
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (request.method !== "GET") {
    const limit =
      upstreamPath === "/v1/admin/imports" ? MAX_IMPORT_BODY_BYTES : MAX_PROXY_BODY_BYTES;
    if (Number(request.headers.get("content-length")) > limit)
      return json(413, { error: "payload_too_large" });
    const read = await readCapped(request.body, limit);
    if (!read) return json(413, { error: "payload_too_large" });
    body = read.byteLength ? read : undefined;
  }
  const target = new URL(base.pathname.replace(/\/+$/, "") + upstreamPath + search, base.origin);
  let upstream: Response;
  try {
    upstream = await fetchImpl(target, {
      method: request.method,
      headers,
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
      ...(body ? { body } : {}),
    });
  } catch {
    return json(502, { error: "upstream_unavailable" });
  }
  const route = upstreamPath.length > 1 ? upstreamPath.replace(/\/+$/, "") : upstreamPath;
  const mediaPreview = request.method === "GET" && upstream.ok && MODERATION_MEDIA_PATH.test(route);
  const limit = mediaPreview
    ? MAX_MEDIA_PREVIEW_BYTES
    : request.method === "GET" && route === MODERATION_QUEUE_PATH
      ? MAX_MODERATION_QUEUE_BYTES
      : CONFIG_RESPONSE_PATHS.has(route)
        ? MAX_CONFIG_RESPONSE_BYTES
        : MAX_UPSTREAM_RESPONSE_BYTES;
  const bytes = await readCapped(upstream.body, limit).catch(() => null);
  if (!bytes) return json(502, { error: "upstream_response_too_large" });
  if (mediaPreview) {
    const type = (upstream.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    return new Response(upstream.status === 204 ? null : bytes, {
      status: upstream.status,
      headers: {
        ...SECURITY_HEADERS,
        "content-type": type && SAFE_MEDIA_TYPES.has(type) ? type : "application/octet-stream",
        "content-disposition": "inline",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  }
  const contentType = upstream.headers.get("content-type") ?? "application/json";
  return new Response(upstream.status === 204 ? null : bytes, {
    status: upstream.status,
    headers: { ...SECURITY_HEADERS, "content-type": contentType },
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
 * Exchanges a PKCE authorization code with Archway Console for the browser. The Studio server holds
 * no client secret: this only keeps the token call same-origin under the page's CSP.
 */
async function exchangeAuthCode(
  request: Request,
  env: StudioEnv,
  fetchImpl: typeof fetch,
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
  if (fields.redirectUri !== `${new URL(request.url).origin}${AUTH_CALLBACK_PATH}`)
    return json(400, { error: "redirect_uri_mismatch" });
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
  if (
    typeof accessToken !== "string" ||
    !/^[\x21-\x7e]{1,8192}$/.test(accessToken) ||
    (tokenType !== undefined && (typeof tokenType !== "string" || !/^bearer$/i.test(tokenType)))
  )
    return json(502, { error: "token_response_invalid" });
  return json(200, {
    accessToken,
    expiresIn:
      typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
        ? Math.min(Math.floor(expiresIn), 86_400)
        : 300,
  });
}

export function createReviewsStudioHandler(
  options: ReviewsStudioHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const env = options.env ?? process.env;
  const clientDir = options.clientDir ?? DEFAULT_CLIENT_DIR;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  let assets: Promise<ClientAssets | null> | null = null;
  const clientAssets = () =>
    (assets ??= loadAssets(clientDir).then((a) => a ?? ((assets = null), null)));

  return async (request) => {
    const rawPath = rawPathOf(request);
    if (unsafeRawPath(rawPath)) return json(400, { error: "bad_path" });
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/api/health") return json(200, { ok: true });
    if (pathname === "/api/ready") {
      const ready = (await clientAssets()) !== null;
      return json(ready ? 200 : 503, {
        ok: ready,
        mode: upstreamBase(env) ? "live" : "sample",
        ...(ready ? {} : { error: "client_not_built" }),
      });
    }
    const basePath = mountPrefixFor(request, env);
    if (pathname === "/api/session") {
      if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
      return json(200, buildStudioSession(url, env, basePath));
    }
    if (pathname === "/api/auth/token") return exchangeAuthCode(request, env, fetchImpl);
    if (pathname.startsWith("/api/v1/") || pathname === "/api/mcp/manifest")
      return proxy(request, pathname.slice("/api".length), url.search, env, fetchImpl);
    if (pathname.startsWith("/api/")) return json(404, { error: "not_found" });

    if (pathname.startsWith("/assets/")) {
      if (request.method !== "GET" && request.method !== "HEAD")
        return json(405, { error: "method_not_allowed" });
      return serveAsset(clientDir, pathname);
    }

    const route = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
    if (!SPA_PATHS.has(route)) return json(404, { error: "not_found" });
    if (request.method !== "GET" && request.method !== "HEAD")
      return json(405, { error: "method_not_allowed" });
    const built = await clientAssets();
    if (!built) return json(503, { error: "client_not_built" });
    const frame = frameModeFor(url, env);
    const session = buildStudioSession(url, env, basePath);
    return new Response(request.method === "HEAD" ? null : renderStudioHtml(session, built), {
      headers: {
        ...SECURITY_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": contentSecurityPolicy(frame),
        ...(frame.kind === "standalone" ? { "x-frame-options": "DENY" } : {}),
      },
    });
  };
}

async function toRequest(
  req: IncomingMessage,
  origin: string,
  signal: AbortSignal,
): Promise<Request | Response> {
  const path = req.url ?? "/";
  if (unsafeRawPath(path)) return json(400, { error: "bad_path" });
  const headers = new Headers();
  for (const [name, values] of Object.entries(req.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value);
  }
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD")
    return new Request(origin + path, { method, headers, signal });
  const limit = MAX_IMPORT_BODY_BYTES;
  if (Number(headers.get("content-length")) > limit)
    return json(413, { error: "payload_too_large" });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) return json(413, { error: "payload_too_large" });
    chunks.push(chunk);
  }
  return new Request(origin + path, {
    method,
    headers,
    signal,
    ...(size ? { body: Buffer.concat(chunks, size) } : {}),
  });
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
  const server = createServer((req, res) => {
    const host =
      req.headers.host && /^[A-Za-z0-9.:[\]-]+$/.test(req.headers.host)
        ? req.headers.host
        : "localhost";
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
    toRequest(req, `${proto}://${host}`, controller.signal)
      .then((request) => (request instanceof Response ? request : handler(request)))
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
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.listen(options.port ?? Number(env.PORT ?? 4420));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = startReviewsStudioServer();
  server.on("listening", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : "?";
    console.log(`Archway Reviews Studio listening on :${port}`);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => server.close(() => process.exit(0)));
}
