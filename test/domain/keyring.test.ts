import { createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { emailHmac } from "../../src/domain/email.ts";
import {
  decryptTenantText,
  derivedKeyring,
  encryptTenantText,
  MIN_MASTER_BYTES,
} from "../../src/domain/keyring.ts";

const master = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
const A = "5b0f6a2e-0d7e-4f0e-9a43-3a1d6b1f5c11";
const B = "7c1d9b3a-2e4f-4a50-8b64-4b2e7c2a6d22";

describe("derived keyring", () => {
  it("derives each tenant's key with HKDF-SHA256 from the master, the tenant id and the purpose", () => {
    const ring = derivedKeyring({ k1: master(7) }, "k1");
    const expected = new Uint8Array(
      hkdfSync("sha256", master(7), Buffer.from(A, "utf8"), `archway-reviews:v1:email:${A}`, 32),
    );
    expect(ring.tenantKey(A, "k1", "email")).toEqual(expected);
  });

  it("lists every key id it holds, current and retired, and the list cannot be changed", () => {
    const ring = derivedKeyring({ k1: master(7), k2: master(9) }, "k2");
    expect(ring.keyIds()).toEqual(["k1", "k2"]);
    expect(Object.isFrozen(ring.keyIds())).toBe(true);
    expect(() => (ring.keyIds() as string[]).push("k3")).toThrow(TypeError);
  });

  it("gives two tenants different keys and different email hashes for the same address", () => {
    const ring = derivedKeyring({ k1: master(7) }, "k1");
    expect(ring.tenantKey(A, "k1", "email")).not.toEqual(ring.tenantKey(B, "k1", "email"));
    expect(emailHmac(ring, A, "sam@example.com").hmac).not.toBe(
      emailHmac(ring, B, "sam@example.com").hmac,
    );
    const key = Buffer.from(ring.tenantKey(A, "k1", "email"));
    expect(emailHmac(ring, A, "  Sam@Example.com ").hmac).toBe(
      createHmac("sha256", key).update("sam@example.com").digest("hex"),
    );
  });

  it("refuses a master shorter than 32 bytes, for the current key and for any other", () => {
    expect(MIN_MASTER_BYTES).toBe(32);
    expect(() => derivedKeyring({ k1: master(7, 31) }, "k1")).toThrow(/32 bytes/);
    expect(() => derivedKeyring({ k1: master(7), k0: master(1, 8) }, "k1")).toThrow(/32 bytes/);
    expect(() => derivedKeyring({ k1: new Uint8Array(0) }, "k1")).toThrow();
    expect(() => derivedKeyring({ k1: master(7, 32) }, "k1")).not.toThrow();
  });

  it("rotates one tenant alone: another tenant keeps its current key id", () => {
    const ring = derivedKeyring({ k1: master(7), k2: master(8) }, "k1", {
      tenantKeyIds: { [B]: "k2" },
    });
    expect(ring.currentKeyId(A)).toBe("k1");
    expect(ring.currentKeyId(B)).toBe("k2");
    expect(emailHmac(ring, B, "sam@example.com").keyId).toBe("k2");
    expect(emailHmac(ring, A, "sam@example.com").keyId).toBe("k1");
    expect(emailHmac(ring, B, "sam@example.com", "k1").keyId).toBe("k1");
  });

  it("refuses a tenant key id that no master holds", () => {
    expect(() => derivedKeyring({ k1: master(7) }, "k1", { tenantKeyIds: { [B]: "k9" } })).toThrow(
      /k9/,
    );
    expect(() => derivedKeyring({ k1: master(7) }, "k2")).toThrow(/k2/);
  });

  it("derives the same key for a UUID tenant id in either case", () => {
    const ring = derivedKeyring({ k1: master(7) }, "k1");
    expect(ring.tenantKey(A.toUpperCase(), "k1", "email")).toEqual(
      ring.tenantKey(A, "k1", "email"),
    );
    expect(emailHmac(ring, A.toUpperCase(), "sam@example.com").hmac).toBe(
      emailHmac(ring, A, "sam@example.com").hmac,
    );
  });

  it("honors a tenant key id override given in either case", () => {
    const upperOverride = derivedKeyring({ k1: master(7), k2: master(8) }, "k1", {
      tenantKeyIds: { [B.toUpperCase()]: "k2" },
    });
    expect(upperOverride.currentKeyId(B)).toBe("k2");
    expect(upperOverride.currentKeyId(B.toUpperCase())).toBe("k2");
    const lowerOverride = derivedKeyring({ k1: master(7), k2: master(8) }, "k1", {
      tenantKeyIds: { [B]: "k2" },
    });
    expect(lowerOverride.currentKeyId(B.toUpperCase())).toBe("k2");
    expect(encryptTenantText(lowerOverride, B.toUpperCase(), "order_pii", "x").keyId).toBe("k2");
  });

  it("refuses two override keys for one UUID that differ only by case and name different key ids", () => {
    expect(() =>
      derivedKeyring({ k1: master(7), k2: master(8) }, "k1", {
        tenantKeyIds: { [B]: "k1", [B.toUpperCase()]: "k2" },
      }),
    ).toThrow(/conflicting key ids/);
    expect(() =>
      derivedKeyring({ k1: master(7), k2: master(8) }, "k1", {
        tenantKeyIds: { [B]: "k2", [B.toUpperCase()]: "k2" },
      }),
    ).not.toThrow();
  });

  it("decrypts text made under the upper-case UUID with the lower-case UUID, and the reverse", () => {
    const ring = derivedKeyring({ k1: master(7) }, "k1");
    const upper = encryptTenantText(ring, A.toUpperCase(), "order_pii", "sam@example.com");
    expect(decryptTenantText(ring, A, "order_pii", upper.keyId, upper.ciphertext)).toBe(
      "sam@example.com",
    );
    const lower = encryptTenantText(ring, A, "order_pii", "sam@example.com");
    expect(
      decryptTenantText(ring, A.toUpperCase(), "order_pii", lower.keyId, lower.ciphertext),
    ).toBe("sam@example.com");
  });

  it("keeps a non-UUID tenant id byte for byte, so its case still separates keys", () => {
    const ring = derivedKeyring({ k1: master(7), k2: master(8) }, "k1", {
      tenantKeyIds: { "Reviews:Host-OAuth:Session": "k2" },
    });
    const id = "reviews:host-oauth:session";
    expect(ring.tenantKey(id, "k1", "host_token_custody")).toEqual(
      new Uint8Array(
        hkdfSync(
          "sha256",
          master(7),
          Buffer.from(id, "utf8"),
          `archway-reviews:v1:host_token_custody:${id}`,
          32,
        ),
      ),
    );
    expect(ring.tenantKey(id.toUpperCase(), "k1", "host_token_custody")).not.toEqual(
      ring.tenantKey(id, "k1", "host_token_custody"),
    );
    expect(ring.currentKeyId(id)).toBe("k1");
    expect(ring.currentKeyId("Reviews:Host-OAuth:Session")).toBe("k2");
    const sealed = encryptTenantText(ring, id, "host_token_custody", "grant");
    expect(() =>
      decryptTenantText(
        ring,
        id.toUpperCase(),
        "host_token_custody",
        sealed.keyId,
        sealed.ciphertext,
      ),
    ).toThrow();
  });
});
