import { validateApiBaseUrlSetting } from "../../../../extensions/shared/api-base-url.ts";

export const PEER_APP_IDS = [
  "commerce",
  "subscriptions",
  "campaigns",
  "convert",
  "connections",
] as const;
export type PeerAppId = (typeof PEER_APP_IDS)[number];

export const PEER_APP_LABELS: Readonly<Record<PeerAppId, string>> = {
  commerce: "Commerce",
  subscriptions: "Subscriptions",
  campaigns: "Campaigns",
  convert: "Convert",
  connections: "Connections",
};

export interface PeerApp {
  readonly id: PeerAppId;
  readonly label: string;
  /** A validated HTTPS single-sign-on handoff URL. */
  readonly href: string;
}

export interface StudioStore {
  readonly name: string;
  readonly domain: string;
  /** Null when the store's zone is not known. Times then use the viewer's own zone. */
  readonly timezone: string | null;
}

export type StudioMode = "sample" | "live";

/**
 * How standalone live Studio authenticates. `console` is Archway Console OIDC (or any standard OIDC
 * provider), `local` is the built-in admin password, and `none` means an edge gateway or the sample.
 */
export type StudioAuthMode = "none" | "console" | "local";

export const DEFAULT_BRAND_NAME = "Archway Reviews";

/** Public OIDC settings for Archway Console sign-in (Authorization Code + PKCE). Never a secret. */
export interface StudioOidcConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly audience: string | null;
  readonly scopes: string;
  readonly authorizeEndpoint?: string;
  readonly resource?: string;
}

/** Without `openid`: Console gives its shared menu only to a sign-in whose sole audience is Reviews. */
export const DEFAULT_OIDC_SCOPES = "profile";

/** Shown in setup guides and snippets until `REVIEWS_PUBLIC_API_URL` names the deployment's own API. */
export const PLACEHOLDER_API_ORIGIN = "https://reviews.your-store.com";

/** Live standalone sessions do not know the tenant until the authenticated setup call answers. */
export const CONNECTED_STORE_NAME = "Connected store";

/** Neutral fallback label when no OIDC name claim or configured operator name is present. */
export const DEFAULT_OPERATOR_NAME = "Member";

/**
 * Everything the browser needs to draw the Studio chrome. It is embedded in the HTML and served by
 * `/api/session`, so it must never carry a secret, token, or customer data.
 */
export interface StudioSession {
  readonly storeName: string;
  readonly storeDomain: string;
  readonly timezone: string | null;
  readonly stores: readonly StudioStore[];
  readonly peerApps: readonly PeerApp[];
  readonly consoleUrl: string | null;
  readonly mode: StudioMode;
  /** True when the Studio deployment runs with shadow mode fencing active (`REVIEWS_SHADOW_MODE=1` / `SHADOW_MODE=1`). */
  readonly shadowMode?: boolean;
  readonly embedded: boolean;
  readonly shopifyEmbedded: boolean;
  /** The public Shopify app client id App Bridge reads from `<meta name="shopify-api-key">`. */
  readonly shopifyApiKey: string | null;
  readonly operator: { readonly name: string; readonly initials: string };
  /** Validated mount prefix when proxied under a host path (for example `/modules/reviews`), or `""`. */
  readonly basePath?: string;
  /** The tenant's public storefront key, used in embed snippets. */
  readonly publicKey: string | null;
  /** Public origin of the Reviews API for storefront, checkout, and customer-account snippets. */
  readonly publicApiUrl: string | null;
  /**
   * The Reviews API address a shopper's browser calls from the widget snippets: HTTPS, or plain
   * HTTP on a loopback host for a local stack. Never a private hostname such as `http://api:3000`.
   */
  readonly widgetApiUrl: string | null;
  /** The storefront widget playground, when this browser can reach one. */
  readonly playgroundUrl: string | null;
  /** Console sign-in for standalone live Studio, or null when an edge gateway authenticates. */
  readonly oidc: StudioOidcConfig | null;
  /**
   * API origins the deployed checkout extension build pins for its `api_base_url`. Empty when the
   * build pins none and accepts any public HTTPS address, as the stock extension does.
   */
  readonly checkoutAllowedOrigins: readonly string[];
  /** The same for the Customer Account extension. Never inherits the checkout list. */
  readonly customerAccountAllowedOrigins: readonly string[];
  readonly authMode: StudioAuthMode;
  /** Local mode only: the request carried a valid signed session cookie. Always false otherwise. */
  readonly signedIn: boolean;
  /** False on self-hosted installs: no plans, no upgrade walls, every feature unlocked. */
  readonly billingEnabled: boolean;
  readonly brandName: string;
  /** Where "Contact us" links go. Null hides them. */
  readonly supportUrl: string | null;
  /** Opt-in (`STUDIO_ENABLE_ARCHWAY_INTEGRATIONS=true`): shows integrations that only exist inside Archway's own suite. */
  readonly archwayIntegrationsEnabled: boolean;
}

