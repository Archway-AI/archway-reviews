import { describe, expect, it } from "vitest";
import {
  signShopifySessionToken,
  verifyShopifySessionToken,
} from "../../src/domain/shopify-session-token.ts";

const clientId = "client-abc";
const clientSecret = "shopify-client-secret-0123456789abcdef";
const nowSec = 1_800_000_000;
const SHOP = "merchant.myshopify.com";

const adminClaims = (extra: Record<string, unknown> = {}) => ({
  iss: `https://${SHOP}/admin`,
  dest: `https://${SHOP}`,
  aud: clientId,
  sub: "42",
  exp: nowSec + 60,
  nbf: nowSec - 5,
  iat: nowSec - 5,
  jti: "jti-1",
  sid: "sid-1",
  ...extra,
});

const verifyAdmin = (claims: object, options: Record<string, unknown> = {}) =>
  verifyShopifySessionToken(signShopifySessionToken(claims, clientSecret), {
    clientId,
    clientSecret,
    nowSec,
    requireAdminIssuer: true,
    ...options,
  });

describe("requireAdminIssuer", () => {
  it("accepts an App Bridge Admin session token", () => {
    expect(verifyAdmin(adminClaims())).toEqual({
      ok: true,
      shopDomain: SHOP,
      dest: `https://${SHOP}`,
      iss: `https://${SHOP}/admin`,
      sub: "42",
      exp: nowSec + 60,
    });
    expect(verifyAdmin(adminClaims({ iss: `https://${SHOP}/admin/apps` })).ok).toBe(true);
  });

  it("refuses Checkout and Customer Account buyer tokens", () => {
    for (const iss of [`https://${SHOP}`, `https://${SHOP}/`, `https://${SHOP}/administrator`]) {
      expect(verifyAdmin(adminClaims({ iss }))).toEqual({
        ok: false,
        reason: "invalid_issuer_context",
      });
    }
    const { iss: _, ...noIssuer } = adminClaims();
    void _;
    expect(verifyAdmin(noIssuer)).toEqual({ ok: false, reason: "invalid_issuer_context" });
  });

  it("requires a printable subject of at most 128 characters", () => {
    const { sub: _, ...noSubject } = adminClaims();
    void _;
    expect(verifyAdmin(noSubject)).toEqual({ ok: false, reason: "invalid_subject" });
    for (const sub of ["", " 42", "4 2", "x".repeat(129), 42, "é"]) {
      expect(verifyAdmin(adminClaims({ sub }))).toEqual({ ok: false, reason: "invalid_subject" });
    }
    expect(verifyAdmin(adminClaims({ sub: "x".repeat(128) })).ok).toBe(true);
  });

  it("bounds the lifetime by iat and maxLifetimeSec", () => {
    const { iat: _, ...noIat } = adminClaims();
    void _;
    expect(verifyAdmin(noIat)).toEqual({ ok: false, reason: "invalid_lifetime" });
    expect(verifyAdmin(adminClaims({ iat: nowSec - 541, exp: nowSec + 60 }))).toEqual({
      ok: false,
      reason: "invalid_lifetime",
    });
    expect(verifyAdmin(adminClaims({ iat: nowSec - 540, exp: nowSec + 60 })).ok).toBe(true);
    expect(verifyAdmin(adminClaims({ iat: nowSec + 5, exp: nowSec + 5 }))).toEqual({
      ok: false,
      reason: "invalid_lifetime",
    });
    expect(verifyAdmin(adminClaims(), { maxLifetimeSec: 30 })).toEqual({
      ok: false,
      reason: "invalid_lifetime",
    });
  });

  it("refuses rejectAdminIssuer together with requireAdminIssuer", () => {
    expect(verifyAdmin(adminClaims(), { rejectAdminIssuer: true })).toEqual({
      ok: false,
      reason: "invalid_options",
    });
    expect(verifyAdmin(adminClaims(), { maxLifetimeSec: 0 })).toEqual({
      ok: false,
      reason: "invalid_options",
    });
  });

  it("still checks the audience and the signature", () => {
    expect(verifyAdmin(adminClaims({ aud: "other-client" }))).toEqual({
      ok: false,
      reason: "invalid_audience",
    });
    const forged = signShopifySessionToken(adminClaims(), "another-secret-0123456789abcdef");
    expect(
      verifyShopifySessionToken(forged, {
        clientId,
        clientSecret,
        nowSec,
        requireAdminIssuer: true,
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("leaves buyer-token verification unchanged", () => {
    const buyer = signShopifySessionToken(adminClaims({ iss: `https://${SHOP}` }), clientSecret);
    expect(
      verifyShopifySessionToken(buyer, { clientId, clientSecret, nowSec, rejectAdminIssuer: true })
        .ok,
    ).toBe(true);
    const admin = signShopifySessionToken(adminClaims(), clientSecret);
    expect(
      verifyShopifySessionToken(admin, { clientId, clientSecret, nowSec, rejectAdminIssuer: true }),
    ).toEqual({ ok: false, reason: "invalid_issuer_context" });
  });
});
