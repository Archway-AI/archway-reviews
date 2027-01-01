import {
  createFetchRouter,
  parseTenantKey,
  Secret,
  SHOPIFY_DEPLOYMENT,
  shopifyHost,
} from "@archwayai/host-kit";
import {
  customersDataRequestPayload,
  randomSecret,
  signedWebhook,
} from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import {
  createManagedShopifyProvisioner,
  createStorefrontConfigSync,
  ensureManagedShopifyTenant,
} from "../../src/api/host-oauth.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createHostWebhookBridge, type CustomerDataExport } from "../../src/service/host-bridge.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import {
  exchangeShopifySessionToken,
  syncShopStorefrontConfigMetafield,
} from "../../src/service/shopify-token-exchange.ts";
import { createPostgresTokenCustody } from "../../src/store/token-custody.ts";
import { webhookLedgers } from "../support/webhook-ledgers.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";
const CLIENT_ID = "shopify-client-id";
const CLIENT_SECRET = "shopify-client-secret-0123456789abcdef";
const SCOPES = "read_orders,read_customers,write_products";

interface MockShop {
  readonly shopId: string;
  readonly accessToken: string;
}

/** A local HTTP stand-in for Shopify's OAuth token endpoint and Admin GraphQL API. */
function createMockShopify() {
  const shops = new Map<string, MockShop>();
  const exchanges: { shop: string; body: Record<string, unknown> }[] = [];
  const graphql: { shop: string; query: string; variables: Record<string, unknown> }[] = [];
  const metafields: { shop: string; input: Record<string, unknown> }[] = [];
  const failures = { exchange: 0, metafield: 0 };
  const server: Server = createServer((req, res) => {
    void handle(req).then(
      ({ status, body }) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      },
      () => {
        res.writeHead(500);
        res.end();
      },
    );
  });

  async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  }

  async function handle(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const shop = String(req.headers["x-test-shop"] ?? req.headers.host ?? "");
    const known = shops.get(shop);
    const body = await readJson(req);
    if (req.method === "POST" && req.url === "/admin/oauth/access_token") {
      exchanges.push({ shop, body });
      if (failures.exchange > 0) {
        failures.exchange -= 1;
        return { status: 503, body: {} };
      }
      if (
        !known ||
        body.client_id !== CLIENT_ID ||
        body.client_secret !== CLIENT_SECRET ||
        body.grant_type !== "urn:ietf:params:oauth:grant-type:token-exchange" ||
        body.subject_token_type !== "urn:ietf:params:oauth:token-type:id-token" ||
        body.requested_token_type !== "urn:shopify:params:oauth:token-type:offline-access-token" ||
        typeof body.subject_token !== "string"
      )
        return { status: 400, body: { error: "invalid_request" } };
      return { status: 200, body: { access_token: known.accessToken, scope: SCOPES } };
    }
    if (req.method === "POST" && req.url === "/admin/api/2026-10/graphql.json") {
      if (!known || req.headers["x-shopify-access-token"] !== known.accessToken)
        return { status: 401, body: { errors: "Invalid API key or access token" } };
      const query = String(body.query);
      const variables = (body.variables ?? {}) as Record<string, unknown>;
      graphql.push({ shop, query, variables });
      if (query.includes("metafieldsSet")) {
        if (failures.metafield > 0) {
          failures.metafield -= 1;
          return { status: 503, body: {} };
        }
        const [input] = variables.metafields as Record<string, unknown>[];
        metafields.push({ shop, input: input! });
        return {
          status: 200,
          body: { data: { metafieldsSet: { metafields: [input], userErrors: [] } } },
        };
      }
      if (query.includes("shop { id }")) {
        return {
          status: 200,
          body: { data: { shop: { id: `gid://shopify/Shop/${known.shopId}` } } },
        };
      }
      if (query.includes("order(id:")) {
        return { status: 200, body: { data: { order: { id: variables.id } } } };
      }
    }
    return { status: 404, body: {} };
  }

  return {
    shops,
    exchanges,
    graphql,
    metafields,
    failures,
    origin: "",
    async start() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      this.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
    /** Sends `https://<shop>.myshopify.com/...` to this server, naming the shop in a header. */
    route(realFetch: typeof fetch): typeof fetch {
      return async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (!url.hostname.endsWith(".myshopify.com")) return realFetch(request);
        const headers = new Headers(request.headers);
        headers.set("x-test-shop", url.hostname);
        return realFetch(`${this.origin}${url.pathname}${url.search}`, {
          method: request.method,
          headers,
          body: request.method === "GET" ? null : await request.text(),
          redirect: "error",
        });
      };
    },
  };
}