export const SAMPLE_STORE: StudioStore = {
  name: "Fieldwork Goods",
  domain: "fieldworkgoods.example.com",
  timezone: "America/Chicago",
};

const SHOPIFY_SHOP = /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/;
const SHOPIFY_HOST = /^[A-Za-z0-9_-]{4,256}={0,2}$/;
const DOMAIN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function isShopifyShopDomain(value: string | null | undefined): value is string {
  return typeof value === "string" && SHOPIFY_SHOP.test(value);
}

export function isShopifyHostParam(value: string | null | undefined): value is string {
  return typeof value === "string" && SHOPIFY_HOST.test(value);
}

export function isStoreDomain(value: unknown): value is string {
  return typeof value === "string" && DOMAIN.test(value);
}

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

/** An absolute HTTPS URL without credentials or fragment, or null. */
export function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\\p{Cc}]/u.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) return null;
  return url.href;
}

const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/** An HTTP or HTTPS URL on this computer (`localhost`, `127.0.0.1` or `[::1]`), or null. */
export function loopbackUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\\p{Cc}]/u.test(value)) return null;
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || !LOOPBACK_HOSTS.includes(url.hostname))
    return null;
  return url.username || url.password || url.hash ? null : url.href;
}

/** An address any browser can reach: public HTTPS, or a loopback URL on a local stack. */
export function browserReachableUrl(value: unknown): string | null {
  return safeHttpsUrl(value) ?? loopbackUrl(value);
}

/** An OIDC issuer: HTTPS, or plain HTTP on localhost for tests. No credentials, query or fragment. */
export function safeIssuerUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\\p{Cc}]/u.test(value)) return null;
  const url = URL.parse(value);
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !local)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.href.replace(/\/+$/, "");
}

const OIDC_CLIENT_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const OIDC_SCOPES = /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/;
const MOUNT_BASE_PATH = /^\/[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/i;

/** Accepts empty string or a clean slash-prefixed mount path (no trailing slash, query, or dots). */
export function parseBasePath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 128) return "";
  return MOUNT_BASE_PATH.test(trimmed) ? trimmed : "";
}

export function parseOidcConfig(raw: unknown): StudioOidcConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const issuer = safeIssuerUrl(record.issuer);
  const clientId = typeof record.clientId === "string" ? record.clientId.trim() : "";
  if (!issuer || !OIDC_CLIENT_ID.test(clientId)) return null;
  const audience = plainText(record.audience, 512);
  const scopes =
    typeof record.scopes === "string" && record.scopes.length <= 512
      ? record.scopes.trim().replace(/\s+/g, " ")
      : "";
  let authorizeEndpoint: string | undefined;
  if (
    record.authorizeEndpoint !== undefined &&
    record.authorizeEndpoint !== null &&
    record.authorizeEndpoint !== ""
  ) {
    const parsedAuthorize = safeIssuerUrl(record.authorizeEndpoint);
    if (!parsedAuthorize || new URL(parsedAuthorize).origin !== new URL(issuer).origin) return null;
    authorizeEndpoint = parsedAuthorize;
  }
  let resource: string | undefined;
  if (record.resource !== undefined && record.resource !== null && record.resource !== "") {
    const parsedResource = safeIssuerUrl(record.resource);
    if (!parsedResource) return null;
    resource = parsedResource;
  }
  return {
    issuer,
    clientId,
    audience,
    scopes: OIDC_SCOPES.test(scopes) ? scopes : DEFAULT_OIDC_SCOPES,
    ...(authorizeEndpoint ? { authorizeEndpoint } : {}),
    ...(resource ? { resource } : {}),
  };
}

