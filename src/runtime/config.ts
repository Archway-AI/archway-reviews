import { parseDeployment, parseShopDomain, type ShopDomain } from "@archwayai/host-kit";
import { isIP } from "node:net";
import {
  assertUnambiguousAdminAuthMode,
  decodeCanonicalBase64Secret,
  parseConsoleStoreBindingsJson,
  validateConsoleOidcConfig,
  type ConsoleStoreBinding,
} from "../api/console-auth.ts";
import { parseShopifyUserId } from "../domain/shopify-user-id.ts";
import { derivedKeyring, MIN_MASTER_BYTES } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import {
  validateCloudflareStreamConfig,
  validateMuxConfig,
  type CloudflareStreamConfig,
  type MuxConfig,
} from "../domain/video-processing.ts";
import type { AiProviderConfig, AiProviderName } from "../service/ai-providers.ts";
import { validateCdnPurgeConfig, type CdnPurgeConfig } from "../service/cdn-purge.ts";
import { DEFAULT_ADMIN_API_VERSION, parseWebEndpoint } from "../service/host-rating-adapters.ts";
import type { SmtpSecurity } from "../service/mail-providers.ts";
import { parseShadowSinkUrl } from "../service/shadow-fence.ts";
import type { SmsRuntimeConfig } from "../service/sms-providers.ts";

const MAX_PROXY_HOPS = 10;
const STANDALONE_ADMIN_AUTH_ENV_KEYS = [
  "ADMIN_HMAC_SECRET",
  "OAUTH_ISSUER_URL",
  "OAUTH_JWKS_URL",
  "OAUTH_AUDIENCE",
];
const LOOPBACK_DB_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];
/** A single-label name such as `postgres`: a Docker Compose service, never a public host. */
const INTERNAL_DB_HOST = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/i;
const DOMAIN_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL_ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([^@\s]+)$/;
/**
 * `shopify` (default): Shopify bills each tenant and the plan gates paid capabilities.
 * `disabled`: self-hosted. No billing provider runs and every tenant gets `FULL_ENTITLEMENTS`
 * (every capability on, no monthly order limit, every syndication channel). FTC 16 CFR 465
 * guarantees do not depend on the mode: review collection and display are never gated by plan.
 */
export const BILLING_MODES = ["shopify", "disabled"] as const;
export type BillingMode = (typeof BILLING_MODES)[number];
const TLS_SSL_MODES = ["require", "verify-ca", "verify-full"];
const PLACEHOLDER_SECRET = /^(?:REPLACE_WITH_|CHANGE_ME)/i;
const WORKSPACE_BINDINGS_ENV_KEY = "EMAIL_OPT_OUT_WORKSPACE_BINDINGS_JSON";
const MAIL_ENV_KEYS = {
  campaigns: ["CAMPAIGNS_BASE_URL", "CAMPAIGNS_ADMIN_KEY"],
  klaviyo_event: ["KLAVIYO_API_KEY", "KLAVIYO_API_BASE_URL"],
  postmark: ["POSTMARK_SERVER_TOKEN"],
  resend: ["RESEND_API_KEY", "RESEND_WEBHOOK_SECRET"],
  ses: [
    "SES_REGION",
    "SES_ACCESS_KEY_ID",
    "SES_SECRET_ACCESS_KEY",
    "SES_ENDPOINT",
    "SES_CONFIGURATION_SET",
    "SES_WEBHOOK_SECRET",
  ],
  smtp: [
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASS",
    "SMTP_SECURE",
    "SMTP_REQUIRE_TLS",
    "SMTP_ALLOW_PRIVATE_HOST",
  ],
} as const;
const TWILIO_SENDER_BINDINGS_ENV_KEY = "TWILIO_SENDER_BINDINGS_JSON";
const SMS_ENV_KEYS = {
  twilio: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", TWILIO_SENDER_BINDINGS_ENV_KEY],
} as const;
const E164 = /^\+[1-9]\d{6,14}$/;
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

