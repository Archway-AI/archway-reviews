import {
  createHash,
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { Clock } from "../domain/deadline.ts";
import type { ReplayNonceStore } from "../store/replay-nonces.ts";
import {
  CONSOLE_IDENTIFIER_RE as IDENTIFIER,
  canonicalConsoleStoreId,
  normalizeUuidLower,
} from "../domain/console-app.ts";
import type { AdminAuthContext } from "./admin-profile.ts";

export type AdminAuthFailureStatus = 400 | 401 | 403 | 503;
export interface AdminAuthFailure {
  readonly ok: false;
  readonly status: AdminAuthFailureStatus;
  readonly error: string;
}
export type AdminAuthResult =
  { readonly ok: true; readonly context: AdminAuthContext } | AdminAuthFailure;

export function authFailure(status: AdminAuthFailureStatus, error: string): AdminAuthFailure {
  return { ok: false, status, error };
}

export const UNAUTHORIZED = authFailure(401, "unauthorized");
const FORBIDDEN = authFailure(403, "forbidden");
const STORE_SELECTION_REQUIRED = authFailure(403, "store_selection_required");
const OIDC_UNAVAILABLE = authFailure(503, "console_oidc_unavailable");

const IPV4_CURRENT_NETWORK = 0;
const IPV4_RFC1918_CLASS_A = 10;
const IPV4_CGNAT_FIRST = 100;
const IPV4_CGNAT_SECOND_MIN = 64;
const IPV4_CGNAT_SECOND_MAX = 127;
const IPV4_LOOPBACK = 127;
const IPV4_LINK_LOCAL_FIRST = 169;
const IPV4_LINK_LOCAL_SECOND = 254;
const IPV4_RFC1918_CLASS_B_FIRST = 172;
const IPV4_RFC1918_CLASS_B_SECOND_MIN = 16;
const IPV4_RFC1918_CLASS_B_SECOND_MAX = 31;
const IPV4_RFC1918_CLASS_C_FIRST = 192;
const IPV4_RFC1918_CLASS_C_SECOND = 168;
const IPV4_BENCHMARK_FIRST = 198;
const IPV4_MULTICAST_AND_RESERVED_MIN = 224;

const IPV6_IPV4_MAPPED_GROUP5 = 0xffff;
const IPV6_NAT64_PREFIX_GROUP0 = 0x0064;
const IPV6_NAT64_PREFIX_GROUP1 = 0xff9b;
const IPV6_GLOBAL_UNICAST_MASK = 0xe000;
const IPV6_GLOBAL_UNICAST_PREFIX = 0x2000;
const IPV6_IETF_PROTOCOL_GROUP0 = 0x2001;
const IPV6_IETF_PROTOCOL_GROUP1_MASK = 0xfe00;
const IPV6_DOCUMENTATION_GROUP1 = 0x0db8;
const IPV6_6TO4_GROUP0 = 0x2002;
const IPV6_TEST_3FFF_GROUP0 = 0x3fff;
const IPV6_TEST_3FFF_GROUP1_MASK = 0xf000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(?:0|[1-9]\d{0,2})$/.test(part))) return null;
  const [a = 0, b = 0, c = 0, d = 0] = parts.map(Number);
  return [a, b, c, d].every((octet) => octet <= 255) ? [a, b, c, d] : null;
}

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  const isCurrentOrLoopback = a === IPV4_CURRENT_NETWORK || a === IPV4_LOOPBACK;
  const isPrivateRfc1918 =
    a === IPV4_RFC1918_CLASS_A ||
    (a === IPV4_RFC1918_CLASS_B_FIRST &&
      b >= IPV4_RFC1918_CLASS_B_SECOND_MIN &&
      b <= IPV4_RFC1918_CLASS_B_SECOND_MAX) ||
    (a === IPV4_RFC1918_CLASS_C_FIRST && b === IPV4_RFC1918_CLASS_C_SECOND);
  const isCarrierGradeNat =
    a === IPV4_CGNAT_FIRST && b >= IPV4_CGNAT_SECOND_MIN && b <= IPV4_CGNAT_SECOND_MAX;
  const isLinkLocal = a === IPV4_LINK_LOCAL_FIRST && b === IPV4_LINK_LOCAL_SECOND;
  const isIetfProtocolOrTestNet =
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === IPV4_BENCHMARK_FIRST && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
  return (
    isCurrentOrLoopback ||
    isPrivateRfc1918 ||
    isCarrierGradeNat ||
    isLinkLocal ||
    isIetfProtocolOrTestNet ||
    a >= IPV4_MULTICAST_AND_RESERVED_MIN
  );
}

function parseIpv6Side(side: string): number[] | null {
  if (side === "") return [];
  const out: number[] = [];
  for (const token of side.split(":")) {
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    out.push(Number.parseInt(token, 16));
  }
  return out;
}