describe("Shopify Managed Install: token exchange end to end", () => {
  let world: World;
  const mock = createMockShopify();
  const realFetch = globalThis.fetch;
  const config = parseRuntimeConfig({
    DATABASE_URL: "postgresql://localhost/reviews",
    APP_BASE_URL: APP,
    KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "primary",
    CHECKOUT_SIGNING_SECRET: randomSecret(),
    SENDER_HMAC_SECRET: randomSecret(),
    SHOPIFY_CLIENT_ID: CLIENT_ID,
    SHOPIFY_CLIENT_SECRET: CLIENT_SECRET,
    SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
  });

  beforeAll(async () => {
    world = await createWorld();
    await mock.start();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await mock.stop();
    await world.close();
  });

  const sessionToken = (shop: string, sub = "4242") => {
    const nowSec = Math.floor(world.clock.now().getTime() / 1000);
    return signShopifySessionToken(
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
    );
  };

  function harness(options: { retryAfterMs?: number } = {}) {
    const logs: string[] = [];
    const custody = createPostgresTokenCustody({
      pool: world.pool,
      keyring: config.keyring,
      clock: world.clock,
    });
    const resolveTenant = createManagedShopifyProvisioner({
      pool: world.pool,
      clock: world.clock,
      custody,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetchImpl: mock.route(realFetch),
      syncStorefrontConfig: createStorefrontConfigSync({
        pool: world.pool,
        clock: world.clock,
        custody,
        apiOrigin: APP,
        fetchImpl: mock.route(realFetch),
        log: (line) => logs.push(line),
      }),
      log: (line) => logs.push(line),
      ...options,
    });
    const authenticate = createAdminAuthenticator({
      clock: world.clock,
      shopifyAdmin: {
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        resolveTenant,
        role: "lead",
      },
    });
    const signIn = (shop: string) =>
      authenticate.detailed(
        new Request(`${APP}/v1/admin/setup`, {
          headers: { authorization: `Bearer ${sessionToken(shop)}` },
        }),
      );
    return { custody, logs, signIn };
  }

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

  it("signs in, stores the offline token under the numeric shop id, writes the metafield, and takes orders and data requests", async () => {
    const shop = "fieldwork-exchange.myshopify.com";
    const shopId = "77001234";
    mock.shops.set(shop, { shopId, accessToken: `shpat_${randomBytes(16).toString("hex")}` });
    const { custody, logs, signIn } = harness();
    vi.spyOn(globalThis, "fetch").mockImplementation(mock.route(realFetch));

    const results = await Promise.all([signIn(shop), signIn(shop), signIn(shop)]);
    const tenantIds = results.map((result) => (result.ok ? result.context.tenantId : null));
    const tenantId = tenantIds[0]!;
    expect(tenantId).toBeTruthy();
    expect(tenantIds).toEqual([tenantId, tenantId, tenantId]);
    expect(results[0]).toEqual({
      ok: true,
      context: { tenantId, actor: { kind: "person", id: "shopify:4242", role: "lead" } },
    });
    expect(mock.exchanges.filter((entry) => entry.shop === shop)).toHaveLength(1);

    const install = await world.pool.query(
      "select deployment, scopes, install_state from host_install where tenant_id = $1",
      [tenantId],
    );
    expect(install.rows).toEqual([
      {
        deployment: shopId,
        scopes: ["read_orders", "read_customers", "write_products"],
        install_state: "installed",
      },
    ]);
    const stored = await custody.get(grantFor(shopId));
    expect(stored?.accessToken.reveal()).toBe(mock.shops.get(shop)!.accessToken);
    expect(stored).toMatchObject({ shop, mode: "non-expiring", scopes: install.rows[0].scopes });
    const raw = await world.pool.query<{ shop_domain: string; ciphertext: Buffer }>(
      `select shop_domain, access_token_ciphertext as ciphertext from host_token_custody`,
    );
    const row = raw.rows.find((entry) => entry.shop_domain === shop)!;
    expect(row.ciphertext.includes(Buffer.from(mock.shops.get(shop)!.accessToken))).toBe(false);

    const tenant = await world.pool.query<{ public_key: string }>(
      "select public_key from tenant where id = $1",
      [tenantId],
    );
    expect(mock.metafields).toContainEqual({
      shop,
      input: {
        ownerId: `gid://shopify/Shop/${shopId}`,
        namespace: "$app:archway_reviews",
        key: "storefront_config",
        type: "json",
        value: JSON.stringify({ publicKey: tenant.rows[0]!.public_key, apiOrigin: APP }),
      },
    });
    expect(logs.join("\n")).not.toContain(mock.shops.get(shop)!.accessToken);

    // A second visit finds the grant and makes no further call to Shopify.
    const before = mock.exchanges.length + mock.graphql.length;
    expect((await signIn(shop)).ok).toBe(true);
    expect(mock.exchanges.length + mock.graphql.length).toBe(before);

    // `orders/create` reaches the shop's Admin API with the stored token and is processed.
    const deps = composeReviewsApp(world.pool, config, world.clock);
    const app = createReviewsAppHandler(deps);
    const deliver = (topic: string, body: unknown) => {
      const signed = signedWebhook({
        secret: CLIENT_SECRET,
        topic,
        shopDomain: shop,
        body,
        triggeredAt: world.clock.now(),
      });
      return app(
        new Request(`${APP}/v1/webhooks/shopify`, {
          method: "POST",
          body: signed.body,
          headers: signed.headers,
        }),
      );
    };
    const email = "sam@example.com";
    const order = await deliver("orders/create", {
      id: 5001,
      email,
      customer: { id: 9001, email, first_name: "Sam" },
      line_items: [{ id: 1, product_id: 777, title: "Mug", quantity: 1 }],
    });
    expect(order.status).toBe(200);
    expect(await order.json()).toEqual({ outcome: "processed" });
    expect(
      mock.graphql.some(
        (entry) => entry.shop === shop && entry.variables.id === "gid://shopify/Order/5001",
      ),
    ).toBe(true);
    const recorded = await world.pool.query(
      "select order_id, customer_id from review_request_order where tenant_id = $1",
      [tenantId],
    );
    expect(recorded.rows).toEqual([{ order_id: "5001", customer_id: "9001" }]);

    // The customer's review (with a reply), question, and sample enrolment.
    const submitted = await deps.core.submitReview(tenantId, {
      subject: { kind: "product", productId: "777" },
      content: { title: "Great mug", body: "Holds heat all morning.", rating: 5 },
      author: { customerId: "9001", displayName: "Sam", email },
      order: { orderId: "5001", lineItemId: "1" },
    });
    await deps.replies.postReply(
      tenantId,
      submitted.reviewId,
      { body: "Thanks, Sam!", shownOnSite: true, emailed: false },
      lead,
    );
    await deps.qaAndAi.submitQuestion(tenantId, {
      productId: "777",
      body: "Is it dishwasher safe?",
      authorDisplayName: "Sam",
      email,
    });
    const draft = await deps.sampling.createCampaign(tenantId, {
      name: "Spring seeding",
      productIds: ["777"],
      disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
      inviteDelayDays: 1,
    });
    await deps.sampling.transition(tenantId, draft.id, "activate");
    await deps.sampling.enrollRecipients(tenantId, draft.id, [{ email, productId: "777" }]);

    // The composed app answers the data request and logs counts, never the address.
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const payload = customersDataRequestPayload({ shopId, shopDomain: shop }, "9001", { email });
    const answered = await deliver("customers/data_request", payload);
    expect(answered.status).toBe(200);
    const audit = info.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.includes("customers_data_request.compiled"));
    expect(audit && JSON.parse(audit)).toMatchObject({
      tenantId,
      counts: { reviews: 1, questions: 1, sampling: 1 },
    });
    expect(audit).not.toContain(email);

    // With no sink adapter the composed app keeps the export 30 days for a lead to download.
    const admin = (path: string) =>
      createReviewsAppHandler({
        ...deps,
        authenticateAdmin: async () => ({ tenantId, actor: lead }),
      })(new Request(`${APP}/v1/admin/privacy/data-requests${path}`));
    const { exports: saved } = (await (await admin("")).json()) as {
      exports: { id: string }[];
    };
    expect(saved).toEqual([
      expect.objectContaining({
        shopifyDataRequestId: String(payload.data_request.id),
        reviewCount: 1,
        questionCount: 1,
        samplingCount: 1,
        expiresAt: new Date(world.clock.now().getTime() + 30 * 86_400_000).toISOString(),
      }),
    ]);
    // customers/redact finds the export by the customer's id or email hash.
    const owner = await world.pool.query<{ customer_id: string; has_email: boolean }>(
      "select customer_id, email_hmac is not null as has_email from customer_data_request_export where id = $1",
      [saved[0]!.id],
    );
    expect(owner.rows).toEqual([{ customer_id: "9001", has_email: true }]);
    expect(await (await admin(`/${saved[0]!.id}`)).json()).toMatchObject({
      tenantId,
      customerId: "9001",
      reviews: [{ id: submitted.reviewId, rating: 5, replies: [{ body: "Thanks, Sam!" }] }],
      questions: [{ productId: "777", body: "Is it dishwasher safe?" }],
    });

    // A bridge with an export sink receives the full export.
    const exports: CustomerDataExport[] = [];
    const bridge = createHostWebhookBridge({
      host: shopifyHost({
        clientId: CLIENT_ID,
        clientSecret: new Secret(CLIENT_SECRET),
        scopes: SCOPES.split(","),
        appOrigin: APP,
        router: createFetchRouter({ fetch: mock.route(realFetch) }),
      }),
      pool: world.pool,
      clock: world.clock,
      core: deps.core,
      requests: deps.requests,
      cro: deps.cro,
      custody,
      keyring: config.keyring,
      onDataRequest: async (dataExport) => void exports.push(dataExport),
      log: () => {},
      ...webhookLedgers(world),
    });
    // A new request: the ledger answers a repeat of the first one as a duplicate.
    const second = customersDataRequestPayload({ shopId, shopDomain: shop }, "9001", { email });
    const signed = signedWebhook({
      secret: CLIENT_SECRET,
      topic: "customers/data_request",
      shopDomain: shop,
      body: second,
      triggeredAt: world.clock.now(),
    });
    const received = await bridge.receive({
      headers: new Headers(signed.headers),
      rawBody: signed.body,
    });
    expect(received).toMatchObject({ status: 200, outcome: "processed" });
    expect(exports).toHaveLength(1);
    const [dataExport] = exports;
    expect(dataExport).toMatchObject({
      tenantId,
      customerId: "9001",
      dataRequestId: String(second.data_request.id),
      reviews: [
        {
          id: submitted.reviewId,
          productId: "777",
          orderId: "5001",
          authorDisplayName: "Sam",
          title: "Great mug",
          body: "Holds heat all morning.",
          rating: 5,
          replies: [{ body: "Thanks, Sam!" }],
        },
      ],
      questions: [{ productId: "777", body: "Is it dishwasher safe?", answers: [] }],
      sampling: [{ campaignName: "Spring seeding", productId: "777", status: "enrolled" }],
    });
    expect(JSON.stringify(dataExport)).not.toContain(email);
  });

  it("answers orders/create with 503 while the shop has no exchanged token", async () => {
    const shop = "fieldwork-no-exchange.myshopify.com";
    mock.shops.set(shop, {
      shopId: "77005678",
      accessToken: `shpat_${randomBytes(16).toString("hex")}`,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(mock.route(realFetch));
    const tenantId = await ensureManagedShopifyTenant(world.pool, shop, world.clock.now());
    expect(tenantId).toBeTruthy();
    const app = createReviewsAppHandler(composeReviewsApp(world.pool, config, world.clock));
    const signed = signedWebhook({
      secret: CLIENT_SECRET,
      topic: "orders/create",
      shopDomain: shop,
      body: { id: 5002, line_items: [] },
      triggeredAt: world.clock.now(),
    });
    const response = await app(
      new Request(`${APP}/v1/webhooks/shopify`, {
        method: "POST",
        body: signed.body,
        headers: signed.headers,
      }),
    );
    expect(response.status).toBe(503);
  });

  it("keeps sign-in working through Shopify outages and retries the exchange and metafield later", async () => {
    const shop = "fieldwork-outage.myshopify.com";
    const shopId = "77009999";
    mock.shops.set(shop, { shopId, accessToken: `shpat_${randomBytes(16).toString("hex")}` });
    const { custody, logs, signIn } = harness({ retryAfterMs: 60_000 });
    vi.spyOn(globalThis, "fetch").mockImplementation(mock.route(realFetch));
    const attempts = () => mock.exchanges.filter((entry) => entry.shop === shop).length;

    mock.failures.exchange = 1;
    expect((await signIn(shop)).ok).toBe(true);
    expect(await custody.get(grantFor(shopId))).toBeUndefined();
    expect(logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        event: "shopify_token_exchange.failed",
        code: "exchange_unavailable",
      }),
    );
    expect((await signIn(shop)).ok).toBe(true);
    expect(attempts()).toBe(1);

    world.clock.advance(61_000);
    mock.failures.metafield = 1;
    expect((await signIn(shop)).ok).toBe(true);
    expect(attempts()).toBe(2);
    expect(await custody.get(grantFor(shopId))).toBeDefined();
    const written = () => mock.metafields.filter((entry) => entry.shop === shop).length;
    expect(written()).toBe(0);

    expect((await signIn(shop)).ok).toBe(true);
    expect(written()).toBe(1);
    expect(attempts()).toBe(2);
  });

  it("never reuses a revoked token when the shop reinstalls within 48 hours", async () => {
    const shop = "fieldwork-reinstall-48h.myshopify.com";
    const shopId = "77004848";
    const firstToken = `shpat_${randomBytes(16).toString("hex")}`;
    const secondToken = `shpat_${randomBytes(16).toString("hex")}`;
    mock.shops.set(shop, { shopId, accessToken: firstToken });
    const { custody, signIn } = harness();
    vi.spyOn(globalThis, "fetch").mockImplementation(mock.route(realFetch));
    const exchanges = () => mock.exchanges.filter((entry) => entry.shop === shop).length;

    const installed = await signIn(shop);
    expect(installed.ok).toBe(true);
    const tenantId = installed.ok ? installed.context.tenantId : "";
    expect((await custody.get(grantFor(shopId)))?.accessToken.reveal()).toBe(firstToken);

    // Uninstalling revokes the first token at Shopify; the host check then answers 401.
    mock.shops.set(shop, { shopId, accessToken: secondToken });
    world.clock.advance(60_000);
    const app = createReviewsAppHandler(composeReviewsApp(world.pool, config, world.clock));
    const signed = signedWebhook({
      secret: CLIENT_SECRET,
      topic: "app/uninstalled",
      shopDomain: shop,
      body: { id: Number(shopId), domain: shop, myshopify_domain: shop },
      triggeredAt: world.clock.now(),
    });
    const uninstalled = await app(
      new Request(`${APP}/v1/webhooks/shopify`, {
        method: "POST",
        body: signed.body,
        headers: signed.headers,
      }),
    );
    expect(uninstalled.status).toBe(200);
    const tenant = await world.pool.query<{ uninstalled_at: Date | null }>(
      "select uninstalled_at from tenant where id = $1",
      [tenantId],
    );
    expect(tenant.rows[0]?.uninstalled_at).not.toBeNull();
    expect(await custody.get(grantFor(shopId))).toBeUndefined();

    world.clock.advance(3 * 3_600_000);
    const reinstalled = await signIn(shop);
    expect(reinstalled).toMatchObject({ ok: true, context: { tenantId } });
    expect(exchanges()).toBe(2);
    expect((await custody.get(grantFor(shopId)))?.accessToken.reveal()).toBe(secondToken);
  });

  it("exchanges a fresh token on reactivation even when the uninstall left the old one", async () => {
    const shop = "fieldwork-reactivate.myshopify.com";
    const shopId = "77004949";
    const firstToken = `shpat_${randomBytes(16).toString("hex")}`;
    const secondToken = `shpat_${randomBytes(16).toString("hex")}`;
    mock.shops.set(shop, { shopId, accessToken: firstToken });
    const { custody, signIn } = harness();
    vi.spyOn(globalThis, "fetch").mockImplementation(mock.route(realFetch));
    const installed = await signIn(shop);
    const tenantId = installed.ok ? installed.context.tenantId : "";

    world.clock.advance(60_000);
    await world.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      tenantId,
      world.clock.now(),
    ]);
    await world.pool.query(
      `update host_install set install_state = 'uninstalled', uninstalled_at = $2
       where tenant_id = $1`,
      [tenantId, world.clock.now()],
    );
    expect(await custody.get(grantFor(shopId))).toBeDefined();
    mock.shops.set(shop, { shopId, accessToken: secondToken });

    world.clock.advance(60_000);
    expect(await signIn(shop)).toMatchObject({ ok: true, context: { tenantId } });
    expect(mock.exchanges.filter((entry) => entry.shop === shop)).toHaveLength(2);
    expect((await custody.get(grantFor(shopId)))?.accessToken.reveal()).toBe(secondToken);
  });

  it("keeps the storefront config digest across restarts and rewrites a missing or stale one from the worker tick", async () => {
    const shop = "fieldwork-digest.myshopify.com";
    const shopId = "77005151";
    mock.shops.set(shop, { shopId, accessToken: `shpat_${randomBytes(16).toString("hex")}` });
    vi.spyOn(globalThis, "fetch").mockImplementation(mock.route(realFetch));
    const writes = () => mock.metafields.filter((entry) => entry.shop === shop);
    const digest = async () =>
      (
        await world.pool.query<{ digest: string | null }>(
          `select storefront_config_digest as digest from host_install where shop_domain = $1`,
          [shop],
        )
      ).rows[0]?.digest;

    const signedIn = await harness().signIn(shop);
    const tenantId = signedIn.ok ? signedIn.context.tenantId : "";
    expect(writes()).toHaveLength(1);
    expect(await digest()).toMatch(/^[0-9a-f]{64}$/);

    // A new process signs the shop in again and finds the write already recorded.
    expect((await harness().signIn(shop)).ok).toBe(true);
    expect(writes()).toHaveLength(1);

    const { syncStorefrontConfig } = composeReviewsApp(world.pool, config, world.clock);
    if (!syncStorefrontConfig) throw new Error("storefront config sync not composed");
    const worker = createReviewsWorkerRunner({
      pool: world.pool,
      clock: world.clock,
      core: { sweepDeadlines: async () => [] },
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
      requests: null,
      syncStorefrontConfig,
    });
    await worker.runTick();
    expect(writes()).toHaveLength(1);

    await world.pool.query(
      "update host_install set storefront_config_digest = null where tenant_id = $1",
      [tenantId],
    );
    await worker.runTick();
    expect(writes()).toHaveLength(2);
    const written = await digest();
    expect(written).toMatch(/^[0-9a-f]{64}$/);

    const publicKey = `pk_${randomBytes(18).toString("base64url")}`;
    await world.pool.query("update tenant set public_key = $2 where id = $1", [
      tenantId,
      publicKey,
    ]);
    await worker.runTick();
    expect(writes()).toHaveLength(3);
    expect(writes()[2]?.input.value).toBe(JSON.stringify({ publicKey, apiOrigin: APP }));
    expect(await digest()).not.toBe(written);

    await worker.runTick();
    expect(writes()).toHaveLength(3);
  });

  it("refuses a shop whose exchanged id differs from the bound one", async () => {
    const shop = "fieldwork-moved.myshopify.com";
    mock.shops.set(shop, {
      shopId: "77001111",
      accessToken: `shpat_${randomBytes(16).toString("hex")}`,
    });
    const tenantId = await ensureManagedShopifyTenant(world.pool, shop, world.clock.now());
    await world.pool.query("update host_install set deployment = '77002222' where tenant_id = $1", [
      tenantId,
    ]);
    const { custody, logs, signIn } = harness();
    expect((await signIn(shop)).ok).toBe(true);
    expect(await custody.get(grantFor("77001111"))).toBeUndefined();
    expect(logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ event: "shopify_token_exchange.failed", code: "shop_id_mismatch" }),
    );
  });
});

