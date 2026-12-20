import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import type { Clock } from "../domain/deadline.ts";
import { isRecord } from "../domain/policy.ts";
import {
  buildProtectedResourceMetadata,
  parseAdminIdentity,
  verifyAdminS2SRequest,
  type ProtectedResourceConfig,
} from "../domain/s2s-auth.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import {
  createConsoleOidcVerifier,
  createConsoleS2sAuthenticator,
  extractBearerToken,
  hasConsoleS2sCredential,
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
  readonly jwks?: { readonly keys: readonly JsonWebKey[] };
  readonly jwksUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

interface AdminOptions {
  readonly clock: Clock;
  readonly adminHmacSecret?: string;
  readonly maxSkewSeconds?: number;
  readonly oauth?: OAuthOptions;
  readonly consoleOidc?: ConsoleOidcConfig;
  readonly consoleOidcOptions?: Omit<ConsoleOidcVerifierOptions, "clock">;
  /** Console Tier 2 S2S HMAC; accepted on `/v1/config/*` only. */
  readonly consoleS2s?: ConsoleS2sOptions;
}

function keyLoader(config: OAuthOptions, clock: Clock) {
  let cache: { keys: readonly JsonWebKey[]; expires: number } | undefined;
  let loading: Promise<readonly JsonWebKey[]> | undefined;
  async function refresh() {
    if (!config.jwksUrl) throw new Error("Missing JWKS URL");
    const response = await (config.fetchImpl ?? fetch)(config.jwksUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("JWKS unavailable");
    const data: unknown = await response.json();
    if (!isRecord(data) || !Array.isArray(data.keys) || !data.keys.every(isRecord))
      throw new Error("Malformed JWKS");
    cache = { keys: data.keys, expires: clock.now().getTime() + 300_000 };
    return cache.keys;
  }
  return async () => {
    if (config.jwks) return config.jwks.keys;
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

function bearerVerifier(config: OAuthOptions, clock: Clock) {
  const keys = keyLoader(config, clock);
  return async (header: string) => {
    const match = /^Bearer +([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(header);
    if (!match) return null;
    const [, encodedHeader, payload, signature] = match;
    if (!encodedHeader || !payload || !signature) return null;
    const { alg, kid, crit, b64 } = parsePart(encodedHeader);
    if (
      (alg !== "RS256" && alg !== "EdDSA") ||
      typeof kid !== "string" ||
      !kid ||
      crit !== undefined ||
      b64 !== undefined
    )
      return null;
    const candidates = (await keys()).filter((key) => key.kid === kid);
    const key = candidates[0];
    if (
      !key ||
      candidates.length !== 1 ||
      (key.alg !== undefined && key.alg !== alg) ||
      (key.use !== undefined && key.use !== "sig") ||
      (key.key_ops !== undefined &&
        (!Array.isArray(key.key_ops) || !key.key_ops.includes("verify"))) ||
      (alg === "RS256"
        ? key.kty !== "RSA"
        : key.kty !== "OKP" || (key.crv !== "Ed25519" && key.crv !== "Ed448"))
    )
      return null;
    const publicKey = createPublicKey({ key, format: "jwk" });
    if (
      !verify(
        alg === "RS256" ? "RSA-SHA256" : null,
        Buffer.from(encodedHeader + "." + payload),
        publicKey,
        decodePart(signature),
      )
    )
      return null;
    const { exp, nbf, iss, aud, tenant_id, sub, role, actor_kind } = parsePart(payload);
    const now = Math.floor(clock.now().getTime() / 1000);
    const audience = Array.isArray(aud) ? aud : [aud];
    if (
      !Number.isFinite(now) ||
      !Number.isFinite(exp) ||
      typeof exp !== "number" ||
      exp <= now ||
      (nbf !== undefined && (typeof nbf !== "number" || !Number.isFinite(nbf) || nbf > now)) ||
      !config.issuer ||
      iss !== config.issuer ||
      !config.audience ||
      !audience.every((value) => typeof value === "string") ||
      !audience.includes(config.audience) ||
      (actor_kind !== "person" && actor_kind !== "agent")
    )
      return null;
    return parseAdminIdentity({ tenantId: tenant_id, actorId: sub, actorKind: actor_kind, role });
  };
}

function known(context: AdminAuthContext | null): AdminAuthResult {
  return context ? { ok: true, context } : UNAUTHORIZED;
}

/**
 * Resolves the admin caller, or the exact failure (status and code) to send. Precedence: a request
 * with two credentials is refused; Console S2S headers go to the S2S verifier; a bearer token goes
 * to Console OIDC when configured, else to standalone OAuth; then the legacy admin HMAC.
 */
export function createDetailedAdminAuthenticator(options: AdminOptions) {
  const bearer = options.oauth && bearerVerifier(options.oauth, options.clock);
  const consoleOidc =
    options.consoleOidc &&
    createConsoleOidcVerifier(options.consoleOidc, {
      ...options.consoleOidcOptions,
      clock: options.clock,
    });
  const consoleS2s =
    options.consoleS2s && createConsoleS2sAuthenticator(options.consoleS2s, options.clock);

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
      if (!options.adminHmacSecret || !signature || !stamp || !/^(0|[1-9]\d*)$/.test(stamp))
        return UNAUTHORIZED;
      const url = new URL(request.url);
      return known(
        verifyAdminS2SRequest({
          secret: options.adminHmacSecret,
          signature,
          timestamp: Number(stamp),
          method: request.method,
          pathnameAndQuery: url.pathname + url.search,
          tenantId: headers.get("x-archway-tenant"),
          actorId: headers.get("x-archway-actor"),
          actorKind: headers.get("x-archway-actor-kind") ?? undefined,
          role: headers.get("x-archway-role"),
          rawBody: new Uint8Array(await request.clone().arrayBuffer()),
          now: options.clock.now(),
          maxSkewSeconds: options.maxSkewSeconds ?? 300,
        }),
      );
    } catch {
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
  // `.detailed` shares this instance's key cache and Console S2S nonce store.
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
