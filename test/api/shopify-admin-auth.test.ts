import { randomSecret } from "@archwayai/host-kit/testing";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { TestClock } from "../support/world.ts";

const APP = "https://reviews.example.org";
const ISSUER = "https://console.example.com";
const CLIENT_ID = "console-reviews-client";
const SHOPIFY_CLIENT_ID = "shopify-client-id";
const SHOPIFY_SECRET = "shopify-client-secret-0123456789abcdef";
const SHOP = "merchant.myshopify.com";
const clock = new TestClock();
const nowSec = Math.floor(clock.now().getTime() / 1000);
const tenantId = randomUUID();
const consoleTenantId = randomUUID();
const orgId = randomUUID();
const storeId = randomUUID();

const shopifyToken = (extra: Record<string, unknown> = {}, secret = SHOPIFY_SECRET) =>
  signShopifySessionToken(
    {
      iss: `https://${SHOP}/admin`,
      dest: `https://${SHOP}`,
      aud: SHOPIFY_CLIENT_ID,
      sub: "8675309",
      exp: nowSec + 60,
      nbf: nowSec,
      iat: nowSec,
      ...extra,
    },
    secret,
  );

const request = (authorization: string, headers: Record<string, string> = {}) =>
  new Request(APP + "/v1/admin/reviews", { headers: { authorization, ...headers } });

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = {
  keys: [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "kid-1", alg: "RS256", use: "sig" }],
};
const b64u = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function consoleToken(extra: Record<string, unknown> = {}): string {
  const input =
    b64u({ alg: "RS256", kid: "kid-1", typ: "JWT" }) +
    "." +
    b64u({
      iss: ISSUER,
      aud: APP,
      azp: CLIENT_ID,
      sub: "user-1",
      iat: nowSec,
      exp: nowSec + 600,
      actor_kind: "person",
      org_id: orgId,
      org_role: "owner",
      store_id: storeId,
      ...extra,
    });
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), rsa.privateKey).toString("base64url")}`;
}

const consoleOidc = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  CONSOLE_OIDC_ENABLED: "true",
  CONSOLE_OIDC_ISSUER: ISSUER,
  CONSOLE_OIDC_AUDIENCE: APP,
  CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
  CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ orgId, storeId, tenantId: consoleTenantId }]),
}).consoleOidc;

function authenticator(
  resolveTenant = vi.fn(async (shop: string): Promise<string | null> =>
    shop === SHOP ? tenantId : null,
  ),
  role?: "moderator" | "lead",
) {
  const authenticate = createAdminAuthenticator({
    clock,
    ...(consoleOidc ? { consoleOidc } : {}),
    consoleOidcOptions: { fetchJwks: async () => jwks },
    shopifyAdmin: {
      clientId: SHOPIFY_CLIENT_ID,
      clientSecret: SHOPIFY_SECRET,
      resolveTenant,
      ...(role ? { role } : {}),
    },
  });
  return { authenticate, resolveTenant };
}

describe("Shopify Admin session token auth", () => {
  it("authenticates an installed shop's staff member as a moderator by default", async () => {
    const { authenticate, resolveTenant } = authenticator();
    const token = shopifyToken();
    expect(await authenticate.detailed(request(`Bearer ${token}`))).toEqual({
      ok: true,
      context: { tenantId, actor: { kind: "person", id: "shopify:8675309", role: "moderator" } },
    });
    expect(resolveTenant).toHaveBeenCalledWith(SHOP, { sessionToken: token, userId: "8675309" });
  });

  it("uses the configured role for every staff session", async () => {
    const { authenticate } = authenticator(undefined, "lead");
    expect(await authenticate.detailed(request(`Bearer ${shopifyToken()}`))).toEqual({
      ok: true,
      context: { tenantId, actor: { kind: "person", id: "shopify:8675309", role: "lead" } },
    });
  });

  it("lets resolveShopifyRole pick each staff member's role or refuse them", async () => {
    const resolveShopifyRole = vi.fn(async ({ userId }: { userId: string }) =>
      userId === "8675309" ? ("lead" as const) : userId === "1" ? null : undefined,
    );
    const authenticate = createAdminAuthenticator({
      clock,
      shopifyAdmin: {
        clientId: SHOPIFY_CLIENT_ID,
        clientSecret: SHOPIFY_SECRET,
        resolveTenant: async () => tenantId.toUpperCase(),
        resolveShopifyRole,
      },
    });
    const roleOf = async (sub: string) => {
      const result = await authenticate.detailed(request(`Bearer ${shopifyToken({ sub })}`));
      return result.ok ? result.context.actor : result;
    };
    expect(await roleOf("8675309")).toEqual({
      kind: "person",
      id: "shopify:8675309",
      role: "lead",
    });
    expect(await roleOf("2")).toEqual({ kind: "person", id: "shopify:2", role: "moderator" });
    expect(await roleOf("1")).toEqual({ ok: false, status: 401, error: "unauthorized" });
    expect(resolveShopifyRole).toHaveBeenCalledWith({ tenantId, shopDomain: SHOP, userId: "1" });
  });

  it("canonicalizes the resolved tenant id", async () => {
    const { authenticate } = authenticator(vi.fn(async () => tenantId.toUpperCase()));
    const result = await authenticate.detailed(request(`Bearer ${shopifyToken()}`));
    expect(result.ok && result.context.tenantId).toBe(tenantId);
  });

  it("refuses an unknown or uninstalled shop", async () => {
    const { authenticate } = authenticator(vi.fn(async () => null));
    expect(await authenticate.detailed(request(`Bearer ${shopifyToken()}`))).toEqual({
      ok: false,
      status: 401,
      error: "unauthorized",
    });
    const { authenticate: notUuid } = authenticator(vi.fn(async () => "not-a-uuid"));
    expect((await notUuid.detailed(request(`Bearer ${shopifyToken()}`))).ok).toBe(false);
  });

  it("refuses buyer tokens, forged tokens and long-lived tokens without resolving a tenant", async () => {
    const { authenticate, resolveTenant } = authenticator();
    for (const token of [
      shopifyToken({ iss: `https://${SHOP}` }),
      shopifyToken({}, "wrong-secret-0123456789abcdef0123"),
      shopifyToken({ aud: "other-app" }),
      shopifyToken({ sub: undefined }),
      shopifyToken({ iat: nowSec - 600, exp: nowSec + 60 }),
      shopifyToken({ exp: nowSec - 60, iat: nowSec - 120, nbf: nowSec - 120 }),
    ]) {
      expect((await authenticate.detailed(request(`Bearer ${token}`))).ok).toBe(false);
    }
    expect(resolveTenant).not.toHaveBeenCalled();
  });

  it("refuses a malformed JWT header", async () => {
    const { authenticate } = authenticator();
    for (const token of ["not-a-jwt", "%%%.e30.sig", `${b64u("x")}.e30.sig`]) {
      expect(await authenticate.detailed(request(`Bearer ${token}`))).toEqual({
        ok: false,
        status: 401,
        error: "unauthorized",
      });
    }
  });

  it("leaves RS256 Console OIDC verification unchanged", async () => {
    const { authenticate, resolveTenant } = authenticator();
    expect(await authenticate.detailed(request(`Bearer ${consoleToken()}`))).toEqual({
      ok: true,
      context: {
        tenantId: consoleTenantId,
        actor: { kind: "person", id: "console:user-1", role: "lead" },
      },
    });
    expect((await authenticate.detailed(request(`Bearer ${consoleToken({ aud: "x" })}`))).ok).toBe(
      false,
    );
    expect(resolveTenant).not.toHaveBeenCalled();
  });

  it("does not let an HS256 token signed with the Shopify secret pass as Console OIDC", async () => {
    const { authenticate } = authenticator(vi.fn(async () => null));
    const forged = signShopifySessionToken(
      { iss: ISSUER, aud: APP, sub: "user-1", exp: nowSec + 60, org_id: orgId, store_id: storeId },
      SHOPIFY_SECRET,
    );
    expect((await authenticate.detailed(request(`Bearer ${forged}`))).ok).toBe(false);
  });

  it("still rejects dual credentials before reading the token", async () => {
    const { authenticate, resolveTenant } = authenticator();
    const result = await authenticate.detailed(
      request(`Bearer ${shopifyToken()}`, { "x-archway-admin-signature": "a".repeat(64) }),
    );
    expect(result).toEqual({ ok: false, status: 401, error: "dual_credentials_rejected" });
    expect(resolveTenant).not.toHaveBeenCalled();
  });

  it("is off unless configured: HS256 goes to the existing verifier", async () => {
    const authenticate = createAdminAuthenticator({
      clock,
      ...(consoleOidc ? { consoleOidc } : {}),
      consoleOidcOptions: { fetchJwks: async () => jwks },
    });
    expect((await authenticate.detailed(request(`Bearer ${shopifyToken()}`))).ok).toBe(false);
  });
});