/** HTTPS origins only (http://localhost allowed for development builds), at most 8. */
export function parseOriginList(raw: unknown): readonly string[] {
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,]+/).filter(Boolean)
      : [];
  const origins: string[] = [];
  for (const part of parts.slice(0, 8)) {
    if (typeof part !== "string") continue;
    const url = URL.parse(part);
    const local = url?.protocol === "http:" && url.hostname === "localhost";
    if (!url || (url.protocol !== "https:" && !local) || url.username || url.password) continue;
    if (url.origin !== part.replace(/\/+$/, "")) continue;
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  return origins;
}

function plainText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max && !/\p{Cc}/u.test(trimmed) ? trimmed : null;
}

export function initialsOf(name: string): string {
  const cleaned = name.replace(/\([^)]*\)/g, " ").trim();
  if (!cleaned) return "?";
  const parts = cleaned
    .split(/\s+/)
    .map((part) => part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
  if (parts.length >= 2) {
    const first = parts[0]?.[0] ?? "";
    const last = parts[parts.length - 1]?.[0] ?? "";
    return `${first}${last}`.toUpperCase() || "?";
  }
  if (parts.length === 1) {
    const single = parts[0] ?? "";
    if (single.includes("@")) {
      const local = single.split("@")[0] ?? "";
      const emailParts = local
        .split(/[._-]+/)
        .map((part) => part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
        .filter(Boolean);
      if (emailParts.length >= 2) {
        const first = emailParts[0]?.[0] ?? "";
        const last = emailParts[emailParts.length - 1]?.[0] ?? "";
        return `${first}${last}`.toUpperCase() || "?";
      }
      return (emailParts[0] ?? local).slice(0, 2).toUpperCase() || "?";
    }
    return single.slice(0, 2).toUpperCase() || "?";
  }
  return "?";
}

export function parseStore(raw: unknown): StudioStore | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const name = plainText(record.name, 120);
  if (!name || !isStoreDomain(record.domain)) return null;
  if (record.timezone !== null && !isTimeZone(record.timezone)) return null;
  return { name, domain: record.domain, timezone: record.timezone };
}

export function parseStoreList(raw: unknown): readonly StudioStore[] {
  return Array.isArray(raw) ? raw.map(parseStore).filter((s): s is StudioStore => s !== null) : [];
}

export function parsePeerApps(raw: unknown): readonly PeerApp[] {
  if (!Array.isArray(raw)) return [];
  const apps: PeerApp[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, href } = entry as Record<string, unknown>;
    const safe = safeHttpsUrl(href);
    if (!(PEER_APP_IDS as readonly unknown[]).includes(id) || !safe) continue;
    if (apps.some((app) => app.id === id)) continue;
    apps.push({ id: id as PeerAppId, label: PEER_APP_LABELS[id as PeerAppId], href: safe });
  }
  return apps;
}

