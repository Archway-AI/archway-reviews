import { hkdfSync } from "node:crypto";

/**
 * The secret-store port. A key is per tenant and per purpose, and carries a key id so keys can
 * rotate (§5.6). Rotating changes every value computed with the key, so a row stores the id of
 * the key that made it and the old key stays readable until a re-key job ends (§7.2).
 */
export type KeyPurpose = "email";

export interface Keyring {
  currentKeyId(): string;
  /** Throws when the key id is not held. */
  tenantKey(tenantId: string, keyId: string, purpose: KeyPurpose): Uint8Array;
}

/**
 * A keyring that derives each tenant's key from one master secret per key id (HKDF-SHA256, with
 * the tenant id as salt). Where the masters come from, the secret store, is the host's concern.
 */
export function derivedKeyring(
  masters: Readonly<Record<string, Uint8Array>>,
  currentKeyId: string,
): Keyring {
  if (!(currentKeyId in masters)) throw new Error(`unknown current key id: ${currentKeyId}`);
  return {
    currentKeyId: () => currentKeyId,
    tenantKey(tenantId, keyId, purpose) {
      const master = masters[keyId];
      if (!master) throw new Error(`unknown key id: ${keyId}`);
      return new Uint8Array(
        hkdfSync("sha256", master, Buffer.from(tenantId, "utf8"), `archway-reviews:${purpose}`, 32),
      );
    },
  };
}
