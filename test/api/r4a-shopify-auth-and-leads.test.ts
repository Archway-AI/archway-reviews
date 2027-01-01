import { parseTenantKey, SHOPIFY_DEPLOYMENT } from "@archwayai/host-kit";
import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { SHOPIFY_REQUIRED_SCOPES } from "../../src/service/setup-status.ts";
import { createPostgresTokenCustody } from "../../src/store/token-custody.ts";
import { createWorld, lead, reviewInput, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const CLIENT_ID = "r4a-client-id";
const CLIENT_SECRET = "r4a-client-secret-0123456789abcdef";
const SCOPES = "read_orders,read_customers,read_fulfillments,write_products,write_discounts";
const HOUR_S = 3600;

interface FakeShop {
  readonly shopId: string;
  /** `null`: the shop answers `staffMembers` with ACCESS_DENIED (no `read_users`). */
  owner: string | null;
  /** `legacy` ignores `expiring: 1` and hands out a non-expiring token. */
  tokenMode: "expiring" | "legacy";
  /** Each queued status answers one token exchange before the real answer. */
  exchangeFailures: number[];
  /** What the merchant granted, comma-separated. Default: every scope the app asks for. */
  scopes?: string;
}

/** An in-process Shopify: OAuth token exchange and refresh, and the Admin GraphQL the app reads. */
function createFakeShopify() {
  const shops = new Map<string, FakeShop>();
  const live = new Map<string, string>();
  const refreshTokens = new Map<string, string>();
  const exchanges: { shop: string; body: Record<string, unknown> }[] = [];
  const refreshes: string[] = [];
  const graphql: { shop: string; token: string | null; query: string }[] = [];
  let issued = 0;

  function issue(shop: string, expiring: boolean) {
    issued += 1;
    const accessToken = `shpat_${issued}_${randomBytes(8).toString("hex")}`;
    live.set(accessToken, shop);
    const scope = shops.get(shop)?.scopes ?? SCOPES;
    if (!expiring) return { access_token: accessToken, scope };
    const refreshToken = `shprt_${issued}_${randomBytes(8).toString("hex")}`;
    refreshTokens.set(refreshToken, shop);
    return {
      access_token: accessToken,
      scope,
      expires_in: HOUR_S,
      refresh_token: refreshToken,
      refresh_token_expires_in: 30 * 24 * HOUR_S,
    };
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const shop = url.hostname;
    const known = shops.get(shop);
    const text = await request.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = Object.fromEntries(new URLSearchParams(text));
    }
    if (url.pathname === "/admin/oauth/access_token") {
      if (body.grant_type === "refresh_token") {
        const owner = refreshTokens.get(String(body.refresh_token));
        if (!owner) return Response.json({ error: "invalid_grant" }, { status: 400 });
        refreshTokens.delete(String(body.refresh_token));
        refreshes.push(shop);
        return Response.json(issue(shop, true));
      }
      exchanges.push({ shop, body });
      const failure = known?.exchangeFailures.shift();
      if (failure) return Response.json({ error: "failed" }, { status: failure });
      if (!known || body.client_id !== CLIENT_ID || body.client_secret !== CLIENT_SECRET)
        return Response.json({ error: "invalid_request" }, { status: 400 });
      return Response.json(issue(shop, known.tokenMode === "expiring" && body.expiring === 1));
    }
    if (/^\/admin\/api\/[^/]+\/graphql\.json$/.test(url.pathname)) {
      const token = request.headers.get("x-shopify-access-token");
      graphql.push({ shop, token, query: String(body.query) });
      if (!known || !token || live.get(token) !== shop)
        return Response.json({ errors: "Invalid API key or access token" }, { status: 401 });
      const query = String(body.query);
      if (query.includes("staffMembers")) {
        return known.owner === null
          ? Response.json({
              errors: [{ message: "Access denied", extensions: { code: "ACCESS_DENIED" } }],
            })
          : Response.json({
              data: {
                staffMembers: {
                  nodes: [{ id: `gid://shopify/StaffMember/${known.owner}`, isShopOwner: true }],
                },
              },
            });
      }
      if (query.includes("shop { id }"))
        return Response.json({ data: { shop: { id: `gid://shopify/Shop/${known.shopId}` } } });
      if (query.includes("metafieldsSet"))
        return Response.json({ data: { metafieldsSet: { metafields: [], userErrors: [] } } });
      if (query.includes("accessScopes"))
        return Response.json({
          data: { currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] } },
        });
      if (query.includes("ReviewsBackfillOrders"))
        return Response.json({
          data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
        });
      return Response.json({ data: {} });
    }
    return new Response(null, { status: 404 });
  };

  return { shops, exchanges, refreshes, graphql, fetchImpl };
}

