import { createHmac, timingSafeEqual } from "node:crypto";
import type { Keyring } from "./keyring.ts";
import { isUuid } from "./uuid.ts";

const MAX_SAMPLING_TOKEN_CHARS = 2048;

/** A signed sampling review link works for 60 days after it is sent. */
export const SAMPLING_LINK_TTL_SEC = 60 * 86_400;

export interface MintSamplingTokenParams {
  readonly tenantId: string;
  readonly campaignId: string;
  readonly recipientId: string;
  readonly productId: string;
  readonly ttlSec?: number;
}

export type VerifySamplingTokenResult =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly campaignId: string;
      readonly recipientId: string;
      readonly productId: string;
      readonly keyId: string;
    }
  | {
      readonly ok: false;
      readonly error:
        | "malformed_token"
        | "unknown_key"
        | "invalid_signature"
        | "invalid_claims"
        | "expired_token";
    };

export function mintSamplingToken(
  keyring: Keyring,
  params: MintSamplingTokenParams,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const keyId = keyring.currentKeyId(params.tenantId);
  const key = keyring.tenantKey(params.tenantId, keyId, "sampling_link");
  const body = Buffer.from(
    JSON.stringify({
      t: params.tenantId,
      c: params.campaignId,
      s: params.recipientId,
      p: params.productId,
      k: keyId,
      iat: nowSec,
      exp: nowSec + (params.ttlSec ?? SAMPLING_LINK_TTL_SEC),
    }),
    "utf8",
  ).toString("base64url");
  const sig = createHmac("sha256", key).update(body, "utf8").digest("base64url");
  return `${body}.${sig}`;
}

export function verifySamplingToken(
  keyring: Keyring,
  token: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): VerifySamplingTokenResult {
  if (token.length === 0 || token.length > MAX_SAMPLING_TOKEN_CHARS) {
    return { ok: false, error: "malformed_token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) return { ok: false, error: "malformed_token" };
  const [body, sig] = parts;
  if (!body || !sig) return { ok: false, error: "malformed_token" };

  let parsed: { t?: unknown; c?: unknown; s?: unknown; p?: unknown; k?: unknown; exp?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as typeof parsed;
  } catch {
    return { ok: false, error: "malformed_token" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, error: "malformed_token" };
  }

  // Validate every claim BEFORE the keyring derives a key, so a forged tenant string cannot
  // spend CPU or evict real tenants' cached keys.
  if (
    typeof parsed.t !== "string" ||
    !isUuid(parsed.t) ||
    typeof parsed.c !== "string" ||
    !isUuid(parsed.c) ||
    typeof parsed.s !== "string" ||
    !isUuid(parsed.s) ||
    typeof parsed.p !== "string" ||
    parsed.p.length === 0 ||
    parsed.p.length > 255 ||
    typeof parsed.k !== "string" ||
    parsed.k.length === 0 ||
    parsed.k.length > 64 ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp)
  ) {
    return { ok: false, error: "invalid_claims" };
  }

  if (parsed.exp <= nowSec) return { ok: false, error: "expired_token" };

  let key: Uint8Array;
  try {
    key = keyring.tenantKey(parsed.t, parsed.k, "sampling_link", { cache: false });
  } catch {
    return { ok: false, error: "unknown_key" };
  }

  const expected = createHmac("sha256", key).update(body, "utf8").digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, error: "invalid_signature" };
  }
  keyring.rememberTenantKey?.(parsed.t, parsed.k, "sampling_link", key);
  return {
    ok: true,
    tenantId: parsed.t,
    campaignId: parsed.c,
    recipientId: parsed.s,
    productId: parsed.p,
    keyId: parsed.k,
  };
}
