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

/** A per-shop credential in a JSON map: trimmed, one line, and not a placeholder. */
function isShopCredential(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    value.trim() === value &&
    !/[\r\n]/.test(value) &&
    !PLACEHOLDER_SECRET.test(value)
  );
}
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
const PLACEHOLDER_REASON = "is a placeholder (starts with REPLACE_WITH_ or CHANGE_ME)";
const SECRET_REASON = "must be at least 32 bytes; generate one with `openssl rand -hex 32`";

/** One setting `parseRuntimeConfig` rejected, and why. It never holds the setting's value. */
export interface RuntimeConfigProblem {
  readonly variable: string;
  readonly reason: string;
}

/**
 * Every problem `parseRuntimeConfig` found, in source order. With one problem the message is its
 * `Invalid or missing NAME` line; with more, one `- NAME: reason` line per problem.
 */
export class RuntimeConfigError extends Error {
  readonly problems: readonly RuntimeConfigProblem[];
  constructor(
    message: string,
    problems: readonly RuntimeConfigProblem[],
    options?: { readonly cause?: Error },
  ) {
    super(message, options);
    this.problems = problems;
  }
}

/** A rejected setting. `settle` records it and parsing goes on. */
class ConfigProblem extends Error {
  readonly variable: string;
  readonly reason: string;
  /** The error a validator from another module threw; the `RuntimeConfigError` keeps it as `cause`. */
  readonly original: Error | undefined;
  constructor(message: string, variable: string, reason: string, original?: Error) {
    super(message);
    this.variable = variable;
    this.reason = reason;
    this.original = original;
  }
}

/** A check read an input that already failed. Its problem is recorded, so this adds none. */
class Skipped extends Error {}

const FAILED = Symbol("failed");
type Checked<T> = T | typeof FAILED;

/** The value of a passed check; inside `settle`, a failed input skips the check that reads it. */
function ok<T>(value: Checked<T>): T {
  if (value === FAILED) throw new Skipped();
  return value;
}

/** Unwraps every check. Call it only once no problem was recorded: then none returned FAILED. */
function passed<const T extends Record<string, unknown>>(
  checked: T,
): { [K in keyof T]: Exclude<T[K], typeof FAILED> } {
  return checked as { [K in keyof T]: Exclude<T[K], typeof FAILED> };
}

/** `label` is the text after `Invalid or missing `; its first word is the variable. */
function invalid(label: string, reason: string): never {
  throw new ConfigProblem(`Invalid or missing ${label}`, label.split(" ", 1)[0] ?? label, reason);
}

/** Runs a validator from another module; its error becomes a problem with `variable`. */
function foreign<T>(variable: string, validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new ConfigProblem(error.message, variable, error.message, error);
  }
}

function runtimeConfigError(problems: readonly ConfigProblem[]): RuntimeConfigError {
  const summary = problems.map(({ variable, reason }) => ({ variable, reason }));
  const [only] = problems;
  if (only && problems.length === 1) {
    return new RuntimeConfigError(
      only.message,
      summary,
      only.original ? { cause: only.original } : undefined,
    );
  }
  const lines = problems.map(
    (problem) =>
      `- ${problem.original ? problem.message : `${problem.message}: ${problem.reason}`}`,
  );
  return new RuntimeConfigError(
    `Invalid runtime configuration (${problems.length} problems):\n${lines.join("\n")}`,
    summary,
  );
}

function distinct(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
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

function parseKeyringMasters(json: string): Record<string, Uint8Array> {
  const name = "KEYRING_JSON";
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    invalid(name, "must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    invalid(name, "must be a JSON object of key id to base64 master key");
  const masters: Record<string, Uint8Array> = Object.create(null);
  for (const [id, value] of Object.entries(parsed)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || typeof value !== "string")
      invalid(name, "each key id must use letters, digits, _ or -, and each key must be a string");
    if (PLACEHOLDER_SECRET.test(value)) invalid(name, `has a key that ${PLACEHOLDER_REASON}`);
    const bytes = Buffer.from(value, "base64");
    if (
      bytes.length < MIN_MASTER_BYTES ||
      (bytes.toString("base64") !== value && bytes.toString("base64url") !== value)
    )
      invalid(
        name,
        `each key must be base64 of at least ${MIN_MASTER_BYTES} bytes; generate one with \`openssl rand -base64 32\``,
      );
    masters[id] = bytes;
  }
  return masters;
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
    invalid(name, "must be valid JSON");
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed)
      ? Object.entries(parsed).map(([workspaceId, tenantId]) => ({ workspaceId, tenantId }))
      : invalid(name, "must be a JSON array or object of workspace UUID to tenant UUID");
  const tenantIdsByWorkspace = new Map<string, string>();
  const workspaceIdsByTenant = new Map<string, string>();
  const entryReason = "each entry must pair a workspaceId UUID with a tenantId UUID";
  for (const entry of entries) {
    if (!isRecord(entry) || Object.keys(entry).length !== 2) invalid(name, entryReason);
    const { workspaceId, tenantId } = entry;
    if (
      typeof workspaceId !== "string" ||
      !isUuid(workspaceId) ||
      typeof tenantId !== "string" ||
      !isUuid(tenantId)
    ) {
      invalid(name, entryReason);
    }
    const workspace = canonicalUuid(workspaceId);
    const tenant = canonicalUuid(tenantId);
    if (tenantIdsByWorkspace.has(workspace) || workspaceIdsByTenant.has(tenant))
      invalid(name, "each workspace and each tenant may appear only once");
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
    invalid(name, "must be valid JSON");
  }
  if (!isRecord(parsed) || Object.keys(parsed).length === 0)
    invalid(name, "must be a non-empty JSON object of tenant UUID to sender numbers");
  const bindings = new Map<string, ReadonlySet<string>>();
  const owners = new Set<string>();
  for (const [tenantId, numbers] of Object.entries(parsed)) {
    if (!isUuid(tenantId) || !Array.isArray(numbers) || numbers.length === 0)
      invalid(name, "each key must be a tenant UUID with a non-empty array of numbers");
    const tenant = canonicalUuid(tenantId);
    if (bindings.has(tenant)) invalid(name, "lists the same tenant twice");
    const own = new Set<string>();
    for (const number of numbers) {
      if (typeof number !== "string" || !E164.test(number) || owners.has(number))
        invalid(name, "each number must be E.164 (+ then digits) and belong to one tenant");
      owners.add(number);
      own.add(number);
    }
    bindings.set(tenant, own);
  }
  return bindings;
}

