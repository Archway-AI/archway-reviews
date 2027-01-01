import { createHash, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import type { Clock } from "../domain/deadline.ts";
import { isRecord } from "../domain/policy.ts";
import { verifyShopifySessionToken } from "../domain/shopify-session-token.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import {
  ADMIN_NONCE_PATTERN,
  ADMIN_SIGNATURE_PATTERN,
  buildProtectedResourceMetadata,
  DEFAULT_MAX_SKEW_SECONDS,
  isFreshAdminTimestamp,
  MAX_FUTURE_SKEW_SECONDS,
  parseAdminIdentity,
  verifyAdminS2SRequest,
  type ProtectedResourceConfig,
} from "../domain/s2s-auth.ts";
import type { ReplayNonceStore } from "../store/replay-nonces.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import {
  authFailure,
  createConsoleOidcVerifier,
  createConsoleS2sAuthenticator,
  createMemoryReplayNonceStore,
  extractBearerToken,
  hasConsoleS2sCredential,
  JWKS_MAX_BYTES,
  JWKS_TIMEOUT_MS,
  MAX_TOKEN_BYTES,
  pinnedJwksFetch,
  rejectDualCredentials,
  UNAUTHORIZED,
  type AdminAuthResult,
  type ConsoleOidcConfig,
  type ConsoleOidcVerifierOptions,
  type ConsoleS2sOptions,
} from "./console-auth.ts";

interface OAuthOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId?: string;
  readonly jwks?: { readonly keys: readonly JsonWebKey[] };
  readonly jwksUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

interface AdminOptions {
  readonly clock: Clock;
  readonly adminHmacSecret?: string;
  readonly maxSkewSeconds?: number;
  /** Shared by admin HMAC and Console S2S nonces. Defaults to this process's memory. */
  readonly replayNonceStore?: ReplayNonceStore;
  readonly oauth?: OAuthOptions;
  readonly consoleOidc?: ConsoleOidcConfig;
  readonly consoleOidcOptions?: Omit<ConsoleOidcVerifierOptions, "clock">;
  readonly consoleS2s?: ConsoleS2sOptions;
  /** Shopify Admin App Bridge session tokens (HS256, `/admin` issuer) for the embedded app. */
  readonly shopifyAdmin?: ShopifyAdminOptions;
}

type ShopifyStaffRole = "moderator" | "lead";

interface ShopifyAdminOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  /**
   * Gets the verified session token as well, so a Managed Install can exchange it for an offline
   * token (`createManagedShopifyProvisioner`).
   */
  readonly resolveTenant: (
    shopDomain: string,
    session: { readonly sessionToken: string; readonly userId: string },
  ) => Promise<string | null>;
  /** Shop operations require an existing installation, even on the first embedded visit. */
  readonly resolveInstalledTenant?: (shopDomain: string) => Promise<string | null>;
  readonly maxLifetimeSec?: number;
  /**
   * Every Shopify staff session gets this role unless `resolveShopifyRole` decides; defaults to
   * `moderator`, so no staff member is a lead without being named one.
   */
  readonly role?: ShopifyStaffRole;
  /**
   * Picks the role of one staff member, `userId` being the session token's `sub`. `null` refuses
   * the session; `undefined` falls back to `role`.
   */
  readonly resolveShopifyRole?: (staff: {
    readonly tenantId: string;
    readonly shopDomain: string;
    readonly userId: string;
  }) => Promise<ShopifyStaffRole | null | undefined>;
}

const MAX_JWKS_KEYS = 100;
const MIN_RSA_BITS = 2048;
const PRIVATE_JWK_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] as const;
const ACCESS_TOKEN_TYPES = new Set(["jwt", "at+jwt", "application/jwt", "application/at+jwt"]);
const MAX_IAT_FUTURE_SECONDS = 30;
const MAX_TOKEN_LIFETIME_SECONDS = 3600;

type TokenAlg = "RS256" | "EdDSA";
interface CompiledJwk {
  readonly alg: TokenAlg;
  readonly key: KeyObject;
}
type CompiledJwks = ReadonlyMap<string, CompiledJwk | null>;

function publicMembers(jwk: JsonWebKey): JsonWebKey | null {
  if (jwk.kty === "RSA" && typeof jwk.n === "string" && typeof jwk.e === "string")
    return { e: jwk.e, kty: "RSA", n: jwk.n };
  if (
    jwk.kty === "OKP" &&
    (jwk.crv === "Ed25519" || jwk.crv === "Ed448") &&
    typeof jwk.x === "string"
  )
    return { crv: jwk.crv, kty: "OKP", x: jwk.x };
  return null;
}