function expandIpv6Groups(raw: string): readonly number[] | null {
  let input = raw.toLowerCase();
  const lastColon = input.lastIndexOf(":");
  if (lastColon !== -1 && input.includes(".")) {
    const octets = parseIpv4Octets(input.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = input.split("::");
  if (halves.length > 2) return null;
  const left = parseIpv6Side(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseIpv6Side(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

export function isBlockedIpAddress(rawIp: string): boolean {
  if (typeof rawIp !== "string" || rawIp.length === 0 || rawIp.trim() !== rawIp) return true;
  if (rawIp.includes("%")) return true;
  let candidate = rawIp;
  if (rawIp.startsWith("[") || rawIp.endsWith("]")) {
    if (!rawIp.startsWith("[") || !rawIp.endsWith("]")) return true;
    candidate = rawIp.slice(1, -1);
    if (isIP(candidate) !== 6) return true;
  }
  const kind = isIP(candidate);
  if (kind === 4) return isBlockedIpv4(candidate);
  if (kind !== 6) return true;
  const groups = expandIpv6Groups(candidate);
  if (!groups || groups.length !== 8) return true;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const low32 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
  const zeroMiddleGroups = g2 === 0 && g3 === 0 && g4 === 0;
  const isIpv4Mapped = g0 === 0 && g1 === 0 && zeroMiddleGroups && g5 === IPV6_IPV4_MAPPED_GROUP5;
  if (isIpv4Mapped) return isBlockedIpv4(low32);
  const isNat64WellKnown =
    g0 === IPV6_NAT64_PREFIX_GROUP0 &&
    g1 === IPV6_NAT64_PREFIX_GROUP1 &&
    zeroMiddleGroups &&
    g5 === 0;
  if (isNat64WellKnown) return isBlockedIpv4(low32);
  const isGlobalUnicast = (g0 & IPV6_GLOBAL_UNICAST_MASK) === IPV6_GLOBAL_UNICAST_PREFIX;
  if (!isGlobalUnicast) return true;
  const isIetfProtocolBlock =
    g0 === IPV6_IETF_PROTOCOL_GROUP0 && (g1 & IPV6_IETF_PROTOCOL_GROUP1_MASK) === 0;
  const isDocumentationBlock = g0 === IPV6_IETF_PROTOCOL_GROUP0 && g1 === IPV6_DOCUMENTATION_GROUP1;
  const is6to4Block = g0 === IPV6_6TO4_GROUP0;
  const isTest3fffBlock = g0 === IPV6_TEST_3FFF_GROUP0 && (g1 & IPV6_TEST_3FFF_GROUP1_MASK) === 0;
  return isIetfProtocolBlock || isDocumentationBlock || is6to4Block || isTest3fffBlock;
}

function isLoopbackAddress(ip: string): boolean {
  if (isIP(ip) === 4) return parseIpv4Octets(ip)?.[0] === 127;
  const groups = isIP(ip) === 6 ? expandIpv6Groups(ip) : null;
  return groups?.every((group, i) => group === (i === 7 ? 1 : 0)) === true;
}

const STRICT_HTTPS_AUTHORITY = /^https:\/\/[^/:@]+(?:\/|$)/;
const STRICT_LOOPBACK_HTTP = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/|$)/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa"];
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DOT_SEGMENTS = new Set([".", "..", "%2e", ".%2e", "%2e.", "%2e%2e"]);

function hasDotSegment(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return true;
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  return (
    pathStart !== -1 &&
    rawUrl
      .slice(pathStart)
      .split("/")
      .some((segment) => DOT_SEGMENTS.has(segment.toLowerCase()))
  );
}

export function parseStrictCanonicalHttpsUrl(
  rawUrl: string,
  options: { readonly maxLength?: number; readonly allowLoopbackHttp?: boolean } = {},
): URL | null {
  if (
    typeof rawUrl !== "string" ||
    !rawUrl ||
    rawUrl.length > (options.maxLength ?? 512) ||
    !/^[\x21-\x7e]+$/.test(rawUrl) ||
    /[\\?#]/.test(rawUrl) ||
    hasDotSegment(rawUrl)
  )
    return null;
  const isHttps = STRICT_HTTPS_AUTHORITY.test(rawUrl);
  const loopback = options.allowLoopbackHttp === true ? STRICT_LOOPBACK_HTTP.exec(rawUrl) : null;
  if (!isHttps && !loopback) return null;
  if (loopback && Number(loopback[1]) > 65_535) return null;
  const parsed = URL.parse(rawUrl);
  if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname.includes("//")) return null;
  const canonical = rawUrl.endsWith("/") || parsed.pathname !== "/" ? parsed.href : parsed.origin;
  if (rawUrl !== canonical) return null;
  if (!isHttps) return parsed.protocol === "http:" && parsed.port !== "" ? parsed : null;
  if (parsed.protocol !== "https:" || parsed.port !== "") return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host || host.startsWith(".") || host.endsWith(".") || host.includes("..")) return null;
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)))
    return null;
  if (isIP(host) !== 0) return isBlockedIpAddress(host) ? null : parsed;
  const labels = host.split(".");
  if (labels.length < 2) return null;
  return labels.every((label) => !label.startsWith("xn--") && DNS_LABEL.test(label))
    ? parsed
    : null;
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

function familyOf(option: unknown): 4 | 6 | undefined {
  if (option === 4 || option === "IPv4") return 4;
  if (option === 6 || option === "IPv6") return 6;
  return undefined;
}

export function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  const pinned = addresses.map(({ address, family }) => {
    if (isIP(address) !== family) throw new Error("Pinned address does not match its family");
    return { address, family };
  });
  if (pinned.length === 0) throw new Error("No pinned addresses");
  return (_hostname, options, callback) => {
    const wanted = familyOf(options.family);
    const matches = wanted ? pinned.filter((entry) => entry.family === wanted) : pinned;
    const first = matches[0];
    if (!first) {
      const error: NodeJS.ErrnoException = new Error("No pinned address for requested family");
      error.code = "ENOTFOUND";
      if (options.all) callback(error, []);
      else callback(error, "", 0);
    } else if (options.all) callback(null, matches);
    else callback(null, first.address, first.family);
  };
}

export const JWKS_MAX_BYTES = 256 * 1024;
export const JWKS_TIMEOUT_MS = 5000;

class JwksUnavailableError extends Error {}

export type ResolveHost = (hostname: string) => Promise<readonly ResolvedAddress[]>;
export interface JwksTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: AsyncIterable<Uint8Array>;
  destroy(): void;
}
export type JwksTransport = (
  url: URL,
  init: {
    readonly lookup: LookupFunction;
    readonly servername?: string;
    readonly signal: AbortSignal;
  },
) => Promise<JwksTransportResponse>;
export type JwksFetch = (url: string, signal?: AbortSignal) => Promise<unknown>;

const resolveWithDns: ResolveHost = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).flatMap(({ address, family }) =>
    family === 4 || family === 6 ? [{ address, family }] : [],
  );

const nodeTransport: JwksTransport = (url, init) =>
  new Promise((resolve, reject) => {
    const options = {
      method: "GET",
      agent: false,
      lookup: init.lookup,
      signal: init.signal,
      headers: { accept: "application/json" },
    } as const;
    const onResponse = (res: IncomingMessage) =>
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: res,
        destroy: () => {
          res.on("error", () => {});
          res.destroy();
          req.destroy();
        },
      });
    const req =
      url.protocol === "https:"
        ? httpsRequest(
            url,
            {
              ...options,
              rejectUnauthorized: true,
              ...(init.servername ? { servername: init.servername } : {}),
            },
            onResponse,
          )
        : httpRequest(url, options, onResponse);
    req.on("error", reject);
    req.end();
  });