describe("exchangeShopifySessionToken", () => {
  const input = (overrides: Record<string, unknown> = {}) => ({
    shopDomain: "unit.myshopify.com",
    sessionToken: "header.payload.signature",
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    baseOrigin: "http://127.0.0.1:9",
    ...overrides,
  });

  it("refuses shop domains outside myshopify.com and non-loopback HTTP origins without a request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(
      await exchangeShopifySessionToken(input({ shopDomain: "evil.example.com", fetchImpl })),
    ).toEqual({ ok: false, error: "invalid_shop" });
    expect(
      await exchangeShopifySessionToken(
        input({ baseOrigin: "http://evil.example.com", fetchImpl }),
      ),
    ).toEqual({ ok: false, error: "invalid_origin" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("parses an expiring offline token and maps Shopify refusals", async () => {
    const at = new Date("2026-06-01T00:00:00Z");
    const respond = (status: number, body: unknown) =>
      vi.fn<typeof fetch>(async (url) =>
        String(url).endsWith("/graphql.json")
          ? Response.json({ data: { shop: { id: "gid://shopify/Shop/123" } } })
          : Response.json(body, { status }),
      );
    const expiring = await exchangeShopifySessionToken(
      input({
        now: () => at,
        fetchImpl: respond(200, {
          access_token: "shpat_x",
          scope: "read_orders",
          expires_in: 3600,
          refresh_token: "shprt_y",
          refresh_token_expires_in: 7200,
        }),
      }),
    );
    expect(expiring.ok && expiring.value).toMatchObject({
      shop: "unit.myshopify.com",
      shopId: "123",
      scopes: ["read_orders"],
      expiry: {
        expiresAt: new Date("2026-06-01T01:00:00Z"),
        refreshTokenExpiresAt: new Date("2026-06-01T02:00:00Z"),
      },
    });
    expect(String(expiring.ok && expiring.value.accessToken)).not.toContain("shpat_x");

    for (const [status, body, error] of [
      [400, { error: "invalid_subject_token" }, "exchange_refused"],
      [502, {}, "exchange_unavailable"],
      [429, {}, "exchange_unavailable"],
      [200, { scope: "read_orders" }, "invalid_response"],
      [200, { access_token: "a", scope: "x", expires_in: 60 }, "invalid_response"],
    ] as const) {
      expect(
        await exchangeShopifySessionToken(input({ fetchImpl: respond(status, body) })),
      ).toEqual({
        ok: false,
        error,
      });
    }
  });

  it("fails when the shop id cannot be read with the new token", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith("/graphql.json")
        ? Response.json({ data: { shop: { id: "gid://shopify/Product/1" } } })
        : Response.json({ access_token: "shpat_x", scope: "read_orders" }),
    );
    expect(await exchangeShopifySessionToken(input({ fetchImpl }))).toEqual({
      ok: false,
      error: "shop_lookup_failed",
    });
  });

  it("refuses a storefront config with a malformed key or origin before calling Shopify", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const base = {
      shopDomain: "unit.myshopify.com",
      accessToken: "shpat_x",
      shopId: "123",
      fetchImpl,
    };
    await expect(
      syncShopStorefrontConfigMetafield({ ...base, publicKey: "nope", apiOrigin: APP }),
    ).rejects.toMatchObject({ code: "invalid_payload" });
    await expect(
      syncShopStorefrontConfigMetafield({
        ...base,
        publicKey: "pk_abcdefghijkl",
        apiOrigin: "http://reviews.example.org",
      }),
    ).rejects.toMatchObject({ code: "invalid_payload" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
