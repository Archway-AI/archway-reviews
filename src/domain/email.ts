import { createHmac } from "node:crypto";
import { normalizeEmail } from "./email-address.ts";
import type { Keyring } from "./keyring.ts";

export { isSingleEmailAddress, normalizeEmail } from "./email-address.ts";

export interface EmailHmac {
  readonly hmac: string;
  readonly keyId: string;
}

/**
 * HMAC-SHA256 of the normalized address under the tenant's key. A plain hash of an email is
 * reversible by dictionary, so this is keyed, and two tenants get different values (§5.6).
 */
export function emailHmac(
  keyring: Keyring,
  tenantId: string,
  email: string,
  keyId: string = keyring.currentKeyId(tenantId),
): EmailHmac {
  const key = keyring.tenantKey(tenantId, keyId, "email");
  const hmac = createHmac("sha256", key).update(normalizeEmail(email), "utf8").digest("hex");
  return { hmac, keyId };
}