function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new JwksUnavailableError("JWKS fetch timeout"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new JwksUnavailableError("JWKS fetch timeout"));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        if (signal.aborted) throw new JwksUnavailableError("JWKS fetch timeout");
        return work();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function readCappedBody(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > JWKS_MAX_BYTES) throw new JwksUnavailableError("JWKS response too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function pinnedJwksFetch(
  resolveHost: ResolveHost = resolveWithDns,
  transport: JwksTransport = nodeTransport,
  options: { readonly allowLoopbackHttp?: boolean } = {},
): JwksFetch {
  const allowLoopback = options.allowLoopbackHttp === true;
  return async (rawUrl, callerSignal) => {
    const own = callerSignal ? undefined : new AbortController();
    const timer = own && setTimeout(() => own.abort(), JWKS_TIMEOUT_MS);
    const signal = callerSignal ?? (own as AbortController).signal;
    try {
      const url = parseStrictCanonicalHttpsUrl(rawUrl, {
        maxLength: 1024,
        allowLoopbackHttp: allowLoopback,
      });
      if (!url) throw new JwksUnavailableError("JWKS URL rejected");
      const host = url.hostname.replace(/^\[|\]$/g, "");
      const literal = isIP(host);
      const addresses: readonly ResolvedAddress[] =
        literal === 4 || literal === 6
          ? [{ address: host, family: literal }]
          : await untilAborted(() => resolveHost(host), signal);
      const loopbackHost = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
      if (
        addresses.length === 0 ||
        addresses.some(
          ({ address, family }) =>
            (family !== 4 && family !== 6) ||
            isIP(address) !== family ||
            (loopbackHost ? !isLoopbackAddress(address) : isBlockedIpAddress(address)),
        )
      )
        throw new JwksUnavailableError("JWKS host resolves to a blocked address");
      if (signal.aborted) throw new JwksUnavailableError("JWKS fetch timeout");
      const pending = transport(url, {
        lookup: createPinnedLookup(addresses),
        ...(literal ? {} : { servername: host }),
        signal,
      });
      const response = await untilAborted(() => pending, signal).catch((error: unknown) => {
        void pending.then(
          (late) => late.destroy(),
          () => {},
        );
        throw error;
      });
      try {
        if (response.status < 200 || response.status >= 300)
          throw new JwksUnavailableError("JWKS fetch refused");
        const declared = response.headers["content-length"];
        if (
          declared !== undefined &&
          (typeof declared !== "string" ||
            !/^\d+$/.test(declared) ||
            Number(declared) > JWKS_MAX_BYTES)
        )
          throw new JwksUnavailableError("JWKS response too large");
        const bytes = await untilAborted(() => readCappedBody(response.body), signal);
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } finally {
        response.destroy();
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

export function applyAdminResponseHeaders(headers: Headers): Headers {
  headers.set("cache-control", "private, no-store");
  const vary = (headers.get("vary") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!vary.some((value) => value === "*" || value.toLowerCase() === "authorization"))
    vary.push("Authorization");
  headers.set("vary", vary.join(", "));
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  return headers;
}

function validTimeout(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 1000 && ms <= 600_000;
}

/**
 * Keep-alive exceeds standard 60 s load-balancer idle timeouts so the balancer closes idle sockets
 * instead of Node. Headers time out after keep-alive, and a full request times out at 30 s.
 */
export function hardenNodeHttpServer(
  server: Server,
  options: {
    readonly keepAliveTimeoutMs?: number;
    readonly headersTimeoutMs?: number;
    readonly requestTimeoutMs?: number;
  } = {},
): Server {
  const keepAlive = options.keepAliveTimeoutMs ?? 65_000;
  const headers = options.headersTimeoutMs ?? 66_000;
  const request = options.requestTimeoutMs ?? 30_000;
  if (
    !validTimeout(keepAlive) ||
    !validTimeout(headers) ||
    !validTimeout(request) ||
    headers <= keepAlive
  )
    throw new RangeError("Invalid HTTP server timeouts");
  server.keepAliveTimeout = keepAlive;
  server.headersTimeout = headers;
  server.requestTimeout = request;
  return server;
}

export type ConsoleOidcMode = "off" | "on" | "invalid";
type Env = Readonly<Record<string, string | undefined>>;

export function consoleOidcMode(env: Env): ConsoleOidcMode {
  const value = env.CONSOLE_OIDC_ENABLED;
  if (value === undefined || value === "" || value === "false") return "off";
  return value === "true" ? "on" : "invalid";
}

export function assertUnambiguousAdminAuthMode(
  env: Env,
  staticSecretEnvKeys: readonly string[],
): Exclude<ConsoleOidcMode, "invalid"> {
  const mode = consoleOidcMode(env);
  if (mode === "invalid") throw new Error("Invalid or missing CONSOLE_OIDC_ENABLED");
  const conflict = staticSecretEnvKeys.find((key) => env[key] !== undefined);
  if (mode === "on" && conflict)
    throw new Error(`Invalid or missing CONSOLE_OIDC_ENABLED (conflicts with ${conflict})`);
  return mode;
}

export const CONSOLE_S2S_HEADERS = {
  timestamp: "x-archway-s2s-timestamp",
  nonce: "x-archway-s2s-nonce",
  signature: "x-archway-s2s-signature",
  orgId: "x-archway-org-id",
  storeId: "x-archway-store-id",
  workspace: "x-archway-workspace",
} as const;

const S2S_CREDENTIAL_HEADERS = [
  CONSOLE_S2S_HEADERS.signature,
  CONSOLE_S2S_HEADERS.timestamp,
  CONSOLE_S2S_HEADERS.nonce,
  "x-archway-admin-signature",
  "x-archway-timestamp",
];

function hasValue(headers: Headers, name: string): boolean {
  return (headers.get(name) ?? "").trim() !== "";
}

export function rejectDualCredentials(headers: Headers): AdminAuthFailure | null {
  return hasValue(headers, "authorization") &&
    S2S_CREDENTIAL_HEADERS.some((name) => hasValue(headers, name))
    ? authFailure(401, "dual_credentials_rejected")
    : null;
}

export function hasConsoleS2sCredential(headers: Headers): boolean {
  return [
    CONSOLE_S2S_HEADERS.signature,
    CONSOLE_S2S_HEADERS.timestamp,
    CONSOLE_S2S_HEADERS.nonce,
  ].some((name) => hasValue(headers, name));
}

export function extractBearerToken(headers: Headers): string | null {
  return /^Bearer ([^\s,]+)$/.exec(headers.get("authorization") ?? "")?.[1] ?? null;
}

export type ConsoleOrgRole = "owner" | "admin" | "member" | "viewer";
export type ConsoleActorKind = "person" | "agent";
export type LocalRole = "lead" | "moderator";
export type ConsoleRoleMap = Readonly<Partial<Record<ConsoleOrgRole, LocalRole>>>;

export function mapConsoleRole(
  orgRole: unknown,
  allowedRoles: readonly ConsoleOrgRole[],
  roleMap: ConsoleRoleMap,
): LocalRole | null {
  if (typeof orgRole !== "string" || !(allowedRoles as readonly string[]).includes(orgRole))
    return null;
  const local = Object.hasOwn(roleMap, orgRole) ? roleMap[orgRole as ConsoleOrgRole] : undefined;
  return local === "lead" || local === "moderator" ? local : null;
}

export interface ConsoleStoreBinding {
  readonly orgId: string;
  readonly storeId: string;
  readonly tenantId: string;
}

const MAX_STORE_BINDINGS = 10_000;

function bindingKey(orgId: string, storeId: string): string {
  return `${orgId}\0${storeId}`;
}

export function parseConsoleStoreBindingsJson(raw: string): readonly ConsoleStoreBinding[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_STORE_BINDINGS)
    throw new Error("store bindings must be a non-empty array");
  const seen = new Set<string>();
  return parsed.map((entry: unknown) => {
    if (!isPlainRecord(entry) || Object.keys(entry).length !== 3)
      throw new Error("store binding must be an object with orgId, storeId and tenantId");
    const { orgId, storeId, tenantId } = entry;
    if (
      typeof orgId !== "string" ||
      typeof storeId !== "string" ||
      !IDENTIFIER.test(orgId) ||
      !IDENTIFIER.test(storeId)
    )
      throw new Error("store binding has an invalid org or store id");
    const tenant = normalizeUuidLower(tenantId);
    if (!tenant) throw new Error("store binding tenantId must be a UUID");
    const canonicalStore = canonicalConsoleStoreId(storeId);
    if (!canonicalStore) throw new Error("store binding has an invalid org or store id");
    const binding = { orgId, storeId: canonicalStore, tenantId: tenant };
    const key = bindingKey(binding.orgId, binding.storeId);
    if (seen.has(key)) throw new Error("duplicate store binding");
    seen.add(key);
    return binding;
  });
}

export function indexStoreBindings(
  bindings: readonly ConsoleStoreBinding[],
): ReadonlyMap<string, string> {
  return new Map(bindings.map((b) => [bindingKey(b.orgId, b.storeId), b.tenantId]));
}

export interface ConsoleOidcConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  readonly jwksUrl: string;
  readonly maxTokenTtlSeconds: number;
  readonly allowLoopbackHttp: boolean;
  readonly storeScope: "required";
  readonly allowedActorKinds: readonly "person"[];
  readonly allowedRoles: readonly ConsoleOrgRole[];
  readonly roleMap: ConsoleRoleMap;
  readonly bindings?: readonly ConsoleStoreBinding[];
}

export interface ConsoleOidcConfigOptions {
  readonly allowLoopbackHttp?: boolean;
  readonly storeScope: "required";
  readonly allowedActorKinds: readonly "person"[];
  readonly allowedRoles: readonly ConsoleOrgRole[];
  readonly roleMap: ConsoleRoleMap;
  readonly maxTokenTtlSeconds?: number;
  readonly hasBindingResolver?: boolean;
}

function invalid(name: string): never {
  throw new Error(`Invalid or missing ${name}`);
}

function isCanonicalAudience(value: string, allowLoopbackHttp: boolean): boolean {
  const url = parseStrictCanonicalHttpsUrl(value, { maxLength: 512, allowLoopbackHttp });
  if (!url) return false;
  const canonical = url.pathname === "/" ? url.origin : url.origin + url.pathname;
  return value === canonical && !(url.pathname !== "/" && url.pathname.endsWith("/"));
}

export function validateConsoleOidcConfig(
  env: Env,
  options: ConsoleOidcConfigOptions,
): ConsoleOidcConfig {
  const allowLoopbackHttp = options.allowLoopbackHttp === true && env.NODE_ENV !== "production";
  const loopbackFlag = env.CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP;
  if (loopbackFlag !== undefined && loopbackFlag !== "true" && loopbackFlag !== "false")
    invalid("CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP");
  const urlOptions = { maxLength: 512, allowLoopbackHttp };
  const issuer = env.CONSOLE_OIDC_ISSUER ?? "";
  const issuerUrl = parseStrictCanonicalHttpsUrl(issuer, urlOptions);
  if (!issuerUrl || issuerUrl.origin !== issuer) invalid("CONSOLE_OIDC_ISSUER");
  const audience = env.CONSOLE_OIDC_AUDIENCE ?? "";
  if (!isCanonicalAudience(audience, allowLoopbackHttp)) invalid("CONSOLE_OIDC_AUDIENCE");
  const clientId = env.CONSOLE_OIDC_CLIENT_ID ?? "";
  if (!IDENTIFIER.test(clientId)) invalid("CONSOLE_OIDC_CLIENT_ID");
  const rawJwksUrl = env.CONSOLE_OIDC_JWKS_URL;
  const jwksUrl = parseStrictCanonicalHttpsUrl(
    rawJwksUrl === undefined || rawJwksUrl === "" ? `${issuer}/.well-known/jwks.json` : rawJwksUrl,
    urlOptions,
  );
  if (jwksUrl?.origin !== issuer) invalid("CONSOLE_OIDC_JWKS_URL");
  const ttlRaw = env.CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS;
  const maxTokenTtlSeconds =
    ttlRaw === undefined ? (options.maxTokenTtlSeconds ?? 3600) : Number(ttlRaw);
  if (
    (ttlRaw !== undefined && !/^[1-9]\d{1,3}$/.test(ttlRaw)) ||
    !Number.isSafeInteger(maxTokenTtlSeconds) ||
    maxTokenTtlSeconds < 60 ||
    maxTokenTtlSeconds > 3600
  )
    invalid("CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS");
  let bindings: readonly ConsoleStoreBinding[] | undefined;
  const bindingsRaw = env.CONSOLE_OIDC_STORE_BINDINGS_JSON;
  if (bindingsRaw !== undefined && bindingsRaw !== "") {
    try {
      bindings = parseConsoleStoreBindingsJson(bindingsRaw);
    } catch {
      invalid("CONSOLE_OIDC_STORE_BINDINGS_JSON");
    }
  } else if (options.hasBindingResolver !== true) invalid("CONSOLE_OIDC_STORE_BINDINGS_JSON");
  return {
    issuer,
    audience,
    clientId,
    jwksUrl: (jwksUrl as URL).href,
    maxTokenTtlSeconds,
    allowLoopbackHttp,
    storeScope: options.storeScope,
    allowedActorKinds: options.allowedActorKinds,
    allowedRoles: options.allowedRoles,
    roleMap: options.roleMap,
    ...(bindings ? { bindings } : {}),
  };
}

export interface OperatorPrincipal {
  readonly actor: string;
  readonly subject: string;
  readonly orgId: string;
  readonly storeId: string;
  readonly localRole: LocalRole;
  readonly tenantId: string;
  readonly allowedTenantIds: readonly [string];
}

export type ConsoleOidcResult =
  { readonly ok: true; readonly principal: OperatorPrincipal } | AdminAuthFailure;

export type ResolveStoreBinding = (lookup: {
  readonly orgId: string;
  readonly storeId: string;
  readonly subject: string;
  readonly orgRole: ConsoleOrgRole;
  readonly actorKind: ConsoleActorKind;
}) => Promise<string | null> | string | null;

export interface ConsoleOidcVerifierOptions {
  readonly clock: Clock;
  readonly fetchJwks?: JwksFetch;
  readonly resolveBinding?: ResolveStoreBinding;
  readonly clockToleranceSeconds?: number;
}

export const MAX_TOKEN_BYTES = 8192;
const MAX_JWKS_KEYS = 100;
const JWKS_CACHE_MS = 10 * 60_000;
const JWKS_REFRESH_COOLDOWN_MS = 30_000;
const MIN_RSA_BITS = 2048;
const MAX_RSA_BITS = 8192;
const MIN_RSA_EXPONENT = 65_537;
const PRIVATE_JWK_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const HEADER_KEYS = new Set(["alg", "kid", "typ"]);
const JWT_TYPES = new Set(["jwt", "at+jwt", "application/jwt", "application/at+jwt"]);
const SUBJECT = /^[A-Za-z0-9._:-]{1,120}$/;
const LOCAL_ROLE = /^[a-z][a-z0-9_:-]{0,63}$/;

function decodeBase64Url(segment: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const bytes = Buffer.from(segment, "base64url");
  return bytes.toString("base64url") === segment ? bytes : null;
}

function decodeBase64UrlUInt(value: unknown): Buffer | null {
  const bytes = typeof value === "string" ? decodeBase64Url(value) : null;
  return bytes && bytes.length > 0 && bytes[0] !== 0 ? bytes : null;
}

function decodeJwtObject(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64Url(segment);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return isPlainRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isKid(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value !== "" && value.length <= 256;
}

function compileRsaJwk(jwk: Record<string, unknown>): KeyObject | null {
  if (
    jwk.kty !== "RSA" ||
    (jwk.alg !== undefined && jwk.alg !== "RS256") ||
    (jwk.use !== undefined && jwk.use !== "sig") ||
    PRIVATE_JWK_FIELDS.some((field) => jwk[field] !== undefined) ||
    (jwk.key_ops !== undefined &&
      (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== "verify"))
  )
    return null;
  const n = decodeBase64UrlUInt(jwk.n);
  const e = decodeBase64UrlUInt(jwk.e);
  if (!n || !e || n.length < MIN_RSA_BITS / 8 || n.length > MAX_RSA_BITS / 8 || e.length > 4)
    return null;
  const exponent = e.reduce((value, byte) => value * 256 + byte, 0);
  if (exponent < MIN_RSA_EXPONENT || exponent % 2 !== 1) return null;
  try {
    const publicJwk: JsonWebKey = { kty: "RSA", n: jwk.n as string, e: jwk.e as string };
    const key = createPublicKey({ key: publicJwk, format: "jwk" });
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    return key.asymmetricKeyType === "rsa" && bits >= MIN_RSA_BITS && bits <= MAX_RSA_BITS
      ? key
      : null;
  } catch {
    return null;
  }
}

export interface CompiledJwks {
  readonly knownKids: ReadonlySet<string>;
  readonly keys: ReadonlyMap<string, KeyObject>;
  readonly fetchedAt: number;
}

export function compileConsoleJwks(document: unknown, fetchedAt: number): CompiledJwks {
  if (!isPlainRecord(document) || !Array.isArray(document.keys))
    throw new JwksUnavailableError("Invalid JWKS document");
  const entries: unknown[] = document.keys;
  if (entries.length === 0 || entries.length > MAX_JWKS_KEYS)
    throw new JwksUnavailableError("Invalid JWKS key count");
  const knownKids = new Set<string>();
  const byKid = new Map<string, Record<string, unknown> | null>();
  for (const entry of entries) {
    if (!isPlainRecord(entry)) throw new JwksUnavailableError("Invalid JWK entry");
    const kid = entry.kid;
    if (!isKid(kid)) continue;
    knownKids.add(kid);
    byKid.set(kid, byKid.has(kid) ? null : entry);
  }
  const keys = new Map<string, KeyObject>();
  for (const [kid, jwk] of byKid) {
    const key = jwk && compileRsaJwk(jwk);
    if (key) keys.set(kid, key);
  }
  return { knownKids, keys, fetchedAt };
}

function jwksCache(fetchJwks: JwksFetch, jwksUrl: string, nowMs: () => number) {
  let cached: CompiledJwks | undefined;
  let inflight: Promise<CompiledJwks> | undefined;
  let lastAttemptMs = -Infinity;

  async function fetchRemote(): Promise<CompiledJwks> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new JwksUnavailableError("JWKS fetch timeout"));
      }, JWKS_TIMEOUT_MS);
    });
    const run = async () =>
      compileConsoleJwks(await fetchJwks(jwksUrl, controller.signal), nowMs());
    try {
      return await Promise.race([run(), deadline]);
    } catch (error) {
      throw error instanceof JwksUnavailableError
        ? error
        : new JwksUnavailableError("JWKS unavailable");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  function refreshAllowed(): boolean {
    if (inflight) return true;
    const now = nowMs();
    if (!Number.isFinite(now)) return false;
    return now < lastAttemptMs || now - lastAttemptMs >= JWKS_REFRESH_COOLDOWN_MS;
  }

  function refresh(): Promise<CompiledJwks> {
    if (inflight) return inflight;
    lastAttemptMs = nowMs();
    const pending = fetchRemote()
      .then((entry) => (cached = entry))
      .finally(() => {
        if (inflight === pending) inflight = undefined;
      });
    inflight = pending;
    return pending;
  }

  return async (kid: string): Promise<KeyObject | null> => {
    const now = nowMs();
    let entry = cached;
    let refreshedNow = false;
    if (
      !entry ||
      !Number.isFinite(now) ||
      now < entry.fetchedAt ||
      now - entry.fetchedAt > JWKS_CACHE_MS
    ) {
      if (!refreshAllowed()) throw new JwksUnavailableError("JWKS refresh cooling down");
      entry = await refresh();
      refreshedNow = true;
    }
    const key = entry.keys.get(kid);
    if (key) return key;
    if (refreshedNow || entry.knownKids.has(kid) || !refreshAllowed()) return null;
    return (await refresh()).keys.get(kid) ?? null;
  };
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function clientBound(claims: Record<string, unknown>, clientId: string): boolean {
  const values = [claims.azp, claims.client_id].filter((value) => value !== undefined);
  return values.length > 0 && values.every((value) => value === clientId);
}

export function createConsoleOidcVerifier(
  config: ConsoleOidcConfig,
  options: ConsoleOidcVerifierOptions,
): (token: string) => Promise<ConsoleOidcResult> {
  const tolerance = options.clockToleranceSeconds ?? 30;
  if (!Number.isSafeInteger(tolerance) || tolerance < 0 || tolerance > 120)
    throw new RangeError("clockToleranceSeconds must be an integer 0..120");
  const nowMs = () => options.clock.now().getTime();
  const keyFor = jwksCache(
    options.fetchJwks ?? pinnedJwksFetch(undefined, undefined, config),
    config.jwksUrl,
    nowMs,
  );
  const bindings = config.bindings ? indexStoreBindings(config.bindings) : undefined;
  const resolveBinding: ResolveStoreBinding =
    options.resolveBinding ??
    (({ orgId, storeId }) => bindings?.get(bindingKey(orgId, storeId)) ?? null);

  async function verifyToken(token: string): Promise<ConsoleOidcResult> {
    if (Buffer.byteLength(token) > MAX_TOKEN_BYTES) return UNAUTHORIZED;
    const parts = token.split(".");
    if (parts.length !== 3) return UNAUTHORIZED;
    const [encodedHeader = "", encodedClaims = "", encodedSignature = ""] = parts;
    const header = decodeJwtObject(encodedHeader);
    const claims = decodeJwtObject(encodedClaims);
    const signature = decodeBase64Url(encodedSignature);
    if (
      !header ||
      !claims ||
      !signature ||
      signature.length < MIN_RSA_BITS / 8 ||
      !Object.keys(header).every((name) => HEADER_KEYS.has(name)) ||
      header.alg !== "RS256" ||
      !isKid(header.kid) ||
      (header.typ !== undefined &&
        (typeof header.typ !== "string" || !JWT_TYPES.has(header.typ.toLowerCase())))
    )
      return UNAUTHORIZED;

    let key: KeyObject | null;
    try {
      key = await keyFor(header.kid);
    } catch (error) {
      return error instanceof JwksUnavailableError ? OIDC_UNAVAILABLE : UNAUTHORIZED;
    }
    if (!key) return UNAUTHORIZED;
    const signed = Buffer.from(`${encodedHeader}.${encodedClaims}`, "ascii");
    if (!verify("RSA-SHA256", signed, key, signature)) return UNAUTHORIZED;

    const now = nowMs() / 1000;
    const { iss, aud, exp, iat, nbf, sub, jti } = claims;
    if (
      !Number.isFinite(now) ||
      iss !== config.issuer ||
      !(
        aud === config.audience ||
        (Array.isArray(aud) &&
          aud.length > 0 &&
          aud.every((value) => typeof value === "string" && value.length > 0) &&
          aud.includes(config.audience))
      ) ||
      !isSafeInteger(exp) ||
      exp <= now - tolerance ||
      !isSafeInteger(iat) ||
      iat > now + tolerance ||
      exp <= iat ||
      exp - iat > config.maxTokenTtlSeconds ||
      (nbf !== undefined && (!isSafeInteger(nbf) || nbf > now + tolerance || exp <= nbf)) ||
      typeof sub !== "string" ||
      !SUBJECT.test(sub) ||
      (jti !== undefined && (typeof jti !== "string" || !IDENTIFIER.test(jti)))
    )
      return UNAUTHORIZED;

    if (claims.store_ids !== undefined || !clientBound(claims, config.clientId)) return FORBIDDEN;
    const actorKind = claims.actor_kind;
    if (actorKind !== "person" || !config.allowedActorKinds.includes(actorKind)) return FORBIDDEN;
    const orgId = claims.org_id;
    if (typeof orgId !== "string" || !IDENTIFIER.test(orgId)) return FORBIDDEN;
    const orgRole = claims.org_role;
    const localRole = mapConsoleRole(orgRole, config.allowedRoles, config.roleMap);
    if (!localRole) return FORBIDDEN;
    const storeRole = claims.store_role;
    if (storeRole !== undefined && (typeof storeRole !== "string" || !LOCAL_ROLE.test(storeRole)))
      return FORBIDDEN;
    if (claims.commerce_org_id !== undefined && !normalizeUuidLower(claims.commerce_org_id))
      return FORBIDDEN;
    const rawStoreId = claims.store_id;
    if (
      rawStoreId !== undefined &&
      (typeof rawStoreId !== "string" || !IDENTIFIER.test(rawStoreId))
    )
      return FORBIDDEN;
    if (rawStoreId === undefined)
      return storeRole === undefined ? STORE_SELECTION_REQUIRED : FORBIDDEN;

    const storeId = canonicalConsoleStoreId(rawStoreId);
    if (!storeId) return FORBIDDEN;
    let resolved: string | null;
    try {
      resolved = await resolveBinding({
        orgId,
        storeId,
        subject: sub,
        orgRole: orgRole as ConsoleOrgRole,
        actorKind,
      });
    } catch {
      return OIDC_UNAVAILABLE;
    }
    const tenantId = normalizeUuidLower(resolved);
    if (!tenantId) return FORBIDDEN;
    return {
      ok: true,
      principal: {
        actor: "console:" + sub,
        subject: sub,
        orgId,
        storeId,
        localRole,
        tenantId,
        allowedTenantIds: [tenantId],
      },
    };
  }

  return async (token) => {
    try {
      return await verifyToken(token);
    } catch {
      return UNAUTHORIZED;
    }
  };
}

const MAX_SECRET_BASE64_CHARS = 4096;

export function decodeCanonicalBase64Secret(raw: string): Buffer | null {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.length > MAX_SECRET_BASE64_CHARS ||
    raw.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)
  )
    return null;
  const bytes = Buffer.from(raw, "base64");
  return bytes.length >= 32 && bytes.toString("base64") === raw ? bytes : null;
}

