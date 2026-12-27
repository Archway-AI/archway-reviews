import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { canonicalUuid, isUuid } from "./uuid.ts";

export type KeyPurpose =
  | "email"
  | "collection_link"
  | "order_pii"
  | "incentive_order"
  | "import_key"
  | "feed_token"
  | "outbound_webhook_secret"
  | "host_token_custody"
  | "affiliation_command"
  | "shopper_signal"
  | "integration_credential"
  | "sampling_link"
  | "sampling_pii";

export interface Keyring {
  /** The key id new values are made with for this tenant. A tenant can rotate alone. */
  currentKeyId(tenantId: string): string;
  /**
   * Throws when the key id is not held. A key is cached for reuse unless `cache` is false, which
   * a caller holding an unauthenticated tenant id must pass so it cannot evict real tenants' keys.
   */
  tenantKey(
    tenantId: string,
    keyId: string,
    purpose: KeyPurpose,
    options?: { readonly cache?: boolean },
  ): Uint8Array;
  /**
   * Admits a key already derived with `cache: false` into the reuse cache. Call it only after the
   * key has authenticated a value, so unauthenticated input never reaches the cache.
   */
  rememberTenantKey?(tenantId: string, keyId: string, purpose: KeyPurpose, key: Uint8Array): void;
  /** Every key id held, current and retired, so a value made under an old key can still be matched. */
  readonly keyIds: () => readonly string[];
}

export const MIN_MASTER_BYTES = 32;

const MAX_CACHED_KEYS = 2048;

const keyringTenant = (tenantId: string): string =>
  isUuid(tenantId) ? canonicalUuid(tenantId) : tenantId;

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
    immutableMasters[keyId] = new Uint8Array(master);
  }
  const overrides: Record<string, string> = Object.create(null);
  for (const [rawTenant, keyId] of Object.entries(options.tenantKeyIds ?? {})) {
    const tenant = keyringTenant(rawTenant);
    const existing = overrides[tenant];
    if (existing !== undefined && existing !== keyId) {
      throw new Error(`conflicting key ids for tenant ${tenant}`);
    }
    overrides[tenant] = keyId;
  }
  for (const keyId of [currentKeyId, ...Object.values(overrides)]) {
    if (!(keyId in immutableMasters)) throw new Error(`unknown key id: ${keyId}`);
  }
  const derivedCache = new Map<string, Uint8Array>();
  const heldKeyIds = Object.freeze(Object.keys(immutableMasters));
  function cacheDerived(cacheKey: string, derived: Uint8Array): void {
    if (derivedCache.size >= MAX_CACHED_KEYS) {
      const oldest = derivedCache.keys().next().value;
      if (oldest !== undefined) derivedCache.delete(oldest);
    }
    derivedCache.set(cacheKey, derived);
  }
  return {
    currentKeyId: (tenantId) => overrides[keyringTenant(tenantId)] ?? currentKeyId,
    keyIds: () => heldKeyIds,
    tenantKey(rawTenantId, keyId, purpose, derive) {
      const tenantId = keyringTenant(rawTenantId);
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
      if (derive?.cache === false) return derived;
      cacheDerived(cacheKey, derived);
      return derived.slice();
    },
    rememberTenantKey(rawTenantId, keyId, purpose, key) {
      if (!(keyId in immutableMasters)) return;
      const cacheKey = `${keyId}\0${purpose}\0${keyringTenant(rawTenantId)}`;
      if (!derivedCache.has(cacheKey)) cacheDerived(cacheKey, key.slice());
    },
  };
}

export function encryptTenantText(
  keyring: Keyring,
  rawTenantId: string,
  purpose: KeyPurpose,
  plaintext: string,
): { readonly keyId: string; readonly ciphertext: string } {
  const tenantId = keyringTenant(rawTenantId);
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
  rawTenantId: string,
  purpose: KeyPurpose,
  keyId: string,
  ciphertext: string,
): string {
  const tenantId = keyringTenant(rawTenantId);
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
