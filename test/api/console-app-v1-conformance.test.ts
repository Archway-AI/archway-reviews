// Proves Reviews conforms to the Archway Console plug-in contract (`archway.console-app.v1`):
// manifest, Console OIDC, Console Tier 2 S2S, SSRF-safe JWKS fetch, admin headers, server hardening.
import { randomSecret } from "@archwayai/host-kit/testing";
import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import {
  hardenNodeHttpServer,
  isBlockedIpAddress,
  parseStrictCanonicalHttpsUrl,
  pinnedJwksFetch,
  type JwksTransport,
  type JwksTransportResponse,
} from "../../src/api/console-auth.ts";
import { resolveAppDeepLink, validateConsoleAppManifest } from "../../src/domain/console-app.ts";
import { signAdminS2SRequest } from "../../src/domain/s2s-auth.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp, createNodeReviewsServer } from "../../src/runtime/server.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import {
  resolveAppDeepLink as kitResolveDeepLink,
  validateConsoleAppManifest as kitValidateManifest,
} from "../support/console-kit-0.1.0/manifest.ts";
import { signConsoleS2sRequest as kitSignS2s } from "../support/console-kit-0.1.0/s2s.ts";
import { createWorld, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const ISSUER = "https://console.example.com";
const AUDIENCE = APP;
const CLIENT_ID = "console-reviews-client";
const ADMIN_SECRET = randomSecret();

const baseEnv = (): Record<string, string> => ({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: APP,
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
});

const b64u = (value: string | Buffer) => Buffer.from(value).toString("base64url");
const s2sSecretText = () => randomBytes(32).toString("base64");
const nonce = () => randomBytes(18).toString("base64url");

function response(init: {
  status?: number;
  headers?: JwksTransportResponse["headers"];
  chunks: Uint8Array[];
}): JwksTransportResponse & { destroyed: boolean } {
  const out = {
    status: init.status ?? 200,
    headers: init.headers ?? {},
    destroyed: false,
    body: (async function* () {
      for (const chunk of init.chunks) yield chunk;
    })(),
    destroy() {
      out.destroyed = true;
    },
  };
  return out;
}

const oidc = (): Record<string, string> => ({
  ...baseEnv(),
  CONSOLE_OIDC_ENABLED: "true",
  CONSOLE_OIDC_ISSUER: ISSUER,
  CONSOLE_OIDC_AUDIENCE: AUDIENCE,
  CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
  CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
    { orgId: randomUUID(), storeId: randomUUID(), tenantId: randomUUID() },
  ]),
});

function failure(env: Record<string, string>): string {
  try {
    parseRuntimeConfig(env);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected parseRuntimeConfig to throw");
}

const withSecret = (value: string) => ({ ...baseEnv(), CONSOLE_S2S_SECRET: value });

const production = (): Record<string, string> => ({
  ...withSecret(s2sSecretText()),
  NODE_ENV: "production",
  ALLOW_IN_MEMORY_MEDIA: "true",
  DATABASE_URL: "postgresql://localhost/reviews",
});
const bindingsJson = () =>
  JSON.stringify([{ orgId: "org_1", storeId: randomUUID(), tenantId: randomUUID() }]);

async function exportedGroupKeys(res: Response): Promise<string[]> {
  const body = (await res.json()) as {
    config: { resources: { product_review_groups: { group_key: string }[] } };
  };
  return body.config.resources.product_review_groups.map((g) => g.group_key);
}

function expectAdminHeaders(res: Response) {
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("vary") ?? "").toMatch(/authorization/i);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
}

// ---------------------------------------------------------------------------------------------
// 1. Manifest
// ---------------------------------------------------------------------------------------------

