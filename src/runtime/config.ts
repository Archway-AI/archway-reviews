import { parseDeployment } from "@archwayai/host-kit";
import { isIP } from "node:net";
import {
  assertUnambiguousAdminAuthMode,
  decodeCanonicalBase64Secret,
  parseConsoleStoreBindingsJson,
  validateConsoleOidcConfig,
  type ConsoleStoreBinding,
} from "../api/console-auth.ts";
import { derivedKeyring, MIN_MASTER_BYTES } from "../domain/keyring.ts";
import { isUuid } from "../domain/uuid.ts";
import {
  validateCloudflareStreamConfig,
  validateMuxConfig,
  type CloudflareStreamConfig,
  type MuxConfig,
} from "../domain/video-processing.ts";
import type { AiProviderConfig, AiProviderName } from "../service/ai-providers.ts";
import { validateCdnPurgeConfig, type CdnPurgeConfig } from "../service/cdn-purge.ts";
import { DEFAULT_ADMIN_API_VERSION, parseWebEndpoint } from "../service/host-rating-adapters.ts";

const MAX_PROXY_HOPS = 10;
const STANDALONE_ADMIN_AUTH_ENV_KEYS = [
  "ADMIN_HMAC_SECRET",
  "OAUTH_ISSUER_URL",
  "OAUTH_JWKS_URL",
  "OAUTH_AUDIENCE",
];
const LOOPBACK_DB_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];
const TLS_SSL_MODES = ["require", "verify-ca", "verify-full"];
const PLACEHOLDER_SECRET = /^(?:REPLACE_WITH_|CHANGE_ME)/i;
const MAIL_ENV_KEYS = {
  resend: ["RESEND_API_KEY", "RESEND_WEBHOOK_SECRET"],
  ses: [
    "SES_REGION",
    "SES_ACCESS_KEY_ID",
    "SES_SECRET_ACCESS_KEY",
    "SES_ENDPOINT",
    "SES_CONFIGURATION_SET",
    "SES_WEBHOOK_SECRET",
  ],
} as const;
const CDN_ENV_KEYS = {
  cloudflare: ["CDN_CLOUDFLARE_ZONE_ID", "CDN_CLOUDFLARE_API_TOKEN", "CDN_CLOUDFLARE_ENDPOINT"],
  fastly: ["CDN_FASTLY_SERVICE_ID", "CDN_FASTLY_API_KEY", "CDN_FASTLY_ENDPOINT"],
} as const;
const AI_ENV_KEYS = ["AI_API_KEY", "AI_MODEL", "AI_BASE_URL", "AI_TIMEOUT_MS"] as const;
const VIDEO_ENV_KEYS = {
  cloudflare_stream: [
    "VIDEO_CLOUDFLARE_ACCOUNT_ID",
    "VIDEO_CLOUDFLARE_API_TOKEN",
    "VIDEO_CLOUDFLARE_ENDPOINT",
    "VIDEO_CLOUDFLARE_WEBHOOK_SECRET",
  ],
  mux: [
    "VIDEO_MUX_TOKEN_ID",
    "VIDEO_MUX_TOKEN_SECRET",
    "VIDEO_MUX_ENDPOINT",
    "VIDEO_MUX_WEBHOOK_SECRET",
  ],
} as const;

function invalid(name: string): never {
  throw new Error(`Invalid or missing ${name}`);
}

export function resolveClientIp(
  remoteAddress: string | undefined,
  xForwardedFor: string | null | undefined,
  trustProxyHops = 0,
): string {
  if (!remoteAddress || !isIP(remoteAddress)) return "unknown";
  if (
    !xForwardedFor ||
    !Number.isInteger(trustProxyHops) ||
    trustProxyHops < 1 ||
    trustProxyHops > MAX_PROXY_HOPS
  )
    return remoteAddress;
  const addresses = xForwardedFor
    .split(",")
    .slice(-trustProxyHops)
    .map((ip) => ip.trim());
  if (addresses.length !== trustProxyHops || addresses.some((ip) => !isIP(ip)))
    return remoteAddress;
  return addresses[0] ?? remoteAddress;
}

