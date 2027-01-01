import {
  SHOPIFY_DEPLOYMENT,
  Secret,
  createMemoryTokenCustody,
  parseDeployment,
  parseShopDomain,
  parseTenantKey,
  type HostAdapter,
  type HostId,
} from "@archwayai/host-kit";
import { signedWebhook } from "@archwayai/host-kit/testing";
import { createHmac } from "node:crypto";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createHostOAuthHandler, createStorefrontConfigSync } from "../../src/api/host-oauth.ts";
import { derivedKeyring, type Keyring } from "../../src/domain/keyring.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createPgReplayNonceStore, type ReplayNonceStore } from "../../src/store/replay-nonces.ts";
import { createTestDb, TestPool } from "../support/db.ts";

const appBaseUrl = "https://reviews.example.test";
const shop = "test-shop.myshopify.com";
const tenantId = "b7c44656-c2c4-4468-84da-68f8f0919bcc";
const commerceOrgId = "00000000-0000-4000-8000-000000000001";
const grantedAt = new Date("2026-12-17T12:00:00.000Z");
const accessToken = "fake-access-token";
const refreshToken = "fake-refresh-token";
const stateCookie = "shopify_app_state=initial; Path=/; Secure; HttpOnly";
const clearState = "shopify_app_state=; Path=/; Max-Age=0";
const keyring = derivedKeyring({ test: Buffer.alloc(32, 1) }, "test");

function fixture({
  host = "shopify",
  origin = appBaseUrl,
  priorState,
  redactionState,
  orgId = host === "commerce" ? tenantId : null,
  ring = keyring,
  now = () => grantedAt,
  commerceDeployment = "commerce.example.test",
  state = "initial",
  appRedirectUrl,
  replayNonceStore,
  database,
  storefrontFetch,
}: {
  host?: HostId;
  origin?: string;
  priorState?: "installed" | "uninstalled";
  redactionState?: "in_progress" | "completed";
  orgId?: string | null;
  ring?: Keyring;
  now?: () => Date;
  commerceDeployment?: string;
  state?: string;
  appRedirectUrl?: string;
  replayNonceStore?: ReplayNonceStore;
  /** A real database in place of the scripted pool. */
  database?: pg.Pool;
  /** Admin API stand-in for the storefront config metafield write. */
  storefrontFetch?: typeof fetch;
} = {}) {
  const deployment = parseDeployment(host, host === "shopify" ? "shopify" : commerceDeployment);
  if (!deployment.ok) throw new Error("invalid test deployment");
  const parsed = parseTenantKey({
    host,
    deployment: deployment.value,
    ...(host === "shopify"
      ? { kind: "shop", shopId: "123456789" }
      : { kind: "stopgap", clientId: "test-commerce-client" }),
  });
  if (!parsed.ok) throw new Error("invalid test tenant key");
  const tokenMode = host === "shopify" ? "expiring" : "non-expiring";
  const expiresAt = new Date(grantedAt.getTime() + 3600_000);
  const begin = vi.fn(async ({ callbackPath }: { callbackPath: string }) => {
    const headers = new Headers({
      location: `https://${shop}/admin/oauth/authorize?state=${state}&redirect_uri=${origin}${callbackPath}`,
    });
    headers.append("set-cookie", stateCookie);
    headers.append("set-cookie", "host-extra=1; Path=/");
    return new Response(null, { status: 302, headers });
  });
  const callback = vi.fn(async () => ({
    session: {
      accessToken,
      scope: "read_orders",
      ...(tokenMode === "expiring"
        ? { expires: expiresAt, refreshToken, refreshTokenExpires: expiresAt }
        : {}),
    },
    headers: new Headers({ "set-cookie": clearState }),
  }));
  const graphql = vi.fn(async () => ({
    data: {
      shop: { id: "gid://shopify/Shop/123456789", myshopifyDomain: shop },
      currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
    },
  }));
  const validateHmac = vi.fn(async (_query: URLSearchParams) => true);
  const api = {
    auth: { begin, callback },
    utils: { validateHmac },
    clients: {
      Graphql: class {
        request = graphql;
      },
    },
  } as unknown as NonNullable<ReturnType<HostAdapter["api"]>>;
  const adapter: HostAdapter = {
    id: host,
    deployment: deployment.value,
    tokenMode,
    shopProof: "header_only",
    scopes: ["read_orders"],
    appOrigin: origin,
    api: () => api,
    withRoute: (fn) => fn(),
    browserUrl: (libraryUrl) => libraryUrl,
    tenantKey: () => parsed,
  };

  const claimedNonces = new Set<string>();
  const queryTenant = vi.fn(async (sql: string, params?: readonly unknown[]) => {
    if (sql.includes("claim_api_replay_nonce")) {
      const key = `${params?.[0]}:${Buffer.from(params?.[1] as Uint8Array).toString("hex")}`;
      const claimed = !claimedNonces.has(key);
      claimedNonces.add(key);
      return { rows: [{ claimed }] };
    }
    if (sql.includes("where host = 'commerce' and id = $1")) {
      return { rows: priorState && orgId ? [{ id: orgId }] : [] };
    }
    return { rows: priorState ? [{ id: tenantId }] : [] };
  });
  function rowsFor(sql: string) {
    if (sql.includes("select redact_requested_at, redacted_at from tenant")) {
      return [
        {
          redact_requested_at: redactionState ? grantedAt : null,
          redacted_at: redactionState === "completed" ? grantedAt : null,
        },
      ];
    }
    if (sql.includes("insert into tenant")) return [{ id: tenantId, version: 1 }];
    if (sql.includes("from host_install")) {
      if (!priorState) return [];
      return [
        {
          install_state: priorState,
          uninstalled_at: priorState === "uninstalled" ? grantedAt : null,
        },
      ];
    }
    return [{ version: 1 }];
  }
  const query = vi.fn(async (sql: string, _params?: readonly unknown[]) => ({
    rowCount: 1,
    rows: rowsFor(sql),
  }));
  const release = vi.fn();
  const pool =
    database ??
    Object.assign(new pg.Pool(), {
      query: queryTenant,
      connect: vi.fn(async () => ({ query, release })),
    });
  const custody = createMemoryTokenCustody();
  const handler = createHostOAuthHandler({
    pool,
    keyring: ring,
    custody,
    clock: { now },
    appBaseUrl: origin,
    hosts: { [host]: adapter },
    ...(storefrontFetch
      ? {
          syncStorefrontConfig: createStorefrontConfigSync({
            pool,
            clock: { now },
            custody,
            apiOrigin: origin,
            fetchImpl: storefrontFetch,
            log: () => {},
          }),
        }
      : {}),
    ...(orgId ? { commerceOrgId: orgId } : {}),
    ...(appRedirectUrl ? { appRedirectUrl } : {}),
    ...(replayNonceStore ? { replayNonceStore } : {}),
  });
  const path = `${origin}/v1/auth/${host}`;
  const install = (shopInput = shop) => handler(new Request(`${path}/install?shop=${shopInput}`));
  const finish = (cookie?: string, extraParams = "", shopInput = shop) =>
    handler(
      new Request(`${path}/callback?state=initial&shop=${shopInput}&code=fake-code${extraParams}`, {
        headers: cookie ? { cookie } : {},
      }),
    );
  return {
    install,
    finish,
    handler,
    begin,
    callback,
    validateHmac,
    graphql,
    query,
    queryTenant,
    release,
    custody,
    tenant: parsed.value,
    tokenMode,
    pool,
  };
}