describe("manifest and advertised API routes", () => {
  const raw: unknown = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "console-app.manifest.json"), "utf8"),
  );
  let w: World;
  let app: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    w = await createWorld();
    app = createReviewsAppHandler(
      composeReviewsApp(
        w.pool,
        parseRuntimeConfig({ ...baseEnv(), ADMIN_HMAC_SECRET: ADMIN_SECRET }),
        w.clock,
      ),
    );
  });
  afterAll(() => w.close());

  const get = (path: string) => app(new Request(APP + path));

  it("validates against archway.console-app.v1", () => {
    const result = validateConsoleAppManifest(raw);
    expect(result.ok).toBe(true);
  });

  it("resolves every deep link", () => {
    const result = validateConsoleAppManifest(raw);
    if (!result.ok) throw new Error(result.errors.join("; "));
    const keys = Object.keys(result.manifest.deepLinks);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      const kit = kitValidateManifest(raw);
      if (!kit.ok) throw new Error("kit rejects the manifest");
      expect(resolveAppDeepLink(result.manifest, key), key).toBe(
        kitResolveDeepLink(kit.manifest, key),
      );
    }
  });

  it("answers the advertised health and readiness paths", async () => {
    const health = await get("/healthz");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });
    expect((await get("/readyz")).status).toBe(200);
  });

  it("serves the public config schema cacheable and without admin headers", async () => {
    const res = await get("/v1/config/schema.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("referrer-policy")).toBeNull();
    expect(res.headers.get("vary") ?? "").not.toMatch(/authorization/i);
  });

  it("serves the MCP manifest and refuses an unauthenticated MCP call", async () => {
    expect((await get("/mcp/manifest")).status).toBe(200);
    const res = await app(
      new Request(APP + "/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------
// 2. Console OIDC end to end
// ---------------------------------------------------------------------------------------------

interface Keys {
  readonly privateKey: KeyObject;
  readonly jwk: Record<string, unknown>;
  readonly privateJwk: Record<string, unknown>;
}

function makeKey(kid: string, bits = 2048): Keys {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: bits });
  const pub = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return {
    privateKey,
    jwk: { ...pub, kid, alg: "RS256", use: "sig" },
    privateJwk: { ...(privateKey.export({ format: "jwk" }) as Record<string, unknown>), kid },
  };
}

function signJwt(
  key: KeyObject,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  signature?: string,
): string {
  const signingInput = b64u(JSON.stringify(header)) + "." + b64u(JSON.stringify(claims));
  const sig = signature ?? sign("RSA-SHA256", Buffer.from(signingInput), key).toString("base64url");
  return signingInput + "." + sig;
}

describe("Console OIDC", () => {
  let w: World;
  let tenantId: string;
  const orgId = randomUUID();
  const storeId = randomUUID();
  const key = makeKey("kid-1");
  let jwks: unknown;
  let fetchCalls = 0;
  let fetchImpl: () => Promise<unknown>;
  let app: (request: Request) => Promise<Response>;
  let oidcConfig: ReturnType<typeof parseRuntimeConfig>;
  let oidcEnv: Record<string, string>;

  function build(env: Record<string, string>, fetcher: () => Promise<unknown> = fetchImpl) {
    const config = parseRuntimeConfig(env);
    const deps = composeReviewsApp(w.pool, config, w.clock, {
      fetchConsoleJwks: async () => {
        fetchCalls += 1;
        return fetcher();
      },
    });
    return { config, deps, handler: createReviewsAppHandler(deps) };
  }

  const nowSec = () => Math.floor(w.clock.now().getTime() / 1000);
  function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const iat = nowSec();
    return {
      iss: ISSUER,
      aud: AUDIENCE,
      azp: CLIENT_ID,
      sub: "user-1",
      iat,
      exp: iat + 600,
      actor_kind: "person",
      org_id: orgId,
      org_role: "owner",
      store_id: storeId,
      ...extra,
    };
  }
  const token = (extra: Record<string, unknown> = {}, header: Record<string, unknown> = {}) =>
    signJwt(key.privateKey, { alg: "RS256", kid: "kid-1", typ: "JWT", ...header }, claims(extra));
  const without = (name: string): Record<string, unknown> => {
    const c = claims();
    delete c[name];
    return c;
  };

  function call(
    path: string,
    bearer: string,
    init: { method?: string; body?: unknown; handler?: typeof app } = {},
  ) {
    return (init.handler ?? app)(
      new Request(APP + path, {
        method: init.method ?? "GET",
        headers: {
          authorization: "Bearer " + bearer,
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      }),
    );
  }
  const profile = (bearer: string) => call("/v1/admin/profile", bearer);

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
    jwks = { keys: [key.jwk] };
    fetchImpl = async () => jwks;
    oidcEnv = {
      ...baseEnv(),
      CONSOLE_OIDC_ENABLED: "true",
      CONSOLE_OIDC_ISSUER: ISSUER,
      CONSOLE_OIDC_AUDIENCE: AUDIENCE,
      CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ orgId, storeId, tenantId }]),
    };
    ({ config: oidcConfig, handler: app } = build(oidcEnv));
  });
  afterAll(() => w.close());

  it("advertises the Console issuer as an authorization server", () => {
    const deps = composeReviewsApp(w.pool, oidcConfig, w.clock);
    expect(deps.protectedResource.authorizationServers).toContain(ISSUER);
  });

  describe("roles", () => {
    it.each(["owner", "admin"])("maps %s to lead", async (role) => {
      const bearer = token({ org_role: role });
      expect((await profile(bearer)).status).toBe(200);
      const apply = await call("/v1/admin/profile/apply", bearer, {
        method: "POST",
        body: {},
      });
      expect(apply.status).toBe(400);
      expect(await apply.json()).toMatchObject({ error: "profile_invalid" });
    });

    it("maps member to moderator, who may read but not write the profile", async () => {
      const bearer = token({ org_role: "member" });
      expect((await profile(bearer)).status).toBe(200);
      const apply = await call("/v1/admin/profile/apply", bearer, {
        method: "POST",
        body: {},
      });
      expect(apply.status).toBe(403);
    });

    it("records the actor as console:<sub>", async () => {
      const authenticate = createAdminAuthenticator({
        clock: w.clock,
        ...(oidcConfig.consoleOidc ? { consoleOidc: oidcConfig.consoleOidc } : {}),
        consoleOidcOptions: { fetchJwks: async () => jwks },
      });
      const result = await authenticate.detailed(
        new Request(APP + "/v1/admin/profile", {
          headers: { authorization: "Bearer " + token({ sub: "alice.b" }) },
        }),
      );
      expect(result).toMatchObject({
        ok: true,
        context: { tenantId, actor: { kind: "person", id: "console:alice.b", role: "lead" } },
      });
    });

    it("refuses org_role viewer", async () => {
      const res = await profile(token({ org_role: "viewer" }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    });

    it("refuses actor_kind agent, an unknown kind and a missing kind with 403", async () => {
      for (const actor_kind of ["agent", "human", undefined]) {
        const res = await profile(token({ actor_kind }));
        expect(res.status, String(actor_kind)).toBe(403);
        expect(await res.json()).toEqual({ error: "forbidden" });
      }
    });
  });

  describe("store selection", () => {
    it("lowercases UUID store and tenant ids but matches the org id exactly", async () => {
      const upper = build({
        ...oidcEnv,
        CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
          { orgId, storeId: storeId.toUpperCase(), tenantId: tenantId.toUpperCase() },
        ]),
      }).handler;
      const upperStore = token({ store_id: storeId.toUpperCase() });
      expect((await call("/v1/admin/profile", upperStore, { handler: upper })).status).toBe(200);
      expect((await profile(upperStore)).status).toBe(200);
      const upperOrg = await profile(token({ org_id: orgId.toUpperCase() }));
      expect(upperOrg.status).toBe(403);
      expect(await upperOrg.json()).toEqual({ error: "forbidden" });
    });

    it("accepts opaque org and store identifiers, matched exactly", async () => {
      const opaque = build({
        ...oidcEnv,
        CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
          { orgId: "org_conformance_1", storeId: "store:Main.1", tenantId },
        ]),
      }).handler;
      const ok = token({ org_id: "org_conformance_1", store_id: "store:Main.1" });
      const res = await call("/v1/admin/profile", ok, { handler: opaque });
      expect(res.status).toBe(200);
      for (const wrong of [
        { org_id: "ORG_CONFORMANCE_1", store_id: "store:Main.1" },
        { org_id: "org_conformance_1", store_id: "store:main.1" },
      ]) {
        const denied = await call("/v1/admin/profile", token(wrong), { handler: opaque });
        expect(denied.status, JSON.stringify(wrong)).toBe(403);
      }
    });

    it("answers 503 when the binding resolver throws", async () => {
      const authenticate = createAdminAuthenticator({
        clock: w.clock,
        ...(oidcConfig.consoleOidc ? { consoleOidc: oidcConfig.consoleOidc } : {}),
        consoleOidcOptions: {
          fetchJwks: async () => jwks,
          resolveBinding: () => {
            throw new Error("binding store down");
          },
        },
      });
      const result = await authenticate.detailed(
        new Request(APP + "/v1/admin/profile", { headers: { authorization: "Bearer " + token() } }),
      );
      expect(result).toEqual({ ok: false, status: 503, error: "console_oidc_unavailable" });
    });

    const missing: [string, string, "GET" | "POST"][] = [
      ["moderation queue", "/v1/admin/moderation/queue", "GET"],
      ["moderation alerts", "/v1/admin/moderation/alerts", "GET"],
      ["profile", "/v1/admin/profile", "GET"],
      ["config export", "/v1/config/export", "GET"],
      ["MCP", "/v1/mcp", "POST"],
    ];
    it.each(missing)("answers 403 store_selection_required on %s", async (_name, path, method) => {
      const bearer = signJwt(key.privateKey, { alg: "RS256", kid: "kid-1" }, without("store_id"));
      const res = await call(path, bearer, {
        method,
        ...(method === "POST" ? { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } } : {}),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "store_selection_required" });
    });

    it("refuses an unbound org and store pair", async () => {
      const unboundStore = await profile(token({ store_id: randomUUID() }));
      expect(unboundStore.status).toBe(403);
      expect(await unboundStore.json()).toEqual({ error: "forbidden" });
      expect((await profile(token({ org_id: randomUUID() }))).status).toBe(403);
    });
  });

  describe("token validation", () => {
    it("accepts the baseline token", async () => {
      expect((await profile(token())).status).toBe(200);
    });

    it("accepts client_id in place of azp", async () => {
      const c = claims({ client_id: CLIENT_ID });
      delete c.azp;
      expect(
        (await profile(signJwt(key.privateKey, { alg: "RS256", kid: "kid-1" }, c))).status,
      ).toBe(200);
    });

    it("rejects alg none, HS256 and EdDSA headers", async () => {
      for (const alg of ["none", "HS256", "EdDSA"]) {
        const bearer = signJwt(key.privateKey, { alg, kid: "kid-1" }, claims(), "AAAA");
        expect((await profile(bearer)).status, alg).toBe(401);
      }
    });

    it("rejects a crit header and unknown header members", async () => {
      expect((await profile(token({}, { crit: ["exp"] }))).status).toBe(401);
      expect((await profile(token({}, { jku: "https://evil.example/jwks" }))).status).toBe(401);
    });

    it("rejects a token with a bad signature", async () => {
      const good = token();
      const forged = good.slice(0, good.lastIndexOf(".") + 1) + b64u(randomBytes(256));
      expect((await profile(forged)).status).toBe(401);
    });

    it.each([
      ["iss", { iss: "https://evil.example.com" }],
      ["aud", { aud: "https://other.example.com" }],
      ["aud array with an empty entry", { aud: [AUDIENCE, ""] }],
      ["jti", { jti: 42 }],
      ["nbf at exp", "nbf-at-exp"],
    ] as const)("rejects a bad %s with 401", async (_name, extra) => {
      const bad = extra === "nbf-at-exp" ? { nbf: nowSec() + 600 } : extra;
      expect((await profile(token(bad))).status).toBe(401);
    });

    it.each([
      ["azp", { azp: "other-client" }],
      ["client_id", { client_id: "other-client" }],
      ["plural store_ids", { store_ids: [storeId] }],
      ["store_role", { store_role: "Admin!" }],
      ["commerce_org_id", { commerce_org_id: "not-a-uuid" }],
      ["empty store_id", { store_id: "" }],
      ["null store_id", { store_id: null }],
    ])(
      "refuses a wrong %s with 403 forbidden, on the profile and the config route",
      async (_n, extra) => {
        for (const path of ["/v1/admin/profile", "/v1/config/export"]) {
          const res = await call(path, token(extra));
          expect(res.status, path).toBe(403);
          expect(await res.json()).toEqual({ error: "forbidden" });
        }
      },
    );

    it("refuses a token with neither azp nor client_id with 403 forbidden", async () => {
      const bearer = signJwt(key.privateKey, { alg: "RS256", kid: "kid-1" }, without("azp"));
      const res = await profile(bearer);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    });

    it("accepts a jti identifier, both qualified JWT media types and a 30-second skew", async () => {
      expect((await profile(token({ jti: "jti:abc.1" }))).status).toBe(200);
      for (const typ of ["application/at+jwt", "APPLICATION/JWT", "at+jwt"]) {
        expect((await profile(token({}, { typ }))).status, typ).toBe(200);
      }
      const ahead = nowSec() + 30;
      expect((await profile(token({ iat: ahead, exp: ahead + 600 }))).status).toBe(200);
      const tooFar = nowSec() + 45;
      expect((await profile(token({ iat: tooFar, exp: tooFar + 600 }))).status).toBe(401);
    });

    it("rejects a lifetime over the maximum", async () => {
      const iat = nowSec();
      expect((await profile(token({ iat, exp: iat + 3601 }))).status).toBe(401);
    });

    it("rejects an expired token", async () => {
      const iat = nowSec() - 1000;
      expect((await profile(token({ iat, exp: iat + 600 }))).status).toBe(401);
    });

    it("rejects a token issued in the future", async () => {
      const iat = nowSec() + 600;
      expect((await profile(token({ iat, exp: iat + 600 }))).status).toBe(401);
    });
  });

  describe("JWKS handling", () => {
    it("ignores a weak 1024-bit key, so its tokens are refused", async () => {
      const weak = makeKey("weak", 1024);
      const { handler } = build(oidcEnv, async () => ({ keys: [key.jwk, weak.jwk] }));
      const bearer = signJwt(weak.privateKey, { alg: "RS256", kid: "weak" }, claims());
      expect((await call("/v1/admin/profile", bearer, { handler })).status).toBe(401);
      expect((await call("/v1/admin/profile", token(), { handler })).status).toBe(200);
    });

    it("keeps unrelated keys usable in a set with inadmissible and duplicate entries", async () => {
      const good = makeKey("good");
      const dupA = makeKey("dup");
      const dupB = makeKey("dup");
      const priv = makeKey("private");
      const ops = makeKey("ops");
      const zeroE = makeKey("zero-e");
      const bigE = makeKey("big-e");
      const document = {
        keys: [
          good.jwk,
          dupA.jwk,
          dupB.jwk,
          priv.privateJwk,
          { ...ops.jwk, key_ops: ["verify", "sign"] },
          { ...zeroE.jwk, e: b64u(Buffer.from([0, 1, 0, 1])) },
          { ...bigE.jwk, e: b64u(Buffer.from([1, 0, 0, 0, 1])) },
          { kid: " padded", kty: "RSA" },
          { kty: "RSA" },
        ],
      };
      let fetches = 0;
      const { handler } = build(oidcEnv, async () => {
        fetches += 1;
        return document;
      });
      expect(
        (
          await call(
            "/v1/admin/profile",
            signJwt(good.privateKey, { alg: "RS256", kid: "good" }, claims()),
            { handler },
          )
        ).status,
      ).toBe(200);
      for (const [k, kid] of [
        [dupA, "dup"],
        [dupB, "dup"],
        [priv, "private"],
        [ops, "ops"],
        [zeroE, "zero-e"],
        [bigE, "big-e"],
      ] as const) {
        const res = await call(
          "/v1/admin/profile",
          signJwt(k.privateKey, { alg: "RS256", kid }, claims()),
          { handler },
        );
        expect(res.status, kid).toBe(401);
      }
      expect(fetches).toBe(1);
    });

    it.each([
      ["an empty key list", { keys: [] }],
      ["a document without keys", {}],
      ["a non-object entry", { keys: ["x"] }],
      ["101 keys", { keys: Array.from({ length: 101 }, (_, i) => ({ kid: `k${i}` })) }],
    ])("answers 503 for %s", async (_name, document) => {
      const { handler } = build(oidcEnv, async () => document);
      const res = await call("/v1/admin/profile", token(), { handler });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "console_oidc_unavailable" });
    });

    it("answers 503 when the JWKS cannot be fetched on a fresh app", async () => {
      const { handler } = build(oidcEnv, async () => {
        throw new Error("network down");
      });
      const res = await call("/v1/admin/profile", token(), { handler });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "console_oidc_unavailable" });
    });

    it("refetches for an unknown kid at most once per 30 seconds", async () => {
      const { handler } = build(oidcEnv);
      const unknown = signJwt(key.privateKey, { alg: "RS256", kid: "rotated" }, claims());
      fetchCalls = 0;
      expect((await call("/v1/admin/profile", token(), { handler })).status).toBe(200);
      expect(fetchCalls).toBe(1);
      for (let i = 0; i < 3; i += 1) {
        expect((await call("/v1/admin/profile", unknown, { handler })).status).toBe(401);
      }
      expect(fetchCalls).toBe(1);
      w.clock.advance(31_000);
      const fresh = signJwt(key.privateKey, { alg: "RS256", kid: "rotated" }, claims());
      expect((await call("/v1/admin/profile", fresh, { handler })).status).toBe(401);
      expect(fetchCalls).toBe(2);
      expect((await call("/v1/admin/profile", fresh, { handler })).status).toBe(401);
      expect(fetchCalls).toBe(2);
    });

    it("picks up a rotated key after the cooldown", async () => {
      const rotated = makeKey("rotated-2");
      let published: unknown = { keys: [key.jwk] };
      const { handler } = build(oidcEnv, async () => published);
      expect((await call("/v1/admin/profile", token(), { handler })).status).toBe(200);
      published = { keys: [key.jwk, rotated.jwk] };
      w.clock.advance(31_000);
      const bearer = signJwt(rotated.privateKey, { alg: "RS256", kid: "rotated-2" }, claims());
      expect((await call("/v1/admin/profile", bearer, { handler })).status).toBe(200);
    });
  });

  describe("dual credentials", () => {
    it.each([
      "x-archway-s2s-signature",
      "x-archway-admin-signature",
      "x-archway-timestamp",
      "x-archway-s2s-timestamp",
      "x-archway-s2s-nonce",
    ])("refuses Authorization together with %s", async (header) => {
      const res = await app(
        new Request(APP + "/v1/admin/profile", {
          headers: { authorization: "Bearer " + token(), [header]: "1" },
        }),
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "dual_credentials_rejected" });
    });
  });
});

