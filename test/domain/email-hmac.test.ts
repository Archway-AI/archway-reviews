// §5.6 "Email identity": a keyed HMAC per tenant, not a plain hash. R1 test: two tenants get
// different values for the same address.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { emailHmac, isSingleEmailAddress, normalizeEmail } from "../../src/domain/email.ts";

const master = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const keyring = derivedKeyring({ k1: master(1) }, "k1");

describe("email HMAC", () => {
  it("accepts one bare address and refuses a list, a display name, white space and line breaks", () => {
    for (const ok of ["sam@example.com", "sam.o'neil+tag@mail.example.co.uk", "søren@exämple.dk"]) {
      expect(isSingleEmailAddress(ok)).toBe(true);
    }
    for (const bad of [
      "",
      "a@example.com,b@example.com",
      "a@example.com;b@example.com",
      "a@example.com b@example.com",
      "a@example.com\nBcc: b@example.com",
      "a@example.com\r",
      " a@example.com",
      "A <a@example.com>",
      "a@@example.com",
      "a@example",
      "a@.example.com",
      "a@example.com.",
      "@example.com",
      `${"a".repeat(65)}@example.com`,
    ]) {
      expect(isSingleEmailAddress(bad)).toBe(false);
    }
  });

  it("gives two tenants different values for the same address", () => {
    const a = emailHmac(keyring, "tenant-a", "buyer@example.com");
    const b = emailHmac(keyring, "tenant-b", "buyer@example.com");
    expect(a.hmac).not.toEqual(b.hmac);
    expect(a.hmac).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable inside one tenant, whatever the case or padding", () => {
    const one = emailHmac(keyring, "tenant-a", "  Buyer@Example.COM ");
    const two = emailHmac(keyring, "tenant-a", "buyer@example.com");
    expect(one).toEqual(two);
    expect(normalizeEmail("  Buyer@Example.COM ")).toBe("buyer@example.com");
  });

  it("is not the plain hash of the address, which a dictionary would reverse", () => {
    const plain = createHash("sha256").update("buyer@example.com").digest("hex");
    expect(emailHmac(keyring, "tenant-a", "buyer@example.com").hmac).not.toEqual(plain);
  });

  it("changes with the master secret, and keeps the key id beside the value", () => {
    const rotated = derivedKeyring({ k1: master(1), k2: master(2) }, "k2");
    const before = emailHmac(keyring, "tenant-a", "buyer@example.com");
    const after = emailHmac(rotated, "tenant-a", "buyer@example.com");
    expect(before.keyId).toBe("k1");
    expect(after.keyId).toBe("k2");
    expect(after.hmac).not.toEqual(before.hmac);
    // The old key id stays readable, so a lookup can still match old rows until a re-key job ends.
    expect(emailHmac(rotated, "tenant-a", "buyer@example.com", "k1")).toEqual(before);
  });

  it("refuses a key id it does not hold", () => {
    expect(() => emailHmac(keyring, "tenant-a", "buyer@example.com", "gone")).toThrow(/key/i);
  });
});