const NONCE = /^[A-Za-z0-9._-]{16,128}$/;
const POSITIVE_TIMESTAMP = /^[1-9]\d{0,11}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const METHOD = /^[A-Za-z]{1,16}$/;
const WORKSPACE_QUERY_KEY = /^workspace(?:[_-]?id)?$/i;
const DEFAULT_MAX_SKEW_SECONDS = 300;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isValidTargetPathname(pathname: string): boolean {
  return pathname.startsWith("/") && !/[?#\\]/.test(pathname) && !hasControlChar(pathname);
}

function isValidTargetSearch(search: string): boolean {
  return !search.includes("#") && !hasControlChar(search);
}

function withoutQuestionMark(search: string | undefined): string {
  if (!search) return "";
  return search.startsWith("?") ? search.slice(1) : search;
}

export function extractWorkspaceHeader(
  headers: Headers,
  search?: string,
): { readonly ok: true; readonly workspaceId: string | null } | AdminAuthFailure {
  if (search?.startsWith("??")) return authFailure(400, "workspace_query_param_forbidden");
  const query = withoutQuestionMark(search);
  if (query) {
    if (!isValidTargetSearch(query)) return authFailure(400, "invalid_s2s_request_target");
    for (const key of new URLSearchParams(query).keys()) {
      if (WORKSPACE_QUERY_KEY.test(key.replace(/^\?+/, "")))
        return authFailure(400, "workspace_query_param_forbidden");
    }
  }
  const workspaceId = headers.get(CONSOLE_S2S_HEADERS.workspace);
  if (workspaceId === null || workspaceId === "") return { ok: true, workspaceId: null };
  if (!IDENTIFIER.test(workspaceId)) return authFailure(400, "invalid_workspace_header");
  return { ok: true, workspaceId };
}

function canonicalSigningInput(parts: {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly timestampSec: number;
  readonly nonce: string;
  readonly orgId: string;
  readonly storeId: string;
  readonly workspaceId: string;
  readonly body?: string | Uint8Array | undefined;
}): string {
  return [
    "v1",
    parts.method.toUpperCase(),
    parts.pathname,
    parts.search,
    String(parts.timestampSec),
    parts.nonce,
    parts.orgId,
    parts.storeId,
    parts.workspaceId,
    createHash("sha256")
      .update(parts.body ?? "")
      .digest("hex"),
  ].join("\n");
}

export interface SignConsoleS2sInput {
  readonly method: string;
  readonly pathname: string;
  readonly search?: string;
  readonly body?: string | Uint8Array;
  readonly secretBase64: string;
  readonly orgId: string;
  readonly storeId?: string;
  readonly workspaceId?: string;
  readonly timestampSec: number;
  readonly nonce: string;
}

export function signConsoleS2sRequest(
  input: SignConsoleS2sInput,
): Readonly<Record<string, string>> {
  const secret = decodeCanonicalBase64Secret(input.secretBase64);
  if (!secret) throw new Error("S2S secret must be canonical Base64 of at least 32 bytes");
  if (!IDENTIFIER.test(input.orgId)) throw new Error("Invalid orgId for S2S signature");
  if (input.storeId !== undefined && !IDENTIFIER.test(input.storeId))
    throw new Error("Invalid storeId for S2S signature");
  if (input.workspaceId !== undefined && !IDENTIFIER.test(input.workspaceId))
    throw new Error("Invalid workspaceId for S2S signature");
  if (!METHOD.test(input.method)) throw new Error("Invalid HTTP method for S2S signature");
  if (!isValidTargetPathname(input.pathname)) throw new Error("Invalid pathname for S2S signature");
  const search = withoutQuestionMark(input.search);
  if (!isValidTargetSearch(search)) throw new Error("Invalid search query for S2S signature");
  if (!Number.isSafeInteger(input.timestampSec) || input.timestampSec <= 0)
    throw new Error("Invalid timestampSec for S2S signature");
  if (!NONCE.test(input.nonce)) throw new Error("Invalid nonce for S2S signature");
  const storeId = input.storeId === undefined ? "" : canonicalConsoleStoreId(input.storeId);
  if (storeId === null) throw new Error("Invalid storeId for S2S signature");
  const workspaceId = input.workspaceId ?? "";
  const signature = createHmac("sha256", secret)
    .update(canonicalSigningInput({ ...input, search, storeId, workspaceId }), "utf8")
    .digest("hex");
  return {
    [CONSOLE_S2S_HEADERS.timestamp]: String(input.timestampSec),
    [CONSOLE_S2S_HEADERS.nonce]: input.nonce,
    [CONSOLE_S2S_HEADERS.signature]: signature,
    [CONSOLE_S2S_HEADERS.orgId]: input.orgId,
    ...(storeId ? { [CONSOLE_S2S_HEADERS.storeId]: storeId } : {}),
    ...(workspaceId ? { [CONSOLE_S2S_HEADERS.workspace]: workspaceId } : {}),
  };
}

export interface S2sNonceStore {
  consume(nonce: string, ttlMs: number): Promise<boolean> | boolean;
}

const NONCE_HEAD_EVICT_BUDGET = 16;

export function createMemoryNonceStore(
  options: { readonly maxEntries?: number; readonly nowMs?: () => number } = {},
): S2sNonceStore {
  const maxEntries = options.maxEntries ?? 100_000;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1)
    throw new RangeError("maxEntries must be a positive safe integer");
  const now = options.nowMs ?? Date.now;
  const seen = new Map<string, number>();
  return {
    consume(nonce, ttlMs) {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
      const current = now();
      if (!Number.isFinite(current)) return false;
      const existing = seen.get(nonce);
      if (existing !== undefined) {
        if (existing > current) return false;
        seen.delete(nonce);
      }
      // Amortized O(1) FIFO head eviction for equal-TTL traffic; full sweep only under saturation.
      let evicted = 0;
      for (const [entry, expiry] of seen) {
        if (expiry > current || evicted >= NONCE_HEAD_EVICT_BUDGET) break;
        seen.delete(entry);
        evicted += 1;
      }
      if (seen.size >= maxEntries) {
        for (const [entry, expiry] of seen) {
          if (expiry <= current) seen.delete(entry);
        }
        if (seen.size >= maxEntries) return false;
      }
      seen.set(nonce, current + ttlMs);
      return true;
    },
  };
}

