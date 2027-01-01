import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { signAdminS2SRequest } from "../../../../src/domain/s2s-auth.ts";
import { canonicalUuid, isUuid } from "../../../../src/domain/uuid.ts";

/**
 * Built-in admin sign-in for a self-hosted Studio with no identity provider. Server only.
 *
 * It is on when all of these are set (and `REVIEWS_API_URL` is valid, which server.ts checks):
 * - `STUDIO_ADMIN_PASSWORD` (12+ characters) or `STUDIO_ADMIN_PASSWORD_HASH`, never both.
 *   The hash is `scrypt$N$r$p$salt$hash`, with salt and hash in unpadded base64url, N a power of
 *   two from 16384 to 1048576, r 1..32, p 1..16, a salt of 16+ bytes and a hash of 32..64 bytes.
 *   Make one, reading the password from stdin:
 *   `node -e 'const c=require("node:crypto"),s=c.randomBytes(16),pw=require("node:fs").readFileSync(0,"utf8").trim();console.log(["scrypt",32768,8,1,s.toString("base64url"),c.scryptSync(pw,s,32,{N:32768,r:8,p:1,maxmem:64<<20}).toString("base64url")].join("$"))'`
 * - `STUDIO_SESSION_SECRET`, 32+ bytes. It signs the session cookie.
 * - `ADMIN_HMAC_SECRET`, 32+ bytes, the same value the Reviews API holds.
 * - `STUDIO_DEFAULT_TENANT_ID`, the UUID of the store every signed-in request acts on.
 *
 * Anything set but incomplete or malformed turns the mode off: Studio then attaches no credential.
 */

type PasswordVerifier =
  | { readonly kind: "plain"; readonly digest: Buffer }
  | {
      readonly kind: "scrypt";
      readonly cost: number;
      readonly blockSize: number;
      readonly parallelization: number;
      readonly salt: Buffer;
      readonly hash: Buffer;
    };

export interface LocalAuthConfig {
  readonly password: PasswordVerifier;
  readonly sessionSecret: string;
  /** A digest of the configured password. Cookies carry it in their MAC, so a new password signs every browser out. */
  readonly credentialId: string;
  readonly adminHmacSecret: string;
  readonly tenantId: string;
}

export type LocalAuthEnv =
  | { readonly kind: "off" }
  | { readonly kind: "invalid"; readonly problem: string }
  | { readonly kind: "on"; readonly config: LocalAuthConfig };

export const LOCAL_SESSION_COOKIE = "reviews_studio_session";
export const LOCAL_SESSION_TTL_SECONDS = 12 * 60 * 60;
/** Every signed-in request acts as this one store lead. */
export const LOCAL_ADMIN_ACTOR_ID = "studio-local-admin";
export const MAX_LOCAL_LOGIN_BYTES = 4 * 1024;
const MAX_PASSWORD_LENGTH = 1024;
const MIN_PLAIN_PASSWORD_LENGTH = 12;
const MIN_SECRET_BYTES = 32;
const COOKIE_VALUE = /^v1\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

type StudioEnv = Readonly<Record<string, string | undefined>>;

const parsed = new WeakMap<StudioEnv, LocalAuthEnv>();

/** Reads the local admin settings once per env object. */
export function readLocalAuthEnv(env: StudioEnv): LocalAuthEnv {
  let result = parsed.get(env);
  if (!result) {
    result = parseLocalAuthEnv(env);
    parsed.set(env, result);
  }
  return result;
}

const invalid = (problem: string): LocalAuthEnv => ({ kind: "invalid", problem });