describe("R4-A Shopify auth: expiring offline tokens, honest setup state, store leads", () => {
  let world: World;
  let fake: ReturnType<typeof createFakeShopify>;
  const env = {
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: APP,
    KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: randomSecret(),
    SENDER_HMAC_SECRET: randomSecret(),
    SHOPIFY_CLIENT_ID: CLIENT_ID,
    SHOPIFY_CLIENT_SECRET: CLIENT_SECRET,
    SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
  };
  const config = parseRuntimeConfig(env);
  let shopCounter = 0;

  beforeAll(async () => {
    world = await createWorld();
    fake = createFakeShopify();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    await world.close();
  });

  function newShop(options: Partial<FakeShop> = {}) {
    shopCounter += 1;
    const shop = `r4a-store-${shopCounter}.myshopify.com`;
    const shopId = String(880_000 + shopCounter);
    fake.shops.set(shop, {
      shopId,
      owner: null,
      tokenMode: "expiring",
      exchangeFailures: [],
      ...options,
    });
    return { shop, shopId };
  }

  /** One process: a fresh composition is what a restart gives. */
  function boot(extraEnv: Record<string, string> = {}) {
    vi.stubGlobal("fetch", fake.fetchImpl);
    const runtime = Object.keys(extraEnv).length
      ? parseRuntimeConfig({ ...env, ...extraEnv })
      : config;
    const deps = composeReviewsApp(world.pool, runtime, world.clock, {
      shopifyTokenExchangeFetch: fake.fetchImpl,
    });
    return createReviewsAppHandler(deps);
  }

  const bearer = (shop: string, sub: string) => {
    const nowSec = Math.floor(world.clock.now().getTime() / 1000);
    return `Bearer ${signShopifySessionToken(
      {
        iss: `https://${shop}/admin`,
        dest: `https://${shop}`,
        aud: CLIENT_ID,
        sub,
        iat: nowSec,
        nbf: nowSec,
        exp: nowSec + 60,
      },
      CLIENT_SECRET,
    )}`;
  };

  const call = (
    app: (request: Request) => Promise<Response>,
    shop: string,
    sub: string,
    path: string,
    body?: unknown,
  ) =>
    app(
      new Request(`${APP}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: bearer(shop, sub),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  const setup = async (app: (request: Request) => Promise<Response>, shop: string, sub: string) => {
    const res = await call(app, shop, sub, "/v1/admin/setup");
    expect(res.status).toBe(200);
    return (await res.json()) as {
      tenantId: string;
      actorRole: string;
      migrationMode: boolean;
      metafieldSync: { enabled: boolean };
      host: {
        installed: boolean;
        authorized: boolean;
        connected: boolean;
        scopesGranted: string[];
        missingScopes: string[];
        capabilityScopes: { orders: boolean; metafields: boolean; discounts: boolean };
        tokenExchangeError: string | null;
      };
    };
  };

  const custody = () =>
    createPostgresTokenCustody({ pool: world.pool, keyring: config.keyring, clock: world.clock });
  const grantFor = (shopId: string) => {
    const key = parseTenantKey({
      kind: "shop",
      host: "shopify",
      deployment: SHOPIFY_DEPLOYMENT,
      shopId,
    });
    if (!key.ok) throw new Error(key.error);
    return { tenant: key.value, app: "reviews" };
  };

  it("exchanges for an expiring token, refreshes it after expiry, and calls Shopify after a restart", async () => {
    const { shop, shopId } = newShop({ owner: "1001" });
    const status = await setup(boot(), shop, "1001");
    expect(fake.exchanges.filter((e) => e.shop === shop).map((e) => e.body.expiring)).toEqual([1]);
    expect(status.host).toEqual({
      kind: "shopify",
      shopDomain: shop,
      storefrontBaseUrl: null,
      deployment: shopId,
      installed: true,
      authorized: true,
      scopesGranted: SCOPES.split(","),
      missingScopes: [],
      capabilityScopes: { orders: true, metafields: true, discounts: true },
      tokenExchangeError: null,
      connected: true,
    });
    expect(status.actorRole).toBe("lead");
    expect(status.migrationMode).toBe(true);
    expect(status.metafieldSync.enabled).toBe(false);
    const first = await custody().get(grantFor(shopId));
    expect(first).toMatchObject({ mode: "expiring", shop });

    // The access token lapses; a new process reads the grant back from Postgres and refreshes.
    world.clock.advance(2 * HOUR_S * 1000);
    const restarted = boot();
    const backfill = await call(restarted, shop, "1001", "/v1/admin/orders/backfill", {
      mode: "evidence_only",
    });
    expect(backfill.status).toBe(200);
    expect(await backfill.json()).toMatchObject({ ordersScanned: 0, truncatedOrders: 0 });
    expect(fake.refreshes).toEqual([shop]);
    expect(fake.exchanges.filter((e) => e.shop === shop)).toHaveLength(1);
    const refreshed = await custody().get(grantFor(shopId));
    expect(refreshed?.mode).toBe("expiring");
    expect(refreshed?.accessToken.reveal()).not.toBe(first?.accessToken.reveal());
    const ordersCall = fake.graphql.findLast(
      (entry) => entry.shop === shop && entry.query.includes("ReviewsBackfillOrders"),
    );
    expect(ordersCall?.token).toBe(refreshed?.accessToken.reveal());
  });

  it("upgrades a legacy non-expiring grant on the next session and keeps it through a Shopify outage", async () => {
    const { shop, shopId } = newShop({ tokenMode: "legacy" });
    const before = boot();
    expect((await setup(before, shop, "7001")).host.authorized).toBe(true);
    const legacy = await custody().get(grantFor(shopId));
    expect(legacy?.mode).toBe("non-expiring");
    // Shopify answered non-expiring, so that process does not ask again for a day.
    await setup(before, shop, "7001");
    expect(fake.exchanges.filter((e) => e.shop === shop)).toHaveLength(1);

    // The release that asks for expiring tokens starts with the legacy grant in custody.
    const app = boot();
    const record = fake.shops.get(shop)!;
    record.tokenMode = "expiring";
    record.exchangeFailures.push(503);
    const during = await setup(app, shop, "7001");
    expect(fake.exchanges.filter((e) => e.shop === shop)).toHaveLength(2);
    expect(during.host).toMatchObject({
      authorized: true,
      connected: true,
      tokenExchangeError: null,
    });
    const kept = await custody().get(grantFor(shopId));
    expect(kept?.mode).toBe("non-expiring");
    expect(kept?.accessToken.reveal()).toBe(legacy?.accessToken.reveal());

    world.clock.advance(31_000);
    const after = await setup(app, shop, "7001");
    expect(after.host).toMatchObject({ authorized: true, tokenExchangeError: null });
    expect(fake.exchanges.filter((e) => e.shop === shop)).toHaveLength(3);
    expect((await custody().get(grantFor(shopId)))?.mode).toBe("expiring");

    // An expiring grant is left alone: no further exchange.
    await setup(app, shop, "7001");
    expect(fake.exchanges.filter((e) => e.shop === shop)).toHaveLength(3);
  });

  it("reports a refused exchange as not connected and reconnects on request", async () => {
    const { shop } = newShop({ exchangeFailures: [401] });
    const app = boot();
    const refused = await setup(app, shop, "8001");
    expect(refused.host).toMatchObject({
      installed: true,
      authorized: false,
      connected: false,
      tokenExchangeError: "exchange_refused",
    });

    fake.shops.get(shop)!.exchangeFailures.push(503);
    const outage = await call(app, shop, "8001", "/v1/admin/setup/reconnect", {});
    expect(outage.status).toBe(502);
    expect(await outage.json()).toMatchObject({
      error: "exchange_unavailable",
      setup: { host: { connected: false, tokenExchangeError: "exchange_unavailable" } },
    });

    // No wait for the 30-second retry window: reconnect runs the exchange now.
    const res = await call(app, shop, "8001", "/v1/admin/setup/reconnect", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      setup: { host: { authorized: true, connected: true, tokenExchangeError: null } },
    });
  });

  it("makes the installing owner a lead, keeps other staff moderators, and lets a lead add leads", async () => {
    const { shop } = newShop({ owner: null });
    const app = boot();
    const owner = await setup(app, shop, "2001");
    expect(owner.actorRole).toBe("lead");
    const staff = await setup(app, shop, "2002");
    expect(staff.actorRole).toBe("moderator");

    const leadRoutes: [string, unknown][] = [
      ["/v1/admin/imports/preview", {}],
      ["/v1/admin/imports", {}],
      ["/v1/admin/imports/opt-outs", {}],
      ["/v1/admin/imports/pictures", {}],
      ["/v1/admin/orders/backfill", { mode: "evidence_only" }],
      ["/v1/admin/setup/leads", { add: ["2002"] }],
      ["/v1/admin/setup/activate-cutover", { confirmIncumbentDisabled: true }],
    ];
    for (const [path, body] of leadRoutes) {
      const denied = await call(app, shop, "2002", path, body);
      expect([path, denied.status]).toEqual([path, 403]);
      const allowed = await call(app, shop, "2001", path, path.includes("leads") ? {} : body);
      expect([path, [401, 403].includes(allowed.status)]).toEqual([path, false]);
    }
    const backfill = await call(app, shop, "2001", "/v1/admin/orders/backfill", {
      mode: "evidence_only",
    });
    expect(backfill.status).toBe(200);

    const promoted = await call(app, shop, "2001", "/v1/admin/setup/leads", {
      add: ["gid://shopify/User/2002"],
    });
    expect(promoted.status).toBe(200);
    expect(await promoted.json()).toEqual({ ok: true, leadUserIds: ["2001", "2002"] });
    expect((await setup(app, shop, "2002")).actorRole).toBe("lead");

    const last = await call(app, shop, "2001", "/v1/admin/setup/leads", {
      remove: ["2001", "2002"],
    });
    expect(last.status).toBe(400);
    // A later staff member on an install that already has a lead stays a moderator.
    expect((await setup(app, shop, "2003")).actorRole).toBe("moderator");
  });

  it("records the owner Shopify names instead of the installing staff member", async () => {
    const { shop } = newShop({ owner: "5005" });
    const app = boot();
    expect((await setup(app, shop, "6006")).actorRole).toBe("moderator");
    expect((await setup(app, shop, "5005")).actorRole).toBe("lead");
  });

  it("elevates staff named in SHOPIFY_LEAD_USER_IDS", async () => {
    const { shop } = newShop({ owner: "9001" });
    const app = boot({ SHOPIFY_LEAD_USER_IDS: "gid://shopify/User/9100, 9200" });
    expect((await setup(app, shop, "9100")).actorRole).toBe("lead");
    expect((await setup(app, shop, "9200")).actorRole).toBe("lead");
    expect((await setup(app, shop, "9300")).actorRole).toBe("moderator");
    expect(() => parseRuntimeConfig({ ...env, SHOPIFY_LEAD_USER_IDS: "not-a-user" })).toThrow(
      /SHOPIFY_LEAD_USER_IDS/,
    );
  });

  it("activates cutover only with the incumbent confirmation, then queues every published rating", async () => {
    const { shop } = newShop({ owner: "4001" });
    const app = boot();
    const { tenantId, migrationMode } = await setup(app, shop, "4001");
    expect(migrationMode).toBe(true);
    for (const productId of ["p-1", "p-2"]) {
      const { reviewId } = await world.core.submitReview(
        tenantId,
        reviewInput({ subject: { kind: "product", productId } }),
      );
      await world.decide(tenantId, reviewId, { action: "publish" }, lead, `publish-${productId}`);
    }
    const ratingJobs = async () =>
      (await world.core.outbox(tenantId, { open: true })).filter((j) => j.kind === "sync_rating")
        .length;
    expect(await ratingJobs()).toBe(0);

    const refused = await call(app, shop, "4001", "/v1/admin/setup/activate-cutover", {});
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "incumbent_confirmation_required" });

    const res = await call(app, shop, "4001", "/v1/admin/setup/activate-cutover", {
      confirmIncumbentDisabled: true,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      metafieldSyncEnabled: true,
      requestsEnabled: false,
      productsQueued: 2,
    });
    expect(await ratingJobs()).toBe(2);
    const after = await setup(app, shop, "4001");
    expect(after.migrationMode).toBe(false);
    expect(after.metafieldSync.enabled).toBe(true);
  });

  it("makes the verified reconnecting user the lead after a failed first exchange, and keeps it across a restart", async () => {
    // No `read_users`, so Shopify names no owner.
    const { shop } = newShop({ owner: null, exchangeFailures: [401] });
    const app = boot();
    const failed = await setup(app, shop, "3001");
    expect(failed).toMatchObject({
      actorRole: "moderator",
      host: { authorized: false, tokenExchangeError: "exchange_refused" },
    });

    const res = await call(app, shop, "3001", "/v1/admin/setup/reconnect", {});
    expect(res.status).toBe(200);

    const restarted = boot();
    expect((await setup(restarted, shop, "3001")).actorRole).toBe("lead");
    const cutover = await call(restarted, shop, "3001", "/v1/admin/setup/activate-cutover", {
      confirmIncumbentDisabled: true,
    });
    expect(cutover.status).toBe(200);
    expect((await setup(restarted, shop, "3002")).actorRole).toBe("moderator");
  });

  it("gives an authorized install that recorded no lead one on reconnect", async () => {
    const { shop } = newShop({ owner: null });
    const app = boot();
    const { tenantId } = await setup(app, shop, "3051");
    // An exchange from before leads were stored with the grant: authorized, no lead.
    await world.pool.query(
      `update host_install set lead_user_ids = '{}' where tenant_id = $1 and host = 'shopify'`,
      [tenantId],
    );
    expect((await setup(app, shop, "3052")).actorRole).toBe("moderator");

    expect((await call(app, shop, "3052", "/v1/admin/setup/reconnect", {})).status).toBe(200);
    expect((await setup(app, shop, "3052")).actorRole).toBe("lead");
    expect((await setup(app, shop, "3051")).actorRole).toBe("moderator");
  });

  it("adds no lead when another user reconnects an install that has one", async () => {
    const { shop } = newShop({ owner: null });
    const app = boot();
    expect((await setup(app, shop, "3101")).actorRole).toBe("lead");
    // The merchant later grants `read_users`, so Shopify now names an owner.
    fake.shops.get(shop)!.owner = "3150";

    expect((await call(app, shop, "3102", "/v1/admin/setup/reconnect", {})).status).toBe(200);
    expect((await setup(app, shop, "3102")).actorRole).toBe("moderator");
    expect((await setup(app, shop, "3150")).actorRole).toBe("moderator");
    expect((await setup(app, shop, "3101")).actorRole).toBe("lead");
  });

  it("reports each missing scope and authorizes only a grant with the core scopes", async () => {
    const partial = newShop({ scopes: "read_orders,read_customers,write_products" });
    expect((await setup(boot(), partial.shop, "3201")).host).toMatchObject({
      authorized: true,
      connected: true,
      missingScopes: ["read_fulfillments", "write_discounts"],
      capabilityScopes: { orders: false, metafields: true, discounts: false },
    });

    const noOrders = newShop({ scopes: "write_products,write_discounts" });
    expect((await setup(boot(), noOrders.shop, "3202")).host).toMatchObject({
      authorized: false,
      connected: false,
      tokenExchangeError: null,
      missingScopes: ["read_orders", "read_customers", "read_fulfillments"],
      capabilityScopes: { orders: false, metafields: true, discounts: true },
    });

    // Shopify's `write_orders` includes `read_orders`.
    const writes = newShop({
      scopes: "write_orders,read_customers,read_fulfillments,write_products,write_discounts",
    });
    expect((await setup(boot(), writes.shop, "3203")).host).toMatchObject({
      authorized: true,
      missingScopes: [],
    });
  });

  it("asks Shopify for exactly the scopes shopify.app.toml declares", () => {
    const toml = readFileSync(new URL("../../shopify.app.toml", import.meta.url), "utf8");
    const declared = /\[access_scopes\][^[]*?\nscopes = "([^"]*)"/.exec(toml)?.[1];
    expect(declared?.split(",").toSorted()).toEqual(SHOPIFY_REQUIRED_SCOPES.toSorted());
    expect(config.shopify?.scopes.toSorted()).toEqual(SHOPIFY_REQUIRED_SCOPES.toSorted());
  });
});
