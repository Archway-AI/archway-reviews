import { createHmac, timingSafeEqual } from "node:crypto";
import type { Keyring } from "./keyring.ts";
import { isUuid } from "./uuid.ts";

/** An on-site reviewer has this long after submitting to attach photos and videos. */
export const UPLOAD_TOKEN_TTL_SEC = 30 * 60;

const MAX_UPLOAD_TOKEN_CHARS = 512;

/**
 * Keyed off the collection-link key with its own label, so a collection link never verifies as an
 * upload token or the other way round. A dedicated keyring purpose would also do this.
 */
function uploadKey(keyring: Keyring, tenantId: string, keyId: string): Uint8Array {
  const base = keyring.tenantKey(tenantId, keyId, "collection_link", { cache: false });
  return createHmac("sha256", base).update("review-upload-token/v1", "utf8").digest();
}

function sign(key: Uint8Array, body: string): string {
  return createHmac("sha256", key).update(body, "utf8").digest("base64url");
}

/** A capability to attach media to one review of one tenant until it expires. */
export function mintUploadToken(
  keyring: Keyring,
  scope: { readonly tenantId: string; readonly reviewId: string },
  nowSec: number,
): string {
  const keyId = keyring.currentKeyId(scope.tenantId);
  const body = Buffer.from(
    JSON.stringify({
      t: scope.tenantId,
      v: scope.reviewId,
      k: keyId,
      exp: nowSec + UPLOAD_TOKEN_TTL_SEC,
    }),
    "utf8",
  ).toString("base64url");
  return `${body}.${sign(uploadKey(keyring, scope.tenantId, keyId), body)}`;
}

/** The tenant the token was minted for, when it is genuine, unexpired, and names `reviewId`. */
export function verifyUploadToken(
  keyring: Keyring,
  token: string,
  reviewId: string,
  nowSec: number,
): { readonly tenantId: string } | null {
  if (token.length === 0 || token.length > MAX_UPLOAD_TOKEN_CHARS) return null;
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  let claims: { t?: unknown; v?: unknown; k?: unknown; exp?: unknown };
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as typeof claims;
  } catch {
    return null;
  }
  // Check the claims before deriving a key, so forged tenant ids cost no HKDF work.
  if (
    typeof claims.t !== "string" ||
    !isUuid(claims.t) ||
    claims.v !== reviewId ||
    typeof claims.k !== "string" ||
    claims.k.length === 0 ||
    claims.k.length > 64 ||
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= nowSec
  ) {
    return null;
  }
  let key: Uint8Array;
  try {
    key = uploadKey(keyring, claims.t, claims.k);
  } catch {
    return null;
  }
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(sign(key, body), "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return { tenantId: claims.t };
}