function compileJwk(jwk: JsonWebKey, memo: Map<string, CompiledJwk>): CompiledJwk | null {
  const members = publicMembers(jwk);
  const alg: TokenAlg = jwk.kty === "RSA" ? "RS256" : "EdDSA";
  if (
    !members ||
    PRIVATE_JWK_FIELDS.some((field) => jwk[field] !== undefined) ||
    (jwk.alg !== undefined && jwk.alg !== alg) ||
    (jwk.use !== undefined && jwk.use !== "sig") ||
    (jwk.key_ops !== undefined && (!Array.isArray(jwk.key_ops) || !jwk.key_ops.includes("verify")))
  )
    return null;
  const thumbprint = createHash("sha256").update(JSON.stringify(members)).digest("base64url");
  const memoKey = `${String(jwk.kid)}\n${thumbprint}`;
  const cached = memo.get(memoKey);
  if (cached) return cached;
  try {
    const key = createPublicKey({ key: members, format: "jwk" });
    if (alg === "RS256" && (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS)
      return null;
    const compiled = { alg, key };
    memo.set(memoKey, compiled);
    return compiled;
  } catch {
    return null;
  }
}

function compileJwks(document: unknown, memo: Map<string, CompiledJwk>): CompiledJwks {
  if (
    !isRecord(document) ||
    !Array.isArray(document.keys) ||
    document.keys.length > MAX_JWKS_KEYS ||
    !document.keys.every(isRecord)
  )
    throw new Error("Malformed JWKS");
  const byKid = new Map<string, CompiledJwk | null>();
  for (const jwk of document.keys as JsonWebKey[]) {
    if (typeof jwk.kid !== "string" || !jwk.kid) continue;
    byKid.set(jwk.kid, byKid.has(jwk.kid) ? null : compileJwk(jwk, memo));
  }
  return byKid;
}

async function readCappedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > JWKS_MAX_BYTES))
    throw new Error("JWKS response too large");
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > JWKS_MAX_BYTES) {
        await response.body.cancel().catch(() => {});
        throw new Error("JWKS response too large");
      }
      chunks.push(chunk);
    }
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

function jwksFetcher(config: OAuthOptions): (url: string) => Promise<unknown> {
  const { fetchImpl } = config;
  if (!fetchImpl) {
    const pinned = pinnedJwksFetch();
    return (url) => pinned(url);
  }
  return async (url) => {
    const response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("JWKS unavailable");
    return readCappedJson(response);
  };
}

function keyLoader(config: OAuthOptions, clock: Clock) {
  const memo = new Map<string, CompiledJwk>();
  const fetchJwks = jwksFetcher(config);
  let staticKeys: CompiledJwks | undefined;
  let cache: { keys: CompiledJwks; expires: number } | undefined;
  let loading: Promise<CompiledJwks> | undefined;
  async function refresh() {
    if (!config.jwksUrl) throw new Error("Missing JWKS URL");
    memo.clear();
    const keys = compileJwks(await fetchJwks(config.jwksUrl), memo);
    cache = { keys, expires: clock.now().getTime() + 300_000 };
    return keys;
  }
  return async (): Promise<CompiledJwks> => {
    if (config.jwks) return (staticKeys ??= compileJwks(config.jwks, memo));
    if (cache && cache.expires > clock.now().getTime()) return cache.keys;
    // Coalesce concurrent loads. Unknown kids never trigger an unbounded refresh loop.
    loading ??= refresh().finally(() => {
      loading = undefined;
    });
    return loading;
  };
}

function decodePart(part: string) {
  const data = Buffer.from(part, "base64url");
  if (data.toString("base64url") !== part) throw new Error("Invalid JWT encoding");
  return data;
}

function parsePart(part: string) {
  const value: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(decodePart(part)),
  );
  if (!isRecord(value)) throw new Error("Invalid JWT object");
  return value;
}

function parseScopes(scope: unknown, scp: unknown): ReadonlySet<string> | undefined | null {
  if (scope === undefined && scp === undefined) return undefined;
  const scopes = new Set<string>();
  for (const value of [scope, scp]) {
    if (value === undefined) continue;
    const list = typeof value === "string" ? value.split(" ") : value;
    if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) return null;
    for (const item of list) if (item) scopes.add(item);
  }
  return scopes;
}