function parseLocalAuthEnv(env: StudioEnv): LocalAuthEnv {
  const plain = env.STUDIO_ADMIN_PASSWORD;
  const encoded = env.STUDIO_ADMIN_PASSWORD_HASH?.trim();
  if (!plain && !encoded) return { kind: "off" };
  if (plain && encoded)
    return invalid("Set STUDIO_ADMIN_PASSWORD or STUDIO_ADMIN_PASSWORD_HASH, not both.");
  const password = plain ? plainVerifier(plain) : parseScryptHash(encoded ?? "");
  if (!password)
    return invalid(
      plain
        ? `STUDIO_ADMIN_PASSWORD must be ${MIN_PLAIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`
        : "STUDIO_ADMIN_PASSWORD_HASH is not a valid scrypt$N$r$p$salt$hash value.",
    );
  const sessionSecret = env.STUDIO_SESSION_SECRET ?? "";
  if (Buffer.byteLength(sessionSecret) < MIN_SECRET_BYTES)
    return invalid(`STUDIO_SESSION_SECRET must be at least ${MIN_SECRET_BYTES} bytes.`);
  const adminHmacSecret = env.ADMIN_HMAC_SECRET ?? "";
  if (Buffer.byteLength(adminHmacSecret) < MIN_SECRET_BYTES)
    return invalid(`ADMIN_HMAC_SECRET must be at least ${MIN_SECRET_BYTES} bytes.`);
  const tenantId = env.STUDIO_DEFAULT_TENANT_ID?.trim() ?? "";
  if (!isUuid(tenantId)) return invalid("STUDIO_DEFAULT_TENANT_ID must be a store UUID.");
  return {
    kind: "on",
    config: {
      password,
      sessionSecret,
      credentialId: createHash("sha256")
        .update(plain ?? encoded ?? "")
        .digest("hex"),
      adminHmacSecret,
      tenantId: canonicalUuid(tenantId),
    },
  };
}

function plainVerifier(password: string): PasswordVerifier | null {
  if (password.length < MIN_PLAIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH)
    return null;
  return { kind: "plain", digest: sha256(password) };
}

