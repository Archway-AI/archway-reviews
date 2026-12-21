import { createHmac, timingSafeEqual } from "node:crypto";
import { isRecord } from "./policy.ts";

interface SessionTokenOptions {
  clientId: string;
  clientSecret: string;
  nowSec?: number;
  clockSkewSec?: number;
  /** When true, rejects tokens whose `iss` URL path starts with `/admin` (prevents Admin token replay on buyer endpoints). */
  rejectAdminIssuer?: boolean;
  /** When true, requires an Admin `iss` (`/admin` path), a `sub`, and an `iat` within `maxLifetimeSec` of `exp`. */
  requireAdminIssuer?: boolean;
  maxLifetimeSec?: number;
}

const DEFAULT_MAX_LIFETIME_SEC = 600;
const SUBJECT = /^[\x21-\x7e]{1,128}$/;

const isAdminPath = (pathname: string): boolean =>
  pathname === "/admin" || pathname.startsWith("/admin/");

export type ShopifySessionTokenResult =
  | {
      ok: true;
      shopDomain: string;
      dest: string;
      iss: string | null;
      sub: string | null;
      exp: number;
    }
  | { ok: false; reason: string };

// Node's base64url decoder also accepts padding, whitespace and noncanonical final bits.
function decode(segment: string): Buffer {
  const bytes = Buffer.from(segment, "base64url");
  if (!segment || bytes.toString("base64url") !== segment) throw new Error("Invalid base64url");
  return bytes;
}

function decodeJson(segment: string): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode(segment)));
}

function shopHost(dest: string): string | null {
  // Shopify Checkout UI Extension session tokens send either a bare shop hostname
  // (`shop.myshopify.com`) or an HTTPS origin (`https://shop.myshopify.com`). Reject http://,
  // credentials, paths, query strings, ports, IP literals, and single-label hosts before URL parse.
  const raw = /^https:\/\/[a-z0-9.-]+\/?$/i.test(dest)
    ? dest
    : /^[a-z0-9.-]+$/i.test(dest)
      ? `https://${dest}`
      : null;
  if (!raw) return null;
  const { hostname } = new URL(raw);
  const labels = hostname.split(".");
  if (hostname.length > 253 || labels.length < 2 || !/[a-z]/i.test(labels.at(-1) ?? ""))
    return null;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    ? hostname.toLowerCase()
    : null;
}

function signature(input: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(input).digest();
}

/** Creates synthetic HS256 tokens for local integration tests. */
export function signShopifySessionToken(payload: object, clientSecret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${header}.${body}`;
  return `${input}.${signature(input, clientSecret).toString("base64url")}`;
}

export function verifyShopifySessionToken(
  token: string,
  {
    clientId,
    clientSecret,
    nowSec = Math.floor(Date.now() / 1000),
    clockSkewSec = 10,
    rejectAdminIssuer = false,
    requireAdminIssuer = false,
    maxLifetimeSec = DEFAULT_MAX_LIFETIME_SEC,
  }: SessionTokenOptions,
): ShopifySessionTokenResult {
  if (
    (rejectAdminIssuer && requireAdminIssuer) ||
    !Number.isSafeInteger(maxLifetimeSec) ||
    maxLifetimeSec <= 0 ||
    !clientId ||
    !clientSecret ||
    !Number.isFinite(nowSec) ||
    !Number.isFinite(clockSkewSec) ||
    clockSkewSec < 0
  ) {
    return { ok: false, reason: "invalid_options" };
  }
  try {
    const [head, body, sig, extra] = token.split(".");
    if (!head || !body || !sig || extra !== undefined) return { ok: false, reason: "malformed" };
    const header = decodeJson(head);
    if (!isRecord(header) || !Object.hasOwn(header, "alg") || header.alg !== "HS256") {
      return { ok: false, reason: "invalid_algorithm" };
    }
    const provided = decode(sig);
    const expected = signature(`${head}.${body}`, clientSecret);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return { ok: false, reason: "invalid_signature" };
    }
    const claims = decodeJson(body);
    if (!isRecord(claims) || !Object.hasOwn(claims, "aud") || claims.aud !== clientId) {
      return { ok: false, reason: "invalid_audience" };
    }
    const { exp } = claims;
    if (
      !Object.hasOwn(claims, "exp") ||
      typeof exp !== "number" ||
      !Number.isSafeInteger(exp) ||
      nowSec > exp + clockSkewSec
    ) {
      return { ok: false, reason: "invalid_expiration" };
    }
    for (const key of ["nbf", "iat"]) {
      if (!Object.hasOwn(claims, key)) continue;
      const value = claims[key];
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value - clockSkewSec > nowSec
      ) {
        return { ok: false, reason: "invalid_timestamp" };
      }
    }
    const dest =
      Object.hasOwn(claims, "dest") && typeof claims.dest === "string" ? claims.dest : "";
    const shopDomain = shopHost(dest);
    if (!shopDomain) return { ok: false, reason: "invalid_destination" };
    let iss: string | null = null;
    if (Object.hasOwn(claims, "iss") && claims.iss !== undefined) {
      if (typeof claims.iss !== "string") return { ok: false, reason: "invalid_issuer" };
      let parsedIss: URL;
      try {
        parsedIss = new URL(claims.iss);
      } catch {
        return { ok: false, reason: "invalid_issuer" };
      }
      if (
        parsedIss.protocol !== "https:" ||
        parsedIss.username ||
        parsedIss.password ||
        parsedIss.port ||
        parsedIss.hostname.toLowerCase() !== shopDomain
      ) {
        return { ok: false, reason: "invalid_issuer" };
      }
      if (rejectAdminIssuer && isAdminPath(parsedIss.pathname)) {
        return { ok: false, reason: "invalid_issuer_context" };
      }
      if (requireAdminIssuer && !isAdminPath(parsedIss.pathname)) {
        return { ok: false, reason: "invalid_issuer_context" };
      }
      iss = claims.iss;
    }
    const sub = Object.hasOwn(claims, "sub") && typeof claims.sub === "string" ? claims.sub : null;
    if (requireAdminIssuer) {
      if (iss === null) return { ok: false, reason: "invalid_issuer_context" };
      if (sub === null || !SUBJECT.test(sub)) return { ok: false, reason: "invalid_subject" };
      const { iat } = claims;
      if (
        !Object.hasOwn(claims, "iat") ||
        typeof iat !== "number" ||
        !Number.isSafeInteger(iat) ||
        exp - iat <= 0 ||
        exp - iat > maxLifetimeSec
      ) {
        return { ok: false, reason: "invalid_lifetime" };
      }
    }
    return { ok: true, shopDomain, dest, iss, sub, exp };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}