function bearerVerifier(config: OAuthOptions, clock: Clock) {
  const keys = keyLoader(config, clock);
  return async (header: string): Promise<AdminAuthContext | null> => {
    if (header.length > MAX_TOKEN_BYTES + 16) return null;
    const match = /^Bearer +([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(header);
    if (!match) return null;
    const [, encodedHeader, payload, signature] = match;
    if (!encodedHeader || !payload || !signature) return null;
    const { alg, kid, crit, b64, typ } = parsePart(encodedHeader);
    if (
      (alg !== "RS256" && alg !== "EdDSA") ||
      typeof kid !== "string" ||
      !kid ||
      crit !== undefined ||
      b64 !== undefined ||
      (typ !== undefined && (typeof typ !== "string" || !ACCESS_TOKEN_TYPES.has(typ.toLowerCase())))
    )
      return null;
    const compiled = (await keys()).get(kid);
    if (
      !compiled ||
      compiled.alg !== alg ||
      !verify(
        alg === "RS256" ? "RSA-SHA256" : null,
        Buffer.from(encodedHeader + "." + payload),
        compiled.key,
        decodePart(signature),
      )
    )
      return null;
    const claims = parsePart(payload);
    const { exp, nbf, iat, iss, aud, azp, client_id, tenant_id, sub, role, actor_kind } = claims;
    const now = Math.floor(clock.now().getTime() / 1000);
    const audience = Array.isArray(aud) ? aud : [aud];
    const authorizedParty = azp ?? client_id;
    const scopes = parseScopes(claims.scope, claims.scp);
    if (
      !Number.isFinite(now) ||
      !Number.isFinite(exp) ||
      typeof exp !== "number" ||
      exp <= now ||
      (nbf !== undefined && (typeof nbf !== "number" || !Number.isFinite(nbf) || nbf > now)) ||
      (iat !== undefined &&
        (typeof iat !== "number" ||
          !Number.isSafeInteger(iat) ||
          iat > now + MAX_IAT_FUTURE_SECONDS ||
          exp - iat > MAX_TOKEN_LIFETIME_SECONDS)) ||
      !config.issuer ||
      iss !== config.issuer ||
      !config.audience ||
      !audience.every((value) => typeof value === "string") ||
      !audience.includes(config.audience) ||
      (audience.length > 1 &&
        (typeof authorizedParty !== "string" ||
          !authorizedParty ||
          (config.clientId !== undefined && authorizedParty !== config.clientId))) ||
      scopes === null ||
      (actor_kind !== "person" && actor_kind !== "agent")
    )
      return null;
    const identity = parseAdminIdentity({
      tenantId: tenant_id,
      actorId: sub,
      actorKind: actor_kind,
      role,
    });
    return identity && scopes ? { ...identity, scopes } : identity;
  };
}

function jwtAlg(token: string): unknown {
  const head = token.split(".")[0] ?? "";
  return parsePart(head).alg;
}

async function verifyShopifyAdmin(
  token: string,
  options: ShopifyAdminOptions,
  request: Request,
  clock: Clock,
): Promise<AdminAuthResult> {
  const verified = verifyShopifySessionToken(token, {
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    nowSec: Math.floor(clock.now().getTime() / 1000),
    requireAdminIssuer: true,
    maxLifetimeSec: options.maxLifetimeSec ?? 600,
  });
  if (!verified.ok || !verified.sub) return UNAUTHORIZED;
  const tenantId = new URL(request.url).pathname.startsWith("/v1/admin/shop-app/")
    ? await options.resolveInstalledTenant?.(verified.shopDomain)
    : await options.resolveTenant(verified.shopDomain, {
        sessionToken: token,
        userId: verified.sub,
      });
  if (!tenantId || !isUuid(tenantId)) return UNAUTHORIZED;
  const tenant = canonicalUuid(tenantId);
  const resolved = await options.resolveShopifyRole?.({
    tenantId: tenant,
    shopDomain: verified.shopDomain,
    userId: verified.sub,
  });
  if (resolved === null) return UNAUTHORIZED;
  return {
    ok: true,
    context: {
      tenantId: tenant,
      actor: {
        kind: "person",
        id: `shopify:${verified.sub}`,
        role: resolved ?? options.role ?? "moderator",
      },
    },
  };
}

function known(context: AdminAuthContext | null): AdminAuthResult {
  return context ? { ok: true, context } : UNAUTHORIZED;
}

export function createDetailedAdminAuthenticator(options: AdminOptions) {
  const bearer = options.oauth && bearerVerifier(options.oauth, options.clock);
  const consoleOidc =
    options.consoleOidc &&
    createConsoleOidcVerifier(options.consoleOidc, {
      ...options.consoleOidcOptions,
      clock: options.clock,
    });
  const replayNonces = options.replayNonceStore ?? createMemoryReplayNonceStore(options.clock);
  const consoleS2s =
    options.consoleS2s &&
    createConsoleS2sAuthenticator(options.consoleS2s, options.clock, replayNonces);

  return async (request: Request): Promise<AdminAuthResult> => {
    try {
      const headers = request.headers;
      const dual = rejectDualCredentials(headers);
      if (dual) return dual;
      if (hasConsoleS2sCredential(headers)) {
        return consoleS2s ? await consoleS2s(request) : UNAUTHORIZED;
      }
      const authorization = headers.get("authorization");
      if (authorization !== null) {
        if (options.shopifyAdmin) {
          const token = extractBearerToken(headers);
          // HS256 is only ever a Shopify session token; RS256 and EdDSA fall through unchanged.
          if (token && jwtAlg(token) === "HS256")
            return await verifyShopifyAdmin(token, options.shopifyAdmin, request, options.clock);
        }
        if (consoleOidc) {
          const token = extractBearerToken(headers);
          if (!token) return UNAUTHORIZED;
          const verified = await consoleOidc(token);
          if (!verified.ok) return verified;
          const { tenantId, actor, localRole } = verified.principal;
          return {
            ok: true,
            context: { tenantId, actor: { kind: "person", id: actor, role: localRole } },
          };
        }
        return known(bearer ? await bearer(authorization) : null);
      }
      const signature = headers.get("x-archway-admin-signature");
      const stamp = headers.get("x-archway-timestamp");
      const nonce = headers.get("x-archway-nonce") ?? undefined;
      const maxSkewSeconds = options.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;
      const now = options.clock.now();
      const identityFields = {
        tenantId: headers.get("x-archway-tenant"),
        actorId: headers.get("x-archway-actor"),
        actorKind: headers.get("x-archway-actor-kind"),
        role: headers.get("x-archway-role"),
      };
      if (
        !options.adminHmacSecret ||
        !signature ||
        !ADMIN_SIGNATURE_PATTERN.test(signature) ||
        !stamp ||
        !/^(0|[1-9]\d{0,15})$/.test(stamp) ||
        !isFreshAdminTimestamp(Number(stamp), now, maxSkewSeconds) ||
        (nonce !== undefined && !ADMIN_NONCE_PATTERN.test(nonce)) ||
        !parseAdminIdentity(identityFields)
      )
        return UNAUTHORIZED;
      const url = new URL(request.url);
      const identity = verifyAdminS2SRequest({
        ...identityFields,
        secret: options.adminHmacSecret,
        signature,
        timestamp: Number(stamp),
        method: request.method,
        pathnameAndQuery: url.pathname + url.search,
        rawBody: new Uint8Array(await request.clone().arrayBuffer()),
        nonce,
        now,
        maxSkewSeconds,
      });
      if (!identity) return UNAUTHORIZED;
      const nonceTtlMs = (maxSkewSeconds + MAX_FUTURE_SKEW_SECONDS + 30) * 1000;
      if (nonce !== undefined) {
        let first: boolean;
        try {
          first = await replayNonces.claim(
            "admin-hmac",
            nonce,
            new Date(now.getTime() + nonceTtlMs),
          );
        } catch {
          return authFailure(503, "nonce_store_unavailable");
        }
        if (!first) return authFailure(401, "nonce_replayed");
      }
      return { ok: true, context: identity };
    } catch (error) {
      if (error instanceof Error && error.name === "PayloadTooLargeError") throw error;
      // Malformed credentials and unavailable verification keys both deny access.
      return UNAUTHORIZED;
    }
  };
}

export function createAdminAuthenticator(options: AdminOptions) {
  const detailed = createDetailedAdminAuthenticator(options);
  const authenticate = async (request: Request): Promise<AdminAuthContext | null> => {
    const result = await detailed(request);
    return result.ok ? result.context : null;
  };
  return Object.assign(authenticate, { detailed });
}

export function createProtectedResourceHandler(config: ProtectedResourceConfig) {
  const metadata = buildProtectedResourceMetadata(config);
  return (request: Request) => {
    if (new URL(request.url).pathname !== "/.well-known/oauth-protected-resource")
      return new Response(null, { status: 404 });
    if (request.method !== "GET")
      return new Response(null, { status: 405, headers: { allow: "GET" } });
    return Response.json(metadata);
  };
}