function cookieFor(response: Response): string {
  const line = response.headers.getSetCookie().find((value) => value.includes("reviews_oauth"));
  if (!line) throw new Error("missing session cookie");
  return line.split(";", 1)[0]!;
}

describe("post-install redirect", () => {
  const appRedirectUrl = "https://studio.example.test/apps/reviews";

  it("sends a Shopify install to the configured app URL with the session cookies cleared", async () => {
    const { install, finish, custody, tenant } = fixture({ appRedirectUrl });
    const result = await finish(`${cookieFor(await install())}; shopify_app_state=initial`);
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe(
      `${appRedirectUrl}?shop=${encodeURIComponent(shop)}&installed=1`,
    );
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(result.headers.getSetCookie()).toEqual([
      expect.stringContaining(
        "reviews_oauth_shopify=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0",
      ),
      clearState,
    ]);
    const body = await result.text();
    expect(body).toBe("");
    expect(result.headers.get("location")).not.toContain(accessToken);
    expect((await custody.get({ tenant, app: "reviews" }))?.accessToken.reveal()).toBe(accessToken);
  });

  it("forwards a valid App Bridge host and drops a malformed one", async () => {
    const host = "YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvbWVyY2hhbnQ";
    const valid = fixture({ appRedirectUrl });
    const forwarded = await valid.finish(
      `${cookieFor(await valid.install())}; shopify_app_state=initial`,
      `&host=${host}`,
    );
    expect(forwarded.headers.get("location")).toBe(
      `${appRedirectUrl}?shop=${encodeURIComponent(shop)}&host=${host}&installed=1`,
    );
    const invalid = fixture({ appRedirectUrl });
    const dropped = await invalid.finish(
      `${cookieFor(await invalid.install())}; shopify_app_state=initial`,
      `&host=${encodeURIComponent("bad host/<x>")}`,
    );
    expect(dropped.headers.get("location")).toBe(
      `${appRedirectUrl}?shop=${encodeURIComponent(shop)}&installed=1`,
    );
  });

  it("writes the storefront config metafield after the callback and stores its digest", async () => {
    const db = await createTestDb();
    try {
      const metafields: Record<string, unknown>[] = [];
      const storefrontFetch = vi.fn<typeof fetch>(async (input, init) => {
        const { query, variables } = JSON.parse(await new Request(input, init).text()) as {
          query: string;
          variables: { metafields: Record<string, unknown>[] };
        };
        if (query.includes("metafieldsSet")) metafields.push(...variables.metafields);
        return Response.json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } });
      });
      const { install, finish } = fixture({ appRedirectUrl, database: db.pool, storefrontFetch });
      const result = await finish(`${cookieFor(await install())}; shopify_app_state=initial`);
      expect(result.status).toBe(302);
      const { rows } = await db.pool.query<{ publicKey: string; digest: string | null }>(
        `select t.public_key as "publicKey", h.storefront_config_digest as digest
         from host_install h join tenant t on t.id = h.tenant_id where h.shop_domain = $1`,
        [shop],
      );
      expect(metafields).toEqual([
        {
          ownerId: "gid://shopify/Shop/123456789",
          namespace: "$app:archway_reviews",
          key: "storefront_config",
          type: "json",
          value: JSON.stringify({ publicKey: rows[0]?.publicKey, apiOrigin: appBaseUrl }),
        },
      ]);
      expect(rows[0]?.digest).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await db.drop();
    }
  });

  it("keeps the JSON response for Commerce installs", async () => {
    const { install, finish } = fixture({ host: "commerce", appRedirectUrl });
    const result = await finish(`${cookieFor(await install())}; shopify_app_state=initial`);
    expect(result.status).toBe(200);
    expect(result.headers.get("location")).toBeNull();
    expect(await result.json()).toMatchObject({ ok: true, host: "commerce", shop });
  });
});