/** One process's replay nonces: a bounded `createMemoryNonceStore` per scope. */
export function createMemoryReplayNonceStore(clock: Clock): ReplayNonceStore {
  const nowMs = () => clock.now().getTime();
  const scopes = new Map<string, S2sNonceStore>();
  return {
    async claim(scope, nonce, expiresAt) {
      let store = scopes.get(scope);
      if (!store) scopes.set(scope, (store = createMemoryNonceStore({ nowMs })));
      return store.consume(nonce, expiresAt.getTime() - nowMs());
    },
  };
}

export interface VerifiedConsoleS2s {
  readonly ok: true;
  readonly orgId: string;
  readonly storeId: string | null;
  readonly workspaceId: string | null;
}

function isValidSkew(seconds: number): boolean {
  return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 3600;
}

export async function verifyConsoleS2sRequest(input: {
  readonly secret: Uint8Array;
  readonly request: Request;
  readonly nowMs: number;
  readonly nonceStore: S2sNonceStore;
  readonly maxSkewSeconds?: number;
}): Promise<VerifiedConsoleS2s | AdminAuthFailure> {
  const { headers, method } = input.request;
  const authorization = headers.get("authorization");
  if (authorization !== null && authorization.trim() !== "")
    return authFailure(401, "dual_credentials_rejected");
  if (input.secret.length < 32) return authFailure(401, "s2s_unconfigured");
  const url = new URL(input.request.url);
  const search = withoutQuestionMark(url.search);
  if (!METHOD.test(method) || !isValidTargetPathname(url.pathname) || !isValidTargetSearch(search))
    return authFailure(400, "invalid_s2s_request_target");
  const workspace = extractWorkspaceHeader(headers, url.search);
  if (!workspace.ok) return workspace;

  const stamp = headers.get(CONSOLE_S2S_HEADERS.timestamp);
  const nonce = headers.get(CONSOLE_S2S_HEADERS.nonce);
  const signature = headers.get(CONSOLE_S2S_HEADERS.signature);
  const orgId = headers.get(CONSOLE_S2S_HEADERS.orgId);
  const wireStoreId = headers.get(CONSOLE_S2S_HEADERS.storeId) ?? "";
  if (
    stamp === null ||
    !POSITIVE_TIMESTAMP.test(stamp) ||
    nonce === null ||
    !NONCE.test(nonce) ||
    signature === null ||
    !HEX64.test(signature) ||
    orgId === null ||
    !IDENTIFIER.test(orgId) ||
    (wireStoreId !== "" && !IDENTIFIER.test(wireStoreId))
  )
    return authFailure(401, "s2s_unauthorized");

  const skew = input.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;
  if (!isValidSkew(skew)) return authFailure(401, "s2s_unconfigured");
  const timestampSec = Number(stamp);
  const nowSec = Math.floor(input.nowMs / 1000);
  if (
    !Number.isFinite(input.nowMs) ||
    !Number.isSafeInteger(nowSec) ||
    !Number.isSafeInteger(timestampSec) ||
    Math.abs(nowSec - timestampSec) > skew
  )
    return authFailure(401, "s2s_timestamp_out_of_range");

  const expected = createHmac("sha256", input.secret)
    .update(
      canonicalSigningInput({
        method,
        pathname: url.pathname,
        search,
        timestampSec,
        nonce,
        orgId,
        storeId: wireStoreId,
        workspaceId: workspace.workspaceId ?? "",
        body: new Uint8Array(await input.request.clone().arrayBuffer()),
      }),
      "utf8",
    )
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
    return authFailure(401, "s2s_invalid_signature");

  let accepted: boolean;
  try {
    accepted = await input.nonceStore.consume(nonce, (skew * 2 + 30) * 1000);
  } catch {
    return authFailure(503, "s2s_nonce_store_unavailable");
  }
  if (!accepted) return authFailure(401, "s2s_nonce_replayed");
  const storeId = wireStoreId === "" ? null : canonicalConsoleStoreId(wireStoreId);
  if (wireStoreId !== "" && storeId === null) return authFailure(401, "s2s_invalid_store_id");
  return {
    ok: true,
    orgId,
    storeId,
    workspaceId: workspace.workspaceId,
  };
}