function parseKeyring(json: string, primary: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    invalid("KEYRING_JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid("KEYRING_JSON");
  const masters: Record<string, Uint8Array> = Object.create(null);
  for (const [id, value] of Object.entries(parsed)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || typeof value !== "string" || PLACEHOLDER_SECRET.test(value))
      invalid("KEYRING_JSON");
    const bytes = Buffer.from(value, "base64");
    if (
      bytes.length < MIN_MASTER_BYTES ||
      (bytes.toString("base64") !== value && bytes.toString("base64url") !== value)
    )
      invalid("KEYRING_JSON");
    masters[id] = bytes;
  }
  if (!Object.hasOwn(masters, primary)) invalid("KEYRING_PRIMARY_KEY_ID");
  return derivedKeyring(masters, primary);
}

export function parseRuntimeConfig(env: NodeJS.ProcessEnv) {
  const production = env.NODE_ENV === "production";
  function required(name: string) {
    const value = env[name];
    if (!value || value.trim() !== value || /[\r\n]/.test(value)) invalid(name);
    return value;
  }
  function secret(name: string) {
    const value = credential(name);
    if (Buffer.byteLength(value) < 32) invalid(name);
    return value;
  }
  function credential(name: string) {
    const value = required(name);
    if (PLACEHOLDER_SECRET.test(value)) invalid(name);
    return value;
  }
  function number(name: string, fallback: number, max: number, min = 1) {
    if (env[name] === undefined) return fallback;
    const value = required(name);
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) invalid(name);
    return Number(value);
  }
  function webUrl(name: string, originOnly = false) {
    const value = required(name);
    const url = parseWebEndpoint(value, name === "STOREFRONT_REVALIDATE_URL");
    if (
      !url ||
      url.search ||
      (originOnly && url.pathname !== "/") ||
      (production && url.protocol !== "https:")
    )
      invalid(name);
    return originOnly ? url.origin : value;
  }
  function checkProviderKeys(name: string, keys: Record<string, readonly string[]>) {
    for (const [owner, settings] of Object.entries(keys)) {
      if (owner === env[name]) continue;
      const unexpected = settings.find((key) => env[key] !== undefined);
      if (unexpected) invalid(`${name} (unexpected ${unexpected})`);
    }
  }
  function cdnConfig(): CdnPurgeConfig | undefined {
    checkProviderKeys("CDN_PURGE_PROVIDER", CDN_ENV_KEYS);
    switch (env.CDN_PURGE_PROVIDER) {
      case undefined:
        return undefined;
      case "cloudflare":
        return {
          provider: "cloudflare",
          zoneId: credential("CDN_CLOUDFLARE_ZONE_ID"),
          apiToken: credential("CDN_CLOUDFLARE_API_TOKEN"),
          ...(env.CDN_CLOUDFLARE_ENDPOINT !== undefined
            ? { endpoint: webUrl("CDN_CLOUDFLARE_ENDPOINT") }
            : {}),
        };
      case "fastly":
        return {
          provider: "fastly",
          serviceId: credential("CDN_FASTLY_SERVICE_ID"),
          apiKey: credential("CDN_FASTLY_API_KEY"),
          ...(env.CDN_FASTLY_ENDPOINT !== undefined
            ? { endpoint: webUrl("CDN_FASTLY_ENDPOINT") }
            : {}),
        };
      default:
        invalid("CDN_PURGE_PROVIDER");
    }
  }
  function mailConfig() {
    checkProviderKeys("MAIL_PROVIDER", MAIL_ENV_KEYS);
    switch (env.MAIL_PROVIDER) {
      case undefined:
        return undefined;
      case "resend":
        return { provider: "resend" as const, apiKey: credential("RESEND_API_KEY") };
      case "ses": {
        const region = required("SES_REGION");
        const accessKeyId = credential("SES_ACCESS_KEY_ID");
        if (!/^[a-z0-9-]+$/.test(region)) invalid("SES_REGION");
        if (!/^[A-Za-z0-9_-]+$/.test(accessKeyId)) invalid("SES_ACCESS_KEY_ID");
        return {
          provider: "ses" as const,
          region,
          accessKeyId,
          secretAccessKey: credential("SES_SECRET_ACCESS_KEY"),
          ...(env.SES_CONFIGURATION_SET !== undefined
            ? { configurationSetName: required("SES_CONFIGURATION_SET") }
            : {}),
          ...(env.SES_ENDPOINT !== undefined ? { endpoint: webUrl("SES_ENDPOINT", true) } : {}),
        };
      }
      default:
        invalid("MAIL_PROVIDER");
    }
  }
  function aiConfig(): (AiProviderConfig & { readonly provider: AiProviderName }) | undefined {
    const provider = env.AI_PROVIDER;
    if (provider === undefined) {
      if (AI_ENV_KEYS.some((name) => env[name] !== undefined)) invalid("AI_PROVIDER");
      return undefined;
    }
    if (provider !== "anthropic" && provider !== "openai") invalid("AI_PROVIDER");
    const apiKey = credential("AI_API_KEY");
    if (Buffer.byteLength(apiKey) < 8) invalid("AI_API_KEY");
    const model = credential("AI_MODEL");
    if (!/^[\w.:/@-]{1,128}$/.test(model)) invalid("AI_MODEL");
    return {
      provider,
      apiKey,
      model,
      timeoutMs: number("AI_TIMEOUT_MS", 20_000, 120_000, 1000),
      ...(env.AI_BASE_URL !== undefined ? { baseUrl: webUrl("AI_BASE_URL") } : {}),
    };
  }
  function videoConfig():
    | {
        readonly provider: "cloudflare_stream";
        readonly cloudflareStream: CloudflareStreamConfig;
        readonly webhookSecret?: string;
      }
    | { readonly provider: "mux"; readonly mux: MuxConfig; readonly webhookSecret?: string }
    | undefined {
    const provider = env.VIDEO_PROVIDER;
    if (provider !== undefined && provider !== "cloudflare_stream" && provider !== "mux") {
      invalid("VIDEO_PROVIDER");
    }
    checkProviderKeys("VIDEO_PROVIDER", VIDEO_ENV_KEYS);
    if (provider === undefined) return undefined;
    const prefix = provider === "cloudflare_stream" ? "VIDEO_CLOUDFLARE_" : "VIDEO_MUX_";
    const optional = (name: string) => (env[name] !== undefined ? required(name) : undefined);
    const webhookSecretName = prefix + "WEBHOOK_SECRET";
    const webhookSecret = optional(webhookSecretName);
    if (
      webhookSecret !== undefined &&
      (webhookSecret.length < 16 || PLACEHOLDER_SECRET.test(webhookSecret))
    ) {
      invalid(webhookSecretName);
    }
    const endpointName = prefix + "ENDPOINT";
    const endpoint = env[endpointName] !== undefined ? webUrl(endpointName) : undefined;
    const withSecret = webhookSecret !== undefined ? { webhookSecret } : {};
    if (provider === "cloudflare_stream") {
      return {
        provider,
        cloudflareStream: validateCloudflareStreamConfig({
          accountId: credential("VIDEO_CLOUDFLARE_ACCOUNT_ID"),
          apiToken: credential("VIDEO_CLOUDFLARE_API_TOKEN"),
          ...(endpoint !== undefined ? { endpoint } : {}),
        }),
        ...withSecret,
      };
    }
    return {
      provider: "mux",
      mux: validateMuxConfig({
        tokenId: credential("VIDEO_MUX_TOKEN_ID"),
        tokenSecret: credential("VIDEO_MUX_TOKEN_SECRET"),
        ...(endpoint !== undefined ? { endpoint } : {}),
      }),
      ...withSecret,
    };
  }
  function hostConfig(prefix: "SHOPIFY" | "COMMERCE") {
    const clientId = credential(prefix + "_CLIENT_ID");
    const clientSecret = credential(prefix + "_CLIENT_SECRET");
    const name = prefix + "_SCOPES";
    const scopes =
      env[name] === undefined
        ? [
            "read_orders",
            "read_customers",
            "read_fulfillments",
            "write_products",
            "write_discounts",
          ]
        : required(name)
            .split(",")
            .map((scope) => scope.trim());
    if (scopes.some((scope) => !scope)) invalid(name);
    return { clientId, clientSecret, scopes };
  }
  function resendWebhookSecrets() {
    if (env.RESEND_WEBHOOK_SECRET === undefined) return undefined;
    const secrets = required("RESEND_WEBHOOK_SECRET")
      .split(",")
      .map((item) => item.trim());
    if (
      secrets.length === 0 ||
      secrets.some((item) => {
        if (!item) return true;
        const raw = item.startsWith("whsec_") ? item.slice(6).trim() : item;
        const decoded = Buffer.from(raw, "base64");
        return (
          PLACEHOLDER_SECRET.test(raw) ||
          decoded.length < 16 ||
          (decoded.toString("base64") !== raw && decoded.toString("base64url") !== raw)
        );
      })
    ) {
      invalid("RESEND_WEBHOOK_SECRET");
    }
    return secrets;
  }
  function parseAdminAuthConfig() {
    const mode = assertUnambiguousAdminAuthMode(env, STANDALONE_ADMIN_AUTH_ENV_KEYS);
    let consoleOidc: ReturnType<typeof validateConsoleOidcConfig> | undefined;
    if (mode === "off") {
      const stray = Object.keys(env).find(
        (key) =>
          key.startsWith("CONSOLE_OIDC_") &&
          key !== "CONSOLE_OIDC_ENABLED" &&
          env[key] !== undefined,
      );
      if (stray) invalid(`${stray} (CONSOLE_OIDC_ENABLED is not true)`);
    } else {
      consoleOidc = validateConsoleOidcConfig(env, {
        allowLoopbackHttp: !production && env.CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP === "true",
        storeScope: "required",
        allowedActorKinds: ["person"],
        allowedRoles: ["owner", "admin", "member"],
        roleMap: { owner: "lead", admin: "lead", member: "moderator" },
      });
    }
    const consoleS2s = consoleS2sConfig(consoleOidc?.bindings);
    const oauth = ["OAUTH_ISSUER_URL", "OAUTH_JWKS_URL", "OAUTH_AUDIENCE"].some(
      (k) => env[k] !== undefined,
    )
      ? {
          issuer: webUrl("OAUTH_ISSUER_URL"),
          jwksUrl: webUrl("OAUTH_JWKS_URL"),
          audience: required("OAUTH_AUDIENCE"),
        }
      : undefined;
    return { consoleOidc, consoleS2s, oauth };
  }
  function consoleS2sConfig(oidcBindings: readonly ConsoleStoreBinding[] | undefined) {
    if (env.CONSOLE_S2S_SECRET === undefined) {
      if (env.CONSOLE_S2S_STORE_BINDINGS_JSON !== undefined)
        invalid("CONSOLE_S2S_STORE_BINDINGS_JSON (CONSOLE_S2S_SECRET is not set)");
      return undefined;
    }
    const s2sSecret = decodeCanonicalBase64Secret(credential("CONSOLE_S2S_SECRET"));
    if (!s2sSecret) invalid("CONSOLE_S2S_SECRET");
    let bindings = oidcBindings;
    if (env.CONSOLE_S2S_STORE_BINDINGS_JSON !== undefined) {
      try {
        bindings = parseConsoleStoreBindingsJson(env.CONSOLE_S2S_STORE_BINDINGS_JSON);
      } catch {
        invalid("CONSOLE_S2S_STORE_BINDINGS_JSON");
      }
    }
    if (!bindings && production)
      invalid(
        "CONSOLE_S2S_STORE_BINDINGS_JSON (or CONSOLE_OIDC_STORE_BINDINGS_JSON) in production",
      );
    return { secret: s2sSecret, ...(bindings ? { bindings } : {}) };
  }
  const cdnPurge = cdnConfig();
  if (cdnPurge) validateCdnPurgeConfig(cdnPurge);
  const storefrontRevalidate =
    env.STOREFRONT_REVALIDATE_URL !== undefined || env.STOREFRONT_REVALIDATE_SECRET !== undefined
      ? {
          revalidateUrl: webUrl("STOREFRONT_REVALIDATE_URL"),
          secret: secret("STOREFRONT_REVALIDATE_SECRET"),
          allowPrivateEndpoint: true,
        }
      : undefined;
  const shopifyApiVersion = env.SHOPIFY_API_VERSION ?? DEFAULT_ADMIN_API_VERSION;
  if (!/^\d{4}-\d{2}$/.test(shopifyApiVersion)) invalid("SHOPIFY_API_VERSION");
  const mail = mailConfig();
  const ai = aiConfig();
  const video = videoConfig();
  const resendWebhookSecretsList = resendWebhookSecrets();
  const shopify =
    env.SHOPIFY_CLIENT_ID !== undefined || env.SHOPIFY_CLIENT_SECRET !== undefined
      ? hostConfig("SHOPIFY")
      : undefined;
  const commerce = [
    "COMMERCE_CLIENT_ID",
    "COMMERCE_CLIENT_SECRET",
    "COMMERCE_API_ORIGIN",
    "COMMERCE_ORG_ID",
  ].some((name) => env[name] !== undefined)
    ? {
        ...hostConfig("COMMERCE"),
        apiOrigin: webUrl("COMMERCE_API_ORIGIN", true),
        ...(env.COMMERCE_ORG_ID !== undefined ? { orgId: required("COMMERCE_ORG_ID") } : {}),
      }
    : undefined;
  if (commerce && !parseDeployment("commerce", new URL(commerce.apiOrigin).host).ok)
    invalid("COMMERCE_API_ORIGIN");
  if (commerce?.orgId !== undefined && !isUuid(commerce.orgId)) invalid("COMMERCE_ORG_ID");
  const databaseUrl = required("DATABASE_URL");
  const db = URL.parse(databaseUrl);
  if (!db?.hostname || !["postgresql:", "postgres:"].includes(db.protocol)) invalid("DATABASE_URL");
  let dbParts: string[];
  try {
    dbParts = [decodeURIComponent(db.hostname), decodeURIComponent(db.password)];
  } catch {
    invalid("DATABASE_URL");
  }
  dbParts.push(...db.searchParams.getAll("host"), ...db.searchParams.getAll("password"));
  if (dbParts.some((part) => PLACEHOLDER_SECRET.test(part))) invalid("DATABASE_URL");
  const localDb = [decodeURIComponent(db.hostname), ...db.searchParams.getAll("host")].every(
    (dbHost) => dbHost.startsWith("/") || LOOPBACK_DB_HOSTS.includes(dbHost.toLowerCase()),
  );
  const sslModes = db.searchParams.getAll("sslmode");
  if (
    production &&
    !localDb &&
    (sslModes.length === 0 || sslModes.some((mode) => !TLS_SSL_MODES.includes(mode)))
  )
    invalid("DATABASE_URL (sslmode)");
  const host = env.HOST === undefined ? "0.0.0.0" : required("HOST");
  if (!isIP(host) && !/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*$/.test(host)) invalid("HOST");
  const { consoleOidc, consoleS2s, oauth } = parseAdminAuthConfig();
  const media = ["ENDPOINT", "BUCKET", "REGION", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"].some(
    (k) => env["MEDIA_S3_" + k] !== undefined,
  )
    ? {
        endpoint: webUrl("MEDIA_S3_ENDPOINT", true),
        bucket: required("MEDIA_S3_BUCKET"),
        region: required("MEDIA_S3_REGION"),
        accessKeyId: credential("MEDIA_S3_ACCESS_KEY_ID"),
        secretAccessKey: credential("MEDIA_S3_SECRET_ACCESS_KEY"),
      }
    : undefined;
  if (media && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(media.bucket)) invalid("MEDIA_S3_BUCKET");
  if (media && !/^[a-z0-9-]+$/.test(media.region)) invalid("MEDIA_S3_REGION");
  if (media && !/^[A-Za-z0-9_-]+$/.test(media.accessKeyId)) invalid("MEDIA_S3_ACCESS_KEY_ID");
  function flag(name: string, fallback = false) {
    const value = env[name];
    if (value === undefined) return fallback;
    if (value === "false") return false;
    return value === "true" ? true : invalid(name);
  }
  if (!flag("ALLOW_IN_MEMORY_MEDIA") && !media && production)
    invalid("MEDIA_S3_* (or ALLOW_IN_MEMORY_MEDIA=true)");
  const httpWorkers = number("HTTP_WORKERS", 1, 32);
  if (consoleS2s && httpWorkers > 1) invalid("CONSOLE_S2S_SECRET (requires HTTP_WORKERS=1)");
  const aiGenerationRateLimitPerMinute = number(
    "AI_GENERATION_RATE_LIMIT_PER_MINUTE",
    30,
    10_000,
    0,
  );
  return {
    databaseUrl,
    databasePoolMax: number("DATABASE_POOL_MAX", 20, 100),
    host,
    port: number("PORT", 3000, 65535),
    appBaseUrl: webUrl("APP_BASE_URL", true),
    keyring: parseKeyring(required("KEYRING_JSON"), required("KEYRING_PRIMARY_KEY_ID")),
    checkoutSigningSecret: secret("CHECKOUT_SIGNING_SECRET"),
    senderHmacSecret: secret("SENDER_HMAC_SECRET"),
    billingTestMode: flag("SHOPIFY_BILLING_TEST_MODE"),
    requireStrictDbRole: flag("REQUIRE_STRICT_DB_ROLE", env.NODE_ENV === "production"),
    trustProxyHops: number("TRUST_PROXY_HOPS", 0, MAX_PROXY_HOPS, 0),
    mediaCacheMaxAgeSec: number("MEDIA_CACHE_MAX_AGE_SEC", 300, 3600, 0),
    shopifyApiVersion,
    ...(cdnPurge ? { cdnPurge } : {}),
    ...(storefrontRevalidate ? { storefrontRevalidate } : {}),
    ...(mail ? { mail } : {}),
    ...(ai ? { ai } : {}),
    ...(video ? { video } : {}),
    ...(resendWebhookSecretsList ? { resendWebhookSecrets: resendWebhookSecretsList } : {}),
    ...(env.SES_WEBHOOK_SECRET !== undefined
      ? { sesWebhookSecret: secret("SES_WEBHOOK_SECRET") }
      : {}),
    ...(shopify ? { shopify } : {}),
    ...(commerce ? { commerce } : {}),
    ...(env.ADMIN_HMAC_SECRET !== undefined
      ? { adminHmacSecret: secret("ADMIN_HMAC_SECRET") }
      : {}),
    ...(oauth ? { oauth } : {}),
    ...(consoleOidc ? { consoleOidc } : {}),
    ...(consoleS2s ? { consoleS2s } : {}),
    media,
    workerIntervalMs: number("WORKER_INTERVAL_MS", 60000, 2147483647),
    backgroundWorker: !flag("REVIEWS_DISABLE_BACKGROUND_WORKER"),
    httpWorkers,
    publicReadRateLimitPerMinute: number("PUBLIC_READ_RATE_LIMIT_PER_MINUTE", 600, 100_000, 0),
    adminRateLimitPerMinute: number("ADMIN_RATE_LIMIT_PER_MINUTE", 600, 100_000, 0),
    aiGenerationRateLimitPerMinute,
    aiGenerationTenantRateLimitPerMinute: number(
      "AI_GENERATION_TENANT_RATE_LIMIT_PER_MINUTE",
      aiGenerationRateLimitPerMinute,
      100_000,
      0,
    ),
  };
}
export type RuntimeConfig = ReturnType<typeof parseRuntimeConfig>;