/** Parses untrusted session JSON (boot payload or `/api/session`), falling back to sample data. */
export function parseStudioSession(raw: unknown): StudioSession {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  // A zone this browser cannot use is unknown too. It must not cost the session its store.
  const timezone = isTimeZone(record.timezone) ? record.timezone : null;
  const primary = parseStore({ name: record.storeName, domain: record.storeDomain, timezone });
  const mode: StudioMode = record.mode === "live" ? "live" : "sample";
  const shopifyApiKey = plainText(record.shopifyApiKey, 128);
  const shopifyEmbedded = record.shopifyEmbedded === true && shopifyApiKey !== null;
  // Live standalone Studio learns its tenant from the authenticated API, so the domain is unknown here.
  const unverified: StudioStore | null =
    mode === "live" && !shopifyEmbedded
      ? {
          name: plainText(record.storeName, 120) ?? CONNECTED_STORE_NAME,
          domain: "",
          timezone,
        }
      : null;
  const store = primary ?? unverified ?? SAMPLE_STORE;
  const stores = primary ? parseStoreList(record.stores) : [];
  const operatorRecord =
    typeof record.operator === "object" && record.operator !== null
      ? (record.operator as Record<string, unknown>)
      : {};
  const operatorName = plainText(operatorRecord.name, 80) ?? DEFAULT_OPERATOR_NAME;
  const checkoutAllowedOrigins = parseOriginList(record.checkoutAllowedOrigins);
  const customerAccountAllowedOrigins = parseOriginList(record.customerAccountAllowedOrigins);
  const authMode: StudioAuthMode =
    mode === "live" &&
    !shopifyEmbedded &&
    (record.authMode === "local" || record.authMode === "console")
      ? record.authMode
      : "none";
  return {
    storeName: store.name,
    storeDomain: store.domain,
    timezone: store.timezone,
    stores: stores.length > 0 ? stores : [store],
    peerApps: parsePeerApps(record.peerApps),
    consoleUrl: safeHttpsUrl(record.consoleUrl),
    mode,
    shadowMode: record.shadowMode === true,
    embedded: record.embedded === true || shopifyEmbedded,
    shopifyEmbedded,
    shopifyApiKey: shopifyEmbedded ? shopifyApiKey : null,
    basePath: parseBasePath(record.basePath),
    operator: { name: operatorName, initials: initialsOf(operatorName) },
    publicKey: plainText(record.publicKey, 128),
    publicApiUrl: safeHttpsUrl(record.publicApiUrl),
    widgetApiUrl: browserReachableUrl(record.widgetApiUrl),
    playgroundUrl: browserReachableUrl(record.playgroundUrl),
    oidc: mode === "live" && !shopifyEmbedded ? parseOidcConfig(record.oidc) : null,
    checkoutAllowedOrigins,
    customerAccountAllowedOrigins,
    authMode,
    signedIn: authMode === "local" && record.signedIn === true,
    billingEnabled: record.billingEnabled !== false,
    brandName: plainText(record.brandName, 80) ?? DEFAULT_BRAND_NAME,
    supportUrl: safeSupportUrl(record.supportUrl),
    archwayIntegrationsEnabled: record.archwayIntegrationsEnabled === true,
  };
}

/** An HTTPS URL or a `mailto:` address, or null. */
export function safeSupportUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (/^mailto:[^\s@<>"]+@[^\s@<>"]+$/i.test(value) && value.length <= 320) return value;
  return safeHttpsUrl(value);
}

/**
 * Checks a URL the way the extension checks its `api_base_url` setting: against the pinned
 * origins, or any public HTTPS address when the build pins none.
 */
export function checkExtensionApiUrl(url: string, allowedOrigins: readonly string[]) {
  return validateApiBaseUrlSetting(url, allowedOrigins.length > 0 ? allowedOrigins : undefined);
}

/**
 * The API base URL a setup guide may recommend: the public API URL, else the first allowed origin,
 * and only when the extension's own validator accepts it. `value` is null when nothing qualifies.
 */
export function extensionApiBase(
  publicApiUrl: string | null,
  allowedOrigins: readonly string[],
  { fallback = true }: { readonly fallback?: boolean } = {},
): { readonly value: string | null; readonly unsupportedOrigin: string | null } {
  const accepted = (url: string) => {
    const result = checkExtensionApiUrl(url, allowedOrigins);
    return result.ok ? result.baseUrl : null;
  };
  const own = publicApiUrl ? accepted(publicApiUrl) : null;
  if (own) return { value: own, unsupportedOrigin: null };
  const value = fallback
    ? (allowedOrigins.map(accepted).find((url) => url !== null) ?? null)
    : null;
  const unsupportedOrigin = publicApiUrl ? (URL.parse(publicApiUrl)?.origin ?? publicApiUrl) : null;
  return { value, unsupportedOrigin };
}

export function sampleStudioSession(overrides: Partial<StudioSession> = {}): StudioSession {
  return {
    ...parseStudioSession({}),
    publicKey: "pk_sample_fieldwork",
    publicApiUrl: "https://reviews.fieldworkgoods.example.com",
    widgetApiUrl: "https://reviews.fieldworkgoods.example.com",
    ...overrides,
  };
}
