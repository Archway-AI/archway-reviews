import { parseDeployment } from "@archwayai/host-kit";
import { isIP } from "node:net";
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
import { DEFAULT_ADMIN_API_VERSION } from "../service/host-rating-adapters.ts";

function invalid(name: string): never {
  throw new Error(`Invalid or missing ${name}`);
}

// KEYRING_JSON maps rotation IDs to base64-encoded master keys.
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
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || typeof value !== "string") invalid("KEYRING_JSON");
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
  const PLACEHOLDER_SECRET = /^(?:REPLACE_WITH_|CHANGE_ME)/i;
  function required(name: string) {
    const value = env[name];
    if (!value || value.trim() !== value || /[\r\n]/.test(value)) invalid(name);
    return value;
  }
  function secret(name: string) {
    const value = required(name);
    if (Buffer.byteLength(value) < 32 || PLACEHOLDER_SECRET.test(value)) invalid(name);
    return value;
  }
  /** A provider credential: any length, but never an example placeholder. */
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
    const url = URL.parse(value);
    if (
      !url ||
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      (originOnly && url.pathname !== "/") ||
      (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    )
      invalid(name);
    return originOnly ? url.origin : value;
  }
  function cdnConfig(): CdnPurgeConfig | undefined {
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
    switch (env.MAIL_PROVIDER) {
      case undefined:
        return undefined;
      case "resend":
        return { provider: "resend" as const, apiKey: required("RESEND_API_KEY") };
      case "ses": {
        const region = required("SES_REGION");
        const accessKeyId = required("SES_ACCESS_KEY_ID");
        if (!/^[a-z0-9-]+$/.test(region)) invalid("SES_REGION");
        if (!/^[A-Za-z0-9_-]+$/.test(accessKeyId)) invalid("SES_ACCESS_KEY_ID");
        return {
          provider: "ses" as const,
          region,
          accessKeyId,
          secretAccessKey: required("SES_SECRET_ACCESS_KEY"),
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
      if (Object.keys(env).some((name) => name.startsWith("AI_") && env[name] !== undefined)) {
        invalid("AI_PROVIDER");
      }
      return undefined;
    }
    if (provider !== "anthropic" && provider !== "openai") invalid("AI_PROVIDER");
    const apiKey = required("AI_API_KEY");
    if (Buffer.byteLength(apiKey) < 8 || PLACEHOLDER_SECRET.test(apiKey)) invalid("AI_API_KEY");
    const model = required("AI_MODEL");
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
    const prefix =
      provider === "cloudflare_stream"
        ? "VIDEO_CLOUDFLARE_"
        : provider === "mux"
          ? "VIDEO_MUX_"
          : "";
    const names =
      provider === "cloudflare_stream"
        ? ["ACCOUNT_ID", "API_TOKEN", "ENDPOINT", "WEBHOOK_SECRET"]
        : ["TOKEN_ID", "TOKEN_SECRET", "ENDPOINT", "WEBHOOK_SECRET"];
    const allowed = new Set(["VIDEO_PROVIDER", ...names.map((name) => prefix + name)]);
    // Fail closed on a dangling or mistyped VIDEO_* variable, including the other provider's.
    for (const name of Object.keys(env)) {
      if (name.startsWith("VIDEO_") && env[name] !== undefined && !allowed.has(name)) {
        invalid("VIDEO_PROVIDER");
      }
    }
    if (provider === undefined) return undefined;
    if (!prefix) invalid("VIDEO_PROVIDER");
    const optional = (name: string) => (env[name] !== undefined ? required(name) : undefined);
    const webhookSecretName = prefix + "WEBHOOK_SECRET";
    const webhookSecret = optional(webhookSecretName);
    if (
      webhookSecret !== undefined &&
      (webhookSecret.length < 16 || PLACEHOLDER_SECRET.test(webhookSecret))
    ) {
      invalid(webhookSecretName);
    }
    const endpoint = optional(prefix + "ENDPOINT");
    const withSecret = webhookSecret !== undefined ? { webhookSecret } : {};
    if (provider === "cloudflare_stream") {
      return {
        provider,
        cloudflareStream: validateCloudflareStreamConfig({
          accountId: required("VIDEO_CLOUDFLARE_ACCOUNT_ID"),
          apiToken: credential("VIDEO_CLOUDFLARE_API_TOKEN"),
          ...(endpoint !== undefined ? { endpoint } : {}),
        }),
        ...withSecret,
      };
    }
    return {
      provider: "mux",
      mux: validateMuxConfig({
        tokenId: required("VIDEO_MUX_TOKEN_ID"),
        tokenSecret: credential("VIDEO_MUX_TOKEN_SECRET"),
        ...(endpoint !== undefined ? { endpoint } : {}),
      }),
      ...withSecret,
    };
  }
  function hostConfig(prefix: "SHOPIFY" | "COMMERCE") {
    const clientId = required(prefix + "_CLIENT_ID");
    const clientSecret = required(prefix + "_CLIENT_SECRET");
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
          decoded.length < 16 ||
          (decoded.toString("base64") !== raw && decoded.toString("base64url") !== raw)
        );
      })
    ) {
      invalid("RESEND_WEBHOOK_SECRET");
    }
    return secrets;
  }
  const cdnPurge = cdnConfig();
  if (cdnPurge) validateCdnPurgeConfig(cdnPurge);
  const storefrontRevalidate =
    env.STOREFRONT_REVALIDATE_URL !== undefined || env.STOREFRONT_REVALIDATE_SECRET !== undefined
      ? {
          revalidateUrl: webUrl("STOREFRONT_REVALIDATE_URL"),
          secret: secret("STOREFRONT_REVALIDATE_SECRET"),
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
  const host = env.HOST === undefined ? "0.0.0.0" : required("HOST");
  if (!isIP(host) && !/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*$/.test(host)) invalid("HOST");
  const oauth = ["OAUTH_ISSUER_URL", "OAUTH_JWKS_URL", "OAUTH_AUDIENCE"].some(
    (k) => env[k] !== undefined,
  )
    ? {
        issuer: webUrl("OAUTH_ISSUER_URL"),
        jwksUrl: webUrl("OAUTH_JWKS_URL"),
        audience: required("OAUTH_AUDIENCE"),
      }
    : undefined;
  const media = ["ENDPOINT", "BUCKET", "REGION", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"].some(
    (k) => env["MEDIA_S3_" + k] !== undefined,
  )
    ? {
        endpoint: webUrl("MEDIA_S3_ENDPOINT", true),
        bucket: required("MEDIA_S3_BUCKET"),
        region: required("MEDIA_S3_REGION"),
        accessKeyId: required("MEDIA_S3_ACCESS_KEY_ID"),
        secretAccessKey: required("MEDIA_S3_SECRET_ACCESS_KEY"),
      }
    : undefined;
  if (media && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(media.bucket)) invalid("MEDIA_S3_BUCKET");
  if (media && !/^[a-z0-9-]+$/.test(media.region)) invalid("MEDIA_S3_REGION");
  if (media && !/^[A-Za-z0-9_-]+$/.test(media.accessKeyId)) invalid("MEDIA_S3_ACCESS_KEY_ID");
  /** A switch that is off unless set to exactly `true`. Any value but `true` or `false` is refused. */
  function flag(name: string) {
    const value = env[name];
    if (value === undefined || value === "false") return false;
    return value === "true" ? true : invalid(name);
  }
  return {
    databaseUrl,
    host,
    port: number("PORT", 3000, 65535),
    appBaseUrl: webUrl("APP_BASE_URL", true),
    keyring: parseKeyring(required("KEYRING_JSON"), required("KEYRING_PRIMARY_KEY_ID")),
    checkoutSigningSecret: secret("CHECKOUT_SIGNING_SECRET"),
    senderHmacSecret: secret("SENDER_HMAC_SECRET"),
    billingTestMode: flag("SHOPIFY_BILLING_TEST_MODE"),
    requireStrictDbRole: flag("REQUIRE_STRICT_DB_ROLE"),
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
    media,
    workerIntervalMs: number("WORKER_INTERVAL_MS", 60000, 2147483647),
  };
}
export type RuntimeConfig = ReturnType<typeof parseRuntimeConfig>;