describe("standalone host OAuth", () => {
  it("redirects with a browser-accepted __Host- session cookie and forwards all host cookies", async () => {
    const { install } = fixture();
    const response = await install();
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const location = new URL(response.headers.get("location")!);
    expect(location.searchParams.get("redirect_uri")).toBe(
      `${appBaseUrl}/v1/auth/shopify/callback`,
    );
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(
        /^__Host-reviews_oauth_shopify=[\w-]+\.[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=600$/,
      ),
      stateCookie,
      "host-extra=1; Path=/",
    ]);
  });

  it("scopes the HTTP loopback cookie to the host auth routes", async () => {
    const response = await fixture({ origin: "http://localhost:3000" }).install();
    expect(response.headers.getSetCookie()[0]).toMatch(
      /^reviews_oauth_shopify=.*; Path=\/v1\/auth\/shopify; HttpOnly; SameSite=Lax; Max-Age=600$/,
    );
  });

  it("rejects missing and altered session cookies before reading install state", async () => {
    const { install, finish, callback, queryTenant } = fixture();
    const cookie = cookieFor(await install());
    for (const invalid of [
      undefined,
      cookie.replace(/\.(.)/, (_, first) => `.${first === "A" ? "B" : "A"}`),
    ]) {
      const response = await finish(invalid);
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ error: "invalid_session" });
    }
    expect(callback).not.toHaveBeenCalled();
    expect(queryTenant).not.toHaveBeenCalled();
  });

  it("does not take a cookie with a U+00A0 before the name for its own", async () => {
    const { install, finish, callback } = fixture();
    const cookie = cookieFor(await install());
    // A sibling subdomain can set this: the name does not start with __Host-, so no rule stops it.
    const planted = await finish(`\u00A0${cookie}`);
    expect(planted.status).toBe(401);
    expect(await planted.json()).toEqual({ error: "invalid_session" });
    expect(callback).not.toHaveBeenCalled();
    // Sent beside the real cookie, it must not make the install fail.
    const [name] = cookie.split("=");
    expect((await finish(`\u00A0${name}=junk; ${cookie}`)).status).toBe(200);
  });

  it("verifies the host signature on the callback before any database read", async () => {
    const { install, finish, callback, validateHmac, queryTenant, query, pool } = fixture({
      priorState: "installed",
    });
    const cookie = cookieFor(await install());
    validateHmac.mockResolvedValueOnce(false);
    const forged = await finish(cookie);
    expect(forged.status).toBe(401);
    expect(await forged.json()).toEqual({ error: "invalid_callback" });
    validateHmac.mockRejectedValueOnce(new Error("Query does not contain an HMAC value."));
    const missing = await finish(cookie);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "invalid_callback" });
    expect(callback).not.toHaveBeenCalled();
    expect(queryTenant).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();

    const accepted = await finish(cookie);
    expect(accepted.status).toBe(200);
    expect(validateHmac).toHaveBeenCalledTimes(3);
    expect(validateHmac.mock.calls[2]?.[0]?.get("code")).toBe("fake-code");
    expect(queryTenant).toHaveBeenCalled();
  });

  it.each([
    { host: "shopify", priorState: undefined },
    { host: "shopify", priorState: "uninstalled" },
    { host: "commerce", priorState: "installed" },
  ] as const)(
    "stores a $host grant when prior state is $priorState",
    async ({ host, priorState }) => {
      const { install, finish, callback, query, custody, tenant, tokenMode } = fixture({
        host,
        ...(priorState ? { priorState } : {}),
      });
      const cookie = `${cookieFor(await install())}; shopify_app_state=initial`;
      const result = await finish(cookie);
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.headers.get("x-content-type-options")).toBe("nosniff");
      expect(result.headers.getSetCookie()).toEqual([
        expect.stringContaining(
          `reviews_oauth_${host}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`,
        ),
        clearState,
      ]);
      const responseBody = await result.text();
      expect(JSON.parse(responseBody)).toEqual({
        ok: true,
        host,
        shop,
        scopes: ["read_orders"],
        tokenMode,
        grantedAt: grantedAt.toISOString(),
      });
      expect(responseBody).not.toContain(accessToken);
      expect(responseBody).not.toContain(refreshToken);
      expect((await custody.get({ tenant, app: "reviews" }))?.accessToken.reveal()).toBe(
        accessToken,
      );

      const installWrite = query.mock.calls.find(([sql]) =>
        sql.includes("insert into host_install"),
      );
      expect(installWrite?.[0]).toContain("uninstalled_at = null");
      expect(query.mock.calls.map(([sql]) => sql)).toEqual(
        expect.arrayContaining([
          "begin",
          expect.stringContaining("set_config('app.workspace_id'"),
          "commit",
        ]),
      );
      expect(query.mock.calls.some(([sql]) => sql.includes("insert into publish_policy"))).toBe(
        !priorState,
      );
      const replay = await finish(cookie);
      expect(replay.status).toBe(401);
      expect(await replay.json()).toEqual({ error: "unknown_state" });
      expect(callback).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a pending install alive through 10,000 anonymous install requests", async () => {
    const { install, finish } = fixture();
    const victim = cookieFor(await install());
    for (let flood = 0; flood < 10_001; flood++) {
      expect((await install()).status).toBe(302);
    }
    expect((await finish(victim)).status).toBe(200);
  });

  it("completes the callback on a second instance that shares the keyring, once per instance", async () => {
    const first = fixture();
    const second = fixture();
    const cookie = cookieFor(await first.install());
    expect((await second.finish(cookie)).status).toBe(200);
    const replay = await second.finish(cookie);
    expect(replay.status).toBe(401);
    expect(await replay.json()).toEqual({ error: "unknown_state" });
    expect(second.callback).toHaveBeenCalledTimes(1);
  });

  it("completes the callback once across instances that share a Postgres replay store", async () => {
    const db = await createTestDb();
    const otherPool = new TestPool({ connectionString: db.pool.options.connectionString, max: 1 });
    try {
      const clock = { now: () => grantedAt };
      const first = fixture({ replayNonceStore: createPgReplayNonceStore(db.pool, clock) });
      const second = fixture({ replayNonceStore: createPgReplayNonceStore(otherPool, clock) });
      const cookie = cookieFor(await first.install());
      expect((await second.finish(cookie)).status).toBe(200);
      const replay = await first.finish(cookie);
      expect(replay.status).toBe(401);
      expect(await replay.json()).toEqual({ error: "unknown_state" });
      expect(first.callback).not.toHaveBeenCalled();
    } finally {
      await otherPool.end();
      await db.drop();
    }
  });

  it("answers 503 and exchanges no code when the replay store is down", async () => {
    const down = fixture({
      replayNonceStore: { claim: () => Promise.reject(new Error("database unavailable")) },
    });
    const response = await down.finish(cookieFor(await down.install()));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "nonce_store_unavailable" });
    expect(down.callback).not.toHaveBeenCalled();
  });

  it("accepts a cookie sealed under a retired key and refuses one whose key is gone", async () => {
    const masters = { old: Buffer.alloc(32, 2), next: Buffer.alloc(32, 3) };
    const before = fixture({ ring: derivedKeyring({ old: masters.old }, "old") });
    const rotated = fixture({ ring: derivedKeyring(masters, "next") });
    const dropped = fixture({ ring: derivedKeyring({ next: masters.next }, "next") });
    const cookie = cookieFor(await before.install());
    const refused = await dropped.finish(cookie);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: "invalid_session" });
    expect((await rotated.finish(cookie)).status).toBe(200);
  });

  it("refuses a sealed state that is forged, expired, or bound to another shop or state", async () => {
    let time = grantedAt.getTime();
    const { install, finish, handler, callback, queryTenant } = fixture({
      now: () => new Date(time),
    });
    const cookie = cookieFor(await install());
    const [name, sealed = ""] = cookie.split("=");
    const [payload = "", signature] = sealed.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims).toEqual({
      v: 1,
      host: "shopify",
      deployment: SHOPIFY_DEPLOYMENT,
      shop,
      state: "initial",
      exp: grantedAt.getTime() + 600_000,
      nonce: expect.stringMatching(/^[\w-]{43}$/),
      tokenMode: "expiring",
    });
    const forged = Buffer.from(
      JSON.stringify({ ...claims, shop: "other-shop.myshopify.com" }),
    ).toString("base64url");
    const other = "other-shop.myshopify.com";
    const cases = [
      [await finish(`${name}=${forged}.${signature}`, "", other), "invalid_session"],
      [await finish(cookie, "", other), "shop_mismatch"],
      [
        await handler(
          new Request(`${appBaseUrl}/v1/auth/shopify/callback?state=other&shop=${shop}&code=c`, {
            headers: { cookie },
          }),
        ),
        "unknown_state",
      ],
    ] as const;
    time += 600_000;
    for (const [response, error] of [...cases, [await finish(cookie), "state_expired"] as const]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error });
    }
    expect(callback).not.toHaveBeenCalled();
    expect(queryTenant).not.toHaveBeenCalled();
  });

  it("refuses a callback whose state was sealed by another Commerce deployment that shares the keyring", async () => {
    const first = fixture({ host: "commerce", commerceDeployment: "commerce-a.example.test" });
    const second = fixture({ host: "commerce", commerceDeployment: "commerce-b.example.test" });
    const cookie = cookieFor(await first.install());

    const refused = await second.finish(cookie);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: "deployment_mismatch" });
    expect(second.callback).not.toHaveBeenCalled();
    expect(second.queryTenant).not.toHaveBeenCalled();
    expect((await first.finish(cookie)).status).toBe(200);
  });

  it("fails the install instead of issuing a cookie the callback would reject as oversized", async () => {
    const fits = await fixture({ state: "s".repeat(2000) }).install();
    expect(fits.status).toBe(302);
    expect(cookieFor(fits)).toMatch(/=[\w-]{1,3000}\.[\w-]{43}$/);

    const oversized = await fixture({ state: "s".repeat(2200) }).install();
    expect(oversized.status).toBe(502);
    expect(await oversized.json()).toEqual({ error: "begin_failed" });
    expect(oversized.headers.getSetCookie().join()).not.toContain("reviews_oauth");
  });

  it("uses safe error codes for invalid shops and failures in the host adapter", async () => {
    const { install, begin, finish, callback } = fixture();
    const invalid = await install("invalid.example.test");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "invalid_shop" });

    begin.mockRejectedValueOnce(new Error("private upstream response"));
    const beginError = await install();
    expect(beginError.status).toBe(502);
    expect(beginError.headers.get("cache-control")).toBe("no-store");
    expect(await beginError.json()).toEqual({ error: "begin_failed" });
    expect(beginError.headers.getSetCookie()).toEqual([]);

    callback.mockRejectedValueOnce(new Error("private upstream response"));
    const callbackError = await finish(cookieFor(await install()));
    expect(callbackError.status).toBe(502);
    expect(callbackError.headers.get("cache-control")).toBe("no-store");
    expect(await callbackError.json()).toEqual({ error: "callback_failed" });
  });

  it("rolls back tenant changes when the install write fails", async () => {
    const { install, finish, query, release } = fixture();
    const implementation = query.getMockImplementation()!;
    query.mockImplementation(async (sql) => {
      if (sql.includes("insert into host_install")) throw new Error("private database failure");
      return implementation(sql);
    });
    const response = await finish(cookieFor(await install()));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "install_failed" });
    expect(query.mock.calls.map(([sql]) => sql)).toContain("rollback");
    expect(query.mock.calls.map(([sql]) => sql)).not.toContain("commit");
    expect(release).toHaveBeenCalled();
  });

  it("does not mount OAuth for an unconfigured host", async () => {
    const response = await fixture().handler(
      new Request(`${appBaseUrl}/v1/auth/commerce/install?shop=${shop}`),
    );
    expect(response.status).toBe(404);
  });

  it("rejects ambiguous callback query parameters without spending the state", async () => {
    const { install, finish, callback } = fixture();
    const cookie = cookieFor(await install());
    const ambiguous = await finish(cookie, "&code=another");
    expect(ambiguous.status).toBe(400);
    expect(await ambiguous.json()).toEqual({ error: "invalid_query" });
    expect(callback).not.toHaveBeenCalled();
    expect((await finish(cookie)).status).toBe(200);
  });

  it("refuses to replace the Commerce registration grant with a different shop", async () => {
    const { install, finish, custody, tenant, query } = fixture({ host: "commerce" });
    expect((await finish(cookieFor(await install()))).status).toBe(200);
    const grant = { tenant, app: "reviews" };
    const firstRecord = await custody.get(grant);
    const other = "different-shop.myshopify.com";
    const response = await finish(cookieFor(await install(other)), "", other);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "custody_failed" });
    expect((await custody.get(grant))?.grantId).toBe(firstRecord?.grantId);
    expect(
      query.mock.calls.filter(([sql]) => sql.includes("insert into host_install")),
    ).toHaveLength(1);
  });
  it("resets redaction timestamps on reinstall after completed redaction and refuses reinstall while redaction is in progress", async () => {
    const completed = fixture({ priorState: "uninstalled", redactionState: "completed" });
    const okRes = await completed.finish(cookieFor(await completed.install()));
    expect(okRes.status).toBe(200);
    const tenantUpdate = completed.query.mock.calls.find(([sql]) => sql.includes("update tenant"));
    expect(tenantUpdate?.[0]).toContain("redact_requested_at = null");
    expect(tenantUpdate?.[0]).toContain("redacted_at = null");
    expect(tenantUpdate?.[0]).toContain("uninstalled_at = null");

    const inProgress = fixture({ priorState: "uninstalled", redactionState: "in_progress" });
    const conflictRes = await inProgress.finish(cookieFor(await inProgress.install()));
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({ error: "redaction_in_progress" });
  });

  it("refuses a callback for a tenant under redaction before the code is exchanged", async () => {
    const { install, finish, callback, custody } = fixture({
      priorState: "uninstalled",
      redactionState: "in_progress",
    });
    const response = await finish(cookieFor(await install()));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "redaction_in_progress" });
    expect(callback).not.toHaveBeenCalled();
    expect(custody.size()).toBe(0);
  });

  it("deletes the grant it just stored when redaction starts between the check and the install write", async () => {
    const { install, finish, callback, custody, tenant, query } = fixture({
      priorState: "uninstalled",
    });
    const base = query.getMockImplementation();
    if (!base) throw new Error("missing query mock");
    query.mockImplementation(async (sql, params) =>
      sql.includes("from tenant where id = $1 for update")
        ? { rowCount: 1, rows: [{ redact_requested_at: grantedAt, redacted_at: null }] }
        : base(sql, params),
    );
    const response = await finish(cookieFor(await install()));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "redaction_in_progress" });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(await custody.get({ tenant, app: "reviews" })).toBeUndefined();
    expect(custody.size()).toBe(0);
  });

  it("binds Commerce OAuth installs to the verified commerceOrgId and rejects unconfigured or conflicting orgs", async () => {
    const unconfigured = fixture({ host: "commerce", orgId: null });
    expect((await unconfigured.install()).status).toBe(404);

    const fresh = fixture({ host: "commerce", orgId: commerceOrgId });
    const freshRes = await fresh.finish(cookieFor(await fresh.install()));
    expect(freshRes.status).toBe(200);
    const tenantInsert = fresh.query.mock.calls.find(([sql]) => sql.includes("insert into tenant"));
    expect(tenantInsert?.[1]?.[0]).toBe(commerceOrgId);

    const conflicting = fixture({
      host: "commerce",
      priorState: "installed",
      orgId: commerceOrgId,
    });
    const conflictRes = await conflicting.finish(cookieFor(await conflicting.install()));
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({ error: "org_shop_conflict" });
  });
});

