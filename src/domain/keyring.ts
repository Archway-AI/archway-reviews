import { hkdfSync } from "node:crypto";

/**
 * The secret-store port. A key is per tenant and per purpose, and carries a key id so keys can
 * rotate (§5.6). Rotating changes every value computed with the key, so a row stores the id of
 * the key that made it and the old key stays readable until a re-key job ends (§7.2).
 */
export type KeyPurpose = "email";

export interface Keyring {
  /** The key id new values are made with for this tenant. A tenant can rotate alone. */
  currentKeyId(tenantId: string): string;
  /** Throws when the key id is not held. */
  tenantKey(tenantId: string, keyId: string, purpose: KeyPurpose): Uint8Array;
}

/** A master shorter than this is a guessable secret, not a key. */
export const MIN_MASTER_BYTES = 32;

/**
 * A keyring that derives each tenant's key from one master secret per key id: HKDF-SHA256 with the
 * tenant id as salt, and the tenant id and purpose in `info`. So the key is per tenant and per
 * purpose, and a hash made for one tenant means nothing for another.
 *
 * Decision (S8, to confirm with Mike): the secret is one master per key id, not a stored secret
 * per tenant. A leaked master opens every tenant's email hashes to a dictionary attack. The
 * alternative, a random secret per tenant in the secret store, removes that at the cost of a
 * store lookup. Where the masters come from is the host's concern. What this code does hold: a
 * master under 32 bytes is refused, and `tenantKeyIds` rotates one tenant without the others.
 */
export function derivedKeyring(
  masters: Readonly<Record<string, Uint8Array>>,
  currentKeyId: string,
  options: { readonly tenantKeyIds?: Readonly<Record<string, string>> } = {},
): Keyring {
  for (const [keyId, master] of Object.entries(masters)) {
    if (master.byteLength < MIN_MASTER_BYTES) {
      throw new Error(`master key ${keyId} must be at least ${MIN_MASTER_BYTES} bytes`);
    }
  }
  const overrides = options.tenantKeyIds ?? {};
  for (const keyId of [currentKeyId, ...Object.values(overrides)]) {
    if (!(keyId in masters)) throw new Error(`unknown key id: ${keyId}`);
  }
  return {
    currentKeyId: (tenantId) => overrides[tenantId] ?? currentKeyId,
    tenantKey(tenantId, keyId, purpose) {
      const master = masters[keyId];
      if (!master) throw new Error(`unknown key id: ${keyId}`);
      return new Uint8Array(
        hkdfSync(
          "sha256",
          master,
          Buffer.from(tenantId, "utf8"),
          `archway-reviews:v1:${purpose}:${tenantId}`,
          32,
        ),
      );
    },
  };
}