/**
 * Parses the runtime environment. Every check runs inside `settle`, which records a failed check
 * and goes on, so one throw at the end names every problem. A check that reads a failed input
 * (through `ok` or `each`) is skipped instead of reporting a second, derived problem.
 */
export function parseRuntimeConfig(env: NodeJS.ProcessEnv) {
  const production = env.NODE_ENV === "production";
  const problems: ConfigProblem[] = [];
  function settle<T>(check: () => T): Checked<T> {
    try {
      return check();
    } catch (error) {
      if (error instanceof ConfigProblem) problems.push(error);
      else if (!(error instanceof Skipped)) throw error;
      return FAILED;
    }
  }
  /** Settles every check, then returns all values, or skips the caller if one failed. */
  function each<T extends unknown[]>(...checks: { [K in keyof T]: () => T[K] }): T {
    const values = checks.map((check) => settle(check));
    if (values.includes(FAILED)) throw new Skipped();
    return values as T;
  }
  function required(name: string) {
    const value = env[name];
    if (!value) invalid(name, "is required");
    if (value.trim() !== value || /[\r\n]/.test(value))
      invalid(name, "must not have line breaks or leading or trailing spaces");
    return value;
  }
  function secret(name: string) {
    const value = credential(name);
    if (Buffer.byteLength(value) < 32) invalid(name, SECRET_REASON);
    return value;
  }
  function credential(name: string) {
    const value = required(name);
    if (PLACEHOLDER_SECRET.test(value)) invalid(name, PLACEHOLDER_REASON);
    return value;
  }
  function matches(
    name: string,
    pattern: RegExp,
    reason: string,
    read: (name: string) => string = required,
  ) {
    const value = read(name);
    if (!pattern.test(value)) invalid(name, reason);
    return value;
  }
  function number(name: string, fallback: number, max: number, min = 1) {
    if (env[name] === undefined) return fallback;
    const value = required(name);
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max)
      invalid(name, `must be an integer from ${min} to ${max}`);
    return Number(value);
  }
  function flag(name: string, fallback = false) {
    const value = env[name];
    if (value === undefined) return fallback;
    if (value === "false") return false;
    return value === "true" ? true : invalid(name, "must be true or false");
  }
  function webUrl(name: string, originOnly = false) {
    const value = required(name);
    const allowHttp = name === "STOREFRONT_REVALIDATE_URL";
    const url = parseWebEndpoint(value, allowHttp);
    if (!url)
      invalid(
        name,
        allowHttp
          ? "must be an http or https URL without credentials or a fragment"
          : "must be an https URL (http only for localhost) without credentials or a fragment",
      );
    if (url.search) invalid(name, "must not have a query string");
    if (originOnly && url.pathname !== "/")
      invalid(name, "must be an origin with no path, such as https://example.com");
    if (production && url.protocol !== "https:")
      invalid(name, "must be an https URL in production");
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
      invalid(name, "must be an https URL without credentials, a query string, or a fragment");
    return url.href;
  }
  function checkProviderKeys(name: string, keys: Record<string, readonly string[]>) {
    for (const [owner, settings] of Object.entries(keys)) {
      if (owner === env[name]) continue;
      const unexpected = settings.find((key) => env[key] !== undefined);
      if (unexpected)
        invalid(
          `${name} (unexpected ${unexpected})`,
          `${unexpected} is only used when ${name}=${owner}; remove it`,
        );
    }
  }
  function cdnConfig(): CdnPurgeConfig | undefined {
    checkProviderKeys("CDN_PURGE_PROVIDER", CDN_ENV_KEYS);
    switch (env.CDN_PURGE_PROVIDER) {
      case undefined:
        return undefined;
      case "cloudflare": {
        const [zoneId, apiToken, endpoint] = each(
          () => credential("CDN_CLOUDFLARE_ZONE_ID"),
          () => credential("CDN_CLOUDFLARE_API_TOKEN"),
          () =>
            env.CDN_CLOUDFLARE_ENDPOINT !== undefined
              ? { endpoint: webUrl("CDN_CLOUDFLARE_ENDPOINT") }
              : {},
        );
        return { provider: "cloudflare", zoneId, apiToken, ...endpoint };
      }
      case "fastly": {
        const [serviceId, apiKey, endpoint] = each(
          () => credential("CDN_FASTLY_SERVICE_ID"),
          () => credential("CDN_FASTLY_API_KEY"),
          () =>
            env.CDN_FASTLY_ENDPOINT !== undefined
              ? { endpoint: webUrl("CDN_FASTLY_ENDPOINT") }
              : {},
        );
        return { provider: "fastly", serviceId, apiKey, ...endpoint };
      }
      default:
        invalid("CDN_PURGE_PROVIDER", "must be cloudflare or fastly");
    }
  }
  function shadowBool(name: string): boolean {
    const raw = env[name];
    if (raw === undefined) return false;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "1" || normalized === "true") return true;
    if (normalized === "0" || normalized === "false") return false;
    invalid(name, "must be true, false, 1, or 0");
  }
  const shadowMode = settle(() => shadowBool("REVIEWS_SHADOW_MODE"));
  const shadowSinkUrl = settle(() =>
    env.REVIEWS_SHADOW_SINK_URL !== undefined
      ? (parseShadowSinkUrl(required("REVIEWS_SHADOW_SINK_URL")) ??
        invalid(
          "REVIEWS_SHADOW_SINK_URL",
          "must be an http or https URL without credentials, a query string, or a fragment",
        ))
      : undefined,
  );
  function mailConfig() {
    checkProviderKeys("MAIL_PROVIDER", MAIL_ENV_KEYS);
    switch (env.MAIL_PROVIDER) {
      case undefined:
        return undefined;
      case "shadow_sink": {
        const sinkUrl = ok(shadowSinkUrl);
        return { provider: "shadow_sink" as const, ...(sinkUrl !== undefined ? { sinkUrl } : {}) };
      }
      case "resend":
        return { provider: "resend" as const, apiKey: credential("RESEND_API_KEY") };
      case "klaviyo_event": {
        // Each tenant's own Klaviyo connector key comes first; this key serves tenants without one.
        const [apiKey, baseUrl] = each(
          () =>
            env.KLAVIYO_API_KEY !== undefined ? { apiKey: credential("KLAVIYO_API_KEY") } : {},
          () =>
            env.KLAVIYO_API_BASE_URL !== undefined
              ? { baseUrl: webUrl("KLAVIYO_API_BASE_URL", true) }
              : {},
        );
        return { provider: "klaviyo_event" as const, ...apiKey, ...baseUrl };
      }
      case "postmark":
        return { provider: "postmark" as const, serverToken: credential("POSTMARK_SERVER_TOKEN") };
      case "smtp": {
        const host = settle(() =>
          matches("SMTP_HOST", /^[^\s/]+$/, "must be a host name without spaces or slashes"),
        );
        // SMTP_SECURE: TLS from the first byte (port 465). Otherwise STARTTLS, unless
        // SMTP_REQUIRE_TLS=false allows plaintext, which never carries credentials.
        const tls = settle((): SmtpSecurity =>
          flag("SMTP_SECURE") ? "smtps" : flag("SMTP_REQUIRE_TLS", true) ? "starttls" : "none",
        );
        const auth = settle(() => {
          const [username, password] = each(
            () => (env.SMTP_USER === undefined ? undefined : required("SMTP_USER")),
            () => (env.SMTP_PASS === undefined ? undefined : credential("SMTP_PASS")),
          );
          if ((username === undefined) !== (password === undefined))
            invalid("SMTP_USER and SMTP_PASS (set both or neither)", "only one of the two is set");
          if (username !== undefined && ok(tls) === "none")
            invalid(
              "SMTP_REQUIRE_TLS (credentials need TLS)",
              "must not be false while SMTP_USER and SMTP_PASS are set",
            );
          return username !== undefined && password !== undefined ? { username, password } : {};
        });
        const port = settle(() => number("SMTP_PORT", ok(tls) === "smtps" ? 465 : 587, 65_535));
        const allowPrivateHost = settle(() => flag("SMTP_ALLOW_PRIVATE_HOST"));
        return {
          provider: "smtp" as const,
          host: ok(host),
          port: ok(port),
          secure: ok(tls),
          ...ok(auth),
          allowPrivateHost: ok(allowPrivateHost),
        };
      }
      case "campaigns": {
        const [baseUrl, adminKey, workspaceIdsByTenant] = each(
          () => webUrl("CAMPAIGNS_BASE_URL", true),
          () =>
            matches(
              "CAMPAIGNS_ADMIN_KEY",
              /^.{16,}$/s,
              "must be at least 16 characters",
              credential,
            ),
          () =>
            ok(workspaceBindings)?.workspaceIdsByTenant ??
            invalid(WORKSPACE_BINDINGS_ENV_KEY, "is required with MAIL_PROVIDER=campaigns"),
        );
        return {
          provider: "campaigns" as const,
          baseUrl,
          adminKey,
          allowLoopbackHttp: !production,
          workspaceIdsByTenant,
        };
      }
      case "ses": {
        const [region, accessKeyId, secretAccessKey, configurationSet, endpoint] = each(
          () => matches("SES_REGION", /^[a-z0-9-]+$/, "must be an AWS region such as us-east-1"),
          () =>
            matches(
              "SES_ACCESS_KEY_ID",
              /^[A-Za-z0-9_-]+$/,
              "must use only letters, digits, _ and -",
              credential,
            ),
          () => credential("SES_SECRET_ACCESS_KEY"),
          () =>
            env.SES_CONFIGURATION_SET !== undefined
              ? { configurationSetName: required("SES_CONFIGURATION_SET") }
              : {},
          () => (env.SES_ENDPOINT !== undefined ? { endpoint: webUrl("SES_ENDPOINT", true) } : {}),
        );
        return {
          provider: "ses" as const,
          region,
          accessKeyId,
          secretAccessKey,
          ...configurationSet,
          ...endpoint,
        };
      }
      default:
        invalid(
          "MAIL_PROVIDER",
          `must be one of ${Object.keys(MAIL_ENV_KEYS).join(", ")}, shadow_sink`,
        );
    }
  }
  function smsConfig(): SmsRuntimeConfig | undefined {
    checkProviderKeys("SMS_PROVIDER", SMS_ENV_KEYS);
    switch (env.SMS_PROVIDER) {
      case undefined:
        return undefined;
      case "capture":
        return { provider: "capture" };
      case "shadow_sink": {
        const sinkUrl = ok(shadowSinkUrl);
        return { provider: "shadow_sink", ...(sinkUrl !== undefined ? { sinkUrl } : {}) };
      }
      case "twilio": {
        const [accountSid, authToken, senderBindings] = each(
          () =>
            matches(
              "TWILIO_ACCOUNT_SID",
              /^AC[0-9a-fA-F]{32}$/,
              "must be AC followed by 32 hex characters",
              credential,
            ),
          () =>
            matches(
              "TWILIO_AUTH_TOKEN",
              /^[0-9a-fA-F]{32}$/,
              "must be 32 hex characters",
              credential,
            ),
          () => parseTwilioSenderBindings(required(TWILIO_SENDER_BINDINGS_ENV_KEY)),
        );
        return { provider: "twilio", accountSid, authToken, senderBindings };
      }
      case "campaigns": {
        // Shares the Campaigns origin, key and workspace bindings with MAIL_PROVIDER=campaigns.
        const campaigns = ok(mail);
        if (campaigns?.provider !== "campaigns")
          invalid(
            "SMS_PROVIDER (campaigns needs MAIL_PROVIDER=campaigns)",
            "SMS_PROVIDER=campaigns needs MAIL_PROVIDER=campaigns",
          );
        return {
          provider: "campaigns",
          baseUrl: campaigns.baseUrl,
          adminKey: campaigns.adminKey,
          allowLoopbackHttp: campaigns.allowLoopbackHttp,
          workspaceIdsByTenant: campaigns.workspaceIdsByTenant,
        };
      }
      default:
        invalid("SMS_PROVIDER", "must be one of capture, shadow_sink, twilio, campaigns");
    }
  }
  function emailOptOutConfig() {
    const secretName = "EMAIL_OPT_OUT_WEBHOOK_SECRET";
    if (
      env[secretName] === undefined &&
      (env.MAIL_PROVIDER === "campaigns" || !ok(workspaceBindings))
    )
      return undefined;
    const [webhookSecret, tenantIdsByWorkspace] = each(
      () => {
        if (env[secretName] === undefined)
          invalid(secretName, `is required when ${WORKSPACE_BINDINGS_ENV_KEY} is set`);
        const value = credential(secretName);
        if (value.length < 32)
          invalid(
            secretName,
            "must be at least 32 characters; generate one with `openssl rand -hex 32`",
          );
        return value;
      },
      () =>
        ok(workspaceBindings)?.tenantIdsByWorkspace ??
        invalid(WORKSPACE_BINDINGS_ENV_KEY, `is required with ${secretName}`),
    );
    return { secret: webhookSecret, tenantIdsByWorkspace };
  }
  function aiConfig(): (AiProviderConfig & { readonly provider: AiProviderName }) | undefined {
    const provider = env.AI_PROVIDER;
    if (provider === undefined) {
      if (AI_ENV_KEYS.some((name) => env[name] !== undefined))
        invalid("AI_PROVIDER", `is required when any of ${AI_ENV_KEYS.join(", ")} is set`);
      return undefined;
    }
    if (provider !== "anthropic" && provider !== "openai")
      invalid("AI_PROVIDER", "must be anthropic or openai");
    const [apiKey, model, timeoutMs, baseUrl] = each(
      () => {
        const value = credential("AI_API_KEY");
        if (Buffer.byteLength(value) < 8) invalid("AI_API_KEY", "must be at least 8 bytes");
        return value;
      },
      () =>
        matches(
          "AI_MODEL",
          /^[\w.:/@-]{1,128}$/,
          "must be 1 to 128 letters, digits, or . : / @ _ -",
          credential,
        ),
      () => number("AI_TIMEOUT_MS", 20_000, 120_000, 1000),
      () => (env.AI_BASE_URL !== undefined ? { baseUrl: webUrl("AI_BASE_URL") } : {}),
    );
    return { provider, apiKey, model, timeoutMs, ...baseUrl };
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
      invalid("VIDEO_PROVIDER", "must be cloudflare_stream or mux");
    }
    checkProviderKeys("VIDEO_PROVIDER", VIDEO_ENV_KEYS);
    if (provider === undefined) return undefined;
    const prefix = provider === "cloudflare_stream" ? "VIDEO_CLOUDFLARE_" : "VIDEO_MUX_";
    const webhookSecretName = prefix + "WEBHOOK_SECRET";
    const endpointName = prefix + "ENDPOINT";
    const webhookSecret = () => {
      if (env[webhookSecretName] === undefined) return {};
      const value = required(webhookSecretName);
      if (value.length < 16) invalid(webhookSecretName, "must be at least 16 characters");
      if (PLACEHOLDER_SECRET.test(value)) invalid(webhookSecretName, PLACEHOLDER_REASON);
      return { webhookSecret: value };
    };
    const endpoint = () =>
      env[endpointName] !== undefined ? { endpoint: webUrl(endpointName) } : {};
    if (provider === "cloudflare_stream") {
      const [withSecret, withEndpoint, accountId, apiToken] = each(
        webhookSecret,
        endpoint,
        () => credential("VIDEO_CLOUDFLARE_ACCOUNT_ID"),
        () => credential("VIDEO_CLOUDFLARE_API_TOKEN"),
      );
      return {
        provider,
        cloudflareStream: foreign("VIDEO_CLOUDFLARE_*", () =>
          validateCloudflareStreamConfig({ accountId, apiToken, ...withEndpoint }),
        ),
        ...withSecret,
      };
    }
    const [withSecret, withEndpoint, tokenId, tokenSecret] = each(
      webhookSecret,
      endpoint,
      () => credential("VIDEO_MUX_TOKEN_ID"),
      () => credential("VIDEO_MUX_TOKEN_SECRET"),
    );
    return {
      provider: "mux",
      mux: foreign("VIDEO_MUX_*", () =>
        validateMuxConfig({ tokenId, tokenSecret, ...withEndpoint }),
      ),
      ...withSecret,
    };
  }
  function hostConfig(prefix: "SHOPIFY" | "COMMERCE") {
    const name = prefix + "_SCOPES";
    const [clientId, clientSecret, scopes] = each(
      () => credential(prefix + "_CLIENT_ID"),
      () => credential(prefix + "_CLIENT_SECRET"),
      () => {
        const list =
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
        if (list.some((scope) => !scope))
          invalid(name, "must be a comma-separated list with no empty entries");
        return list;
      },
    );
    return { clientId, clientSecret, scopes };
  }
  function commerceShopCredentials(shared: Checked<{ clientId: string; clientSecret: string }>) {
    const name = "COMMERCE_SHOP_CREDENTIALS_JSON";
    const [domainShop, jsonEntries] = each(
      () => {
        if (env.COMMERCE_SHOP_DOMAIN === undefined) return undefined;
        const shop = parseShopDomain(required("COMMERCE_SHOP_DOMAIN"));
        if (!shop.ok) invalid("COMMERCE_SHOP_DOMAIN", "must be a valid shop domain");
        return shop.value;
      },
      () => {
        const entries: [ShopDomain, { clientId: string; clientSecret: string }][] = [];
        if (env[name] === undefined) return entries;
        let parsed: unknown;
        try {
          parsed = JSON.parse(env[name]);
        } catch {
          invalid(name, "must be valid JSON");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
          invalid(name, "must be a JSON object keyed by shop domain");
        for (const [domain, value] of Object.entries(parsed)) {
          const shop = parseShopDomain(domain);
          if (!shop.ok || shop.value !== domain || !value || typeof value !== "object")
            invalid(name, "each key must be a canonical shop domain with an object value");
          const { clientId, clientSecret } = value as Record<string, unknown>;
          if (!isShopCredential(clientId) || !isShopCredential(clientSecret))
            invalid(name, "each shop needs a trimmed, non-placeholder clientId and clientSecret");
          entries.push([shop.value, { clientId, clientSecret }]);
        }
        return entries;
      },
    );
    const entries = [
      ...(domainShop !== undefined ? [[domainShop, ok(shared)] as const] : []),
      ...jsonEntries,
    ];
    if (entries.length === 0) return undefined;
    if (
      !distinct(entries.map(([shop]) => shop)) ||
      !distinct(entries.map(([, c]) => c.clientId)) ||
      !distinct(entries.map(([, c]) => c.clientSecret))
    )
      invalid(
        `${name} (each shop needs its own client id and secret)`,
        "two shops share a domain, client id, or client secret",
      );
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
      invalid(
        "RESEND_WEBHOOK_SECRET",
        "must be comma-separated whsec_ or base64 secrets of at least 16 bytes, none a placeholder",
      );
    }
    return secrets;
  }
  function consoleS2sConfig(
    consoleOidc: Checked<ReturnType<typeof validateConsoleOidcConfig> | undefined>,
  ) {
    const bindingsName = "CONSOLE_S2S_STORE_BINDINGS_JSON";
    if (env.CONSOLE_S2S_SECRET === undefined) {
      if (env[bindingsName] !== undefined)
        invalid(
          `${bindingsName} (CONSOLE_S2S_SECRET is not set)`,
          "is only used with CONSOLE_S2S_SECRET; set that or remove this",
        );
      return undefined;
    }
    const [s2sSecret, bindings] = each(
      () =>
        decodeCanonicalBase64Secret(credential("CONSOLE_S2S_SECRET")) ??
        invalid(
          "CONSOLE_S2S_SECRET",
          "must be canonical base64 of at least 32 bytes; generate one with `openssl rand -base64 32`",
        ),
      () => {
        let list: readonly ConsoleStoreBinding[] | undefined;
        if (env[bindingsName] !== undefined) {
          try {
            list = parseConsoleStoreBindingsJson(env[bindingsName]);
          } catch {
            invalid(bindingsName, "must be a non-empty JSON array of {orgId, storeId, tenantId}");
          }
        } else {
          list = ok(consoleOidc)?.bindings;
        }
        if (!list && production)
          invalid(
            `${bindingsName} (or CONSOLE_OIDC_STORE_BINDINGS_JSON) in production`,
            "production needs store bindings when CONSOLE_S2S_SECRET is set",
          );
        return list;
      },
    );
    return { secret: s2sSecret, ...(bindings ? { bindings } : {}) };
  }
  const cdnPurge = settle(() => {
    const config = cdnConfig();
    if (config)
      foreign(config.provider === "cloudflare" ? "CDN_CLOUDFLARE_*" : "CDN_FASTLY_*", () =>
        validateCdnPurgeConfig(config),
      );
    return config;
  });
  const storefrontRevalidate = settle(() => {
    if (
      env.STOREFRONT_REVALIDATE_URL === undefined &&
      env.STOREFRONT_REVALIDATE_SECRET === undefined
    )
      return undefined;
    const [revalidateUrl, revalidateSecret] = each(
      () => webUrl("STOREFRONT_REVALIDATE_URL"),
      () => secret("STOREFRONT_REVALIDATE_SECRET"),
    );
    return { revalidateUrl, secret: revalidateSecret, allowPrivateEndpoint: true };
  });
  const shopifyApiVersion = settle(() => {
    const version = env.SHOPIFY_API_VERSION ?? DEFAULT_ADMIN_API_VERSION;
    if (!/^\d{4}-\d{2}$/.test(version))
      invalid("SHOPIFY_API_VERSION", `must look like ${DEFAULT_ADMIN_API_VERSION} (YYYY-MM)`);
    return version;
  });
  const workspaceBindingsJson = env[WORKSPACE_BINDINGS_ENV_KEY];
  const workspaceBindings = settle(() =>
    workspaceBindingsJson === undefined ? undefined : parseWorkspaceBindings(workspaceBindingsJson),
  );
  const mail = settle(mailConfig);
  const sms = settle(smsConfig);
  const emailOptOut = settle(emailOptOutConfig);
  const ai = settle(aiConfig);
  const video = settle(videoConfig);
  const resendWebhookSecretsList = settle(resendWebhookSecrets);
  // Checks that depend on whether a provider is configured read the environment, not the parsed
  // config, so an invalid provider setting never also fails the check that depends on it.
  const shopifyConfigured =
    env.SHOPIFY_CLIENT_ID !== undefined || env.SHOPIFY_CLIENT_SECRET !== undefined;
  const shopify = settle(() => (shopifyConfigured ? hostConfig("SHOPIFY") : undefined));
  const shopifyAppRedirectUrl = settle(appRedirectUrl);
  const commerce = settle(() => {
    if (
      ![
        "COMMERCE_CLIENT_ID",
        "COMMERCE_CLIENT_SECRET",
        "COMMERCE_API_ORIGIN",
        "COMMERCE_ORG_ID",
        "COMMERCE_SHOP_DOMAIN",
        "COMMERCE_SHOP_CREDENTIALS_JSON",
      ].some((name) => env[name] !== undefined)
    )
      return undefined;
    const shared = settle(() => hostConfig("COMMERCE"));
    const [shopCredentials, apiOrigin, orgId] = each(
      () => commerceShopCredentials(shared),
      () => {
        const origin = webUrl("COMMERCE_API_ORIGIN", true);
        if (!parseDeployment("commerce", new URL(origin).host).ok)
          invalid("COMMERCE_API_ORIGIN", "must be the origin of a known commerce deployment");
        return origin;
      },
      () => {
        if (env.COMMERCE_ORG_ID === undefined) return {};
        const id = required("COMMERCE_ORG_ID");
        if (!isUuid(id)) invalid("COMMERCE_ORG_ID", "must be a UUID");
        return { orgId: id };
      },
    );
    return {
      ...ok(shared),
      apiOrigin,
      ...orgId,
      ...(shopCredentials ? { shopCredentials } : {}),
    };
  });
  const databaseUrl = settle(() => required("DATABASE_URL"));
  const db = settle(() => {
    const url = URL.parse(ok(databaseUrl));
    if (!url?.hostname || !["postgresql:", "postgres:"].includes(url.protocol))
      invalid("DATABASE_URL", "must be a postgres:// or postgresql:// URL with a host");
    let parts: string[];
    try {
      parts = [decodeURIComponent(url.hostname), decodeURIComponent(url.password)];
    } catch {
      invalid("DATABASE_URL", "has invalid percent-encoding in its host or password");
    }
    parts.push(...url.searchParams.getAll("host"), ...url.searchParams.getAll("password"));
    if (parts.some((part) => PLACEHOLDER_SECRET.test(part)))
      invalid("DATABASE_URL", `has a host or password that ${PLACEHOLDER_REASON}`);
    return url;
  });
  // ALLOW_INSECURE_INTERNAL_DB=true also trusts single-label hosts (`postgres:5432` in Docker
  // Compose) without TLS. Any dotted name or IP that is not loopback still needs sslmode.
  const allowInternalDb = settle(() => flag("ALLOW_INSECURE_INTERNAL_DB"));
  settle(() => {
    const url = ok(db);
    const allowInternal = ok(allowInternalDb);
    const localDb = [decodeURIComponent(url.hostname), ...url.searchParams.getAll("host")].every(
      (dbHost) =>
        dbHost.startsWith("/") ||
        LOOPBACK_DB_HOSTS.includes(dbHost.toLowerCase()) ||
        (allowInternal && INTERNAL_DB_HOST.test(dbHost)),
    );
    const sslModes = url.searchParams.getAll("sslmode");
    if (
      production &&
      !localDb &&
      (sslModes.length === 0 || sslModes.some((mode) => !TLS_SSL_MODES.includes(mode)))
    )
      invalid(
        "DATABASE_URL (sslmode)",
        "production PostgreSQL URL needs sslmode=require, verify-ca, or verify-full",
      );
  });
  const host = settle(() => {
    const value = env.HOST === undefined ? "0.0.0.0" : required("HOST");
    if (!isIP(value) && !/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*$/.test(value))
      invalid("HOST", "must be an IP address or a host name");
    return value;
  });
  // ALLOW_COEXISTENT_ADMIN_HMAC=true lets CLI and BFF automation sign with ADMIN_HMAC_SECRET
  // while people sign in through console OIDC. OAuth bearer settings still conflict with OIDC.
  const coexistentAdminHmac = settle(() => flag("ALLOW_COEXISTENT_ADMIN_HMAC"));
  const consoleOidc = settle(() => {
    const staticKeys = ok(coexistentAdminHmac)
      ? STANDALONE_ADMIN_AUTH_ENV_KEYS.filter((key) => key !== "ADMIN_HMAC_SECRET")
      : STANDALONE_ADMIN_AUTH_ENV_KEYS;
    const mode = foreign("CONSOLE_OIDC_ENABLED", () =>
      assertUnambiguousAdminAuthMode(env, staticKeys),
    );
    if (mode === "off") {
      const stray = Object.keys(env).find(
        (key) =>
          key.startsWith("CONSOLE_OIDC_") &&
          key !== "CONSOLE_OIDC_ENABLED" &&
          env[key] !== undefined,
      );
      if (stray)
        invalid(
          `${stray} (CONSOLE_OIDC_ENABLED is not true)`,
          "is only used when CONSOLE_OIDC_ENABLED=true; remove it",
        );
      return undefined;
    }
    return foreign("CONSOLE_OIDC_*", () =>
      validateConsoleOidcConfig(env, {
        allowLoopbackHttp: !production && env.CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP === "true",
        storeScope: "required",
        allowedActorKinds: ["person"],
        allowedRoles: ["owner", "admin", "member"],
        roleMap: { owner: "lead", admin: "lead", member: "moderator" },
      }),
    );
  });
  const consoleS2s = settle(() => consoleS2sConfig(consoleOidc));
  const oauth = settle(() => {
    if (!["OAUTH_ISSUER_URL", "OAUTH_JWKS_URL", "OAUTH_AUDIENCE"].some((k) => env[k] !== undefined))
      return undefined;
    const [issuer, jwksUrl, audience] = each(
      () => webUrl("OAUTH_ISSUER_URL"),
      () => webUrl("OAUTH_JWKS_URL"),
      () => required("OAUTH_AUDIENCE"),
    );
    return { issuer, jwksUrl, audience };
  });
  const mediaS3Names = ["ENDPOINT", "BUCKET", "REGION", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"].map(
    (k) => "MEDIA_S3_" + k,
  );
  const mediaS3Configured = mediaS3Names.some((name) => env[name] !== undefined);
  const media = settle(() => {
    if (!mediaS3Configured) return undefined;
    // A half-set MEDIA_S3_* group is one mistake, so it is one problem naming every missing name.
    const unset = mediaS3Names.filter((name) => !env[name]);
    if (unset.length > 0)
      invalid(unset[0]!, `MEDIA_S3_* is only partly set; set ${unset.join(", ")}`);
    const [endpoint, bucket, region, accessKeyId, secretAccessKey] = each(
      () => webUrl("MEDIA_S3_ENDPOINT", true),
      () =>
        matches(
          "MEDIA_S3_BUCKET",
          /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
          "must be an S3 bucket name: 3 to 63 lowercase letters, digits, . or -",
        ),
      () => matches("MEDIA_S3_REGION", /^[a-z0-9-]+$/, "must be a region such as us-east-1"),
      () =>
        matches(
          "MEDIA_S3_ACCESS_KEY_ID",
          /^[A-Za-z0-9_-]+$/,
          "must use only letters, digits, _ and -",
          credential,
        ),
      () => credential("MEDIA_S3_SECRET_ACCESS_KEY"),
    );
    return { endpoint, bucket, region, accessKeyId, secretAccessKey };
  });
  const mediaStorageDir = settle(() => {
    if (env.MEDIA_STORAGE_DIR === undefined) return undefined;
    const dir = required("MEDIA_STORAGE_DIR");
    if (mediaS3Configured)
      invalid(
        "MEDIA_STORAGE_DIR (conflicts with MEDIA_S3_*)",
        "set MEDIA_STORAGE_DIR or MEDIA_S3_*, not both",
      );
    if (!dir.startsWith("/")) invalid("MEDIA_STORAGE_DIR", "must be an absolute path");
    return dir;
  });
  const durableMedia = mediaS3Configured || env.MEDIA_STORAGE_DIR !== undefined;
  // HS256 admin sessions are opt-in: SHOPIFY_CLIENT_ID alone may exist only for extensions or OIDC.
  const shopifyAdminRole = settle(() => {
    const role = env.SHOPIFY_ADMIN_SESSION_ROLE ?? "moderator";
    if (role !== "moderator" && role !== "lead")
      invalid("SHOPIFY_ADMIN_SESSION_ROLE", "must be moderator or lead");
    return role;
  });
  const shopifyLeadUserIds = settle(() =>
    (env.SHOPIFY_LEAD_USER_IDS ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map(
        (entry) =>
          parseShopifyUserId(entry) ??
          invalid("SHOPIFY_LEAD_USER_IDS", "must be a comma-separated list of Shopify user ids"),
      ),
  );
  const shopifyAdminSession = settle(
    ():
      | { readonly role: "moderator" | "lead"; readonly leadUserIds: readonly string[] }
      | undefined => {
      if (!flag("SHOPIFY_ADMIN_SESSION_AUTH_ENABLED")) return undefined;
      if (!shopifyConfigured)
        invalid(
          "SHOPIFY_ADMIN_SESSION_AUTH_ENABLED",
          "needs SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET",
        );
      return { role: ok(shopifyAdminRole), leadUserIds: [...new Set(ok(shopifyLeadUserIds))] };
    },
  );
  settle(() => {
    if (!flag("ALLOW_IN_MEMORY_MEDIA") && !durableMedia && production)
      invalid(
        "MEDIA_S3_* (or MEDIA_STORAGE_DIR, or ALLOW_IN_MEMORY_MEDIA=true)",
        "production needs MEDIA_STORAGE_DIR or MEDIA_S3_* so uploads survive a restart",
      );
  });
  const billingMode = settle((): BillingMode =>
    env.BILLING_MODE === undefined
      ? shopifyConfigured
        ? "shopify"
        : "disabled"
      : (BILLING_MODES.find((mode) => mode === env.BILLING_MODE) ??
        invalid("BILLING_MODE", `must be ${BILLING_MODES.join(" or ")}`)),
  );
  const defaultSenderDomain = settle(() => {
    if (env.DEFAULT_SENDER_DOMAIN === undefined) {
      const live = ok(mail);
      return live && live.provider !== "shadow_sink"
        ? invalid(
            "DEFAULT_SENDER_DOMAIN (required with a live MAIL_PROVIDER)",
            "is required when MAIL_PROVIDER sends real mail",
          )
        : undefined;
    }
    return matches("DEFAULT_SENDER_DOMAIN", DOMAIN_NAME, "must be a domain such as example.com");
  });
  const defaultSupportEmail = settle(() => {
    if (env.DEFAULT_SUPPORT_EMAIL === undefined) return undefined;
    const email = required("DEFAULT_SUPPORT_EMAIL");
    if (!DOMAIN_NAME.test(EMAIL_ADDRESS.exec(email)?.[1] ?? ""))
      invalid("DEFAULT_SUPPORT_EMAIL", "must be an email address with a valid domain");
    return email;
  });
  const shopifyShellSecret = settle(() =>
    env.REVIEWS_SHOPIFY_SHELL_SECRET !== undefined
      ? matches("REVIEWS_SHOPIFY_SHELL_SECRET", /^\S*$/, "must not contain whitespace", secret)
      : undefined,
  );
  const shopifyShellUrl = settle(() => {
    if (env.REVIEWS_SHOPIFY_SHELL_URL === undefined) return undefined;
    const url = webUrl("REVIEWS_SHOPIFY_SHELL_URL", true);
    if (env.REVIEWS_SHOPIFY_SHELL_SECRET === undefined)
      invalid(
        "REVIEWS_SHOPIFY_SHELL_URL (requires REVIEWS_SHOPIFY_SHELL_SECRET)",
        "needs REVIEWS_SHOPIFY_SHELL_SECRET",
      );
    return url;
  });
  // The pixel forwarder pins DNS and sends over HTTPS only, in every environment.
  const pixelIngestUrl = settle(() => {
    if (env.ARCHWAY_PIXEL_INGEST_URL === undefined) return undefined;
    const url = webUrl("ARCHWAY_PIXEL_INGEST_URL");
    if (new URL(url).protocol !== "https:")
      invalid("ARCHWAY_PIXEL_INGEST_URL", "must be an https URL");
    return url;
  });
  const ratingSyncScope = settle((): "product" | "group_rollup" =>
    env.REVIEWS_RATING_SYNC_SCOPE === undefined || env.REVIEWS_RATING_SYNC_SCOPE === "product"
      ? "product"
      : env.REVIEWS_RATING_SYNC_SCOPE === "group_rollup"
        ? "group_rollup"
        : invalid("REVIEWS_RATING_SYNC_SCOPE", "must be product or group_rollup"),
  );
  const httpWorkers = settle(() => {
    const workers = number("HTTP_WORKERS", 1, 32);
    // Each worker holds its own in-memory media, so an upload is missing on every other worker.
    if (workers > 1 && !durableMedia)
      invalid(
        "HTTP_WORKERS (more than 1 needs MEDIA_STORAGE_DIR or MEDIA_S3_*)",
        "more than 1 worker needs MEDIA_STORAGE_DIR or MEDIA_S3_*",
      );
    return workers;
  });
  const backgroundWorker = settle(() => !flag("REVIEWS_DISABLE_BACKGROUND_WORKER"));
  const databasePoolMax = settle(() => {
    const max = number("DATABASE_POOL_MAX", 20, 100);
    // The maintenance leader lock holds one connection while its stages query the same pool.
    if (ok(backgroundWorker) && max < 2)
      invalid(
        "DATABASE_POOL_MAX (background maintenance needs at least 2)",
        "must be at least 2 while the background worker runs",
      );
    return max;
  });
  const aiGenerationRateLimitPerMinute = settle(() =>
    number("AI_GENERATION_RATE_LIMIT_PER_MINUTE", 30, 10_000, 0),
  );
  const port = settle(() => number("PORT", 3000, 65535));
  const appBaseUrl = settle(() => webUrl("APP_BASE_URL", true));
  const keyringMasters = settle(() => parseKeyringMasters(required("KEYRING_JSON")));
  const keyringPrimaryKeyId = settle(() => required("KEYRING_PRIMARY_KEY_ID"));
  const keyring = settle(() => {
    const masters = ok(keyringMasters);
    const primary = ok(keyringPrimaryKeyId);
    if (!Object.hasOwn(masters, primary))
      invalid("KEYRING_PRIMARY_KEY_ID", "must name a key in KEYRING_JSON");
    return derivedKeyring(masters, primary);
  });
  const checkoutSigningSecret = settle(() => secret("CHECKOUT_SIGNING_SECRET"));
  const senderHmacSecret = settle(() => secret("SENDER_HMAC_SECRET"));
  const billingTestMode = settle(() => flag("SHOPIFY_BILLING_TEST_MODE"));
  const requireStrictDbRole = settle(() =>
    flag("REQUIRE_STRICT_DB_ROLE", env.NODE_ENV === "production"),
  );
  const trustProxyHops = settle(() => number("TRUST_PROXY_HOPS", 0, MAX_PROXY_HOPS, 0));
  const mediaCacheMaxAgeSec = settle(() => number("MEDIA_CACHE_MAX_AGE_SEC", 300, 3600, 0));
  const sesWebhookSecret = settle(() =>
    env.SES_WEBHOOK_SECRET !== undefined ? secret("SES_WEBHOOK_SECRET") : undefined,
  );
  const studioBaseUrl = settle(() =>
    env.STUDIO_BASE_URL !== undefined ? webUrl("STUDIO_BASE_URL", true) : undefined,
  );
  const adminHmacSecret = settle(() =>
    env.ADMIN_HMAC_SECRET !== undefined ? secret("ADMIN_HMAC_SECRET") : undefined,
  );
  const workerIntervalMs = settle(() => number("WORKER_INTERVAL_MS", 60000, 2147483647));
  const publicReadRateLimitPerMinute = settle(() =>
    number("PUBLIC_READ_RATE_LIMIT_PER_MINUTE", 600, 100_000, 0),
  );
  const adminRateLimitPerMinute = settle(() =>
    number("ADMIN_RATE_LIMIT_PER_MINUTE", 600, 100_000, 0),
  );
  const publicEndpointRateLimitPerMinute = settle(() =>
    number("PUBLIC_ENDPOINT_RATE_LIMIT_PER_MINUTE", 1200, 100_000, 0),
  );
  const checkoutRenderRateLimitPerMinute = settle(() =>
    number("CHECKOUT_RENDER_RATE_LIMIT_PER_MINUTE", 12_000, 1_000_000, 0),
  );
  const publicWriteIpRateLimitPerMinute = settle(() =>
    number("PUBLIC_WRITE_IP_RATE_LIMIT_PER_MINUTE", 30, 100_000, 0),
  );
  const aiGenerationTenantRateLimitPerMinute = settle(() =>
    number(
      "AI_GENERATION_TENANT_RATE_LIMIT_PER_MINUTE",
      ok(aiGenerationRateLimitPerMinute),
      100_000,
      0,
    ),
  );
  if (problems.length > 0) throw runtimeConfigError(problems);
  const c = passed({
    databaseUrl,
    databasePoolMax,
    host,
    port,
    appBaseUrl,
    keyring,
    checkoutSigningSecret,
    senderHmacSecret,
    billingMode,
    billingTestMode,
    defaultSenderDomain,
    defaultSupportEmail,
    requireStrictDbRole,
    trustProxyHops,
    mediaCacheMaxAgeSec,
    shopifyApiVersion,
    shadowMode,
    shadowSinkUrl,
    cdnPurge,
    storefrontRevalidate,
    mail,
    sms,
    emailOptOut,
    ai,
    video,
    resendWebhookSecretsList,
    sesWebhookSecret,
    shopify,
    shopifyShellSecret,
    shopifyShellUrl,
    pixelIngestUrl,
    studioBaseUrl,
    ratingSyncScope,
    shopifyAppRedirectUrl,
    shopifyAdminSession,
    commerce,
    adminHmacSecret,
    oauth,
    consoleOidc,
    consoleS2s,
    media,
    mediaStorageDir,
    workerIntervalMs,
    backgroundWorker,
    httpWorkers,
    publicReadRateLimitPerMinute,
    adminRateLimitPerMinute,
    publicEndpointRateLimitPerMinute,
    checkoutRenderRateLimitPerMinute,
    publicWriteIpRateLimitPerMinute,
    aiGenerationRateLimitPerMinute,
    aiGenerationTenantRateLimitPerMinute,
  });
  return {
    databaseUrl: c.databaseUrl,
    databasePoolMax: c.databasePoolMax,
    host: c.host,
    port: c.port,
    appBaseUrl: c.appBaseUrl,
    keyring: c.keyring,
    checkoutSigningSecret: c.checkoutSigningSecret,
    senderHmacSecret: c.senderHmacSecret,
    billingMode: c.billingMode,
    billingTestMode: c.billingTestMode,
    ...(c.defaultSenderDomain !== undefined ? { defaultSenderDomain: c.defaultSenderDomain } : {}),
    ...(c.defaultSupportEmail !== undefined ? { defaultSupportEmail: c.defaultSupportEmail } : {}),
    requireStrictDbRole: c.requireStrictDbRole,
    trustProxyHops: c.trustProxyHops,
    mediaCacheMaxAgeSec: c.mediaCacheMaxAgeSec,
    shopifyApiVersion: c.shopifyApiVersion,
    shadowMode: c.shadowMode,
    ...(c.shadowSinkUrl !== undefined ? { shadowSinkUrl: c.shadowSinkUrl } : {}),
    ...(c.cdnPurge ? { cdnPurge: c.cdnPurge } : {}),
    ...(c.storefrontRevalidate ? { storefrontRevalidate: c.storefrontRevalidate } : {}),
    ...(c.mail ? { mail: c.mail } : {}),
    ...(c.sms ? { sms: c.sms } : {}),
    ...(c.emailOptOut ? { emailOptOut: c.emailOptOut } : {}),
    ...(c.ai ? { ai: c.ai } : {}),
    ...(c.video ? { video: c.video } : {}),
    ...(c.resendWebhookSecretsList ? { resendWebhookSecrets: c.resendWebhookSecretsList } : {}),
    ...(c.sesWebhookSecret !== undefined ? { sesWebhookSecret: c.sesWebhookSecret } : {}),
    ...(c.shopify ? { shopify: c.shopify } : {}),
    ...(c.shopifyShellSecret ? { shopifyShellSecret: c.shopifyShellSecret } : {}),
    ...(c.shopifyShellUrl ? { shopifyShellUrl: c.shopifyShellUrl } : {}),
    ...(c.pixelIngestUrl ? { pixelIngestUrl: c.pixelIngestUrl } : {}),
    ...(c.studioBaseUrl !== undefined ? { studioBaseUrl: c.studioBaseUrl } : {}),
    ratingSyncScope: c.ratingSyncScope,
    ...(c.shopifyAppRedirectUrl ? { shopifyAppRedirectUrl: c.shopifyAppRedirectUrl } : {}),
    ...(c.shopifyAdminSession ? { shopifyAdminSession: c.shopifyAdminSession } : {}),
    ...(c.commerce ? { commerce: c.commerce } : {}),
    ...(c.adminHmacSecret !== undefined ? { adminHmacSecret: c.adminHmacSecret } : {}),
    ...(c.oauth ? { oauth: c.oauth } : {}),
    ...(c.consoleOidc ? { consoleOidc: c.consoleOidc } : {}),
    ...(c.consoleS2s ? { consoleS2s: c.consoleS2s } : {}),
    media: c.media,
    ...(c.mediaStorageDir !== undefined ? { mediaStorageDir: c.mediaStorageDir } : {}),
    workerIntervalMs: c.workerIntervalMs,
    backgroundWorker: c.backgroundWorker,
    httpWorkers: c.httpWorkers,
    publicReadRateLimitPerMinute: c.publicReadRateLimitPerMinute,
    adminRateLimitPerMinute: c.adminRateLimitPerMinute,
    publicEndpointRateLimitPerMinute: c.publicEndpointRateLimitPerMinute,
    checkoutRenderRateLimitPerMinute: c.checkoutRenderRateLimitPerMinute,
    publicWriteIpRateLimitPerMinute: c.publicWriteIpRateLimitPerMinute,
    aiGenerationRateLimitPerMinute: c.aiGenerationRateLimitPerMinute,
    aiGenerationTenantRateLimitPerMinute: c.aiGenerationTenantRateLimitPerMinute,
  };
}
export type RuntimeConfig = ReturnType<typeof parseRuntimeConfig>;