it.each(["shopify", "commerce"] as const)(
  "composes a working %s route with the configured host SDK and guarded transport",
  async (host) => {
    const { pool, custody } = fixture({
      host,
      ...(host === "commerce" ? { orgId: commerceOrgId } : {}),
    });
    const prefix = host.toUpperCase();
    const clientSecret = "test-app-credential-for-mocked-host";
    const commerceOrigin = "https://commerce.example.test";
    const config = parseRuntimeConfig({
      DATABASE_URL: "postgresql://localhost/reviews",
      APP_BASE_URL: appBaseUrl,
      KEYRING_JSON: JSON.stringify({ primary: Buffer.alloc(32, 3).toString("base64") }),
      KEYRING_PRIMARY_KEY_ID: "primary",
      CHECKOUT_SIGNING_SECRET: "test-checkout-signing-key-only-unused",
      SENDER_HMAC_SECRET: "test-sender-signing-key-only-unused",
      [`${prefix}_CLIENT_ID`]: "test-client-id",
      [`${prefix}_CLIENT_SECRET`]: clientSecret,
      [`${prefix}_SCOPES`]: "read_orders",
      ...(host === "commerce"
        ? { COMMERCE_API_ORIGIN: commerceOrigin, COMMERCE_ORG_ID: commerceOrgId }
        : {}),
    });
    const app = createReviewsAppHandler(composeReviewsApp(pool, config, undefined, { custody }));
    const origin = host === "commerce" ? commerceOrigin : `https://${shop}`;
    const fetchHost = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const outgoing = new Request(input, init);
      const target = new URL(outgoing.url);
      expect(target.origin).toBe(origin);
      expect(outgoing.redirect).toBe("error");
      if (target.pathname === "/admin/oauth/access_token") {
        return Response.json({
          access_token: accessToken,
          scope: "read_orders",
          ...(host === "shopify"
            ? { expires_in: 3600, refresh_token: refreshToken, refresh_token_expires_in: 86400 }
            : {}),
        });
      }
      expect(target.pathname).toMatch(/^\/admin\/api\/[^/]+\/graphql\.json$/);
      return Response.json({
        data: {
          shop: { id: "gid://shopify/Shop/123456789", myshopifyDomain: shop },
          currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
        },
      });
    });
    vi.stubGlobal("fetch", fetchHost);
    try {
      const authUrl = `${appBaseUrl}/v1/auth/${host}`;
      const headers = {
        "user-agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      };
      const begin = await app(new Request(`${authUrl}/install?shop=${shop}`, { headers }));
      expect(begin.status).toBe(302);
      const location = new URL(begin.headers.get("location")!);
      expect(location.origin).toBe(origin);
      const state = location.searchParams.get("state");
      expect(state).toBeTruthy();
      const signedQuery = `code=test-code&shop=${shop}&state=${state}&timestamp=${Math.floor(Date.now() / 1000)}`;
      const hmac = createHmac("sha256", clientSecret).update(signedQuery).digest("hex");
      const cookie = begin.headers
        .getSetCookie()
        .map((line) => line.split(";", 1)[0])
        .join("; ");
      const callback = await app(
        new Request(`${authUrl}/callback?${signedQuery}&hmac=${hmac}`, {
          headers: { ...headers, cookie },
        }),
      );
      expect(await callback.json()).toMatchObject({
        ok: true,
        host,
        shop,
        scopes: ["read_orders"],
      });
      expect(callback.status).toBe(200);
      expect(fetchHost).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("refreshes expiring Shopify grants via custody CAS and shares the canonical OAuth grant key with webhooks", async () => {
  const { custody } = fixture({ host: "shopify" });
  const parsedShop = parseShopDomain(shop);
  const parsedKey = parseTenantKey({
    kind: "shop",
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    shopId: "123456789",
  });
  if (!parsedShop.ok || !parsedKey.ok) throw new Error("invalid fixture");
  const now = new Date("2026-12-17T12:00:00.000Z");
  await custody.put(
    { tenant: parsedKey.value, app: "reviews" },
    {
      mode: "expiring",
      shop: parsedShop.value,
      host: "shopify",
      deployment: SHOPIFY_DEPLOYMENT,
      accessToken: new Secret("expired-access-token"),
      refreshToken: new Secret("live-refresh-token"),
      expiresAt: new Date(now.getTime() - 60_000),
      refreshTokenExpiresAt: new Date(now.getTime() + 86_400_000),
      scopes: ["read_orders"],
      obtainedAt: new Date(now.getTime() - 3_600_000),
      grantId: "grant-1",
    },
  );

  const activeTenant = {
    id: tenantId,
    host: "shopify",
    uninstalled: false,
    redacting: false,
    lifecycleGeneration: "1",
  };
  const clientQuery = vi.fn(async (sql: string) => {
    // Webhook identity resolution still reads the deployment directly.
    if (sql.includes("from host_install")) {
      return {
        rowCount: 1,
        rows: [{ host: "shopify", shopDomain: shop, deployment: "123456789" }],
      };
    }
    if (sql.includes("join host_install")) {
      return {
        rowCount: 1,
        rows: [{ host: "shopify", connected: true, shopDomain: shop, deployment: "123456789" }],
      };
    }
    if (sql.includes("select exists")) return { rowCount: 1, rows: [{ wanted: true }] };
    if (sql.includes("from outbox")) {
      return {
        rowCount: 1,
        rows: [
          {
            id: "1",
            reviewId: "00000000-0000-4000-8000-000000000099",
            kind: "sync_rating",
            productId: "123",
            cause: "publish",
            payload: {},
            createdAt: now,
            doneAt: null,
          },
        ],
      };
    }
    if (sql.includes("from tenant_profile_revision")) return { rowCount: 0, rows: [] };
    if (/\bfrom tenant\b/.test(sql)) return { rowCount: 1, rows: [activeTenant] };
    if (sql.includes("from review")) return { rowCount: 0, rows: [] };
    return { rowCount: 1, rows: [{ count: "0", average: null, histogram: [0, 0, 0, 0, 0] }] };
  });
  const pool = Object.assign(new pg.Pool(), {
    query: vi.fn(async () => ({ rows: [activeTenant] })),
    connect: vi.fn(async () => ({ query: clientQuery, release: vi.fn() })),
  });
  const clientSecret = "test-app-credential-for-mocked-host";
  const config = parseRuntimeConfig({
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: appBaseUrl,
    KEYRING_JSON: JSON.stringify({ primary: Buffer.alloc(32, 3).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: "test-checkout-signing-key-only-unused",
    SENDER_HMAC_SECRET: "test-sender-signing-key-only-unused",
    SHOPIFY_CLIENT_ID: "test-client-id",
    SHOPIFY_CLIENT_SECRET: clientSecret,
    SHOPIFY_SCOPES: "read_orders",
  });
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === "/admin/oauth/access_token") {
      return Response.json({
        access_token: "rotated-fresh-access-token",
        scope: "read_orders",
        expires_in: 3600,
        refresh_token: "rotated-refresh-token",
        refresh_token_expires_in: 86400,
      });
    }
    expect(req.headers.get("x-shopify-access-token")).toBe("rotated-fresh-access-token");
    return Response.json({
      data: {
        metafieldsDelete: { deletedMetafields: [], userErrors: [] },
        metafieldsSet: { metafields: [], userErrors: [] },
        shop: { id: "gid://shopify/Shop/123456789", myshopifyDomain: shop },
        currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
      },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    const composed = composeReviewsApp(pool, config, { now: () => now }, { custody });
    const app = createReviewsAppHandler(composed);
    await composed.ratingSync!.drainOutbox(tenantId);
    const rotated = await custody.get({ tenant: parsedKey.value, app: "reviews" });
    expect(rotated?.accessToken.reveal()).toBe("rotated-fresh-access-token");
    expect(rotated?.grantId).toBe("grant-1");

    const wh = signedWebhook({
      secret: clientSecret,
      shopDomain: shop,
      topic: "app/uninstalled",
      webhookId: "wh-canonical-grant-check",
      triggeredAt: now,
      body: { id: 123456789, domain: shop, myshopify_domain: shop },
    });
    const graphqlCallsBefore = fetchMock.mock.calls.filter(([input]) =>
      new URL(new Request(input).url).pathname.endsWith("/graphql.json"),
    ).length;
    const whRes = await app(
      new Request(`${appBaseUrl}/v1/webhooks/shopify`, {
        method: "POST",
        headers: wh.headers,
        body: wh.body,
      }),
    );
    expect(whRes.status).toBe(200);
    const graphqlCallsAfter = fetchMock.mock.calls.filter(([input]) =>
      new URL(new Request(input).url).pathname.endsWith("/graphql.json"),
    ).length;
    expect(graphqlCallsAfter).toBeGreaterThan(graphqlCallsBefore);
    // The host reports a live installation, so the late uninstall must preserve this grant.
    const afterWebhook = await custody.get({ tenant: parsedKey.value, app: "reviews" });
    expect(afterWebhook?.grantId).toBe(rotated?.grantId);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  { reason: "invalid domain", host: "shopify", connected: true, shopDomain: "invalid.example/x" },
  { reason: "disconnected", host: "shopify", connected: false, shopDomain: shop },
  { reason: "different host", host: "commerce", connected: true, shopDomain: shop },
])(
  "refuses a stored Shopify install with $reason before refresh or Admin access",
  async ({ host, connected, shopDomain }) => {
    const { custody } = fixture({ host: "shopify" });
    const parsedShop = parseShopDomain(shop);
    const parsedKey = parseTenantKey({
      kind: "shop",
      host: "shopify",
      deployment: SHOPIFY_DEPLOYMENT,
      shopId: "123456789",
    });
    if (!parsedShop.ok || !parsedKey.ok) throw new Error("invalid fixture");
    const now = new Date("2026-12-17T12:00:00.000Z");
    const grant = { tenant: parsedKey.value, app: "reviews" } as const;
    await custody.put(grant, {
      mode: "expiring",
      shop: parsedShop.value,
      host: "shopify",
      deployment: SHOPIFY_DEPLOYMENT,
      accessToken: new Secret("expired-access-token"),
      refreshToken: new Secret("live-refresh-token"),
      expiresAt: new Date(now.getTime() - 60_000),
      refreshTokenExpiresAt: new Date(now.getTime() + 86_400_000),
      scopes: ["read_orders"],
      obtainedAt: new Date(now.getTime() - 3_600_000),
      grantId: "grant-1",
    });
    const activeTenant = {
      id: tenantId,
      host: "shopify",
      uninstalled: false,
      redacting: false,
      lifecycleGeneration: "1",
    };
    const clientQuery = vi.fn(async (sql: string) => {
      if (sql.includes("join host_install")) {
        return { rowCount: 1, rows: [{ host, connected, shopDomain, deployment: "123456789" }] };
      }
      if (sql.includes("select exists")) return { rowCount: 1, rows: [{ wanted: true }] };
      if (sql.includes("from outbox")) {
        return {
          rowCount: 1,
          rows: [
            {
              id: "1",
              reviewId: "00000000-0000-4000-8000-000000000099",
              kind: "sync_rating",
              productId: "prod-1",
              cause: "publish",
              payload: {},
              createdAt: now,
              doneAt: null,
            },
          ],
        };
      }
      if (/\bfrom tenant\b/.test(sql)) return { rowCount: 1, rows: [activeTenant] };
      return { rowCount: 0, rows: [] };
    });
    const pool = Object.assign(new pg.Pool(), {
      query: vi.fn(async () => ({ rows: [activeTenant] })),
      connect: vi.fn(async () => ({ query: clientQuery, release: vi.fn() })),
    });
    const config = parseRuntimeConfig({
      DATABASE_URL: "postgresql://localhost/reviews",
      APP_BASE_URL: appBaseUrl,
      KEYRING_JSON: JSON.stringify({ primary: Buffer.alloc(32, 3).toString("base64") }),
      KEYRING_PRIMARY_KEY_ID: "primary",
      CHECKOUT_SIGNING_SECRET: "test-checkout-signing-key-only-unused",
      SENDER_HMAC_SECRET: "test-sender-signing-key-only-unused",
      SHOPIFY_CLIENT_ID: "test-client-id",
      SHOPIFY_CLIENT_SECRET: "test-app-credential-for-mocked-host",
      SHOPIFY_SCOPES: "read_orders",
    });
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const composed = composeReviewsApp(pool, config, { now: () => now }, { custody });
      const ratingSync = composed.ratingSync;
      if (!ratingSync) throw new Error("rating sync not composed");
      await expect(ratingSync.drainOutbox(tenantId)).rejects.toThrow("No host session for tenant");
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await custody.get(grant))?.accessToken.reveal()).toBe("expired-access-token");
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