function distinct(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function invalid(name: string): never {
  throw new Error(`Invalid or missing ${name}`);
}

function ipv6Groups(address: string): number[] | undefined {
  let text = address.split("%")[0] ?? "";
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const zeros = Array<string>(halves.length === 2 ? missing : 0).fill("0");
  const values = [...head, ...zeros, ...rest].map((group) => Number.parseInt(group, 16));
  return values.length === 8 && values.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)
    ? values
    : undefined;
}

/**
 * The key a client's rate budget is counted under. An IPv4-mapped IPv6 address is its IPv4
 * address. Any other IPv6 address except loopback is its lowercase `/64` prefix, because one
 * host owns a whole `/64` and could otherwise rotate addresses to dodge a limit.
 */
function canonicalClientIp(address: string): string {
  if (isIP(address) !== 6) return address;
  const groups = ipv6Groups(address);
  if (!groups) return address;
  const upper = groups.slice(0, 5);
  if (upper.every((n) => n === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  if (groups.slice(0, 7).every((n) => n === 0) && groups[7] === 1) return "::1";
  return `${groups
    .slice(0, 4)
    .map((n) => n.toString(16))
    .join(":")}::/64`;
}

export function resolveClientIp(
  remoteAddress: string | undefined,
  xForwardedFor: string | null | undefined,
  trustProxyHops = 0,
): string {
  if (!remoteAddress || !isIP(remoteAddress)) return "unknown";
  const peer = canonicalClientIp(remoteAddress);
  if (
    !xForwardedFor ||
    !Number.isInteger(trustProxyHops) ||
    trustProxyHops < 1 ||
    trustProxyHops > MAX_PROXY_HOPS
  )
    return peer;
  const addresses = xForwardedFor
    .split(",")
    .slice(-trustProxyHops)
    .map((ip) => ip.trim());
  if (addresses.length !== trustProxyHops || addresses.some((ip) => !isIP(ip))) return peer;
  return canonicalClientIp(addresses[0] ?? remoteAddress);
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

function parseWorkspaceBindings(json: string): {
  tenantIdsByWorkspace: ReadonlyMap<string, string>;
  workspaceIdsByTenant: ReadonlyMap<string, string>;
} {
  const name = WORKSPACE_BINDINGS_ENV_KEY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    invalid(name);
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed)
      ? Object.entries(parsed).map(([workspaceId, tenantId]) => ({ workspaceId, tenantId }))
      : invalid(name);
  const tenantIdsByWorkspace = new Map<string, string>();
  const workspaceIdsByTenant = new Map<string, string>();
  for (const entry of entries) {
    if (!isRecord(entry) || Object.keys(entry).length !== 2) invalid(name);
    const { workspaceId, tenantId } = entry;
    if (
      typeof workspaceId !== "string" ||
      !isUuid(workspaceId) ||
      typeof tenantId !== "string" ||
      !isUuid(tenantId)
    ) {
      invalid(name);
    }
    const workspace = canonicalUuid(workspaceId);
    const tenant = canonicalUuid(tenantId);
    if (tenantIdsByWorkspace.has(workspace) || workspaceIdsByTenant.has(tenant)) invalid(name);
    tenantIdsByWorkspace.set(workspace, tenant);
    workspaceIdsByTenant.set(tenant, workspace);
  }
  return { tenantIdsByWorkspace, workspaceIdsByTenant };
}

/**
 * Tenant UUID to the E.164 numbers that tenant may send from on the shared Twilio account. Every
 * tenant has at least one number, and no number belongs to two tenants.
 */
function parseTwilioSenderBindings(json: string): ReadonlyMap<string, ReadonlySet<string>> {
  const name = TWILIO_SENDER_BINDINGS_ENV_KEY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    invalid(name);
  }
  if (!isRecord(parsed) || Object.keys(parsed).length === 0) invalid(name);
  const bindings = new Map<string, ReadonlySet<string>>();
  const owners = new Set<string>();
  for (const [tenantId, numbers] of Object.entries(parsed)) {
    if (!isUuid(tenantId) || !Array.isArray(numbers) || numbers.length === 0) invalid(name);
    const tenant = canonicalUuid(tenantId);
    if (bindings.has(tenant)) invalid(name);
    const own = new Set<string>();
    for (const number of numbers) {
      if (typeof number !== "string" || !E164.test(number) || owners.has(number)) invalid(name);
      owners.add(number);
      own.add(number);
    }
    bindings.set(tenant, own);
  }
  return bindings;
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
  function flag(name: string, fallback = false) {
    const value = env[name];
    if (value === undefined) return fallback;
    if (value === "false") return false;
    return value === "true" ? true : invalid(name);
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
  function appRedirectUrl(): string | undefined {
    const name = "SHOPIFY_APP_REDIRECT_URL";
    if (env[name] === undefined) return undefined;
    const value = required(name);
    const url = URL.parse(value);
    if (
      !url ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      value.includes("?") ||
      value.includes("#")
    )
      invalid(name);
    return url.href;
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
  function shadowBool(name: string): boolean {
    const raw = env[name];
    if (raw === undefined) return false;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "1" || normalized === "true") return true;
    if (normalized === "0" || normalized === "false") return false;
    invalid(name);
  }
  const shadowMode = shadowBool("REVIEWS_SHADOW_MODE");
  const shadowSinkUrl =
    env.REVIEWS_SHADOW_SINK_URL !== undefined
      ? (parseShadowSinkUrl(required("REVIEWS_SHADOW_SINK_URL")) ??
        invalid("REVIEWS_SHADOW_SINK_URL"))
      : undefined;
  function mailConfig() {
    checkProviderKeys("MAIL_PROVIDER", MAIL_ENV_KEYS);
    switch (env.MAIL_PROVIDER) {
      case undefined:
        return undefined;
      case "shadow_sink":
        return {
          provider: "shadow_sink" as const,
          ...(shadowSinkUrl !== undefined ? { sinkUrl: shadowSinkUrl } : {}),
        };
      case "resend":
        return { provider: "resend" as const, apiKey: credential("RESEND_API_KEY") };
      case "klaviyo_event":
        // Each tenant's own Klaviyo connector key comes first; this key serves tenants without one.
        return {
          provider: "klaviyo_event" as const,
          ...(env.KLAVIYO_API_KEY !== undefined ? { apiKey: credential("KLAVIYO_API_KEY") } : {}),
          ...(env.KLAVIYO_API_BASE_URL !== undefined
            ? { baseUrl: webUrl("KLAVIYO_API_BASE_URL", true) }
            : {}),
        };
      case "postmark":
        return { provider: "postmark" as const, serverToken: credential("POSTMARK_SERVER_TOKEN") };
      case "smtp": {
        const host = required("SMTP_HOST");
        if (/[\s/]/.test(host)) invalid("SMTP_HOST");
        // SMTP_SECURE: TLS from the first byte (port 465). Otherwise STARTTLS, unless
        // SMTP_REQUIRE_TLS=false allows plaintext, which never carries credentials.
        const tls: SmtpSecurity = flag("SMTP_SECURE")
          ? "smtps"
          : flag("SMTP_REQUIRE_TLS", true)
            ? "starttls"
            : "none";
        const username = env.SMTP_USER === undefined ? undefined : required("SMTP_USER");
        const password = env.SMTP_PASS === undefined ? undefined : credential("SMTP_PASS");
        if ((username === undefined) !== (password === undefined))
          invalid("SMTP_USER and SMTP_PASS (set both or neither)");
        if (username !== undefined && tls === "none")
          invalid("SMTP_REQUIRE_TLS (credentials need TLS)");
        return {
          provider: "smtp" as const,
          host,
          port: number("SMTP_PORT", tls === "smtps" ? 465 : 587, 65_535),
          secure: tls,
          ...(username !== undefined && password !== undefined ? { username, password } : {}),
          allowPrivateHost: flag("SMTP_ALLOW_PRIVATE_HOST"),
        };
      }
      case "campaigns": {
        const baseUrl = webUrl("CAMPAIGNS_BASE_URL", true);
        const adminKey = credential("CAMPAIGNS_ADMIN_KEY");
        if (adminKey.length < 16) invalid("CAMPAIGNS_ADMIN_KEY");
        return {
          provider: "campaigns" as const,
          baseUrl,
          adminKey,
          allowLoopbackHttp: !production,
          workspaceIdsByTenant:
            workspaceBindings?.workspaceIdsByTenant ?? invalid(WORKSPACE_BINDINGS_ENV_KEY),
        };
      }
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
  function smsConfig(): SmsRuntimeConfig | undefined {
    checkProviderKeys("SMS_PROVIDER", SMS_ENV_KEYS);
    switch (env.SMS_PROVIDER) {
      case undefined:
        return undefined;
      case "capture":
        return { provider: "capture" };
      case "shadow_sink":
        return {
          provider: "shadow_sink",
          ...(shadowSinkUrl !== undefined ? { sinkUrl: shadowSinkUrl } : {}),
        };
      case "twilio": {
        const accountSid = credential("TWILIO_ACCOUNT_SID");
        const authToken = credential("TWILIO_AUTH_TOKEN");
        if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid)) invalid("TWILIO_ACCOUNT_SID");
        if (!/^[0-9a-fA-F]{32}$/.test(authToken)) invalid("TWILIO_AUTH_TOKEN");
        const senderBindings = parseTwilioSenderBindings(required(TWILIO_SENDER_BINDINGS_ENV_KEY));
        return { provider: "twilio", accountSid, authToken, senderBindings };
      }
      case "campaigns":
        // Shares the Campaigns origin, key and workspace bindings with MAIL_PROVIDER=campaigns.
        if (mail?.provider !== "campaigns")
          invalid("SMS_PROVIDER (campaigns needs MAIL_PROVIDER=campaigns)");
        return {
          provider: "campaigns",
          baseUrl: mail.baseUrl,
          adminKey: mail.adminKey,
          allowLoopbackHttp: mail.allowLoopbackHttp,
          workspaceIdsByTenant: mail.workspaceIdsByTenant,
        };
      default:
        invalid("SMS_PROVIDER");
    }
  }
  function emailOptOutConfig() {
    const secretName = "EMAIL_OPT_OUT_WEBHOOK_SECRET";
    if (env[secretName] === undefined && (env.MAIL_PROVIDER === "campaigns" || !workspaceBindings))
      return undefined;
    const webhookSecret = credential(secretName);
    if (webhookSecret.length < 32) invalid(secretName);
    const tenantIdsByWorkspace =
      workspaceBindings?.tenantIdsByWorkspace ?? invalid(WORKSPACE_BINDINGS_ENV_KEY);
    return { secret: webhookSecret, tenantIdsByWorkspace };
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
  function commerceShopCredentials(shared: { clientId: string; clientSecret: string }) {
    const entries: [ShopDomain, { clientId: string; clientSecret: string }][] = [];
    if (env.COMMERCE_SHOP_DOMAIN !== undefined) {
      const shop = parseShopDomain(required("COMMERCE_SHOP_DOMAIN"));
      if (!shop.ok) invalid("COMMERCE_SHOP_DOMAIN");
      entries.push([shop.value, shared]);
    }
    const name = "COMMERCE_SHOP_CREDENTIALS_JSON";
    if (env[name] !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(env[name]);
      } catch {
        invalid(name);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid(name);
      const isCredential = (value: unknown): value is string =>
        typeof value === "string" &&
        value !== "" &&
        value.trim() === value &&
        !/[\r\n]/.test(value) &&
        !PLACEHOLDER_SECRET.test(value);
      for (const [domain, value] of Object.entries(parsed)) {
        const shop = parseShopDomain(domain);
        if (!shop.ok || shop.value !== domain || !value || typeof value !== "object") invalid(name);
        const { clientId, clientSecret } = value as Record<string, unknown>;
        if (!isCredential(clientId) || !isCredential(clientSecret)) invalid(name);
        entries.push([shop.value, { clientId, clientSecret }]);
      }
    }
    if (entries.length === 0) return undefined;
    if (
      !distinct(entries.map(([shop]) => shop)) ||
      !distinct(entries.map(([, c]) => c.clientId)) ||
      !distinct(entries.map(([, c]) => c.clientSecret))
    )
      invalid(`${name} (each shop needs its own client id and secret)`);
    return new Map(entries) as ReadonlyMap<ShopDomain, { clientId: string; clientSecret: string }>;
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
    // ALLOW_COEXISTENT_ADMIN_HMAC=true lets CLI and BFF automation sign with ADMIN_HMAC_SECRET
    // while people sign in through console OIDC. OAuth bearer settings still conflict with OIDC.
    const staticKeys = flag("ALLOW_COEXISTENT_ADMIN_HMAC")
      ? STANDALONE_ADMIN_AUTH_ENV_KEYS.filter((key) => key !== "ADMIN_HMAC_SECRET")
      : STANDALONE_ADMIN_AUTH_ENV_KEYS;
    const mode = assertUnambiguousAdminAuthMode(env, staticKeys);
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
  const workspaceBindingsJson = env[WORKSPACE_BINDINGS_ENV_KEY];
  const workspaceBindings =
    workspaceBindingsJson === undefined ? undefined : parseWorkspaceBindings(workspaceBindingsJson);
  const mail = mailConfig();
  const sms = smsConfig();
  const emailOptOut = emailOptOutConfig();
  const ai = aiConfig();
  const video = videoConfig();
  const resendWebhookSecretsList = resendWebhookSecrets();
  const shopify =
    env.SHOPIFY_CLIENT_ID !== undefined || env.SHOPIFY_CLIENT_SECRET !== undefined
      ? hostConfig("SHOPIFY")
      : undefined;
  const shopifyAppRedirectUrl = appRedirectUrl();
  const commerce = [
    "COMMERCE_CLIENT_ID",
    "COMMERCE_CLIENT_SECRET",
    "COMMERCE_API_ORIGIN",
    "COMMERCE_ORG_ID",
    "COMMERCE_SHOP_DOMAIN",
    "COMMERCE_SHOP_CREDENTIALS_JSON",
  ].some((name) => env[name] !== undefined)
    ? (() => {
        const shared = hostConfig("COMMERCE");
        const shopCredentials = commerceShopCredentials(shared);
        return {
          ...shared,
          apiOrigin: webUrl("COMMERCE_API_ORIGIN", true),
          ...(env.COMMERCE_ORG_ID !== undefined ? { orgId: required("COMMERCE_ORG_ID") } : {}),
          ...(shopCredentials ? { shopCredentials } : {}),
        };
      })()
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
  // ALLOW_INSECURE_INTERNAL_DB=true also trusts single-label hosts (`postgres:5432` in Docker
  // Compose) without TLS. Any dotted name or IP that is not loopback still needs sslmode.
  const allowInternalDb = flag("ALLOW_INSECURE_INTERNAL_DB");
  const localDb = [decodeURIComponent(db.hostname), ...db.searchParams.getAll("host")].every(
    (dbHost) =>
      dbHost.startsWith("/") ||
      LOOPBACK_DB_HOSTS.includes(dbHost.toLowerCase()) ||
      (allowInternalDb && INTERNAL_DB_HOST.test(dbHost)),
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
  const mediaStorageDir =
    env.MEDIA_STORAGE_DIR === undefined ? undefined : required("MEDIA_STORAGE_DIR");
  if (mediaStorageDir !== undefined && (media || !mediaStorageDir.startsWith("/")))
    invalid(media ? "MEDIA_STORAGE_DIR (conflicts with MEDIA_S3_*)" : "MEDIA_STORAGE_DIR");
  // HS256 admin sessions are opt-in: SHOPIFY_CLIENT_ID alone may exist only for extensions or OIDC.
  const shopifyAdminRole = env.SHOPIFY_ADMIN_SESSION_ROLE ?? "moderator";
  if (shopifyAdminRole !== "moderator" && shopifyAdminRole !== "lead")
    invalid("SHOPIFY_ADMIN_SESSION_ROLE");
  const shopifyLeadUserIds = (env.SHOPIFY_LEAD_USER_IDS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => parseShopifyUserId(entry) ?? invalid("SHOPIFY_LEAD_USER_IDS"));
  const shopifyAdminSession:
    { readonly role: "moderator" | "lead"; readonly leadUserIds: readonly string[] } | undefined =
    flag("SHOPIFY_ADMIN_SESSION_AUTH_ENABLED")
      ? { role: shopifyAdminRole, leadUserIds: [...new Set(shopifyLeadUserIds)] }
      : undefined;
  if (shopifyAdminSession && !shopify) invalid("SHOPIFY_ADMIN_SESSION_AUTH_ENABLED");
  if (!flag("ALLOW_IN_MEMORY_MEDIA") && !media && !mediaStorageDir && production)
    invalid("MEDIA_S3_* (or MEDIA_STORAGE_DIR, or ALLOW_IN_MEMORY_MEDIA=true)");
  const billingMode: BillingMode =
    env.BILLING_MODE === undefined
      ? shopify
        ? "shopify"
        : "disabled"
      : (BILLING_MODES.find((mode) => mode === env.BILLING_MODE) ?? invalid("BILLING_MODE"));
  const defaultSenderDomain =
    env.DEFAULT_SENDER_DOMAIN === undefined
      ? mail && mail.provider !== "shadow_sink"
        ? invalid("DEFAULT_SENDER_DOMAIN (required with a live MAIL_PROVIDER)")
        : undefined
      : DOMAIN_NAME.test(required("DEFAULT_SENDER_DOMAIN"))
        ? env.DEFAULT_SENDER_DOMAIN
        : invalid("DEFAULT_SENDER_DOMAIN");
  const defaultSupportEmail =
    env.DEFAULT_SUPPORT_EMAIL === undefined ? undefined : required("DEFAULT_SUPPORT_EMAIL");
  if (
    defaultSupportEmail !== undefined &&
    !DOMAIN_NAME.test(EMAIL_ADDRESS.exec(defaultSupportEmail)?.[1] ?? "")
  )
    invalid("DEFAULT_SUPPORT_EMAIL");
  const shopifyShellSecret =
    env.REVIEWS_SHOPIFY_SHELL_SECRET !== undefined
      ? secret("REVIEWS_SHOPIFY_SHELL_SECRET")
      : undefined;
  if (shopifyShellSecret && /\s/.test(shopifyShellSecret)) {
    invalid("REVIEWS_SHOPIFY_SHELL_SECRET");
  }
  const shopifyShellUrl =
    env.REVIEWS_SHOPIFY_SHELL_URL !== undefined
      ? webUrl("REVIEWS_SHOPIFY_SHELL_URL", true)
      : undefined;
  if (shopifyShellUrl && !shopifyShellSecret) {
    invalid("REVIEWS_SHOPIFY_SHELL_URL (requires REVIEWS_SHOPIFY_SHELL_SECRET)");
  }
  // The pixel forwarder pins DNS and sends over HTTPS only, in every environment.
  const pixelIngestUrl =
    env.ARCHWAY_PIXEL_INGEST_URL !== undefined ? webUrl("ARCHWAY_PIXEL_INGEST_URL") : undefined;
  if (pixelIngestUrl && new URL(pixelIngestUrl).protocol !== "https:") {
    invalid("ARCHWAY_PIXEL_INGEST_URL");
  }
  const ratingSyncScope: "product" | "group_rollup" =
    env.REVIEWS_RATING_SYNC_SCOPE === undefined || env.REVIEWS_RATING_SYNC_SCOPE === "product"
      ? "product"
      : env.REVIEWS_RATING_SYNC_SCOPE === "group_rollup"
        ? "group_rollup"
        : invalid("REVIEWS_RATING_SYNC_SCOPE");
  const httpWorkers = number("HTTP_WORKERS", 1, 32);
  // Each worker holds its own in-memory media, so an upload is missing on every other worker.
  if (httpWorkers > 1 && !media && !mediaStorageDir)
    invalid("HTTP_WORKERS (more than 1 needs MEDIA_STORAGE_DIR or MEDIA_S3_*)");
  const backgroundWorker = !flag("REVIEWS_DISABLE_BACKGROUND_WORKER");
  const databasePoolMax = number("DATABASE_POOL_MAX", 20, 100);
  // The maintenance leader lock holds one connection while its stages query the same pool.
  if (backgroundWorker && databasePoolMax < 2)
    invalid("DATABASE_POOL_MAX (background maintenance needs at least 2)");
  const aiGenerationRateLimitPerMinute = number(
    "AI_GENERATION_RATE_LIMIT_PER_MINUTE",
    30,
    10_000,
    0,
  );
  return {
    databaseUrl,
    databasePoolMax,
    host,
    port: number("PORT", 3000, 65535),
    appBaseUrl: webUrl("APP_BASE_URL", true),
    keyring: parseKeyring(required("KEYRING_JSON"), required("KEYRING_PRIMARY_KEY_ID")),
    checkoutSigningSecret: secret("CHECKOUT_SIGNING_SECRET"),
    senderHmacSecret: secret("SENDER_HMAC_SECRET"),
    billingMode,
    billingTestMode: flag("SHOPIFY_BILLING_TEST_MODE"),
    ...(defaultSenderDomain !== undefined ? { defaultSenderDomain } : {}),
    ...(defaultSupportEmail !== undefined ? { defaultSupportEmail } : {}),
    requireStrictDbRole: flag("REQUIRE_STRICT_DB_ROLE", env.NODE_ENV === "production"),
    trustProxyHops: number("TRUST_PROXY_HOPS", 0, MAX_PROXY_HOPS, 0),
    mediaCacheMaxAgeSec: number("MEDIA_CACHE_MAX_AGE_SEC", 300, 3600, 0),
    shopifyApiVersion,
    shadowMode,
    ...(shadowSinkUrl !== undefined ? { shadowSinkUrl } : {}),
    ...(cdnPurge ? { cdnPurge } : {}),
    ...(storefrontRevalidate ? { storefrontRevalidate } : {}),
    ...(mail ? { mail } : {}),
    ...(sms ? { sms } : {}),
    ...(emailOptOut ? { emailOptOut } : {}),
    ...(ai ? { ai } : {}),
    ...(video ? { video } : {}),
    ...(resendWebhookSecretsList ? { resendWebhookSecrets: resendWebhookSecretsList } : {}),
    ...(env.SES_WEBHOOK_SECRET !== undefined
      ? { sesWebhookSecret: secret("SES_WEBHOOK_SECRET") }
      : {}),
    ...(shopify ? { shopify } : {}),
    ...(shopifyShellSecret ? { shopifyShellSecret } : {}),
    ...(shopifyShellUrl ? { shopifyShellUrl } : {}),
    ...(pixelIngestUrl ? { pixelIngestUrl } : {}),
    ...(env.STUDIO_BASE_URL !== undefined
      ? { studioBaseUrl: webUrl("STUDIO_BASE_URL", true) }
      : {}),
    ratingSyncScope,
    ...(shopifyAppRedirectUrl ? { shopifyAppRedirectUrl } : {}),
    ...(shopifyAdminSession ? { shopifyAdminSession } : {}),
    ...(commerce ? { commerce } : {}),
    ...(env.ADMIN_HMAC_SECRET !== undefined
      ? { adminHmacSecret: secret("ADMIN_HMAC_SECRET") }
      : {}),
    ...(oauth ? { oauth } : {}),
    ...(consoleOidc ? { consoleOidc } : {}),
    ...(consoleS2s ? { consoleS2s } : {}),
    media,
    ...(mediaStorageDir !== undefined ? { mediaStorageDir } : {}),
    workerIntervalMs: number("WORKER_INTERVAL_MS", 60000, 2147483647),
    backgroundWorker,
    httpWorkers,
    publicReadRateLimitPerMinute: number("PUBLIC_READ_RATE_LIMIT_PER_MINUTE", 600, 100_000, 0),
    adminRateLimitPerMinute: number("ADMIN_RATE_LIMIT_PER_MINUTE", 600, 100_000, 0),
    publicEndpointRateLimitPerMinute: number(
      "PUBLIC_ENDPOINT_RATE_LIMIT_PER_MINUTE",
      1200,
      100_000,
      0,
    ),
    checkoutRenderRateLimitPerMinute: number(
      "CHECKOUT_RENDER_RATE_LIMIT_PER_MINUTE",
      12_000,
      1_000_000,
      0,
    ),
    publicWriteIpRateLimitPerMinute: number(
      "PUBLIC_WRITE_IP_RATE_LIMIT_PER_MINUTE",
      30,
      100_000,
      0,
    ),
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
