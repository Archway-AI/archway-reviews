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

/**
 * Computes HMAC-SHA256 of the normalized address under every key id held in the keyring
 * (current and retained retired keys) so rotated-key reads and writes match pre-rotation
 * suppressions, open redaction jobs, and roster rows.
 */
export function emailHmacsForAllKeys(
  keyring: Keyring,
  tenantId: string,
  email: string,
): readonly EmailHmac[] {
  const keyIds = new Set<string>([keyring.currentKeyId(tenantId), ...keyring.keyIds()]);
  const out: EmailHmac[] = [];
  for (const keyId of keyIds) {
    try {
      out.push(emailHmac(keyring, tenantId, email, keyId));
    } catch {
      // Defensive: skip any key id not held by the keyring.
    }
  }
  return out;
}
