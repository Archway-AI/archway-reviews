import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * The secret-store port. A key is per tenant and per purpose, and carries a key id so keys can
 * rotate (§5.6). Rotating changes every value computed with the key, so a row stores the id of
 * the key that made it and the old key stays readable until a re-key job ends (§7.2).
 */
export type KeyPurpose =
  | "email"
  | "collection_link"
  | "order_pii"
  | "import_key"
  | "feed_token"
  | "outbound_webhook_secret"
  | "host_token_custody";

export interface Keyring {
  /** The key id new values are made with for this tenant. A tenant can rotate alone. */
  currentKeyId(tenantId: string): string;
  /** Throws when the key id is not held. */
  tenantKey(tenantId: string, keyId: string, purpose: KeyPurpose): Uint8Array;
  /** Every key id held, current and retired, so a value made under an old key can still be matched. */
  readonly keyIds: () => readonly string[];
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
/** Maximum number of derived 32-byte per-(keyId, purpose, tenant) keys retained in memory. */
const MAX_CACHED_KEYS = 2048;

export function derivedKeyring(
  masters: Readonly<Record<string, Uint8Array>>,
  currentKeyId: string,
  options: { readonly tenantKeyIds?: Readonly<Record<string, string>> } = {},
): Keyring {
  const immutableMasters: Record<string, Uint8Array> = Object.create(null);
  for (const [keyId, master] of Object.entries(masters)) {
    if (master.byteLength < MIN_MASTER_BYTES) {
      throw new Error(`master key ${keyId} must be at least ${MIN_MASTER_BYTES} bytes`);
    }
    // Defensive copy ensures callers cannot mutate master material after construction.
    immutableMasters[keyId] = new Uint8Array(master);
  }
  const overrides: Record<string, string> = Object.assign(
    Object.create(null),
    options.tenantKeyIds ?? {},
  );
  for (const keyId of [currentKeyId, ...Object.values(overrides)]) {
    if (!(keyId in immutableMasters)) throw new Error(`unknown key id: ${keyId}`);
  }
  // HKDF-SHA256(master, tenantId, info) is deterministic and immutable for a keyring instance.
  // Caching derived 32-byte keys in a bounded LRU avoids repeating OpenSSL HKDF on hot paths.
  const derivedCache = new Map<string, Uint8Array>();
  const heldKeyIds = Object.freeze(Object.keys(immutableMasters));
  return {
    currentKeyId: (tenantId) => overrides[tenantId] ?? currentKeyId,
    keyIds: () => heldKeyIds,
    tenantKey(tenantId, keyId, purpose) {
      const master = immutableMasters[keyId];
      if (!master) throw new Error(`unknown key id: ${keyId}`);
      const cacheKey = `${keyId}\0${purpose}\0${tenantId}`;
      const cached = derivedCache.get(cacheKey);
      if (cached) {
        if (derivedCache.size > 1) {
          derivedCache.delete(cacheKey);
          derivedCache.set(cacheKey, cached);
        }
        return cached.slice();
      }
      const derived = new Uint8Array(
        hkdfSync(
          "sha256",
          master,
          Buffer.from(tenantId, "utf8"),
          `archway-reviews:v1:${purpose}:${tenantId}`,
          32,
        ),
      );
      if (derivedCache.size >= MAX_CACHED_KEYS) {
        const oldest = derivedCache.keys().next().value;
        if (oldest !== undefined) derivedCache.delete(oldest);
      }
      derivedCache.set(cacheKey, derived);
      return derived.slice();
    },
  };
}

/** Encrypts short per-tenant secrets/PII with AES-256-GCM using a purpose-bound HKDF key. */
export function encryptTenantText(
  keyring: Keyring,
  tenantId: string,
  purpose: KeyPurpose,
  plaintext: string,
): { readonly keyId: string; readonly ciphertext: string } {
  const keyId = keyring.currentKeyId(tenantId);
  const key = keyring.tenantKey(tenantId, keyId, purpose);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${tenantId}:${purpose}`, "utf8"));
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    keyId,
    ciphertext: Buffer.concat([iv, tag, enc]).toString("base64url"),
  };
}

export function decryptTenantText(
  keyring: Keyring,
  tenantId: string,
  purpose: KeyPurpose,
  keyId: string,
  ciphertext: string,
): string {
  const key = keyring.tenantKey(tenantId, keyId, purpose);
  const raw = Buffer.from(ciphertext, "base64url");
  if (raw.byteLength < 28) throw new Error("malformed ciphertext");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`${tenantId}:${purpose}`, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