export interface ConsoleS2sOptions {
  readonly secret: Uint8Array;
  readonly bindings?: readonly ConsoleStoreBinding[];
  readonly maxSkewSeconds?: number;
}

export function createConsoleS2sAuthenticator(
  options: ConsoleS2sOptions,
  clock: Clock,
  replayNonceStore: ReplayNonceStore = createMemoryReplayNonceStore(clock),
): (request: Request) => Promise<AdminAuthResult> {
  const maxSkewSeconds = options.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;
  if (!isValidSkew(maxSkewSeconds)) throw new RangeError("maxSkewSeconds must be 0..3600");
  const bindings = options.bindings ? indexStoreBindings(options.bindings) : undefined;
  const nonceStore: S2sNonceStore = {
    consume: (nonce, ttlMs) =>
      replayNonceStore.claim("console-s2s", nonce, new Date(clock.now().getTime() + ttlMs)),
  };
  return async (request) => {
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith("/v1/config/") && pathname !== "/v1/import/canonical-ndjson")
      return UNAUTHORIZED;
    const verified = await verifyConsoleS2sRequest({
      secret: options.secret,
      request,
      nowMs: clock.now().getTime(),
      nonceStore,
      maxSkewSeconds,
    });
    if (!verified.ok) return verified;
    const workspaceTenant =
      verified.workspaceId === null ? null : normalizeUuidLower(verified.workspaceId);
    let tenantId: string | null;
    if (bindings) {
      tenantId = verified.storeId
        ? (bindings.get(bindingKey(verified.orgId, verified.storeId)) ?? null)
        : null;
      if (tenantId && verified.workspaceId !== null && workspaceTenant !== tenantId)
        tenantId = null;
    } else tenantId = workspaceTenant;
    if (!tenantId) return FORBIDDEN;
    return {
      ok: true,
      context: { tenantId, actor: { kind: "agent", id: "console-s2s:" + verified.orgId } },
    };
  };
}