// ---------------------------------------------------------------------------------------------
// 3. SSRF-safe JWKS fetch and URL parsing
// ---------------------------------------------------------------------------------------------

describe("pinnedJwksFetch", () => {
  const URL_OK = "https://console.example.com/.well-known/jwks.json";
  const encoder = new TextEncoder();

  const json = (value: unknown) => [encoder.encode(JSON.stringify(value))];

  function harness(
    addresses: { address: string; family: 4 | 6 }[],
    reply: () => JwksTransportResponse = () => response({ chunks: json({ keys: [] }) }),
  ) {
    const calls: {
      url: URL;
      lookup: Parameters<JwksTransport>[1]["lookup"];
      servername?: string;
    }[] = [];
    const transport: JwksTransport = async (url, init) => {
      calls.push({
        url,
        lookup: init.lookup,
        ...(init.servername ? { servername: init.servername } : {}),
      });
      return reply();
    };
    return { calls, fetch: pinnedJwksFetch(async () => addresses, transport) };
  }

  it.each([
    ["127.0.0.1", 4],
    ["10.0.0.1", 4],
    ["169.254.169.254", 4],
    ["100.64.0.1", 4],
    ["fd00::1", 6],
    ["::ffff:127.0.0.1", 6],
    ["64:ff9b::a00:1", 6],
  ] as const)("refuses a host that resolves to %s and never dials", async (address, family) => {
    const h = harness([{ address, family }]);
    await expect(h.fetch(URL_OK)).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
  });

  it("refuses a family mismatch and one blocked answer among public ones", async () => {
    const mismatch = harness([{ address: "1.2.3.4", family: 6 }]);
    await expect(mismatch.fetch(URL_OK)).rejects.toThrow();
    expect(mismatch.calls).toHaveLength(0);
    const mixed = harness([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    await expect(mixed.fetch(URL_OK)).rejects.toThrow();
    expect(mixed.calls).toHaveLength(0);
    const empty = harness([]);
    await expect(empty.fetch(URL_OK)).rejects.toThrow();
    expect(empty.calls).toHaveLength(0);
  });

  it("pins the socket to the verified address and sets SNI", async () => {
    const h = harness([{ address: "93.184.216.34", family: 4 }]);
    expect(await h.fetch(URL_OK)).toEqual({ keys: [] });
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(call.servername).toBe("console.example.com");
    const lookup = call.lookup;
    const all = await new Promise((resolve) =>
      lookup("evil.example", { all: true }, (err, address) => resolve({ err, address })),
    );
    expect(all).toEqual({ err: null, address: [{ address: "93.184.216.34", family: 4 }] });
    const single = await new Promise((resolve) =>
      lookup("evil.example", {}, (err, address, family) => resolve({ err, address, family })),
    );
    expect(single).toEqual({ err: null, address: "93.184.216.34", family: 4 });
    const v6 = (await new Promise((resolve) =>
      lookup("evil.example", { family: 6 }, (err) => resolve(err)),
    )) as NodeJS.ErrnoException | null;
    expect(v6).toBeInstanceOf(Error);
    expect(v6?.code).toBe("ENOTFOUND");
  });

  it("refuses a redirect and a non-2xx answer", async () => {
    for (const status of [302, 404, 500]) {
      const res = response({ status, headers: { location: "http://127.0.0.1/" }, chunks: [] });
      const h = harness([{ address: "93.184.216.34", family: 4 }], () => res);
      await expect(h.fetch(URL_OK), String(status)).rejects.toThrow();
      expect(res.destroyed).toBe(true);
    }
  });

  it("refuses a declared content-length over 256 KiB", async () => {
    const h = harness([{ address: "93.184.216.34", family: 4 }], () =>
      response({ headers: { "content-length": "262145" }, chunks: json({ keys: [] }) }),
    );
    await expect(h.fetch(URL_OK)).rejects.toThrow();
  });

  it("refuses a chunked body that streams over 256 KiB", async () => {
    const chunk = new Uint8Array(100 * 1024).fill(32);
    const res = response({ chunks: [chunk, chunk, chunk] });
    const h = harness([{ address: "93.184.216.34", family: 4 }], () => res);
    await expect(h.fetch(URL_OK)).rejects.toThrow();
    expect(res.destroyed).toBe(true);
  });

  it("accepts a small valid JSON document", async () => {
    const doc = { keys: [{ kid: "a", kty: "RSA" }] };
    const h = harness([{ address: "2606:4700:4700::1111", family: 6 }], () =>
      response({ headers: { "content-length": "40" }, chunks: json(doc) }),
    );
    expect(await h.fetch(URL_OK)).toEqual(doc);
  });

  it("refuses a URL that is not canonical HTTPS before resolving", async () => {
    const h = harness([{ address: "93.184.216.34", family: 4 }]);
    await expect(h.fetch("http://console.example.com/jwks.json")).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
  });
});

describe("isBlockedIpAddress", () => {
  it.each([
    "0.0.0.0",
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.169.254",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fe80::1%eth0",
    "fc00::1",
    "ff02::1",
    "2001:db8::1",
    "2002::1",
    "3fff::1",
    "2001::1",
    "::ffff:10.0.0.1",
    "64:ff9b::7f00:1",
    "garbage",
  ])("blocks %s", (ip) => {
    expect(isBlockedIpAddress(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"])(
    "allows %s",
    (ip) => {
      expect(isBlockedIpAddress(ip)).toBe(false);
    },
  );
});

describe("parseStrictCanonicalHttpsUrl", () => {
  it.each([
    "HTTPS://console.example.com",
    "https://Console.example.com",
    "https://console.example.com:443",
    "https://user:pw@console.example.com",
    "https://user@console.example.com",
    "https://console.example.com/?q=1",
    "https://console.example.com/path?q=1",
    "https://console.example.com/#f",
    "https://console.example.com\\evil",
    "https://xn--bcher-kva.example.com",
    "https://console.example.com/./a",
    "https://console.example.com/../a",
    "https://console.example.com/%2e/a",
    "https://console.example.com/%2e%2e/a",
    "https://console.example.com/.%2e/a",
    "https://console.example.com/%2e./a",
    "https://app.localhost",
    "https://app.local",
    "https://db.internal",
    "https://app.localdomain",
    "https://router.home.arpa",
    "https://intranet",
    "http://console.example.com",
    "https://127.0.0.1",
  ])("rejects %s", (url) => {
    expect(parseStrictCanonicalHttpsUrl(url)).toBeNull();
  });

  it.each([
    "https://console.example.com",
    "https://console.example.com/.well-known/jwks.json",
    "https://console.example.com/a/b",
  ])("accepts %s", (url) => {
    expect(parseStrictCanonicalHttpsUrl(url)?.hostname).toBe("console.example.com");
  });
});

// ---------------------------------------------------------------------------------------------
// 5. Startup fails closed
// ---------------------------------------------------------------------------------------------

describe("startup configuration", () => {
  it("accepts a valid Console OIDC configuration", () => {
    expect(parseRuntimeConfig(oidc()).consoleOidc?.issuer).toBe(ISSUER);
  });

  it("refuses Console OIDC next to ADMIN_HMAC_SECRET", () => {
    const secretValue = randomSecret();
    const message = failure({ ...oidc(), ADMIN_HMAC_SECRET: secretValue });
    expect(message).toContain("CONSOLE_OIDC_ENABLED");
    expect(message).toContain("ADMIN_HMAC_SECRET");
    expect(message).not.toContain(secretValue);
  });

  it("refuses Console OIDC next to standalone OAuth", () => {
    const message = failure({
      ...oidc(),
      OAUTH_ISSUER_URL: "https://auth.example.com",
      OAUTH_JWKS_URL: "https://auth.example.com/jwks.json",
      OAUTH_AUDIENCE: "reviews",
    });
    expect(message).toContain("CONSOLE_OIDC_ENABLED");
    expect(message).toContain("OAUTH_ISSUER_URL");
  });

  it.each(["OAUTH_ISSUER_URL", "OAUTH_JWKS_URL", "OAUTH_AUDIENCE"])(
    "refuses Console OIDC next to a lone %s",
    (name) => {
      expect(failure({ ...oidc(), [name]: "https://auth.example.com" })).toContain("OAUTH_");
    },
  );

  it("refuses CONSOLE_OIDC_ENABLED values other than true and false", () => {
    expect(failure({ ...oidc(), CONSOLE_OIDC_ENABLED: "yes" })).toContain("CONSOLE_OIDC_ENABLED");
  });

  it.each(["59", "3601", "abc"])("refuses CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS=%s", (ttl) => {
    expect(failure({ ...oidc(), CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS: ttl })).toContain(
      "CONSOLE_OIDC_MAX_TOKEN_TTL_SECONDS",
    );
  });

  it("refuses a stray CONSOLE_OIDC_ variable while the feature is off", () => {
    const env = { ...baseEnv(), CONSOLE_OIDC_ISSUER: ISSUER };
    expect(failure(env)).toContain("CONSOLE_OIDC_ISSUER");
    expect(failure({ ...env, CONSOLE_OIDC_ENABLED: "false" })).toContain("CONSOLE_OIDC_ISSUER");
  });

  it("refuses a missing issuer, audience, client id or bindings", () => {
    for (const name of [
      "CONSOLE_OIDC_ISSUER",
      "CONSOLE_OIDC_AUDIENCE",
      "CONSOLE_OIDC_CLIENT_ID",
      "CONSOLE_OIDC_STORE_BINDINGS_JSON",
    ]) {
      const env = oidc();
      delete env[name];
      expect(failure(env), name).toContain(name);
    }
  });

  it.each([
    ["an opaque audience", { CONSOLE_OIDC_AUDIENCE: "reviews-api" }, "CONSOLE_OIDC_AUDIENCE"],
    [
      "an audience with a trailing slash path",
      { CONSOLE_OIDC_AUDIENCE: APP + "/api/" },
      "CONSOLE_OIDC_AUDIENCE",
    ],
    ["an audience with //", { CONSOLE_OIDC_AUDIENCE: APP + "//api" }, "CONSOLE_OIDC_AUDIENCE"],
    ["an audience on :443", { CONSOLE_OIDC_AUDIENCE: APP + ":443" }, "CONSOLE_OIDC_AUDIENCE"],
    ["an audience on :8443", { CONSOLE_OIDC_AUDIENCE: APP + ":8443" }, "CONSOLE_OIDC_AUDIENCE"],
    ["an issuer on :8443", { CONSOLE_OIDC_ISSUER: ISSUER + ":8443" }, "CONSOLE_OIDC_ISSUER"],
    [
      "an issuer with a bad DNS label",
      { CONSOLE_OIDC_ISSUER: "https://-bad.example.com" },
      "CONSOLE_OIDC_ISSUER",
    ],
    [
      "a 129-character client id",
      { CONSOLE_OIDC_CLIENT_ID: "c".repeat(129) },
      "CONSOLE_OIDC_CLIENT_ID",
    ],
    ["a client id with a slash", { CONSOLE_OIDC_CLIENT_ID: "a/b" }, "CONSOLE_OIDC_CLIENT_ID"],
  ])("refuses %s", (_name, extra, name) => {
    expect(failure({ ...oidc(), ...extra })).toContain(name);
  });

  it("accepts a canonical audience path, a 128-character client id and opaque bindings", () => {
    const config = parseRuntimeConfig({
      ...oidc(),
      CONSOLE_OIDC_AUDIENCE: APP + "/api",
      CONSOLE_OIDC_CLIENT_ID: "c".repeat(128),
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: "org_conformance_1", storeId: "store-opaque.1", tenantId: randomUUID() },
      ]),
    });
    expect(config.consoleOidc?.audience).toBe(APP + "/api");
    expect(config.consoleOidc?.bindings?.[0]?.orgId).toBe("org_conformance_1");
  });

  it("accepts a loopback issuer only with an explicit port, and never in production", () => {
    const dev = { ...oidc(), CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "true" };
    const issuer = "http://localhost:4000";
    expect(parseRuntimeConfig({ ...dev, CONSOLE_OIDC_ISSUER: issuer }).consoleOidc?.issuer).toBe(
      issuer,
    );
    expect(failure({ ...dev, CONSOLE_OIDC_ISSUER: "http://localhost" })).toContain(
      "CONSOLE_OIDC_ISSUER",
    );
    expect(failure({ ...dev, NODE_ENV: "production", CONSOLE_OIDC_ISSUER: issuer })).toContain(
      "CONSOLE_OIDC_ISSUER",
    );
  });

  describe("CONSOLE_S2S_SECRET", () => {
    it("refuses production S2S without store bindings", () => {
      expect(failure(production())).toContain("CONSOLE_S2S_STORE_BINDINGS_JSON");
    });

    it("accepts production S2S with explicit or OIDC-inherited bindings", () => {
      const explicit = parseRuntimeConfig({
        ...production(),
        CONSOLE_S2S_STORE_BINDINGS_JSON: bindingsJson(),
      });
      expect(explicit.consoleS2s?.bindings).toHaveLength(1);
      const inherited = parseRuntimeConfig({
        ...production(),
        ...oidc(),
        NODE_ENV: "production",
        CONSOLE_OIDC_STORE_BINDINGS_JSON: bindingsJson(),
      });
      expect(inherited.consoleS2s?.bindings).toHaveLength(1);
    });

    it("refuses a 4100-character canonical base64 secret", () => {
      const value = randomBytes(3075).toString("base64");
      expect(value).toHaveLength(4100);
      expect(failure(withSecret(value))).toContain("CONSOLE_S2S_SECRET");
    });

    it("accepts a canonical 32-byte base64 secret", () => {
      expect(parseRuntimeConfig(withSecret(s2sSecretText())).consoleS2s?.secret).toHaveLength(32);
    });

    it.each([
      ["non-canonical base64", () => randomBytes(32).toString("base64url") + "-_"],
      ["unpadded base64", () => randomBytes(32).toString("base64").replace(/=+$/, "")],
      ["too short", () => randomBytes(31).toString("base64")],
      ["a placeholder", () => "REPLACE_WITH_" + randomBytes(32).toString("base64")],
    ])("refuses %s without echoing it", (_name, make) => {
      const value = make();
      const message = failure(withSecret(value));
      expect(message).toContain("CONSOLE_S2S_SECRET");
      expect(message).not.toContain(value);
    });

    it("refuses S2S bindings without a secret", () => {
      const message = failure({
        ...baseEnv(),
        CONSOLE_S2S_STORE_BINDINGS_JSON: "[]",
      });
      expect(message).toContain("CONSOLE_S2S_STORE_BINDINGS_JSON");
    });

    it("refuses multiple HTTP workers, whose separate replay guards would admit a replay", () => {
      const value = s2sSecretText();
      const message = failure({ ...withSecret(value), HTTP_WORKERS: "2" });
      expect(message).toContain("CONSOLE_S2S_SECRET");
      expect(message).toContain("HTTP_WORKERS");
      expect(message).not.toContain(value);
      expect(parseRuntimeConfig({ ...withSecret(value), HTTP_WORKERS: "1" }).httpWorkers).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// 6. Console Tier 2 S2S on /v1/config/*, and 4. dual credentials
// ---------------------------------------------------------------------------------------------

describe("Console Tier 2 S2S", () => {
  let w: World;
  let tenantId: string;
  let otherTenantId: string;
  // The kit's own fixture org; the store is a UUID the signer sends in upper case.
  const orgId = "org_conformance_1";
  const storeId = randomUUID();
  const secretText = s2sSecretText();

  const nowSec = () => Math.floor(w.clock.now().getTime() / 1000);
  const oidcEnv = (): Record<string, string> => ({
    ...baseEnv(),
    CONSOLE_OIDC_ENABLED: "true",
    CONSOLE_OIDC_ISSUER: ISSUER,
    CONSOLE_OIDC_AUDIENCE: AUDIENCE,
    CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
    CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ orgId, storeId, tenantId }]),
  });

  let standalone: (request: Request) => Promise<Response>; // no bindings
  let bound: (request: Request) => Promise<Response>; // S2S bindings, with HMAC admin
  let oidcBound: (request: Request) => Promise<Response>; // bindings inherited from OIDC

  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
    otherTenantId = (await w.tenant()).id;
    const groups = createProductGroupService({ pool: w.pool, clock: w.clock });
    await groups.upsertGroup(tenantId, { groupKey: "bound", scope: "sku_family", title: "Bound" });
    await groups.upsertGroup(otherTenantId, {
      groupKey: "other",
      scope: "sku_family",
      title: "Other",
    });
    const compose = (env: Record<string, string>) =>
      createReviewsAppHandler(
        composeReviewsApp(w.pool, parseRuntimeConfig(env), w.clock, {
          fetchConsoleJwks: async () => ({ keys: [] }),
        }),
      );
    standalone = compose({
      ...baseEnv(),
      ADMIN_HMAC_SECRET: ADMIN_SECRET,
      CONSOLE_S2S_SECRET: secretText,
    });
    bound = compose({
      ...baseEnv(),
      ADMIN_HMAC_SECRET: ADMIN_SECRET,
      CONSOLE_S2S_SECRET: secretText,
      CONSOLE_S2S_STORE_BINDINGS_JSON: JSON.stringify([{ orgId, storeId, tenantId }]),
    });
    oidcBound = compose({
      ...baseEnv(),
      CONSOLE_OIDC_ENABLED: "true",
      CONSOLE_OIDC_ISSUER: ISSUER,
      CONSOLE_OIDC_AUDIENCE: AUDIENCE,
      CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
      CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ orgId, storeId, tenantId }]),
      CONSOLE_S2S_SECRET: secretText,
    });
  });
  afterAll(() => w.close());

  interface SignOptions {
    readonly method?: string;
    readonly path: string;
    readonly search?: string;
    readonly body?: unknown;
    readonly org?: string;
    readonly store?: string | null;
    readonly workspace?: string | null;
    readonly timestamp?: number;
    readonly nonce?: string;
  }

  /** Signs with the kit's own signer, so acceptance proves wire compatibility. */
  function signed(o: SignOptions, secretBase64 = secretText): Request {
    const method = o.method ?? "GET";
    const body = o.body === undefined ? "" : JSON.stringify(o.body);
    const search = o.search ?? "";
    const headers = kitSignS2s({
      method,
      pathname: o.path,
      search,
      timestampSec: o.timestamp ?? nowSec(),
      nonce: o.nonce ?? nonce(),
      orgId: o.org ?? orgId,
      ...(o.store ? { storeId: o.store } : {}),
      ...(o.workspace ? { workspaceId: o.workspace } : {}),
      body,
      secretBase64,
    });
    return new Request(APP + o.path + search, {
      method,
      headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body } : {}),
    });
  }

  const modes: [string, () => typeof standalone, (o?: object) => Partial<SignOptions>][] = [
    [
      "bindings from CONSOLE_S2S_STORE_BINDINGS_JSON",
      () => bound,
      () => ({ store: storeId.toUpperCase() }),
    ],
    [
      "bindings inherited from Console OIDC",
      () => oidcBound,
      () => ({ store: storeId.toUpperCase() }),
    ],
    ["no bindings, workspace is the tenant", () => standalone, () => ({ workspace: tenantId })],
  ];

  describe.each(modes)("%s", (_name, handlerOf, scope) => {
    interface Exported {
      revision: string;
      config: Record<string, unknown>;
      redacted_sections?: string[];
    }

    async function exportConfig(): Promise<Exported> {
      const res = await handlerOf()(signed({ path: "/v1/config/export", ...scope() }));
      expect(res.status).toBe(200);
      return (await res.json()) as Exported;
    }

    it("exports the config with person-only sections redacted", async () => {
      const res = await handlerOf()(signed({ path: "/v1/config/export", ...scope() }));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Exported;
      expect(body.redacted_sections).toEqual(
        expect.arrayContaining(["outbound_webhooks", "retail_syndication_targets"]),
      );
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const groups = (body.config.resources as { product_review_groups: { group_key: string }[] })
        .product_review_groups;
      expect(groups.map((g) => g.group_key)).toEqual(["bound"]);
    });

    it("accepts a POST with a query string, a body and a nonce containing dots", async () => {
      const exported = await exportConfig();
      const config = structuredClone(exported.config) as { resources: Record<string, unknown> };
      delete config.resources.outbound_webhooks;
      delete config.resources.retail_syndication_targets;
      const res = await handlerOf()(
        signed({
          method: "POST",
          path: "/v1/config/validate",
          search: "?trace=a.b&z=1",
          body: { config },
          nonce: "nonce.with.dots-123",
          ...scope(),
        }),
      );
      expect(res.status).toBe(200);
    });

    it("validates, diffs and dry-run applies the exported config", async () => {
      const exported = await exportConfig();
      // Person-only sections stay out of what a machine caller proposes.
      const config = structuredClone(exported.config) as { resources: Record<string, unknown> };
      delete config.resources.outbound_webhooks;
      delete config.resources.retail_syndication_targets;
      for (const [path, body] of [
        ["/v1/config/validate", { config }],
        ["/v1/config/diff", { config }],
        ["/v1/config/apply", { config, dry_run: true }],
      ] as const) {
        const res = await handlerOf()(signed({ method: "POST", path, body, ...scope() }));
        expect(res.status, path).toBe(200);
      }
    });

    it("refuses a machine caller proposing person-only sections", async () => {
      const exported = await exportConfig();
      const config = structuredClone(exported.config) as { resources: Record<string, unknown> };
      config.resources.outbound_webhooks = [];
      const res = await handlerOf()(
        signed({ method: "POST", path: "/v1/config/diff", body: { config }, ...scope() }),
      );
      expect(res.status).toBe(403);
    });

    it("refuses a replayed nonce", async () => {
      const n = nonce();
      const first = await handlerOf()(signed({ path: "/v1/config/export", nonce: n, ...scope() }));
      expect(first.status).toBe(200);
      const replay = await handlerOf()(signed({ path: "/v1/config/export", nonce: n, ...scope() }));
      expect(replay.status).toBe(401);
      expect(await replay.json()).toEqual({ error: "s2s_nonce_replayed" });
    });

    it("refuses a timestamp more than 300 seconds off, either way", async () => {
      for (const skew of [-301, 301]) {
        const res = await handlerOf()(
          signed({ path: "/v1/config/export", timestamp: nowSec() + skew, ...scope() }),
        );
        expect(res.status, String(skew)).toBe(401);
        expect(await res.json()).toEqual({ error: "s2s_timestamp_out_of_range" });
      }
      const edge = await handlerOf()(
        signed({ path: "/v1/config/export", timestamp: nowSec() - 300, ...scope() }),
      );
      expect(edge.status).toBe(200);
    });

    it("refuses a tampered body and a wrong secret", async () => {
      const good = signed({
        method: "POST",
        path: "/v1/config/validate",
        body: { config: {} },
        ...scope(),
      });
      const tampered = new Request(good.url, {
        method: "POST",
        headers: good.headers,
        body: JSON.stringify({ config: { x: 1 } }),
      });
      const tamperedRes = await handlerOf()(tampered);
      expect(tamperedRes.status).toBe(401);
      expect(await tamperedRes.json()).toEqual({ error: "s2s_invalid_signature" });
      const wrongSecret = await handlerOf()(
        signed({ path: "/v1/config/export", ...scope() }, s2sSecretText()),
      );
      expect(wrongSecret.status).toBe(401);
      expect(await wrongSecret.json()).toEqual({ error: "s2s_invalid_signature" });
    });

    it.each([
      "workspace",
      "workspace_id",
      "workspaceId",
      "workspace-id",
      "%3Fworkspace",
      "x=1&%3F%3FWORKSPACE",
    ])("refuses ?%s= as a query parameter", async (name) => {
      const res = await handlerOf()(
        signed({ path: "/v1/config/export", search: `?${name}=${tenantId}`, ...scope() }),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "workspace_query_param_forbidden" });
    });

    it("refuses Authorization next to the signature", async () => {
      const req = signed({ path: "/v1/config/export", ...scope() });
      req.headers.set("authorization", "Bearer a.b.c");
      const res = await handlerOf()(req);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "dual_credentials_rejected" });
    });

    it("ignores a blank Authorization header next to the signature, as the kit does", async () => {
      const req = signed({ path: "/v1/config/export", ...scope() });
      req.headers.set("authorization", "");
      expect((await handlerOf()(req)).status).toBe(200);
    });

    it("does not accept the signature on the moderation queue or MCP", async () => {
      const queue = await handlerOf()(signed({ path: "/v1/admin/moderation/queue", ...scope() }));
      expect(queue.status).toBe(401);
      const mcp = await handlerOf()(
        signed({
          method: "POST",
          path: "/v1/mcp",
          body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
          ...scope(),
        }),
      );
      expect(mcp.status).toBe(401);
    });
  });

  describe("workspace rules", () => {
    it("refuses a malformed workspace header with 400 and treats an empty one as absent", async () => {
      const bad = signed({ path: "/v1/config/export", store: storeId });
      bad.headers.set("x-archway-workspace", "not valid!");
      const res = await bound(bad);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_workspace_header" });
      const empty = signed({ path: "/v1/config/export", store: storeId });
      empty.headers.set("x-archway-workspace", "");
      expect((await bound(empty)).status).toBe(200);
    });

    it("with bindings, refuses a workspace that disagrees with the store's tenant", async () => {
      const res = await bound(
        signed({ path: "/v1/config/export", store: storeId, workspace: otherTenantId }),
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    });

    it("with bindings, accepts a workspace that agrees", async () => {
      const res = await bound(
        signed({ path: "/v1/config/export", store: storeId, workspace: tenantId }),
      );
      expect(res.status).toBe(200);
      expect(await exportedGroupKeys(res)).toEqual(["bound"]);
    });

    it("with bindings, refuses an unbound store and a missing store", async () => {
      expect((await bound(signed({ path: "/v1/config/export", store: randomUUID() }))).status).toBe(
        403,
      );
      expect((await bound(signed({ path: "/v1/config/export" }))).status).toBe(403);
      expect(
        (await bound(signed({ path: "/v1/config/export", store: storeId, org: randomUUID() })))
          .status,
      ).toBe(403);
      expect(
        (
          await bound(
            signed({ path: "/v1/config/export", store: storeId, org: "ORG_CONFORMANCE_1" }),
          )
        ).status,
      ).toBe(403);
    });

    it("without bindings, requires the workspace header", async () => {
      const res = await standalone(signed({ path: "/v1/config/export" }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    });

    it("without bindings, scopes the export to the named tenant only", async () => {
      const a = await standalone(signed({ path: "/v1/config/export", workspace: tenantId }));
      const b = await standalone(signed({ path: "/v1/config/export", workspace: otherTenantId }));
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(await exportedGroupKeys(a)).toEqual(["bound"]);
      expect(await exportedGroupKeys(b)).toEqual(["other"]);
    });
  });

  it("does not enable S2S on a deployment without CONSOLE_S2S_SECRET", async () => {
    const plain = createReviewsAppHandler(
      composeReviewsApp(
        w.pool,
        parseRuntimeConfig({ ...baseEnv(), ADMIN_HMAC_SECRET: ADMIN_SECRET }),
        w.clock,
      ),
    );
    const res = await plain(signed({ path: "/v1/config/export", workspace: tenantId }));
    expect(res.status).toBe(401);
  });

  describe("a blank S2S header beside a valid bearer", () => {
    const key = makeKey("kid-blank");
    const handler = (env: Record<string, string>) =>
      createReviewsAppHandler(
        composeReviewsApp(w.pool, parseRuntimeConfig(env), w.clock, {
          fetchConsoleJwks: async () => ({ keys: [key.jwk] }),
        }),
      );
    const bearer = () =>
      signJwt(
        key.privateKey,
        { alg: "RS256", kid: "kid-blank", typ: "JWT" },
        {
          iss: ISSUER,
          aud: AUDIENCE,
          azp: CLIENT_ID,
          sub: "user-1",
          iat: nowSec(),
          exp: nowSec() + 600,
          actor_kind: "person",
          org_id: orgId,
          org_role: "owner",
          store_id: storeId,
        },
      );
    const exportWith = (env: Record<string, string>, extra: Record<string, string>) =>
      handler(env)(
        new Request(APP + "/v1/config/export", {
          headers: { authorization: "Bearer " + bearer(), ...extra },
        }),
      );
    const deployments: [string, () => Record<string, string>][] = [
      ["S2S enabled", () => ({ ...oidcEnv(), CONSOLE_S2S_SECRET: secretText })],
      ["S2S disabled", oidcEnv],
    ];
    const headers = ["x-archway-s2s-signature", "x-archway-s2s-timestamp", "x-archway-s2s-nonce"];

    describe.each(deployments)("%s", (_name, env) => {
      it.each(headers)("verifies the bearer when %s is blank", async (header) => {
        for (const blank of ["", "   "]) {
          const res = await exportWith(env(), { [header]: blank });
          expect(res.status, JSON.stringify(blank)).toBe(200);
          expect(await exportedGroupKeys(res)).toEqual(["bound"]);
        }
      });

      it.each(headers)("still refuses the bearer beside a non-blank %s", async (header) => {
        const res = await exportWith(env(), { [header]: "1" });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "dual_credentials_rejected" });
      });
    });
  });

  it("still serves the legacy admin HMAC beside S2S", async () => {
    const path = "/v1/admin/profile";
    const timestamp = nowSec();
    const signature = signAdminS2SRequest({
      secret: ADMIN_SECRET,
      timestamp,
      method: "GET",
      pathnameAndQuery: path,
      rawBody: "",
      tenantId,
      actorId: "person-lead",
      actorKind: "person",
      role: "lead",
    });
    const res = await standalone(
      new Request(APP + path, {
        headers: {
          "x-archway-timestamp": String(timestamp),
          "x-archway-tenant": tenantId,
          "x-archway-actor": "person-lead",
          "x-archway-actor-kind": "person",
          "x-archway-role": "lead",
          "x-archway-admin-signature": signature,
        },
      }),
    );
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
// 7. Admin response headers
// ---------------------------------------------------------------------------------------------

describe("admin response headers", () => {
  let w: World;
  let tenantId: string;
  let publicKey: string;
  let hmacApp: (request: Request) => Promise<Response>;
  let oidcApp: (request: Request) => Promise<Response>;
  const key = makeKey("hdr-kid");
  const orgId = randomUUID();
  const storeId = randomUUID();

  beforeAll(async () => {
    w = await createWorld();
    const t = await w.tenant();
    tenantId = t.id;
    publicKey = t.publicKey;
    hmacApp = createReviewsAppHandler(
      composeReviewsApp(
        w.pool,
        parseRuntimeConfig({ ...baseEnv(), ADMIN_HMAC_SECRET: ADMIN_SECRET }),
        w.clock,
      ),
    );
    oidcApp = createReviewsAppHandler(
      composeReviewsApp(
        w.pool,
        parseRuntimeConfig({
          ...baseEnv(),
          CONSOLE_OIDC_ENABLED: "true",
          CONSOLE_OIDC_ISSUER: ISSUER,
          CONSOLE_OIDC_AUDIENCE: AUDIENCE,
          CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
          CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ orgId, storeId, tenantId }]),
        }),
        w.clock,
        { fetchConsoleJwks: async () => ({ keys: [key.jwk] }) },
      ),
    );
  });
  afterAll(() => w.close());

  function hmac(method: string, path: string, body = ""): Request {
    const timestamp = Math.floor(w.clock.now().getTime() / 1000);
    const signature = signAdminS2SRequest({
      secret: ADMIN_SECRET,
      timestamp,
      method,
      pathnameAndQuery: path,
      rawBody: body,
      tenantId,
      actorId: "person-lead",
      actorKind: "person",
      role: "lead",
    });
    return new Request(APP + path, {
      method,
      ...(body ? { body } : {}),
      headers: {
        "x-archway-timestamp": String(timestamp),
        "x-archway-tenant": tenantId,
        "x-archway-actor": "person-lead",
        "x-archway-actor-kind": "person",
        "x-archway-role": "lead",
        "x-archway-admin-signature": signature,
        ...(body ? { "content-type": "application/json" } : {}),
      },
    });
  }

  it("sets them on 200 responses", async () => {
    for (const path of [
      "/v1/admin/profile",
      "/v1/admin/moderation/queue",
      "/v1/admin/moderation/alerts",
      "/v1/config/export",
    ]) {
      const res = await hmacApp(hmac("GET", path));
      expect(res.status, path).toBe(200);
      expectAdminHeaders(res);
    }
    const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const mcp = await hmacApp(hmac("POST", "/v1/mcp", mcpBody));
    expect(mcp.status).toBe(200);
    expectAdminHeaders(mcp);
  });

  it("sets them on 401 responses", async () => {
    for (const [method, path] of [
      ["GET", "/v1/admin/profile"],
      ["GET", "/v1/admin/moderation/queue"],
      ["GET", "/v1/config/export"],
      ["POST", "/v1/mcp"],
    ] as const) {
      const res = await hmacApp(new Request(APP + path, { method }));
      expect(res.status, path).toBe(401);
      expectAdminHeaders(res);
    }
  });

  it("sets them on a structured 401 and a 403", async () => {
    const dual = await hmacApp(
      new Request(APP + "/v1/admin/profile", {
        headers: { authorization: "Bearer a.b.c", "x-archway-s2s-signature": "v1=00" },
      }),
    );
    expect(dual.status).toBe(401);
    expectAdminHeaders(dual);
    const bearer = signJwt(
      key.privateKey,
      { alg: "RS256", kid: "hdr-kid" },
      {
        iss: ISSUER,
        aud: AUDIENCE,
        azp: CLIENT_ID,
        sub: "u1",
        iat: Math.floor(w.clock.now().getTime() / 1000),
        exp: Math.floor(w.clock.now().getTime() / 1000) + 600,
        actor_kind: "person",
        org_id: orgId,
        org_role: "admin",
      },
    );
    for (const path of ["/v1/admin/moderation/queue", "/v1/config/export"]) {
      const res = await oidcApp(
        new Request(APP + path, { headers: { authorization: "Bearer " + bearer } }),
      );
      expect(res.status, path).toBe(403);
      expectAdminHeaders(res);
    }
  });

  it("sets them on 404 responses", async () => {
    const config = await hmacApp(hmac("GET", "/v1/config/unknown-thing"));
    expect(config.status).toBe(404);
    expectAdminHeaders(config);
    const admin = await hmacApp(hmac("GET", "/v1/admin/no-such-route"));
    expect(admin.status).toBe(404);
    expectAdminHeaders(admin);
  });

  it("keeps a public storefront read's own headers", async () => {
    const res = await hmacApp(new Request(`${APP}/v1/${publicKey}/reviews/${randomUUID()}`));
    expect(res.status).toBe(404);
    expect(res.headers.get("referrer-policy")).toBeNull();
    expect(res.headers.get("cache-control")).not.toBe("private, no-store");
  });

  it("keeps the health, readiness and manifest routes free of admin headers", async () => {
    for (const path of ["/healthz", "/readyz", "/mcp/manifest", "/v1/config/schema.json"]) {
      const res = await hmacApp(new Request(APP + path));
      expect(res.status, path).toBe(200);
      expect(res.headers.get("referrer-policy"), path).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// 8. Node server hardening
// ---------------------------------------------------------------------------------------------

describe("HTTP server hardening", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("createNodeReviewsServer sets load-balancer-safe timeouts", () => {
    const deps = composeReviewsApp(
      w.pool,
      parseRuntimeConfig({ ...baseEnv(), ADMIN_HMAC_SECRET: ADMIN_SECRET }),
      w.clock,
    );
    const { server } = createNodeReviewsServer({ ...deps, port: 0, host: "127.0.0.1" });
    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBe(66_000);
    expect(server.requestTimeout).toBe(30_000);
  });

  it("hardenNodeHttpServer refuses headersTimeout at or below keepAliveTimeout", () => {
    const server = createServer();
    expect(() =>
      hardenNodeHttpServer(server, { keepAliveTimeoutMs: 65_000, headersTimeoutMs: 65_000 }),
    ).toThrow(RangeError);
    expect(() =>
      hardenNodeHttpServer(server, { keepAliveTimeoutMs: 65_000, headersTimeoutMs: 64_000 }),
    ).toThrow(RangeError);
    expect(() => hardenNodeHttpServer(server, { requestTimeoutMs: 0 })).toThrow(RangeError);
    expect(
      hardenNodeHttpServer(server, { keepAliveTimeoutMs: 5000, headersTimeoutMs: 6000 })
        .keepAliveTimeout,
    ).toBe(5000);
  });
});