function parseScryptHash(encoded: string): PasswordVerifier | null {
  const [scheme, n, r, p, salt, hash, ...rest] = encoded.split("$");
  if (scheme !== "scrypt" || rest.length > 0 || !salt || !hash) return null;
  if (!BASE64URL.test(salt) || !BASE64URL.test(hash)) return null;
  const cost = Number(n);
  const blockSize = Number(r);
  const parallelization = Number(p);
  const saltBytes = Buffer.from(salt, "base64url");
  const hashBytes = Buffer.from(hash, "base64url");
  const valid =
    Number.isInteger(cost) &&
    cost >= 2 ** 14 &&
    cost <= 2 ** 20 &&
    (cost & (cost - 1)) === 0 &&
    Number.isInteger(blockSize) &&
    blockSize >= 1 &&
    blockSize <= 32 &&
    Number.isInteger(parallelization) &&
    parallelization >= 1 &&
    parallelization <= 16 &&
    saltBytes.byteLength >= 16 &&
    hashBytes.byteLength >= 32 &&
    hashBytes.byteLength <= 64;
  return valid
    ? { kind: "scrypt", cost, blockSize, parallelization, salt: saltBytes, hash: hashBytes }
    : null;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Constant-time check of a submitted password against the configured one. */
export async function verifyAdminPassword(
  config: LocalAuthConfig,
  password: string,
): Promise<boolean> {
  if (password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false;
  const verifier = config.password;
  if (verifier.kind === "plain") return timingSafeEqual(sha256(password), verifier.digest);
  const derived = await new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      verifier.salt,
      verifier.hash.byteLength,
      {
        N: verifier.cost,
        r: verifier.blockSize,
        p: verifier.parallelization,
        maxmem: 128 * verifier.blockSize * (verifier.cost + verifier.parallelization) + (1 << 20),
      },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
  return timingSafeEqual(derived, verifier.hash);
}

/**
 * Each sign-out moves its config to a new generation, and every cookie carries its generation in the
 * MAC, so a signed-out cookie stops working at once. The count lives in this process: a restart
 * starts again at 0, and each replica of a multi-process deployment keeps its own.
 */
const generations = new WeakMap<LocalAuthConfig, number>();

/** Ends every session signed for `config` so far. */
export function revokeSessions(config: LocalAuthConfig): void {
  generations.set(config, (generations.get(config) ?? 0) + 1);
}

function sessionMac(config: LocalAuthConfig, expiresAt: number): Buffer {
  const generation = generations.get(config) ?? 0;
  return createHmac("sha256", config.sessionSecret)
    .update(
      `archway-reviews-studio-session\nv1\n${expiresAt}\n${config.credentialId}\n${generation}`,
    )
    .digest();
}

interface CookieScope {
  readonly secure: boolean;
  /** The mount path the browser sees, or "/". */
  readonly path: string;
}

function cookieAttributes(scope: CookieScope): string {
  return `Path=${scope.path}; HttpOnly; SameSite=Lax${scope.secure ? "; Secure" : ""}`;
}

/** The `Set-Cookie` value for a new session that ends after LOCAL_SESSION_TTL_SECONDS. */
export function issueSessionCookie(
  config: LocalAuthConfig,
  scope: CookieScope,
  nowMs: number,
): string {
  const expiresAt = Math.floor(nowMs / 1000) + LOCAL_SESSION_TTL_SECONDS;
  const value = `v1.${expiresAt}.${sessionMac(config, expiresAt).toString("base64url")}`;
  return `${LOCAL_SESSION_COOKIE}=${value}; ${cookieAttributes(scope)}; Max-Age=${LOCAL_SESSION_TTL_SECONDS}; Expires=${new Date(expiresAt * 1000).toUTCString()}`;
}

export function clearSessionCookie(scope: CookieScope): string {
  return `${LOCAL_SESSION_COOKIE}=; ${cookieAttributes(scope)}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

/** True when the `Cookie` header carries an unexpired session this server signed. */
export function hasValidSession(
  config: LocalAuthConfig,
  cookieHeader: string | null,
  nowMs: number,
): boolean {
  if (!cookieHeader) return false;
  const now = Math.floor(nowMs / 1000);
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== LOCAL_SESSION_COOKIE) continue;
    const match = COOKIE_VALUE.exec(part.slice(eq + 1).trim());
    if (!match?.[1] || !match[2]) continue;
    const expiresAt = Number(match[1]);
    if (expiresAt <= now || expiresAt > now + LOCAL_SESSION_TTL_SECONDS + 60) continue;
    const given = Buffer.from(match[2], "base64url");
    const expected = sessionMac(config, expiresAt);
    if (given.byteLength === expected.byteLength && timingSafeEqual(given, expected)) return true;
  }
  return false;
}

/**
 * The admin HMAC headers the Reviews API accepts (see `src/api/auth.ts`), signed over the exact
 * method, upstream path with query, and body bytes that Studio sends.
 */
export function localAdminHeaders(
  config: LocalAuthConfig,
  request: {
    readonly method: string;
    readonly pathnameAndQuery: string;
    readonly body: Uint8Array;
    readonly nowMs: number;
  },
): Record<string, string> {
  const timestamp = Math.floor(request.nowMs / 1000);
  const nonce = randomBytes(24).toString("base64url");
  const signature = signAdminS2SRequest({
    secret: config.adminHmacSecret,
    timestamp,
    method: request.method,
    pathnameAndQuery: request.pathnameAndQuery,
    rawBody: request.body,
    nonce,
    tenantId: config.tenantId,
    actorId: LOCAL_ADMIN_ACTOR_ID,
    actorKind: "person",
    role: "lead",
  });
  return {
    "x-archway-tenant": config.tenantId,
    "x-archway-actor": LOCAL_ADMIN_ACTOR_ID,
    "x-archway-actor-kind": "person",
    "x-archway-role": "lead",
    "x-archway-timestamp": String(timestamp),
    "x-archway-nonce": nonce,
    "x-archway-admin-signature": signature,
  };
}
