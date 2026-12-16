import { isIP } from "node:net";
import { derivedKeyring, MIN_MASTER_BYTES } from "../domain/keyring.ts";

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
  function required(name: string) {
    const value = env[name];
    if (!value || value.trim() !== value || /[\r\n]/.test(value)) invalid(name);
    return value;
  }
  function secret(name: string) {
    const value = required(name);
    if (Buffer.byteLength(value) < 32) invalid(name);
    return value;
  }
  function number(name: string, fallback: number, max: number) {
    if (env[name] === undefined) return fallback;
    const value = required(name);
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) invalid(name);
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
  return {
    databaseUrl,
    host,
    port: number("PORT", 3000, 65535),
    appBaseUrl: webUrl("APP_BASE_URL", true),
    keyring: parseKeyring(required("KEYRING_JSON"), required("KEYRING_PRIMARY_KEY_ID")),
    checkoutSigningSecret: secret("CHECKOUT_SIGNING_SECRET"),
    senderHmacSecret: secret("SENDER_HMAC_SECRET"),
    ...(env.ADMIN_HMAC_SECRET !== undefined
      ? { adminHmacSecret: secret("ADMIN_HMAC_SECRET") }
      : {}),
    ...(oauth ? { oauth } : {}),
    media,
    workerIntervalMs: number("WORKER_INTERVAL_MS", 60000, 2147483647),
  };
}
export type RuntimeConfig = ReturnType<typeof parseRuntimeConfig>;
