import { createHmac, timingSafeEqual } from "node:crypto";
import type { InvitationOffer } from "./incentives.ts";
import type { Keyring } from "./keyring.ts";
import { isUuid } from "./uuid.ts";

const MAX_COLLECTION_TOKEN_CHARS = 2048;

/** Signed collection magic links remain reusable for 60 days after send (§5.6). */
export const COLLECTION_LINK_TTL_SEC = 60 * 86_400;

export interface CollectionLinkIdentityBinding {
  readonly customerId: string | null;
  readonly emailHmac: string | null;
}

export interface MintCollectionLinkParams {
  readonly tenantId: string;
  readonly requestId: string;
  readonly orderId: string;
  readonly ttlSec?: number;
  /** Null means the email offered no incentive. Earlier and non-email links omit this field. */
  readonly offer?: InvitationOffer | null;
  /**
   * Optional order-owner identity bound into the signed token at mint time (`FINAL18-P1-02`) so
   * previously issued collection authority is rejected if the order is later reassigned to a
   * different customer/email.
   */
  readonly boundIdentity?: CollectionLinkIdentityBinding;
  /** Set for a link sent by SMS. Email links omit it, as every link minted before it did. */
  readonly channel?: "sms";
}

export type VerifyCollectionLinkResult =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly requestId: string;
      readonly orderId: string;
      readonly keyId: string;
      readonly offer?: InvitationOffer | null;
      readonly boundIdentity?: CollectionLinkIdentityBinding;
      readonly channel?: "sms";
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

export function mintCollectionLinkToken(
  keyring: Keyring,
  params: MintCollectionLinkParams,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const keyId = keyring.currentKeyId(params.tenantId);
  const key = keyring.tenantKey(params.tenantId, keyId, "collection_link");
  const exp = nowSec + (params.ttlSec ?? COLLECTION_LINK_TTL_SEC);
  const bound = params.boundIdentity;
  const body = Buffer.from(
    JSON.stringify({
      t: params.tenantId,
      r: params.requestId,
      o: params.orderId,
      k: keyId,
      iat: nowSec,
      exp,
      offer: params.offer,
      ...(bound
        ? {
            b: 1,
            ...(bound.customerId !== null ? { c: bound.customerId } : {}),
            ...(bound.emailHmac !== null ? { eh: bound.emailHmac } : {}),
          }
        : {}),
      ...(params.channel ? { ch: params.channel } : {}),
    }),
    "utf8",
  ).toString("base64url");
  const sig = createHmac("sha256", key).update(body, "utf8").digest("base64url");
  return `${body}.${sig}`;
}

export function verifyCollectionLinkToken(
  keyring: Keyring,
  token: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): VerifyCollectionLinkResult {
  if (token.length === 0 || token.length > MAX_COLLECTION_TOKEN_CHARS) {
    return { ok: false, error: "malformed_token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) return { ok: false, error: "malformed_token" };
  const [body, sig] = parts;
  if (!body || !sig) return { ok: false, error: "malformed_token" };

  let parsed: {
    t?: unknown;
    r?: unknown;
    o?: unknown;
    k?: unknown;
    exp?: unknown;
    offer?: unknown;
    b?: unknown;
    c?: unknown;
    eh?: unknown;
    ch?: unknown;
  };
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as typeof parsed;
  } catch {
    return { ok: false, error: "malformed_token" };
  }

  // Validate tenant UUID & claim bounds BEFORE invoking HKDF keyring lookup to prevent
  // unauthenticated CPU/LRU cache eviction abuse via forged arbitrary tenant strings.
  if (
    typeof parsed.t !== "string" ||
    !isUuid(parsed.t) ||
    typeof parsed.r !== "string" ||
    parsed.r.length === 0 ||
    parsed.r.length > 128 ||
    typeof parsed.o !== "string" ||
    parsed.o.length === 0 ||
    parsed.o.length > 128 ||
    typeof parsed.k !== "string" ||
    parsed.k.length === 0 ||
    parsed.k.length > 64 ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp) ||
    (parsed.ch !== undefined && parsed.ch !== "sms")
  ) {
    return { ok: false, error: "invalid_claims" };
  }

  let boundIdentity: CollectionLinkIdentityBinding | undefined;
  if (parsed.b !== undefined) {
    if (parsed.b !== 1) return { ok: false, error: "invalid_claims" };
    if (
      parsed.c !== undefined &&
      (typeof parsed.c !== "string" || parsed.c.length === 0 || parsed.c.length > 128)
    ) {
      return { ok: false, error: "invalid_claims" };
    }
    if (
      parsed.eh !== undefined &&
      (typeof parsed.eh !== "string" || parsed.eh.length === 0 || parsed.eh.length > 128)
    ) {
      return { ok: false, error: "invalid_claims" };
    }
    boundIdentity = {
      customerId: typeof parsed.c === "string" ? parsed.c : null,
      emailHmac: typeof parsed.eh === "string" ? parsed.eh : null,
    };
  } else if (parsed.c !== undefined || parsed.eh !== undefined) {
    return { ok: false, error: "invalid_claims" };
  }

  let offer: InvitationOffer | null | undefined;
  if (parsed.offer === null) offer = null;
  else if (parsed.offer !== undefined) {
    const value = parsed.offer;
    if (
      typeof value !== "object" ||
      !("kind" in value) ||
      (value.kind !== "coupon" && value.kind !== "points") ||
      !("ref" in value) ||
      typeof value.ref !== "string" ||
      !/^[a-zA-Z0-9_-]{43}$/.test(value.ref)
    ) {
      return { ok: false, error: "invalid_claims" };
    }
    offer = { kind: value.kind, ref: value.ref };
  }

  if (parsed.exp <= nowSec) return { ok: false, error: "expired_token" };

  let key: Uint8Array;
  try {
    key = keyring.tenantKey(parsed.t, parsed.k, "collection_link", { cache: false });
  } catch {
    return { ok: false, error: "unknown_key" };
  }

  const expected = createHmac("sha256", key).update(body, "utf8").digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, error: "invalid_signature" };
  }
  keyring.rememberTenantKey?.(parsed.t, parsed.k, "collection_link", key);
  return {
    ok: true,
    tenantId: parsed.t,
    requestId: parsed.r,
    orderId: parsed.o,
    keyId: parsed.k,
    ...(offer === undefined ? {} : { offer }),
    ...(boundIdentity ? { boundIdentity } : {}),
    ...(parsed.ch === "sms" ? { channel: "sms" as const } : {}),
  };
}
