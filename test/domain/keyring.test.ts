// Review finding S8 (§5.6): a per-tenant key from the master with HKDF, a master that is long
// enough, and a key id that can move one tenant at a time. The email HMAC itself is in
// email-hmac.test.ts.
import { createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { emailHmac } from "../../src/domain/email.ts";
import { derivedKeyring, MIN_MASTER_BYTES } from "../../src/domain/keyring.ts";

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
    // And the value is the HMAC of the normalized address under that key, by an independent route.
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
    // A hash made under the old key is still computable for lookups.
    expect(emailHmac(ring, B, "sam@example.com", "k1").keyId).toBe("k1");
  });

  it("refuses a tenant key id that no master holds", () => {
    expect(() => derivedKeyring({ k1: master(7) }, "k1", { tenantKeyIds: { [B]: "k9" } })).toThrow(
      /k9/,
    );
    expect(() => derivedKeyring({ k1: master(7) }, "k2")).toThrow(/k2/);
  });
});
