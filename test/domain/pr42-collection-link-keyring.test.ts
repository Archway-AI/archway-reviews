import { createHmac, hkdfSync, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  mintCollectionLinkToken,
  verifyCollectionLinkToken,
} from "../../src/domain/collection-link.ts";
import { derivedKeyring, type Keyring } from "../../src/domain/keyring.ts";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, hkdfSync: vi.fn(actual.hkdfSync) };
});

const NOW = 1_800_000_000;
const derivations = () => vi.mocked(hkdfSync).mock.calls.length;

function forged(keyring: Keyring, tenantId: string, exp: number): string {
  const body = Buffer.from(
    JSON.stringify({ t: tenantId, r: "req", o: "ord", k: "k1", iat: NOW, exp }),
  ).toString("base64url");
  const sig = createHmac(
    "sha256",
    keyring.tenantKey(tenantId, "k1", "collection_link", { cache: false }),
  )
    .update(body)
    .digest("base64url");
  return `${body}.${sig}`;
}

describe("collection link verification", () => {
  it("checks expiry before deriving any key", () => {
    const tenantKey = vi.fn(() => new Uint8Array(32));
    const spy: Keyring = { currentKeyId: () => "k1", keyIds: () => ["k1"], tenantKey };
    const body = Buffer.from(
      JSON.stringify({ t: randomUUID(), r: "r", o: "o", k: "k1", exp: NOW - 1 }),
    ).toString("base64url");
    expect(verifyCollectionLinkToken(spy, `${body}.sig`, NOW)).toEqual({
      ok: false,
      error: "expired_token",
    });
    expect(tenantKey).not.toHaveBeenCalled();
  });

  it("derives without caching, so forged tenants cannot evict real keys", () => {
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");
    const real = randomUUID();
    const token = mintCollectionLinkToken(
      keyring,
      { tenantId: real, requestId: "r", orderId: "o" },
      NOW,
    );
    expect(verifyCollectionLinkToken(keyring, token, NOW + 5)).toMatchObject({
      ok: true,
      tenantId: real,
    });

    const before = derivations();
    for (let i = 0; i < 2500; i++) {
      const result = verifyCollectionLinkToken(keyring, `${forgedBody(randomUUID())}.AAAA`, NOW);
      expect(result).toEqual({ ok: false, error: "invalid_signature" });
    }
    expect(derivations() - before).toBe(2500);

    const afterFlood = derivations();
    expect(keyring.tenantKey(real, "k1", "collection_link")).toHaveLength(32);
    expect(derivations()).toBe(afterFlood);
    expect(verifyCollectionLinkToken(keyring, token, NOW + 6)).toMatchObject({ ok: true });
    expect(derivations()).toBe(afterFlood);
  });

  it("still verifies a valid token and refuses a wrong signature", () => {
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");
    const tenant = randomUUID();
    expect(
      verifyCollectionLinkToken(keyring, forged(keyring, tenant, NOW + 60), NOW),
    ).toMatchObject({
      ok: true,
      tenantId: tenant,
    });
    const [body] = forged(keyring, tenant, NOW + 60).split(".");
    expect(verifyCollectionLinkToken(keyring, `${body}.${"A".repeat(43)}`, NOW)).toEqual({
      ok: false,
      error: "invalid_signature",
    });
  });
});

describe("verifier keyring cache admission", () => {
  const master = { k1: new Uint8Array(32).fill(9) };

  it("derives once for repeated valid verifications on a cold verifying keyring", () => {
    const tenant = randomUUID();
    const token = mintCollectionLinkToken(
      derivedKeyring(master, "k1"),
      { tenantId: tenant, requestId: "r", orderId: "o" },
      NOW,
    );
    const verifier = derivedKeyring(master, "k1");
    const before = derivations();
    expect(verifyCollectionLinkToken(verifier, token, NOW + 1)).toMatchObject({ ok: true });
    expect(verifyCollectionLinkToken(verifier, token, NOW + 2)).toMatchObject({ ok: true });
    expect(derivations() - before).toBe(1);
  });

  it("admits nothing for forged, invalid or expired tokens", () => {
    const tenant = randomUUID();
    const verifier = derivedKeyring(master, "k1");
    const [body] = forgedBody(tenant).split(".");
    const expired = forged(derivedKeyring(master, "k1"), tenant, NOW - 1);
    const before = derivations();
    for (let i = 0; i < 3; i++) {
      expect(verifyCollectionLinkToken(verifier, `${body}.${"A".repeat(43)}`, NOW)).toEqual({
        ok: false,
        error: "invalid_signature",
      });
      expect(verifyCollectionLinkToken(verifier, expired, NOW)).toEqual({
        ok: false,
        error: "expired_token",
      });
    }
    expect(derivations() - before).toBe(3);
    const afterRefusals = derivations();
    verifier.tenantKey(tenant, "k1", "collection_link");
    expect(derivations() - afterRefusals).toBe(1);
  });
});

describe("keyring derivation cache", () => {
  it("returns the same key cached or not, and caches only when asked", () => {
    const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(4) }, "k1");
    const tenant = randomUUID();
    const before = vi.mocked(hkdfSync).mock.calls.length;
    const uncached = keyring.tenantKey(tenant, "k1", "email", { cache: false });
    keyring.tenantKey(tenant, "k1", "email", { cache: false });
    expect(vi.mocked(hkdfSync).mock.calls.length - before).toBe(2);
    const cached = keyring.tenantKey(tenant, "k1", "email");
    keyring.tenantKey(tenant, "k1", "email");
    expect(vi.mocked(hkdfSync).mock.calls.length - before).toBe(3);
    expect(Buffer.from(cached)).toEqual(Buffer.from(uncached));
  });
});

function forgedBody(tenantId: string): string {
  return Buffer.from(
    JSON.stringify({ t: tenantId, r: "req", o: "ord", k: "k1", iat: NOW, exp: NOW + 600 }),
  ).toString("base64url");
}
